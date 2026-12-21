package com.example.api_server;

import com.example.api_server.controller.MarketDataController;
import com.example.api_server.dto.HistoricalBar;
import com.example.api_server.dto.HistoricalDataResponse;
import com.example.api_server.dto.MarketDataResponse;
import com.example.api_server.dto.OhlcData;
import com.example.api_server.dto.TickerData;
import com.example.api_server.exception.MarketDataException;
import com.example.api_server.repository.lse.CryptoLseRepository;
import com.example.api_server.repository.lse.CryptoLseRepository.Bar;
import com.example.api_server.repository.supabase.SupabaseHistoricalDataRepository;
import com.example.api_server.repository.supabase.SupabaseMarketDataRepository;
import com.example.api_server.repository.synthetic.SyntheticCryptoRepository;
import com.example.api_server.service.HistoricalDataService;
import com.example.api_server.service.LiveMarketDataService;
import com.example.api_server.service.MarketDataService;
import java.time.Clock;
import java.time.Instant;
import java.time.LocalDateTime;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.junit.jupiter.api.Test;
import org.springframework.test.util.ReflectionTestUtils;
import tools.jackson.databind.json.JsonMapper;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.*;

/** The simulated crypto fallback (public demo): generator invariants, then the service wiring. No DB, no network. */
class SyntheticCryptoTests {

    static final String SYMBOLS = "BTC-USD,ETH-USD,SOL-USD";
    static final long NOW = Instant.parse("2026-12-10T13:37:42Z").getEpochSecond();
    static final long DAY = 86_400;

    static final class TestClock extends Clock {
        volatile long seconds;
        TestClock(long seconds) { this.seconds = seconds; }
        @Override public ZoneId getZone() { return ZoneOffset.UTC; }
        @Override public Clock withZone(ZoneId zone) { return this; }
        @Override public Instant instant() { return Instant.ofEpochSecond(seconds); }
    }

    static SyntheticCryptoRepository generator(long now) {
        return new SyntheticCryptoRepository(true, SYMBOLS, null, new TestClock(now));
    }

    static List<Bar> bars(String symbol, String interval, Long from, long now) {
        return generator(now).read(symbol, interval, from).bars();
    }

    static Map<Long, Bar> byTime(List<Bar> bars) {
        Map<Long, Bar> map = new HashMap<>();
        for (Bar b : bars) map.put(b.t(), b);
        return map;
    }

    static long width(String interval) {
        return switch (interval) { case "1m" -> 60; case "5m" -> 300; case "1h" -> 3600; default -> DAY; };
    }

    // ------------------------------------------------------------- generator

    @Test void barsAreContiguousSaneAndNeverInTheFuture() {
        for (String symbol : SYMBOLS.split(",")) {
            for (String interval : List.of("1m", "5m", "1h", "1d")) {
                long w = width(interval);
                List<Bar> bars = bars(symbol, interval, NOW - 400 * w, NOW);
                assertEquals(401, bars.size(), symbol + " " + interval);
                Bar last = bars.get(bars.size() - 1);
                assertTrue(last.t() <= NOW && NOW < last.t() + w, "the last bar is the developing one");
                for (int i = 0; i < bars.size(); i++) {
                    Bar b = bars.get(i);
                    assertEquals(0, b.t() % w, "UTC aligned");
                    assertTrue(b.high() >= Math.max(b.open(), b.close()), "high");
                    assertTrue(b.low() <= Math.min(b.open(), b.close()), "low");
                    assertTrue(b.low() > 0 && b.volume() > 0);
                    if (i > 0) {
                        assertEquals(bars.get(i - 1).t() + w, b.t(), "no gap");
                        assertEquals(bars.get(i - 1).close(), b.open(), "opens at the previous close");
                    }
                }
            }
        }
    }

    /** Every coarse closed bar is exactly the aggregate of the finer bars it contains. */
    @Test void intervalsAgreeAtSharedBoundaries() {
        String[][] pairs = {{"5m", "1m"}, {"1h", "5m"}, {"1d", "1h"}, {"1h", "1m"}};
        for (String symbol : SYMBOLS.split(",")) {
            for (String[] pair : pairs) {
                long coarseW = width(pair[0]), fineW = width(pair[1]);
                long from = NOW - 25 * Math.max(coarseW, 3600);
                Map<Long, Bar> fine = byTime(bars(symbol, pair[1], from, NOW));
                int checked = 0;
                for (Bar c : bars(symbol, pair[0], from, NOW)) {
                    if (c.t() + coarseW > NOW || !fine.containsKey(c.t())) continue; // closed, fully covered
                    double hi = Double.NEGATIVE_INFINITY, lo = Double.POSITIVE_INFINITY, volume = 0;
                    for (long t = c.t(); t < c.t() + coarseW; t += fineW) {
                        Bar f = fine.get(t);
                        hi = Math.max(hi, f.high());
                        lo = Math.min(lo, f.low());
                        volume += f.volume();
                    }
                    String what = symbol + " " + pair[0] + "/" + pair[1] + " @" + c.t();
                    assertEquals(fine.get(c.t()).open(), c.open(), what);
                    assertEquals(fine.get(c.t() + coarseW - fineW).close(), c.close(), what);
                    assertEquals(hi, c.high(), what);
                    assertEquals(lo, c.low(), what);
                    assertEquals(volume, c.volume(), volume * 1e-9 + 1e-6, what);
                    checked++;
                }
                assertTrue(checked >= 20, pair[0] + "/" + pair[1] + " checked " + checked);
            }
        }
    }

    @Test void sameBarsWhateverTheCallTheInstanceOrTheRange() {
        for (String interval : List.of("1m", "5m", "1h", "1d")) {
            long w = width(interval);
            List<Bar> first = bars("BTC-USD", interval, NOW - 300 * w, NOW);
            assertEquals(first, bars("BTC-USD", interval, NOW - 300 * w, NOW), "same call twice");
            // A "restart" (new instance, empty memo), a different range and a later clock: every bar
            // that was closed is unchanged.
            Map<Long, Bar> later = byTime(bars("BTC-USD", interval, NOW - 777 * w, NOW + 5 * w + 17));
            for (Bar b : first.subList(0, first.size() - 1)) assertEquals(b, later.get(b.t()), interval);
            // Memoised (second read on one instance) equals computed.
            var one = generator(NOW);
            assertEquals(one.read("BTC-USD", interval, NOW - 300 * w).bars(), one.read("BTC-USD", interval, NOW - 300 * w).bars());
            assertEquals(first, one.read("BTC-USD", interval, NOW - 300 * w).bars());
        }
        // Symbols are different paths, and the lookback default is bounded.
        assertNotEquals(bars("ETH-USD", "1h", NOW - DAY, NOW).get(3).close() / 4_000,
                bars("SOL-USD", "1h", NOW - DAY, NOW).get(3).close() / 200);
        assertEquals(31 * 1440 + 1, bars("BTC-USD", "1m", null, NOW - NOW % 60).size());
        assertEquals(bars("BTC-USD", "1m", null, NOW), bars("BTC-USD", "1m", 0L, NOW));
    }

    @Test void developingBarMovesAndOnlyWidens() {
        for (String interval : List.of("1m", "5m", "1h", "1d")) {
            long w = width(interval);
            long t = (NOW / w) * w;
            long stride = Math.max(1, w / 600);
            var clock = new TestClock(t);
            var repo = new SyntheticCryptoRepository(true, SYMBOLS, null, clock);
            Bar previous = null;
            Set<Double> closes = new HashSet<>();
            for (long now = t; now < t + w; now += stride) {
                clock.seconds = now;
                var series = repo.read("ETH-USD", interval, t - w);
                assertEquals(now, series.version(), "the version is the clock second");
                assertEquals(2, series.bars().size());
                Bar b = series.bars().get(1);
                assertEquals(t, b.t());
                assertEquals(series.bars().get(0).close(), b.open());
                assertTrue(b.high() >= Math.max(b.open(), b.close()) && b.low() <= Math.min(b.open(), b.close()));
                if (previous != null) {
                    assertEquals(previous.open(), b.open());
                    assertTrue(b.high() >= previous.high(), "high only rises");
                    assertTrue(b.low() <= previous.low(), "low only falls");
                    assertTrue(b.volume() >= previous.volume(), "volume only grows");
                }
                closes.add(b.close());
                previous = b;
            }
            assertTrue(closes.size() > 20, interval + ": the close moves between polls (" + closes.size() + " values)");
            // Once the bar has closed it is the end state of what was developing.
            clock.seconds = t + w;
            List<Bar> after = repo.read("ETH-USD", interval, t).bars();
            assertEquals(2, after.size());
            Bar closed = after.get(0);
            assertTrue(closed.high() >= previous.high() && closed.low() <= previous.low() && closed.volume() >= previous.volume());
            assertEquals(closed.close(), after.get(1).open());
            assertEquals(after.get(1).open(), after.get(1).close()); // a bar one second old is a single point
        }
    }

    @Test void volatilityAndLevelsArePlausible() {
        Map<String, Double> anchors = Map.of("BTC-USD", 100_000.0, "ETH-USD", 4_000.0, "SOL-USD", 200.0);
        for (String symbol : SYMBOLS.split(",")) {
            double anchor = anchors.get(symbol);
            for (String interval : List.of("5m", "1h", "1d")) {
                List<Bar> bars = bars(symbol, interval, null, NOW);
                double sum = 0, sumSq = 0;
                int n = 0;
                for (Bar b : bars.subList(0, bars.size() - 1)) {
                    double r = Math.log(b.close() / b.open());
                    sum += r;
                    sumSq += r * r;
                    n++;
                    assertTrue(b.low() > anchor / 5 && b.high() < anchor * 5, symbol + " level " + b);
                }
                double annualised = Math.sqrt((sumSq / n - (sum / n) * (sum / n)) * 365.0 * DAY / width(interval));
                assertTrue(annualised > 0.45 && annualised < 0.80, symbol + " " + interval + " vol " + annualised);
            }
            // Volatility clusters: the quietest and the busiest day of a year of 1h bars differ a lot.
            List<Bar> hourly = bars(symbol, "1h", NOW - 365 * DAY, NOW);
            double quiet = Double.MAX_VALUE, busy = 0;
            for (int d = 0; d + 24 < hourly.size(); d += 24) {
                double range = 0;
                for (Bar b : hourly.subList(d, d + 24)) range += Math.log(b.high() / b.low());
                quiet = Math.min(quiet, range);
                busy = Math.max(busy, range);
            }
            assertTrue(busy > 2.5 * quiet, symbol + " ranges " + quiet + " .. " + busy);
        }
        // A pair that is configured but has no fixed anchor still gets a sane, positive series.
        var other = new SyntheticCryptoRepository(true, "DOGE-USD", null, new TestClock(NOW));
        assertTrue(other.read("DOGE-USD", "1d", null).bars().stream().allMatch(b -> b.low() > 0.01 && b.high() < 5_000));
    }

    @Test void coldRequestsAreCheap() {
        bars("SOL-USD", "5m", NOW - 5 * DAY, NOW); // load the classes; the timed symbols stay cold
        long start = System.nanoTime();
        List<Bar> m5 = bars("BTC-USD", "5m", null, NOW);
        long m5Millis = (System.nanoTime() - start) / 1_000_000;
        assertTrue(m5.size() > 52_000, "six months of 5m: " + m5.size());
        assertTrue(m5Millis < 1_000, "5m x 6 months took " + m5Millis + " ms");

        var repo = generator(NOW);
        start = System.nanoTime();
        List<Bar> daily = repo.read("ETH-USD", "1d", null).bars();
        long dailyMillis = (System.nanoTime() - start) / 1_000_000;
        assertEquals(3_646, daily.size());
        assertTrue(dailyMillis < 3_000, "10 years of 1d took " + dailyMillis + " ms");
        start = System.nanoTime();
        assertEquals(daily, repo.read("ETH-USD", "1d", null).bars());
        assertTrue((System.nanoTime() - start) / 1_000_000 < 200, "closed days are memoised");

        start = System.nanoTime();
        assertTrue(bars("BTC-USD", "1h", null, NOW).size() > 44_000);
        assertTrue(bars("BTC-USD", "1m", null, NOW).size() > 44_000);
        assertTrue((System.nanoTime() - start) / 1_000_000 < 3_000, "5 years of 1h and a month of 1m");
        System.out.println("synthetic crypto cold: 5m x 190d " + m5Millis + " ms, 1d x 10y " + dailyMillis + " ms");
    }

    @Test void answersOnlyWithoutARealSourceAndOnlyForConfiguredPairs() {
        var clock = new TestClock(NOW);
        var noLse = new SyntheticCryptoRepository(true, SYMBOLS, null, clock);
        assertTrue(noLse.serves("btc-usd"));
        assertFalse(noLse.serves("DOGE-USD"));
        assertFalse(noLse.serves("NQ=F"));
        assertFalse(noLse.serves(null));
        assertNull(noLse.read("DOGE-USD", "5m", null).version());
        assertTrue(noLse.read("BTC-USD", "15m", null).bars().isEmpty()); // only stored intervals
        assertTrue(noLse.read("BTC-USD", "5m", NOW + 3600).bars().isEmpty()); // nothing in the future

        var off = new SyntheticCryptoRepository(false, SYMBOLS, null, clock);
        assertFalse(off.serves("BTC-USD"));
        assertTrue(off.read("BTC-USD", "5m", null).bars().isEmpty());
        assertNull(off.quote("BTC-USD"));

        var lse = mock(CryptoLseRepository.class);
        var beside = new SyntheticCryptoRepository(true, SYMBOLS, lse, clock);
        assertTrue(beside.serves("BTC-USD")); // no key
        when(lse.isEnabled()).thenReturn(true);
        assertFalse(beside.isActive());
        assertFalse(beside.serves("BTC-USD"));
        assertNull(beside.read("BTC-USD", "5m", null).version());
        assertNull(beside.quote("BTC-USD"));
    }

    @Test void memoHoldsEveryConfiguredPairsWholeHistory() {
        // Five pairs need more day chunks than the old fixed cap of 16,000, which cleared the memo
        // in the middle of every pass so that nothing stayed memoised.
        String five = "BTC-USD,ETH-USD,SOL-USD,XRP-USD,ADA-USD";
        var repo = new SyntheticCryptoRepository(true, five, null, new TestClock(NOW));
        Map<String, List<Bar>> first = new HashMap<>();
        for (String symbol : five.split(",")) first.put(symbol, repo.read(symbol, "1d", null).bars());
        assertEquals(5 * 3_645, repo.memoSize(), "every closed day of every pair is still held");
        for (String symbol : five.split(",")) assertEquals(first.get(symbol), repo.read(symbol, "1d", null).bars());
        assertEquals(5 * 3_645, repo.memoSize());
    }

    @Test void cheapPairsGetAFinerTickSoSmallBarsKeepTheirShape() {
        // At a price near 4 a one-cent tick is 25 bp: most 1m bars collapsed to high == low.
        var repo = new SyntheticCryptoRepository(true, "XRP-USD,ADA-USD,SOL-USD", null, new TestClock(NOW));
        for (String symbol : new String[]{"XRP-USD", "ADA-USD", "SOL-USD"}) {
            List<Bar> m1 = repo.read(symbol, "1m", NOW - 7 * DAY).bars();
            long flat = m1.stream().filter(b -> b.high() == b.low()).count();
            assertTrue(flat < 0.03 * m1.size(), symbol + " flat 1m bars: " + flat + " of " + m1.size());
            double price = m1.get(0).open();
            double scale = price >= 400 ? 100 : 10_000; // never finer than 4 decimals
            for (Bar b : m1) {
                assertEquals(Math.rint(b.close() * scale) / scale, b.close(), 0.0, symbol);
                assertTrue(b.low() > 0 && b.high() >= Math.max(b.open(), b.close()) && b.low() <= Math.min(b.open(), b.close()));
            }
        }
        // The three demo pairs keep cents.
        for (Bar b : bars("SOL-USD", "5m", NOW - DAY, NOW)) assertEquals(Math.rint(b.close() * 100) / 100, b.close(), 0.0);
        // Still one path: a cheap pair's intervals agree at shared boundaries.
        Map<Long, Bar> m5 = byTime(repo.read("XRP-USD", "5m", NOW - 2 * DAY).bars());
        for (Bar h : repo.read("XRP-USD", "1h", NOW - 2 * DAY).bars()) {
            if (h.t() + 3600 > NOW || !m5.containsKey(h.t())) continue;
            assertEquals(m5.get(h.t()).open(), h.open(), 0.0);
            assertEquals(m5.get(h.t() + 3300).close(), h.close(), 0.0);
        }
    }

    @Test void startupLineSaysWhichSourceIsLive() {
        var clock = new TestClock(NOW);
        var lse = mock(CryptoLseRepository.class);
        var repo = new SyntheticCryptoRepository(true, SYMBOLS, lse, clock);
        assertTrue(repo.modeDescription().contains("SIMULATED"));
        assertTrue(repo.modeDescription().contains("BTC-USD"));
        when(lse.isEnabled()).thenReturn(true);
        assertFalse(repo.modeDescription().contains("SIMULATED"));
        assertFalse(new SyntheticCryptoRepository(false, SYMBOLS, lse, clock).modeDescription().contains("SIMULATED"));
        // A key that is present but unusable leaves no real feed, so this is the simulated case too.
        var rejected = new CryptoLseRepository("bad key\n", "https://example.invalid", clock);
        assertFalse(rejected.isEnabled());
        assertTrue(new SyntheticCryptoRepository(true, SYMBOLS, rejected, clock).modeDescription().contains("SIMULATED"));
    }

    // --------------------------------------------------------------- service

    @Test void simulatedAggregatesStartOnAWholeBucket() {
        var service = service(true);
        // Finer series first, so its lookback edge is not later than the aggregated one's.
        for (String[] pair : new String[][]{{"5m", "15m", "900"}, {"5m", "30m", "1800"}, {"1h", "4h", "14400"}}) {
            Map<String, OhlcData> fine = new HashMap<>();
            for (OhlcData d : service.getHistoricalData("BTC-USD", "max", pair[0]).getData()) fine.put(d.getTime(), d);
            long width = Long.parseLong(pair[2]), step = "5m".equals(pair[0]) ? 300 : 3600;
            OhlcData first = service.getHistoricalData("BTC-USD", "max", pair[1]).getData().get(0);
            long t = Long.parseLong(first.getTime());
            assertEquals(0, t % width, pair[1]);
            double high = Double.NEGATIVE_INFINITY, low = Double.POSITIVE_INFINITY;
            for (long u = t; u < t + width; u += step) {
                OhlcData d = fine.get(String.valueOf(u));
                assertNotNull(d, pair[1] + " first bucket is whole");
                high = Math.max(high, d.getHigh());
                low = Math.min(low, d.getLow());
            }
            assertEquals(fine.get(String.valueOf(t)).getOpen(), first.getOpen(), pair[1]);
            assertEquals(fine.get(String.valueOf(t + width - step)).getClose(), first.getClose(), pair[1]);
            assertEquals(high, first.getHigh(), pair[1]);
            assertEquals(low, first.getLow(), pair[1]);
        }
        List<OhlcData> daily = service.getHistoricalData("BTC-USD", "max", "1d").getData();
        OhlcData week = service.getHistoricalData("BTC-USD", "max", "1wk").getData().get(0);
        java.time.LocalDate monday = java.time.LocalDate.parse(week.getTime());
        assertEquals(java.time.DayOfWeek.MONDAY, monday.getDayOfWeek());
        List<OhlcData> days = daily.stream().filter(d -> {
            java.time.LocalDate date = java.time.LocalDate.parse(d.getTime());
            return !date.isBefore(monday) && date.isBefore(monday.plusDays(7));
        }).toList();
        assertEquals(7, days.size());
        assertEquals(days.get(0).getOpen(), week.getOpen());
        assertEquals(days.get(6).getClose(), week.getClose());

        // The helper leaves stored intervals and already-aligned series alone.
        List<Bar> aligned = List.of(new Bar(900, 1, 1, 1, 1, 1), new Bar(1200, 1, 1, 1, 1, 1));
        assertSame(aligned, HistoricalDataService.dropPartialLeadingBucket(aligned, "15m"));
        List<Bar> ragged = List.of(new Bar(600, 1, 1, 1, 1, 1), new Bar(900, 1, 1, 1, 1, 1));
        assertEquals(List.of(ragged.get(1)), HistoricalDataService.dropPartialLeadingBucket(ragged, "15m"));
        assertSame(ragged, HistoricalDataService.dropPartialLeadingBucket(ragged, "5m"));
    }

    SupabaseHistoricalDataRepository postgres = mock(SupabaseHistoricalDataRepository.class);
    CryptoLseRepository lse = mock(CryptoLseRepository.class);
    TestClock clock = new TestClock(Instant.now().getEpochSecond());

    HistoricalDataService service(boolean simulatedEnabled) {
        var synthetic = new SyntheticCryptoRepository(simulatedEnabled, SYMBOLS, lse, clock);
        var service = new HistoricalDataService(postgres, lse, synthetic);
        ReflectionTestUtils.setField(service, "self", service); // no Spring proxy in a unit test
        return service;
    }

    @Test void withoutAKeyCryptoIsSimulatedAndSaysSo() {
        var service = service(true);
        long now = clock.seconds;

        var m5 = service.getHistoricalData("btc-usd", "5d", "5m");
        assertEquals(Boolean.TRUE, m5.getSimulated());
        assertFalse(m5.isUnavailable());
        assertEquals("BTC-USD", m5.getSymbol());
        assertEquals(5 * 288 + 1, m5.getData().size());
        long last = Long.parseLong(m5.getData().get(m5.getData().size() - 1).getTime());
        assertEquals((now / 300) * 300, last);

        // Aggregated intervals go through the same code as real crypto and stay consistent.
        var m15 = service.getHistoricalData("BTC-USD", "5d", "15m");
        assertEquals(Boolean.TRUE, m15.getSimulated());
        Map<String, OhlcData> fine = new HashMap<>();
        for (OhlcData d : m5.getData()) fine.put(d.getTime(), d);
        OhlcData bucket = m15.getData().get(m15.getData().size() - 3); // closed, inside the 5m range
        long t = Long.parseLong(bucket.getTime());
        assertEquals(0, t % 900);
        assertEquals(fine.get(String.valueOf(t)).getOpen(), bucket.getOpen());
        assertEquals(fine.get(String.valueOf(t + 600)).getClose(), bucket.getClose());
        assertEquals(Math.max(fine.get(String.valueOf(t)).getHigh(),
                Math.max(fine.get(String.valueOf(t + 300)).getHigh(), fine.get(String.valueOf(t + 600)).getHigh())), bucket.getHigh());

        for (String[] call : new String[][]{{"1d", "1m"}, {"1mo", "30m"}, {"3mo", "1h"}, {"1y", "4h"}, {"1y", "1d"}, {"max", "1wk"}}) {
            var response = service.getHistoricalData("SOL-USD", call[0], call[1]);
            assertEquals(Boolean.TRUE, response.getSimulated(), call[1]);
            assertTrue(response.getData().size() > 20, call[1] + " " + response.getData().size());
            for (OhlcData d : response.getData()) {
                assertTrue(d.getLow() > 0 && d.getHigh() >= d.getLow() && d.getVolume().doubleValue() > 0);
            }
        }
        assertEquals(10, service.getHistoricalData("ETH-USD", "1y", "1d").getData().get(0).getTime().length()); // a UTC date

        verify(lse, never()).findBars(any(), any(), any());
        verify(lse, never()).read(any(), any(), any());
        verifyNoInteractions(postgres);

        JsonMapper json = JsonMapper.builder().build();
        assertTrue(json.writeValueAsString(m15).contains("\"simulated\":true"));
    }

    @Test void sinceReturnsTheDevelopingBarAndItsVersionAdvances() {
        var service = service(true);
        long bucket = (clock.seconds / 300) * 300;
        clock.seconds = bucket + 100;

        var first = service.getHistoricalDataSince("BTC-USD", "5m", bucket - 300, null);
        assertEquals(Boolean.TRUE, first.getSimulated());
        assertEquals("since", first.getPeriod());
        assertEquals(List.of(String.valueOf(bucket - 300), String.valueOf(bucket)),
                first.getData().stream().map(OhlcData::getTime).toList());
        assertEquals(bucket + 100, first.getLastFetched());

        // Same second, same version: nothing to send, still flagged.
        var same = service.getHistoricalDataSince("BTC-USD", "5m", bucket, first.getLastFetched());
        assertTrue(same.getData().isEmpty());
        assertEquals(first.getLastFetched(), same.getLastFetched());
        assertEquals(Boolean.TRUE, same.getSimulated());

        // The next poll: the version moved, so the client's echo cannot freeze the candle.
        OhlcData before = first.getData().get(1);
        Set<Double> closes = new HashSet<>(Set.of(before.getClose()));
        Long echoed = first.getLastFetched();
        for (int poll = 1; poll <= 30; poll++) {
            clock.seconds += 5;
            var next = service.getHistoricalDataSince("BTC-USD", "5m", bucket, echoed);
            assertTrue(next.getLastFetched() > echoed);
            echoed = next.getLastFetched();
            OhlcData bar = next.getData().get(0);
            assertEquals(String.valueOf(bucket), bar.getTime());
            assertEquals(before.getOpen(), bar.getOpen());
            assertTrue(bar.getHigh() >= before.getHigh() && bar.getLow() <= before.getLow());
            closes.add(bar.getClose());
            before = bar;
        }
        assertTrue(closes.size() > 10, "close moved on " + closes.size() + " of 31 polls");

        // Into the next bar: the delta is the bar that just closed plus the new developing one.
        clock.seconds = bucket + 302;
        var rolled = service.getHistoricalDataSince("BTC-USD", "5m", bucket, echoed);
        assertEquals(List.of(String.valueOf(bucket), String.valueOf(bucket + 300)),
                rolled.getData().stream().map(OhlcData::getTime).toList());
        assertEquals(rolled.getData().get(0).getClose(), rolled.getData().get(1).getOpen());

        // An aggregated interval starts on its own bucket.
        long quarter = (clock.seconds / 900) * 900;
        var m15 = service.getHistoricalDataSince("BTC-USD", "15m", quarter + 300, null);
        assertEquals(String.valueOf(quarter), m15.getData().get(0).getTime());
        assertEquals(Boolean.TRUE, m15.getSimulated());
        verifyNoInteractions(postgres);
    }

    @Test void withAKeyNothingIsEverSimulated() {
        when(lse.isEnabled()).thenReturn(true);
        long t0 = (clock.seconds / 300) * 300 - 600;
        when(lse.findBars(eq("BTC-USD"), eq("5m"), any()))
                .thenReturn(List.of(new Bar(t0, 1, 2, 0.5, 1.5, 0.1)));
        var service = service(true);

        var real = service.getHistoricalData("BTC-USD", "5d", "5m");
        assertNull(real.getSimulated());
        assertEquals(1, real.getData().size());
        assertEquals(1.5, real.getData().get(0).getClose());
        verify(lse).findBars(eq("BTC-USD"), eq("5m"), any());

        // An LSE outage stays the empty "unavailable" answer: no silent switch to simulated bars.
        when(lse.findBars(eq("ETH-USD"), eq("5m"), any())).thenThrow(new MarketDataException("Crypto bar source unavailable", 503));
        var outage = service.getHistoricalData("ETH-USD", "5d", "5m");
        assertTrue(outage.isUnavailable());
        assertTrue(outage.getData().isEmpty());
        assertNull(outage.getSimulated());

        when(lse.read(eq("ETH-USD"), eq("5m"), any())).thenThrow(new MarketDataException("Crypto bar source unavailable", 503));
        var since = service.getHistoricalDataSince("ETH-USD", "5m", t0, null);
        assertTrue(since.getData().isEmpty());
        assertNull(since.getLastFetched());
        assertNull(since.getSimulated());

        JsonMapper json = JsonMapper.builder().build();
        assertFalse(json.writeValueAsString(real).contains("simulated"));
    }

    @Test void switchedOffOrNotConfiguredStaysEmpty() {
        // Property false and no key: as before the fallback existed.
        var off = service(false);
        var empty = off.getHistoricalData("BTC-USD", "5d", "5m");
        assertTrue(empty.getData().isEmpty());
        assertNull(empty.getSimulated());
        when(lse.read(any(), any(), any())).thenReturn(new CryptoLseRepository.Series(List.of(), null));
        var since = off.getHistoricalDataSince("BTC-USD", "5m", clock.seconds - 600, null);
        assertTrue(since.getData().isEmpty());
        assertNull(since.getLastFetched());
        assertNull(since.getSimulated());

        // A pair outside the allowlist: nothing, simulated or not.
        var on = service(true);
        var other = on.getHistoricalData("DOGE-USD", "5d", "5m");
        assertTrue(other.getData().isEmpty());
        assertNull(other.getSimulated());
        assertNull(on.getHistoricalDataSince("DOGE-USD", "5m", clock.seconds - 600, null).getSimulated());

        // The two-argument constructor (no simulated source at all) behaves the same.
        var plain = new HistoricalDataService(postgres, lse);
        assertNull(plain.getHistoricalData("BTC-USD", "5d", "5m").getSimulated());
    }

    @Test void otherSymbolsKeepTheirExactJson() {
        var bar = new HistoricalBar(LocalDateTime.of(2026, 12, 11, 0, 0), 1.0, 2.0, 0.5, 1.5, 9L);
        when(postgres.findBarsBySymbolAndIntervalSince(eq("NQ=F"), eq("1d"), any())).thenReturn(List.of(bar));
        when(postgres.findBarsBySymbolAndIntervalSince(eq("NQ=F"), eq("5m"), any())).thenReturn(List.of());
        when(postgres.findMaxFetchedAtBySymbolAndIntervalType("NQ=F", "5m")).thenReturn(LocalDateTime.of(2026, 12, 11, 15, 0));
        var service = service(true);
        JsonMapper json = JsonMapper.builder().build();
        Set<String> expected = Set.of("symbol", "period", "interval", "timestamp", "data", "unavailable", "lastFetched");

        var full = service.getHistoricalData("NQ=F", "1mo", "1d");
        assertNull(full.getSimulated());
        var tree = json.readTree(json.writeValueAsString(full));
        assertEquals(expected, Set.copyOf(tree.propertyNames()));
        assertEquals("{\"time\":\"2026-12-11\",\"open\":1.0,\"high\":2.0,\"low\":0.5,\"close\":1.5,\"volume\":9}",
                tree.get("data").get(0).toString());

        var since = service.getHistoricalDataSince("NQ=F", "5m", 1_000L, null);
        assertEquals(expected, Set.copyOf(json.readTree(json.writeValueAsString(since)).propertyNames()));

        var ticker = new TickerData();
        ticker.setSymbol("NQ=F");
        ticker.setPrice(1.0);
        assertEquals(Set.of("symbol", "price", "volume", "previousClose"),
                Set.copyOf(json.readTree(json.writeValueAsString(ticker)).propertyNames()));
    }

    @Test void dashboardQuoteComesFromTheSamePathAsTheChart() {
        var synthetic = new SyntheticCryptoRepository(true, SYMBOLS, lse, clock);
        var marketDb = mock(SupabaseMarketDataRepository.class);
        var yahoo = mock(LiveMarketDataService.class);
        var market = new MarketDataService(marketDb, yahoo, synthetic);
        var controller = new MarketDataController(market, yahoo);

        TickerData live = new TickerData();
        live.setSymbol("NQ=F");
        live.setPrice(25_000.0);
        live.setPreviousClose(24_900.0);
        MarketDataResponse liveResponse = new MarketDataResponse();
        liveResponse.setTickers(List.of(live));
        when(yahoo.getLivePrice("NQ=F")).thenReturn(liveResponse);

        var response = market.getMarketData(List.of("NQ=F", "BTC-USD"));
        TickerData nq = response.getTickers().get(0), btc = response.getTickers().get(1);
        assertEquals(25_000.0, nq.getPrice());
        assertNull(nq.getSimulated());
        assertEquals("BTC-USD", btc.getSymbol());
        assertEquals(Boolean.TRUE, btc.getSimulated());

        // Price = the developing close of the simulated chart, previous close = today's 00:00 UTC open.
        List<Bar> daily = synthetic.read("BTC-USD", "1d", clock.seconds - DAY).bars();
        Bar today = daily.get(daily.size() - 1);
        assertEquals(today.close(), btc.getPrice());
        assertEquals(today.open(), btc.getPreviousClose());
        List<Bar> minutes = synthetic.read("BTC-USD", "1m", clock.seconds - 60).bars();
        assertEquals(minutes.get(minutes.size() - 1).close(), btc.getPrice());

        // The live tick endpoint answers from the same source and never asks Yahoo for it.
        TickerData tick = controller.getLiveMarketData("btc-usd").getTickers().get(0);
        assertEquals(btc.getPrice(), tick.getPrice());
        assertEquals(Boolean.TRUE, tick.getSimulated());
        // With the time the price was read at, so the chart can tell it belongs to the last bar.
        assertEquals(clock.seconds, tick.getAsOf());
        assertEquals(clock.seconds, btc.getAsOf());
        assertNull(nq.getAsOf());
        verify(yahoo, never()).getLivePrice(eq("BTC-USD"));
        verify(yahoo, never()).getLivePrice(eq("btc-usd"));
        verify(marketDb, never()).findFirstBySymbolOrderByTimestampDesc("BTC-USD");

        // With a key the card and the tick are LSE's or absent: never simulated, and never Yahoo's
        // BTC-USD, which is a different instrument from the Tether candles on the chart.
        when(lse.isEnabled()).thenReturn(true);
        when(yahoo.getLivePrice("BTC-USD")).thenReturn(liveResponse);
        var real = new MarketDataService(marketDb, yahoo, synthetic, lse);
        TickerData card = real.getMarketData(List.of("BTC-USD")).getTickers().get(0);
        assertNull(card.getSimulated());
        assertNull(card.getPrice()); // no tick from the stream yet
        TickerData realTick = new MarketDataController(real, yahoo).getLiveMarketData("BTC-USD").getTickers().get(0);
        assertNull(realTick.getSimulated());
        assertNull(realTick.getPrice());
        assertNull(realTick.getAsOf());
        verify(yahoo, never()).getLivePrice(eq("BTC-USD"));
    }
}
