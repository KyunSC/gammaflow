package com.example.api_server;

import ch.qos.logback.classic.Level;
import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.read.ListAppender;
import com.example.api_server.dto.HistoricalBar;
import com.example.api_server.dto.HistoricalDataResponse;
import com.example.api_server.dto.OhlcData;
import com.example.api_server.exception.MarketDataException;
import com.example.api_server.repository.lse.CryptoLseRepository;
import com.example.api_server.repository.lse.CryptoLseRepository.Bar;
import com.example.api_server.repository.lse.CryptoLseRepository.Series;
import com.example.api_server.repository.supabase.SupabaseHistoricalDataRepository;
import com.example.api_server.service.HistoricalDataService;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.net.InetSocketAddress;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.LocalDateTime;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.TimeZone;
import java.util.TreeMap;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentSkipListMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Function;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.slf4j.LoggerFactory;
import org.springframework.cache.CacheManager;
import org.springframework.cache.concurrent.ConcurrentMapCacheManager;
import org.springframework.test.util.ReflectionTestUtils;
import tools.jackson.databind.json.JsonMapper;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.*;

class CryptoLseTests {

    /** Stands in for the API key; must never reach a URL, a log line or an exception. */
    static final String KEY = "lse_TOPSECRETKEY_0123456789";

    /** Settable clock: drives "now", the refresh windows, the call budget and the back-off. */
    static final class TestClock extends Clock {
        volatile Instant now;
        TestClock(String iso) { now = Instant.parse(iso); }
        @Override public ZoneId getZone() { return ZoneOffset.UTC; }
        @Override public Clock withZone(ZoneId zone) { return this; }
        @Override public Instant instant() { return now; }
        void advanceSeconds(long s) { now = now.plusSeconds(s); }
    }

    record Reply(int status, Map<String, String> headers, byte[] body) {
        static Reply of(int status, String body) {
            return new Reply(status, Map.of(), body.getBytes(StandardCharsets.UTF_8));
        }
    }

    static final DateTimeFormatter CSV_TIME = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss").withZone(ZoneOffset.UTC);
    static final Duration LIMIT = Duration.ofSeconds(20);

    HttpServer server;
    /** "BTCUSDT/5m" -> bar start -> close. What the stub's LSE has stored. */
    final Map<String, ConcurrentSkipListMap<Long, Double>> store = new ConcurrentHashMap<>();
    /** Decoded query parameters of each request, plus "#path", "#query" (raw) and "#key" (the header). */
    final List<Map<String, String>> requests = new CopyOnWriteArrayList<>();
    volatile Function<Map<String, String>, Reply> responder = this::fromStore;
    volatile long delayMillis;
    /** While set, 200 responses send their headers and half a body, then hang. */
    volatile CountDownLatch stall;
    final AtomicInteger active = new AtomicInteger();
    final AtomicInteger maxActive = new AtomicInteger();
    ListAppender<ILoggingEvent> logs;
    final List<CryptoLseRepository> repositories = new ArrayList<>();

    @BeforeEach void start() throws Exception {
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/", this::handle);
        // One thread per request, so the stub itself never hides a second concurrent download.
        server.setExecutor(Executors.newCachedThreadPool(r -> {
            Thread t = new Thread(r, "lse-stub");
            t.setDaemon(true);
            return t;
        }));
        server.start();
        logs = new ListAppender<>();
        logs.start();
        ((Logger) LoggerFactory.getLogger(CryptoLseRepository.class)).addAppender(logs);
    }

    @AfterEach void stop() {
        if (stall != null) stall.countDown();
        try { server.stop(0); } catch (RuntimeException alreadyStopped) { /* a test stopped it */ }
        ((Logger) LoggerFactory.getLogger(CryptoLseRepository.class)).detachAppender(logs);
        repositories.forEach(r -> ReflectionTestUtils.invokeMethod(r, "shutdown"));
    }

    void handle(HttpExchange exchange) throws java.io.IOException {
        int now = active.incrementAndGet();
        maxActive.accumulateAndGet(now, Math::max);
        try {
            Map<String, String> params = new HashMap<>();
            String raw = exchange.getRequestURI().getRawQuery();
            for (String part : (raw == null ? "" : raw).split("&")) {
                int eq = part.indexOf('=');
                if (eq > 0) params.put(part.substring(0, eq), URLDecoder.decode(part.substring(eq + 1), StandardCharsets.UTF_8));
            }
            params.put("#path", exchange.getRequestURI().getPath());
            params.put("#query", String.valueOf(raw));
            params.put("#key", String.valueOf(exchange.getRequestHeaders().getFirst("X-API-Key")));
            requests.add(params);
            if (delayMillis > 0) sleep(delayMillis);
            Reply reply = KEY.equals(params.get("#key"))
                    ? responder.apply(params)
                    : Reply.of(401, "{\"code\":\"key-unknown\",\"message\":\"That key is not known.\"}");
            reply.headers().forEach((k, v) -> exchange.getResponseHeaders().add(k, v));
            byte[] body = reply.body();
            exchange.sendResponseHeaders(reply.status(), body.length == 0 ? -1 : body.length);
            CountDownLatch hang = stall;
            if (hang != null && reply.status() == 200 && body.length > 1) {
                exchange.getResponseBody().write(body, 0, body.length / 2);
                exchange.getResponseBody().flush();
                try {
                    hang.await(30, TimeUnit.SECONDS);
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                }
            } else if (body.length > 0) {
                exchange.getResponseBody().write(body);
            }
        } finally {
            active.decrementAndGet();
            exchange.close();
        }
    }

    static void sleep(long millis) {
        try {
            Thread.sleep(millis);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }

    /** What LSE does: rows with from <= time < to as CSV, or 404 data-unavailable when there are none. */
    Reply fromStore(Map<String, String> params) {
        var bars = store.get(params.get("symbol") + "/" + params.get("timeframe"));
        long from = Instant.parse(params.get("from")).getEpochSecond();
        long to = Instant.parse(params.get("to")).getEpochSecond();
        StringBuilder csv = new StringBuilder("\"time\",\"open\",\"high\",\"low\",\"close\",\"volume\",\"trades\"\n");
        int rows = 0;
        if (bars != null) {
            for (var e : bars.subMap(from, to).entrySet()) {
                csv.append('"').append(CSV_TIME.format(Instant.ofEpochSecond(e.getKey()))).append("\",1.0,3.0,0.5,")
                        .append(e.getValue()).append(",25000000,7\n"); // 0.25 coins, in 1e-8 coins
                rows++;
            }
        }
        if (rows == 0) {
            return Reply.of(404, "{\"code\":\"data-unavailable\",\"message\":\"No stored data for this selection: ...\"}");
        }
        return Reply.of(200, csv.toString());
    }

    static long epoch(String iso) {
        return Instant.parse(iso).getEpochSecond();
    }

    /** Stores one bar every {@code step} seconds from {@code first} to {@code last} inclusive, closing at 1. */
    void publish(String series, long step, String first, String last) {
        var bars = store.computeIfAbsent(series, k -> new ConcurrentSkipListMap<>());
        for (long t = epoch(first); t <= epoch(last); t += step) bars.put(t, 1.0);
    }

    String baseUrl() {
        return "http://127.0.0.1:" + server.getAddress().getPort();
    }

    /** Waits long enough for a top-up that tests see it as part of the read that triggered it. */
    CryptoLseRepository repository(Clock clock) {
        return repository(clock, Duration.ofSeconds(10), Duration.ofSeconds(10), 4 * 1024 * 1024);
    }

    CryptoLseRepository repository(Clock clock, Duration timeout, Duration topUpWait, int maxBody) {
        var repo = new CryptoLseRepository(KEY, baseUrl(), SYMBOLS, clock, timeout, topUpWait, maxBody);
        repositories.add(repo);
        return repo;
    }

    /** The allowlist of the stub-backed repositories: the default pairs plus DOGE-USD. */
    static final String SYMBOLS = "BTC-USD,ETH-USD,SOL-USD,DOGE-USD";

    Map<String, String> lastRequest() {
        return requests.get(requests.size() - 1);
    }

    // ------------------------------------------------------------ repository

    @Test void mapsSymbolsToTetherPairsAndRejectsAnythingElse() {
        assertEquals("BTCUSDT", CryptoLseRepository.pair("BTC-USD"));
        assertEquals("ETHUSDT", CryptoLseRepository.pair("eth-usd"));
        assertEquals("SOLUSDT", CryptoLseRepository.pair("SOL-USD"));
        assertEquals("1INCHUSDT", CryptoLseRepository.pair("1INCH-USD"));

        var repo = repository(new TestClock("2026-12-12T18:02:10Z"));
        for (String symbol : new String[]{"../BTC-USD", "BTC-USD/../../other", "BTC-USD&symbol=X", "BTC%2FX-USD",
                "-USD", "BTC-USDT", "BTCUSDT", "BTC USD", "ABCDEFGHIJKLMNOP-USD", "QQQ", "NQ=F", "", null}) {
            assertNull(CryptoLseRepository.pair(symbol), String.valueOf(symbol));
            assertEquals(List.of(), repo.findBars(symbol, "5m", 0L), String.valueOf(symbol));
            assertNull(repo.read(symbol, "5m", 0L).version());
        }
        for (String interval : new String[]{"15m", "4h", "1wk", "tick", "5m&format=parquet", "", null}) {
            assertEquals(List.of(), repo.findBars("BTC-USD", interval, 0L), String.valueOf(interval));
        }
        assertTrue(requests.isEmpty());
    }

    @Test void asksForCsvCandlesByTimestampAndSendsTheKeyOnlyAsAHeader() {
        var clock = new TestClock("2026-12-12T18:02:10Z");
        publish("BTCUSDT/5m", 300, "2026-12-12T17:00:00Z", "2026-12-12T18:00:00Z");
        var repo = repository(clock);

        // A cutoff inside a bar: the request starts on that bar.
        assertEquals(13, repo.findBars("btc-usd", "5m", epoch("2026-12-12T12:03:20Z")).size());

        assertEquals(1, requests.size());
        var request = lastRequest();
        assertEquals("/v3/export", request.get("#path"));
        assertEquals("crypto", request.get("market"));
        assertEquals("BTCUSDT", request.get("symbol"));
        assertEquals("candles", request.get("data"));
        assertEquals("5m", request.get("timeframe"));
        assertEquals("csv", request.get("format"));
        assertEquals("2026-12-12T12:00:00Z", request.get("from"));
        assertEquals("2026-12-12T18:03:10Z", request.get("to")); // exclusive bound, just past now
        assertEquals(KEY, request.get("#key"));
        assertFalse(request.get("#query").contains("TOPSECRET"));
        assertFalse(request.get("#query").toLowerCase().contains("key"));
        assertFalse(request.get("#query").contains(" ") || request.get("#query").contains("+"));
        assertTrue(request.get("#query").matches(".*from=\\d{4}-\\d{2}-\\d{2}T\\d{2}%3A\\d{2}%3A\\d{2}Z.*"));
        assertNoSecretLogged();
    }

    @Test void parsesCsvByHeaderName() throws Exception {
        String csv = """
                "trades","close","time","open","high","low","volume"
                7,2.5,"2026-12-12 17:05:00",2,3,1,12500000
                9,1.5,"2026-12-12 17:00:00.000",1,2,0.5,"1275000000"
                1,1,2026-12-12T17:10:00Z,1,2,1,
                1,1,"2026-12-12 17:15",1,2,1,1
                1,1,"2026-13-40 17:15:00",1,2,1,1
                1,1,"2026-12-12 17:20:00",1,,1,1
                1,1,"2026-12-12 17:25:00",1,NaN,1,1
                1,x,"2026-12-12 17:30:00",1,2,1,1
                1,1
                not a row at all

                1,4.5,"2026-12-12 17:35:00",4,5,3,-3
                1,9,"2026-12-12 17:05:00",9,9,9,456606000
                """;
        List<Bar> bars = CryptoLseRepository.parseCsv(csv.getBytes(StandardCharsets.UTF_8), "5m");
        assertEquals(List.of(
                new Bar(epoch("2026-12-12T17:00:00Z"), 1, 2, 0.5, 1.5, 12.75), // fractional seconds, quoted number
                // Duplicate time: the later row wins. Volume arrives in 1e-8 coins and leaves in coins.
                new Bar(epoch("2026-12-12T17:05:00Z"), 9, 9, 9, 9, 4.56606),
                new Bar(epoch("2026-12-12T17:10:00Z"), 1, 2, 1, 1, 0),          // T/Z accepted, volume may be empty
                new Bar(epoch("2026-12-12T17:35:00Z"), 4, 5, 3, 4.5, 0)), bars); // negative volume is no volume

        // Daily files: the session date is the bar's day, whatever time the first trade printed.
        String daily = """
                "time","open","high","low","close","volume","trades","date"
                "2026-10-01 04:02:00",334.18,334.83,325.82,330.79,1566614350000000,265910,"2026-10-01"
                "2026-10-02 00:00:00",331.14,334.54,330.17,333.53,15026716,228816,"2026-10-02"
                "2026-10-03 09:30:00",1,2,0.5,1.5,3,4,""
                """;
        List<Bar> days = CryptoLseRepository.parseCsv(daily.getBytes(StandardCharsets.UTF_8), "1d");
        assertEquals(List.of(epoch("2026-10-01T00:00:00Z"), epoch("2026-10-02T00:00:00Z"), epoch("2026-10-03T00:00:00Z")),
                days.stream().map(Bar::t).toList());
        // The daily file's volume is in 1e-8 coins as well: 15,666,143.5 coins that day.
        assertEquals(15666143.5, days.get(0).volume());
        assertEquals(0.15026716, days.get(1).volume());
        assertEquals(3e-8, days.get(2).volume());
        // The same column on an intraday file is ignored.
        assertEquals(epoch("2026-10-01T04:02:00Z"),
                CryptoLseRepository.parseCsv(daily.getBytes(StandardCharsets.UTF_8), "1h").get(0).t());

        assertEquals(List.of(), CryptoLseRepository.parseCsv(new byte[0], "5m"));
        assertEquals(List.of(), CryptoLseRepository.parseCsv("\"time\",\"open\",\"high\",\"low\",\"close\"\n".getBytes(StandardCharsets.UTF_8), "5m"));
        assertThrows(java.io.IOException.class,
                () -> CryptoLseRepository.parseCsv("{\"code\":\"oops\"}".getBytes(StandardCharsets.UTF_8), "5m"));
    }

    @Test void blankKeyAnswersEmptyWithoutAnyRequest() {
        for (String blank : new String[]{"", "   ", null}) {
            var repo = new CryptoLseRepository(blank, baseUrl(), Clock.systemUTC());
            repositories.add(repo);
            assertFalse(repo.isEnabled());
            assertEquals(List.of(), repo.findBars("BTC-USD", "5m", 0L));
            assertEquals(List.of(), repo.findBars("BTC-USD", "1d", null));
            assertNull(repo.read("BTC-USD", "5m", 0L).version());
        }
        assertTrue(requests.isEmpty());
    }

    @Test void keyIsNeverSentToAPlainHttpHostOrAsABrokenHeader() {
        for (String base : new String[]{"http://example.com", "ftp://127.0.0.1", "https://bad host", "not a url",
                "https://user:pw@example.com", "https://example.com/?key=x"}) {
            var repo = new CryptoLseRepository(KEY, base, Clock.systemUTC());
            repositories.add(repo);
            assertFalse(repo.isEnabled(), base);
            assertEquals(List.of(), repo.findBars("BTC-USD", "5m", 0L));
        }
        var broken = new CryptoLseRepository("two words\r\nX-Evil: 1", baseUrl(), Clock.systemUTC());
        repositories.add(broken);
        assertFalse(broken.isEnabled());
        assertTrue(new CryptoLseRepository(KEY, "https://download.londonstrategicedge.com/", Clock.systemUTC()).isEnabled());
        assertTrue(new CryptoLseRepository(KEY, " ", Clock.systemUTC()).isEnabled()); // blank base = the real host
        assertTrue(requests.isEmpty());
        assertNoSecretLogged();
    }

    @Test void coldLoadThenTopsUpFromTheLastBarOnly() {
        var clock = new TestClock("2026-12-12T18:02:10Z");
        publish("BTCUSDT/5m", 300, "2026-12-12T17:00:00Z", "2026-12-12T18:00:00Z");
        var repo = repository(clock);
        long from = epoch("2026-12-12T12:00:00Z");
        long forming = epoch("2026-12-12T18:00:00Z");

        Series cold = repo.read("BTC-USD", "5m", from);
        assertEquals(13, cold.bars().size());
        assertEquals(forming, cold.bars().get(12).t());
        assertEquals(new Bar(epoch("2026-12-12T17:00:00Z"), 1, 3, 0.5, 1, 0.25), cold.bars().get(0));
        assertNotNull(cold.version());
        assertEquals(1, requests.size());

        // Inside the 30 s window: served from memory, same version, whatever cutoff is asked.
        clock.advanceSeconds(29);
        assertEquals(cold.version(), repo.read("BTC-USD", "5m", from).version());
        assertEquals(List.of(forming), repo.findBars("BTC-USD", "5m", forming).stream().map(Bar::t).toList());
        // A cutoff inside a bar starts with that bar: 17:45, 17:50, 17:55, 18:00.
        assertEquals(4, repo.findBars("BTC-USD", "5m", epoch("2026-12-12T17:47:00Z")).size());
        assertEquals(1, requests.size());

        // Window over, the forming bar has moved: one call, from that bar, and it is replaced.
        store.get("BTCUSDT/5m").put(forming, 7.0);
        clock.advanceSeconds(1);
        Series updated = repo.read("BTC-USD", "5m", from);
        assertEquals(2, requests.size());
        assertEquals("2026-12-12T18:00:00Z", lastRequest().get("from"));
        assertEquals(13, updated.bars().size());
        assertEquals(7.0, updated.bars().get(12).close());
        assertNotEquals(cold.version(), updated.version());
        assertTrue(updated.version() > cold.version());

        // Window over, nothing changed upstream: a call is made but the version stays.
        clock.advanceSeconds(30);
        assertEquals(updated.version(), repo.read("BTC-USD", "5m", from).version());
        assertEquals(3, requests.size());

        // A new bar opens.
        store.get("BTCUSDT/5m").put(forming + 300, 8.0);
        clock.advanceSeconds(200);
        Series next = repo.read("BTC-USD", "5m", from);
        assertEquals(4, requests.size());
        assertEquals("2026-12-12T18:00:00Z", lastRequest().get("from"));
        assertEquals(14, next.bars().size());
        assertTrue(next.version() > updated.version());
        for (int i = 1; i < next.bars().size(); i++) assertTrue(next.bars().get(i).t() > next.bars().get(i - 1).t());
    }

    @Test void refreshWindowDependsOnTheInterval() {
        var clock = new TestClock("2026-12-12T18:02:10Z");
        publish("BTCUSDT/1m", 60, "2026-12-12T17:00:00Z", "2026-12-12T18:02:00Z");
        publish("BTCUSDT/1h", 3600, "2026-12-10T00:00:00Z", "2026-12-12T18:00:00Z");
        publish("BTCUSDT/1d", 86_400, "2026-11-01T00:00:00Z", "2026-12-12T00:00:00Z");
        var repo = repository(clock);
        long from = epoch("2026-12-12T12:00:00Z");

        repo.findBars("BTC-USD", "1m", from);
        repo.findBars("BTC-USD", "1h", from);
        assertEquals(42, repo.findBars("BTC-USD", "1d", null).size()); // null = the whole lookback
        assertEquals(3, requests.size());
        assertTrue(lastRequest().get("from").endsWith("T00:00:00Z")); // daily cutoffs are UTC days
        assertTrue(lastRequest().get("from").startsWith("2016-12-")); // inside the free plan's ten years

        clock.advanceSeconds(19);
        repo.findBars("BTC-USD", "1m", from);
        repo.findBars("BTC-USD", "1m", from);
        assertEquals(3, requests.size());
        clock.advanceSeconds(1); // 20 s
        repo.findBars("BTC-USD", "1m", from);
        repo.findBars("BTC-USD", "1m", from);
        assertEquals(4, requests.size());
        assertEquals("1m", lastRequest().get("timeframe"));
        assertEquals("2026-12-12T18:02:00Z", lastRequest().get("from"));

        clock.advanceSeconds(99); // 119 s
        repo.findBars("BTC-USD", "1h", from);
        repo.findBars("BTC-USD", "1d", null);
        assertEquals(4, requests.size());
        clock.advanceSeconds(1); // 2 min
        repo.findBars("BTC-USD", "1h", from);
        assertEquals(5, requests.size());
        assertEquals("2026-12-12T18:00:00Z", lastRequest().get("from"));

        clock.advanceSeconds(479); // 9 min 59 s
        repo.findBars("BTC-USD", "1d", null);
        assertEquals(5, requests.size());
        clock.advanceSeconds(1);
        repo.findBars("BTC-USD", "1d", null);
        assertEquals(6, requests.size());
        // Daily top-ups start a day before the last bar (see dailyTopUpDoesNotDependOnHowLseTimesADay).
        assertEquals("2026-12-11T00:00:00Z", lastRequest().get("from"));
    }

    @Test void earlierCutoffFetchesOnlyTheMissingHead() {
        var clock = new TestClock("2026-12-12T18:02:10Z");
        publish("BTCUSDT/5m", 300, "2026-12-12T10:00:00Z", "2026-12-12T18:00:00Z");
        var repo = repository(clock);

        Series first = repo.read("BTC-USD", "5m", epoch("2026-12-12T17:00:00Z"));
        assertEquals(13, first.bars().size());

        Series wider = repo.read("BTC-USD", "5m", epoch("2026-12-12T15:00:00Z"));
        assertEquals(2, requests.size());
        assertEquals("2026-12-12T15:00:00Z", lastRequest().get("from"));
        assertEquals("2026-12-12T17:00:00Z", lastRequest().get("to")); // exclusive: up to the first held bar
        assertEquals(37, wider.bars().size());
        assertEquals(epoch("2026-12-12T15:00:00Z"), wider.bars().get(0).t());
        for (int i = 1; i < wider.bars().size(); i++) {
            assertEquals(300, wider.bars().get(i).t() - wider.bars().get(i - 1).t());
        }
        assertNotEquals(first.version(), wider.version());

        // Now held: narrower and equal cutoffs cost nothing.
        assertEquals(13, repo.findBars("BTC-USD", "5m", epoch("2026-12-12T17:00:00Z")).size());
        assertEquals(37, repo.findBars("BTC-USD", "5m", epoch("2026-12-12T15:00:00Z")).size());
        assertEquals(2, requests.size());

        // A head LSE has nothing for is remembered as covered, not asked for again.
        assertEquals(97, repo.findBars("BTC-USD", "5m", epoch("2026-12-12T02:00:00Z")).size());
        assertEquals(3, requests.size());
        assertEquals(97, repo.findBars("BTC-USD", "5m", epoch("2026-12-12T02:00:00Z")).size());
        Series before = repo.read("BTC-USD", "5m", epoch("2026-12-11T00:00:00Z"));
        assertEquals(4, requests.size());
        repo.read("BTC-USD", "5m", epoch("2026-12-11T00:00:00Z"));
        assertEquals(4, requests.size());
        assertEquals(97, before.bars().size());
    }

    @Test void concurrentCallersShareOneRefreshAndDownloadsNeverOverlap() throws Exception {
        var clock = new TestClock("2026-12-12T18:02:10Z");
        publish("BTCUSDT/5m", 300, "2026-12-12T17:00:00Z", "2026-12-12T18:00:00Z");
        publish("ETHUSDT/1m", 60, "2026-12-12T17:00:00Z", "2026-12-12T18:02:00Z");
        publish("SOLUSDT/1h", 3600, "2026-12-12T00:00:00Z", "2026-12-12T18:00:00Z");
        var repo = repository(clock);
        delayMillis = 150;
        long from = epoch("2026-12-12T12:00:00Z");
        String[][] series = {{"BTC-USD", "5m"}, {"ETH-USD", "1m"}, {"SOL-USD", "1h"}};
        var pool = Executors.newFixedThreadPool(12);
        try {
            for (int round = 0; round < 2; round++) { // cold loads, then top-ups
                var go = new CountDownLatch(1);
                List<Future<Integer>> results = new ArrayList<>();
                for (int i = 0; i < 12; i++) {
                    String[] s = series[i % 3];
                    results.add(pool.submit(() -> {
                        go.await();
                        return repo.findBars(s[0], s[1], from).size();
                    }));
                }
                go.countDown();
                for (int i = 0; i < 12; i++) {
                    assertEquals(new int[]{13, 63, 7}[i % 3], results.get(i).get(20, TimeUnit.SECONDS));
                }
                assertEquals(3 * (round + 1), requests.size()); // one export per series, not per caller
                assertEquals(1, maxActive.get());
                clock.advanceSeconds(121);
            }
        } finally {
            pool.shutdownNow();
        }
    }

    @Test void pollsDoNotWaitForASlowTopUp() throws Exception {
        var clock = new TestClock("2026-12-12T18:02:10Z");
        publish("BTCUSDT/5m", 300, "2026-12-12T17:00:00Z", "2026-12-12T18:00:00Z");
        var repo = repository(clock, Duration.ofSeconds(5), Duration.ofMillis(50), 4 * 1024 * 1024);
        long from = epoch("2026-12-12T12:00:00Z");
        Series held = repo.read("BTC-USD", "5m", from);

        store.get("BTCUSDT/5m").put(epoch("2026-12-12T18:05:00Z"), 9.0);
        stall = new CountDownLatch(1);
        clock.advanceSeconds(31);
        long started = System.nanoTime();
        for (int i = 0; i < 5; i++) {
            Series served = repo.read("BTC-USD", "5m", from);
            assertEquals(13, served.bars().size());
            assertEquals(held.version(), served.version());
        }
        assertTrue(Duration.ofNanos(System.nanoTime() - started).toMillis() < 3_000);
        assertEquals(2, requests.size()); // the five polls shared the one stalled top-up
    }

    @Test void rateLimitBacksOffForRetryAfterAndKeepsServingHeldBars() {
        var clock = new TestClock("2026-12-12T18:02:10Z");
        publish("BTCUSDT/5m", 300, "2026-12-12T17:00:00Z", "2026-12-12T18:00:00Z");
        publish("ETHUSDT/5m", 300, "2026-12-12T17:00:00Z", "2026-12-12T18:00:00Z");
        var repo = repository(clock);
        long from = epoch("2026-12-12T12:00:00Z");
        Series held = repo.read("BTC-USD", "5m", from);

        responder = p -> new Reply(429, Map.of("Retry-After", "120"),
                "{\"code\":\"calls-exhausted\",\"message\":\"Too many calls.\",\"retry_after\":120}".getBytes(StandardCharsets.UTF_8));
        clock.advanceSeconds(31);
        Series during = repo.read("BTC-USD", "5m", from);
        assertEquals(13, during.bars().size());
        assertEquals(held.version(), during.version());
        assertEquals(2, requests.size());

        // LSE would answer again, but nothing is asked until Retry-After has passed.
        responder = this::fromStore;
        store.get("BTCUSDT/5m").put(epoch("2026-12-12T18:05:00Z"), 9.0);
        for (int i = 0; i < 3; i++) {
            clock.advanceSeconds(39);
            assertEquals(13, repo.findBars("BTC-USD", "5m", from).size());
            // Nothing is held for this one, so it cannot be served; it still makes no call.
            var cold = assertThrows(MarketDataException.class, () -> repo.findBars("ETH-USD", "5m", from));
            assertEquals(503, cold.getStatusCode());
            assertSecretFree(cold);
        }
        assertEquals(2, requests.size());

        clock.advanceSeconds(4); // 121 s after the 429
        assertEquals(14, repo.findBars("BTC-USD", "5m", from).size());
        assertEquals(13, repo.findBars("ETH-USD", "5m", from).size());
        assertEquals(4, requests.size());
        assertTrue(logs.list.stream().anyMatch(e -> e.getFormattedMessage().contains("calls-exhausted")));
        assertNoSecretLogged();
    }

    @Test void noStoredDataIsEmptyNotAFailure() {
        var clock = new TestClock("2026-12-12T18:02:10Z");
        var repo = repository(clock);
        long from = epoch("2026-12-12T12:00:00Z");

        Series none = repo.read("DOGE-USD", "5m", from);
        assertEquals(List.of(), none.bars());
        assertNotNull(none.version());
        assertEquals("DOGEUSDT", lastRequest().get("symbol"));
        // Remembered like any other answer: not asked again on every poll.
        assertEquals(none.version(), repo.read("DOGE-USD", "5m", from).version());
        assertEquals(1, requests.size());

        // The pair appears later: picked up by the normal top-up, from the original cutoff.
        publish("DOGEUSDT/5m", 300, "2026-12-12T18:00:00Z", "2026-12-12T18:00:00Z");
        clock.advanceSeconds(30);
        Series listed = repo.read("DOGE-USD", "5m", from);
        assertEquals(1, listed.bars().size());
        assertEquals("2026-12-12T12:00:00Z", lastRequest().get("from"));
        assertNotEquals(none.version(), listed.version());
        assertTrue(logs.list.stream().noneMatch(e -> e.getLevel().isGreaterOrEqual(Level.WARN)));
    }

    @Test void rejectedKeyFailsWithAFixedMessageAndOneKeyFreeWarning() {
        var clock = new TestClock("2026-12-12T18:02:10Z");
        var repo = repository(clock);
        responder = p -> Reply.of(401, "{\"code\":\"key-unknown\",\"message\":\"Key " + KEY + " is not known.\"}");
        long from = epoch("2026-12-12T12:00:00Z");

        var failure = assertThrows(MarketDataException.class, () -> repo.findBars("BTC-USD", "5m", from));
        assertEquals("Crypto bar source unavailable", failure.getMessage());
        assertEquals(503, failure.getStatusCode());
        assertSecretFree(failure);
        assertEquals(1, requests.size());

        // Polls keep coming, from several series, for nine minutes: one call a minute at most, one warning.
        for (int i = 0; i < 54; i++) {
            clock.advanceSeconds(10);
            String symbol = i % 2 == 0 ? "BTC-USD" : "ETH-USD";
            assertSecretFree(assertThrows(MarketDataException.class, () -> repo.read(symbol, "1m", from)));
        }
        assertTrue(requests.size() <= 10, "calls: " + requests.size());
        var warnings = logs.list.stream().filter(e -> e.getLevel() == Level.WARN)
                .filter(e -> e.getFormattedMessage().contains("LSE_API_KEY")).toList();
        assertEquals(1, warnings.size());
        assertTrue(warnings.get(0).getFormattedMessage().contains("401"));
        assertTrue(warnings.get(0).getFormattedMessage().contains("key-unknown"));

        // 403 market-not-in-plan is the same kind of problem; an unknown code is not echoed.
        responder = p -> Reply.of(403, "{\"code\":\"Market " + KEY + "\",\"message\":\"no\"}");
        clock.advanceSeconds(120);
        assertSecretFree(assertThrows(MarketDataException.class, () -> repo.findBars("SOL-USD", "1h", from)));

        // The key is fixed: everything recovers once the pause is over.
        responder = this::fromStore;
        publish("BTCUSDT/5m", 300, "2026-12-12T17:00:00Z", "2026-12-12T18:00:00Z");
        clock.advanceSeconds(61);
        assertEquals(13, repo.findBars("BTC-USD", "5m", from).size());
        assertNoSecretLogged();
    }

    @Test void transportFailuresCarryNoKey() {
        var clock = new TestClock("2026-12-12T18:02:10Z");
        var repo = repository(clock);
        long from = epoch("2026-12-12T12:00:00Z");

        responder = p -> Reply.of(500, "boom " + KEY);
        assertSecretFree(assertThrows(MarketDataException.class, () -> repo.findBars("BTC-USD", "5m", from)));
        responder = p -> Reply.of(200, "{\"not\":\"csv\"}");
        assertSecretFree(assertThrows(MarketDataException.class, () -> repo.findBars("ETH-USD", "5m", from)));
        responder = p -> new Reply(302, Map.of("Location", "http://example.com/steal"), new byte[0]);
        assertSecretFree(assertThrows(MarketDataException.class, () -> repo.findBars("SOL-USD", "5m", from)));
        assertEquals(3, requests.size()); // the redirect was not followed

        // A series that just failed is left alone for a few seconds.
        assertThrows(MarketDataException.class, () -> repo.findBars("BTC-USD", "5m", from));
        assertEquals(3, requests.size());

        // Nothing listening at all.
        server.stop(0);
        clock.advanceSeconds(11);
        assertSecretFree(assertThrows(MarketDataException.class, () -> repo.findBars("BTC-USD", "5m", from)));

        assertFalse(logs.list.isEmpty());
        assertNoSecretLogged();
    }

    @Test void stalledBodyTimesOutInsteadOfHoldingTheDownloadSlot() {
        var clock = new TestClock("2026-12-12T18:02:10Z");
        publish("BTCUSDT/5m", 300, "2026-12-12T17:00:00Z", "2026-12-12T18:00:00Z");
        var repo = repository(clock, Duration.ofMillis(400), Duration.ofSeconds(10), 4 * 1024 * 1024);
        long from = epoch("2026-12-12T12:00:00Z");

        // LSE answers 200 and half the file, then nothing more.
        stall = new CountDownLatch(1);
        var failure = assertTimeoutPreemptively(LIMIT,
                () -> assertThrows(MarketDataException.class, () -> repo.findBars("BTC-USD", "5m", from)));
        assertSecretFree(failure);
        assertEquals(503, failure.getStatusCode());

        // Nothing was kept from the failure and the download thread is free again.
        stall.countDown();
        stall = null;
        clock.advanceSeconds(11);
        assertEquals(13, assertTimeoutPreemptively(LIMIT, () -> repo.findBars("BTC-USD", "5m", from)).size());
        assertNoSecretLogged();
    }

    @Test void oversizedBodyIsRefused() {
        var clock = new TestClock("2026-12-12T18:02:10Z");
        var repo = repository(clock, Duration.ofSeconds(10), Duration.ofSeconds(10), 64 * 1024);
        responder = p -> new Reply(200, Map.of(), new byte[64 * 1024 + 1]);

        assertThrows(MarketDataException.class, () -> repo.findBars("BTC-USD", "5m", epoch("2026-12-12T12:00:00Z")));

        publish("BTCUSDT/5m", 300, "2026-12-12T17:00:00Z", "2026-12-12T18:00:00Z");
        responder = this::fromStore;
        clock.advanceSeconds(11);
        assertEquals(13, repo.findBars("BTC-USD", "5m", epoch("2026-12-12T12:00:00Z")).size());
    }

    @Test void callBudgetIsEnforcedPerRollingMinute() {
        var clock = new TestClock("2026-12-12T18:02:10Z");
        publish("BTCUSDT/5m", 300, "2026-12-12T17:00:00Z", "2026-12-12T18:00:00Z");
        // The widest list allowed: twelve pairs, four series each.
        var repo = new CryptoLseRepository(KEY, baseUrl(),
                "BTC-USD,ETH-USD,C0-USD,C1-USD,C2-USD,C3-USD,C4-USD,C5-USD,C6-USD,C7-USD,C8-USD,C9-USD",
                clock, Duration.ofSeconds(10), Duration.ofSeconds(10), 4 * 1024 * 1024);
        repositories.add(repo);
        long from = epoch("2026-12-12T12:00:00Z");

        assertEquals(13, repo.findBars("BTC-USD", "5m", from).size());
        // Cold series LSE has nothing for: a call each.
        for (int i = 0; i < 10; i++) {
            for (String interval : List.of("1m", "5m", "1h", "1d")) repo.findBars("C" + i + "-USD", interval, null);
        }
        for (String interval : List.of("1m", "1h", "1d")) repo.findBars("BTC-USD", interval, null);
        repo.findBars("ETH-USD", "1m", null);
        assertEquals(45, requests.size());

        // Budget spent. A cold series cannot be served; a held one is, without a call.
        clock.advanceSeconds(31);
        assertThrows(MarketDataException.class, () -> repo.findBars("ETH-USD", "5m", from));
        assertEquals(13, repo.findBars("BTC-USD", "5m", from).size());
        clock.advanceSeconds(28);
        assertEquals(13, repo.findBars("BTC-USD", "5m", from).size());
        assertEquals(45, requests.size());

        // A minute after the burst the window has room again.
        clock.advanceSeconds(1);
        assertEquals(13, repo.findBars("BTC-USD", "5m", from).size());
        assertEquals(List.of(), repo.findBars("ETH-USD", "5m", from));
        assertEquals(47, requests.size());
    }

    @Test void idleSeriesIsDroppedAndLoadedAgainOnItsNextRead() {
        var clock = new TestClock("2026-12-12T18:02:10Z");
        publish("BTCUSDT/5m", 300, "2026-12-12T17:00:00Z", "2026-12-12T18:00:00Z");
        publish("ETHUSDT/5m", 300, "2026-12-12T17:00:00Z", "2026-12-12T18:00:00Z");
        var repo = repository(clock);
        long from = epoch("2026-12-12T12:00:00Z");
        repo.findBars("BTC-USD", "5m", from);

        clock.advanceSeconds(31 * 60);
        repo.findBars("ETH-USD", "5m", from);
        assertEquals(13, repo.findBars("BTC-USD", "5m", from).size());
        assertEquals(3, requests.size());
        assertEquals("2026-12-12T12:00:00Z", lastRequest().get("from")); // a cold load, not a top-up
    }

    @Test void historyLimitIsRetriedOnceFromTheEarliestAllowed() {
        var clock = new TestClock("2026-12-12T18:02:10Z");
        publish("BTCUSDT/1d", 86_400, "2026-11-01T00:00:00Z", "2026-12-12T00:00:00Z");
        var repo = repository(clock);
        responder = p -> p.get("from").startsWith("2016-12-2")
                ? fromStore(p)
                : Reply.of(403, "{\"code\":\"history-limit\",\"message\":\"Ten years.\",\"earliest\":\"2016-12-19\"}");

        assertEquals(42, repo.findBars("BTC-USD", "1d", null).size());
        assertEquals(2, requests.size());
        assertEquals("2016-12-20T00:00:00Z", lastRequest().get("from"));
        assertEquals(42, repo.findBars("BTC-USD", "1d", null).size());
        assertEquals(2, requests.size());
    }

    @Test void pairsOutsideTheConfiguredListCostNoCall() {
        var clock = new TestClock("2026-12-12T18:02:10Z");
        publish("BTCUSDT/5m", 300, "2026-12-12T17:00:00Z", "2026-12-12T18:00:00Z");
        var repo = new CryptoLseRepository(KEY, baseUrl(), clock); // the default list
        repositories.add(repo);
        long from = epoch("2026-12-12T12:00:00Z");

        for (int i = 0; i < 200; i++) {
            Series junk = repo.read("AAA" + i + "-USD", "5m", from);
            assertEquals(List.of(), junk.bars());
            assertNull(junk.version());
        }
        assertEquals(List.of(), repo.findBars("DOGE-USD", "1d", null)); // well-formed, real, not listed
        assertEquals(0, requests.size());
        assertEquals(13, repo.findBars("btc-usd", "5m", from).size());
        assertEquals(1, requests.size());

        assertEquals(java.util.Set.of("BTC-USD", "ETH-USD", "SOL-USD"), CryptoLseRepository.parseSymbols(null));
        assertEquals(java.util.Set.of("BTC-USD", "ETH-USD", "SOL-USD"), CryptoLseRepository.parseSymbols(" , nonsense,"));
        assertEquals(java.util.Set.of("XRP-USD", "BTC-USD"), CryptoLseRepository.parseSymbols(" xrp-usd, BTC-USD ,../etc-USD"));
        StringBuilder many = new StringBuilder();
        for (int i = 0; i < 100; i++) many.append("C").append(i).append("-USD,");
        assertEquals(CryptoLseRepository.MAX_SYMBOLS, CryptoLseRepository.parseSymbols(many.toString()).size());
    }

    @Test void busyExportQueueAndSpentAllowanceBackOffForEverySeries() {
        var clock = new TestClock("2026-12-12T18:02:10Z");
        publish("BTCUSDT/5m", 300, "2026-12-12T17:00:00Z", "2026-12-12T18:00:00Z");
        publish("ETHUSDT/5m", 300, "2026-12-12T17:00:00Z", "2026-12-12T18:00:00Z");
        var repo = repository(clock);
        long from = epoch("2026-12-12T12:00:00Z");
        repo.findBars("BTC-USD", "5m", from);

        // 503 exports-busy names Retry-After: nobody calls until it has passed, not just this series.
        responder = p -> new Reply(503, Map.of("Retry-After", "30"),
                "{\"code\":\"exports-busy\",\"message\":\"Queue full.\"}".getBytes(StandardCharsets.UTF_8));
        assertThrows(MarketDataException.class, () -> repo.findBars("ETH-USD", "5m", from));
        assertEquals(2, requests.size());
        responder = this::fromStore;
        clock.advanceSeconds(29);
        assertThrows(MarketDataException.class, () -> repo.findBars("ETH-USD", "5m", from));
        assertThrows(MarketDataException.class, () -> repo.findBars("SOL-USD", "5m", from));
        assertEquals(13, repo.findBars("BTC-USD", "5m", from).size()); // due, but held and served
        assertEquals(2, requests.size());
        clock.advanceSeconds(1);
        assertEquals(13, repo.findBars("ETH-USD", "5m", from).size());
        assertEquals(3, requests.size());

        // A 503 without Retry-After stays a matter of the one series (10 s).
        responder = p -> Reply.of(503, "{\"code\":\"unavailable\",\"message\":\"x\"}");
        assertThrows(MarketDataException.class, () -> repo.findBars("SOL-USD", "5m", from));
        responder = this::fromStore;
        assertEquals(List.of(), repo.findBars("DOGE-USD", "5m", from));
        assertEquals(5, requests.size());

        // A spent allowance with no Retry-After: a long pause, not one refused call every 5 s.
        responder = p -> Reply.of(429, "{\"code\":\"allowance-exhausted\",\"message\":\"Weekly allowance used.\"}");
        clock.advanceSeconds(31);
        assertEquals(13, repo.findBars("BTC-USD", "5m", from).size());
        assertEquals(6, requests.size());
        for (int i = 0; i < 89; i++) { // 14 min 50 s of polls
            clock.advanceSeconds(10);
            assertEquals(13, repo.findBars("BTC-USD", "5m", from).size());
            assertEquals(13, repo.findBars("ETH-USD", "5m", from).size());
        }
        assertEquals(6, requests.size());
        clock.advanceSeconds(10);
        repo.findBars("BTC-USD", "5m", from);
        assertEquals(7, requests.size());

        // An unnamed 429 keeps the short default, and a burst of them is one warning a minute.
        responder = p -> Reply.of(429, "{\"code\":\"connections-exhausted\",\"message\":\"One at a time.\"}");
        clock.advanceSeconds(QUOTA_SECONDS);
        logs.list.clear();
        for (int i = 0; i < 9; i++) {
            repo.findBars("BTC-USD", "5m", from);
            clock.advanceSeconds(5);
        }
        assertEquals(12, requests.size()); // every 10 s: the series' own pause after a failed top-up
        assertEquals(1, logs.list.stream().filter(e -> e.getLevel() == Level.WARN).count());
        assertNoSecretLogged();
    }

    static final long QUOTA_SECONDS = 15 * 60;

    @Test void historyLimitThatCannotBeClampedPausesOnlyThatSeries() {
        var clock = new TestClock("2026-12-12T18:02:10Z");
        publish("BTCUSDT/1d", 86_400, "2026-11-01T00:00:00Z", "2026-12-12T00:00:00Z");
        publish("BTCUSDT/5m", 300, "2026-12-12T17:00:00Z", "2026-12-12T18:00:00Z");
        var repo = repository(clock);
        long from = epoch("2026-12-12T12:00:00Z");
        responder = p -> "1d".equals(p.get("timeframe"))
                ? Reply.of(403, "{\"code\":\"history-limit\",\"message\":\"Too far back.\",\"earliest\":\"about ten years\"}")
                : fromStore(p);

        assertSecretFree(assertThrows(MarketDataException.class, () -> repo.findBars("BTC-USD", "1d", null)));
        // Not a key problem: other series are read straight away, and nobody is told to check the key.
        assertEquals(13, repo.findBars("BTC-USD", "5m", from).size());
        assertEquals(2, requests.size());
        assertTrue(logs.list.stream().noneMatch(e -> e.getFormattedMessage().contains("LSE_API_KEY")));
        assertEquals(1, logs.list.stream().filter(e -> e.getLevel() == Level.WARN)
                .filter(e -> e.getFormattedMessage().contains("history limit")).count());

        // The daily series is left alone for ten minutes, not re-asked on every poll.
        for (int i = 0; i < 59; i++) {
            clock.advanceSeconds(10);
            assertThrows(MarketDataException.class, () -> repo.findBars("BTC-USD", "1d", null));
        }
        assertEquals(0, requests.stream().skip(2).filter(p -> "1d".equals(p.get("timeframe"))).count());
        responder = this::fromStore;
        clock.advanceSeconds(10);
        assertEquals(42, repo.findBars("BTC-USD", "1d", null).size());
    }

    @Test void historyLimitIsRememberedForTheSeries() {
        var clock = new TestClock("2026-12-12T18:02:10Z");
        publish("BTCUSDT/1h", 3600, "2026-12-01T00:00:00Z", "2026-12-12T18:00:00Z");
        var repo = repository(clock);
        // A plan that reaches back to 1 December only.
        long limit = epoch("2026-12-01T00:00:00Z");
        responder = p -> Instant.parse(p.get("from")).getEpochSecond() < limit
                ? Reply.of(403, "{\"code\":\"history-limit\",\"message\":\"x\",\"earliest\":\"2026-12-01 00:00:00\"}")
                : fromStore(p);

        int held = repo.findBars("BTC-USD", "1h", epoch("2026-12-05T00:00:00Z")).size();
        assertEquals(1, requests.size());
        // The head reaches below the limit: one refusal, one clamped export, and the answer is kept.
        int all = repo.findBars("BTC-USD", "1h", epoch("2026-11-01T00:00:00Z")).size();
        assertEquals(3, requests.size());
        assertEquals("2026-12-01T00:00:01Z", lastRequest().get("from"));
        assertTrue(all > held);
        // Further back still: the limit is known, so nothing below it is asked for again.
        assertEquals(all, repo.findBars("BTC-USD", "1h", epoch("2026-10-01T00:00:00Z")).size());
        assertTrue(requests.stream().skip(3).allMatch(p -> Instant.parse(p.get("from")).getEpochSecond() >= limit));
        assertTrue(logs.list.stream().noneMatch(e -> e.getLevel().isGreaterOrEqual(Level.WARN)));
    }

    @Test void dailyTopUpDoesNotDependOnHowLseTimesADay() {
        // A feed whose daily candle opens at 22:00 UTC the evening before its date and whose
        // export filters on that time: asking from 00:00 of the last held date would miss the
        // forming day and freeze it.
        var clock = new TestClock("2026-12-12T18:02:10Z");
        var closes = new TreeMap<String, Double>(Map.of("2026-12-10", 1.0, "2026-12-11", 1.0, "2026-12-12", 1.0));
        responder = p -> {
            long from = Instant.parse(p.get("from")).getEpochSecond(), to = Instant.parse(p.get("to")).getEpochSecond();
            StringBuilder csv = new StringBuilder("time,open,high,low,close,volume,trades,date\n");
            int rows = 0;
            for (var e : closes.entrySet()) {
                long time = epoch(e.getKey() + "T00:00:00Z") - 7200;
                if (time < from || time >= to) continue;
                csv.append(CSV_TIME.format(Instant.ofEpochSecond(time))).append(",1,3,0.5,").append(e.getValue())
                        .append(",10.5,7,").append(e.getKey()).append('\n');
                rows++;
            }
            return rows == 0 ? Reply.of(404, "{\"code\":\"data-unavailable\",\"message\":\"none\"}") : Reply.of(200, csv.toString());
        };
        var repo = repository(clock);
        long from = epoch("2026-12-01T00:00:00Z");

        Series before = repo.read("BTC-USD", "1d", from);
        assertEquals(3, before.bars().size());
        assertEquals(epoch("2026-12-12T00:00:00Z"), before.bars().get(2).t());

        closes.put("2026-12-12", 7.0);
        clock.advanceSeconds(600);
        Series after = repo.read("BTC-USD", "1d", from);
        assertEquals(3, after.bars().size());
        assertEquals(7.0, after.bars().get(2).close());
        assertNotEquals(before.version(), after.version());

        // Nothing moved: the day-earlier overlap alone is not a change.
        clock.advanceSeconds(600);
        assertEquals(after.version(), repo.read("BTC-USD", "1d", from).version());
        assertEquals(3, requests.size());
    }

    void assertSecretFree(Throwable error) {
        for (Throwable t = error; t != null; t = t.getCause()) {
            String text = String.valueOf(t.getMessage()) + t;
            assertFalse(text.contains("TOPSECRET"), text);
            assertFalse(text.contains(KEY), text);
        }
    }

    void assertNoSecretLogged() {
        for (ILoggingEvent event : logs.list) {
            String text = event.getFormattedMessage()
                    + (event.getThrowableProxy() == null ? "" : event.getThrowableProxy().getMessage());
            assertFalse(text.contains("TOPSECRET") || text.contains(KEY), text);
        }
    }

    // --------------------------------------------------------------- service

    SupabaseHistoricalDataRepository postgres = mock(SupabaseHistoricalDataRepository.class);
    CryptoLseRepository crypto = mock(CryptoLseRepository.class);

    HistoricalDataService service() {
        var service = new HistoricalDataService(postgres, crypto);
        ReflectionTestUtils.setField(service, "self", service); // no Spring proxy in a unit test
        return service;
    }

    static List<Bar> series(long start, long step, int n) {
        List<Bar> bars = new ArrayList<>();
        for (int i = 0; i < n; i++) bars.add(new Bar(start + i * step, 100 + i, 110 + i, 90 - i, 105 + i, 0.1));
        return bars;
    }

    static List<String> times(HistoricalDataResponse response) {
        return response.getData().stream().map(OhlcData::getTime).toList();
    }

    @Test void cryptoAggregationIsUtcAlignedWhateverTheJvmZone() {
        // A Monday in winter: New York is UTC-5, so local-clock 4h buckets would start at 01:00 UTC.
        long t0 = epoch("2026-01-05T00:00:00Z");
        TimeZone before = TimeZone.getDefault();
        TimeZone.setDefault(TimeZone.getTimeZone("America/New_York"));
        try {
            var service = service();

            when(crypto.findBars(eq("BTC-USD"), eq("5m"), any())).thenReturn(series(t0, 300, 7));
            var m15 = service.getHistoricalData("btc-usd", "5d", "15m");
            assertEquals("BTC-USD", m15.getSymbol());
            assertEquals(List.of(String.valueOf(t0), String.valueOf(t0 + 900), String.valueOf(t0 + 1800)), times(m15));
            OhlcData first = m15.getData().get(0);
            assertEquals(100, first.getOpen());
            assertEquals(112, first.getHigh());
            assertEquals(88, first.getLow());
            assertEquals(107, first.getClose());
            assertEquals(0.3, first.getVolume()); // coins: fractional, and 0.1 x 3 without float noise

            var m5 = service.getHistoricalData("BTC-USD", "5d", "5m");
            assertEquals(String.valueOf(t0), times(m5).get(0));
            assertEquals(7, m5.getData().size());
            assertEquals(0.1, m5.getData().get(0).getVolume());

            when(crypto.findBars(eq("BTC-USD"), eq("1h"), any())).thenReturn(series(t0, 3600, 9));
            var h4 = service.getHistoricalData("BTC-USD", "1mo", "4h");
            assertEquals(List.of(String.valueOf(t0), String.valueOf(t0 + 14_400), String.valueOf(t0 + 28_800)), times(h4));
            assertEquals(108, h4.getData().get(0).getClose()); // closes with the 03:00 bar

            // Daily bars are stamped with the UTC date (still 2026-01-04 in New York), weeks start Monday UTC.
            when(crypto.findBars(eq("BTC-USD"), eq("1d"), any())).thenReturn(series(t0, 86_400, 8));
            var d1 = service.getHistoricalData("BTC-USD", "1mo", "1d");
            assertEquals("2026-01-05", times(d1).get(0));
            assertEquals("2026-01-12", times(d1).get(7));
            var wk = service.getHistoricalData("BTC-USD", "1y", "1wk");
            assertEquals(List.of("2026-01-05", "2026-01-12"), times(wk));
            assertEquals(0.7, wk.getData().get(0).getVolume());

            // Period is counted back from the newest bar, in UTC: 1d keeps the last 24 hours.
            when(crypto.findBars(eq("BTC-USD"), eq("1h"), any())).thenReturn(series(t0, 3600, 49));
            var day = service.getHistoricalData("BTC-USD", "1d", "1h");
            assertEquals(25, day.getData().size());
            assertEquals(String.valueOf(t0 + 24 * 3600), times(day).get(0));

            verifyNoInteractions(postgres);
        } finally {
            TimeZone.setDefault(before);
        }
    }

    /**
     * Measured on BTCUSDT, 2026-12-14 07:32-07:36 UTC, minutes both sources held: the export's
     * candle volume is the minute's summed tick sizes x 1e8, exactly.
     */
    static final long[] MEASURED_RAW = {281_781_000L, 158_166_000L, 1_239_983_000L, 1_217_237_000L};
    static final double[] MEASURED_COINS = {2.81781, 1.58166, 12.39983, 12.17237};

    @Test void restCandleVolumeIsConvertedToCoinsExactly() throws Exception {
        StringBuilder csv = new StringBuilder("time,open,high,low,close,volume,trades\n");
        for (int i = 0; i < MEASURED_RAW.length; i++) {
            csv.append("2026-12-14 07:3").append(2 + i).append(":00,47318.25,47352.84,47302.98,47352.84,")
                    .append(MEASURED_RAW[i]).append(",7\n");
        }
        csv.append("2026-12-14 07:36:00,1,2,0.5,1.5,456606000,7\n");
        csv.append("2026-12-14 07:37:00,1,2,0.5,1.5,456606000.0,7\n");  // a decimal point changes nothing
        csv.append("2026-12-14 07:38:00,1,2,0.5,1.5,4.56606E8,7\n");
        csv.append("2026-12-14 07:39:00,1,2,0.5,1.5,1,7\n");            // one hundred-millionth
        csv.append("2026-12-14 07:40:00,1,2,0.5,1.5,0,7\n");
        csv.append("2026-12-14 07:41:00,1,2,0.5,1.5,2100000000000000,7\n"); // 21 million coins
        List<Bar> bars = CryptoLseRepository.parseCsv(csv.toString().getBytes(StandardCharsets.UTF_8), "1m");
        for (int i = 0; i < MEASURED_RAW.length; i++) {
            assertEquals(MEASURED_COINS[i], bars.get(i).volume());      // the same double, no tolerance
            assertEquals(String.valueOf(MEASURED_COINS[i]), String.valueOf(bars.get(i).volume()));
        }
        assertEquals("4.56606", String.valueOf(bars.get(4).volume())); // not 4.566059999999999
        assertEquals(4.56606, bars.get(5).volume());
        assertEquals(4.56606, bars.get(6).volume());
        assertEquals(1e-8, bars.get(7).volume());
        assertEquals(0.0, bars.get(8).volume());
        assertEquals(21_000_000.0, bars.get(9).volume());

        // Every count of 1e-8 coins comes out as the double its 8-decimal spelling parses to.
        var random = new java.util.Random(7);
        for (int i = 0; i < 200_000; i++) {
            long raw = random.nextLong(5_000_000_000_000L);
            double coins = CryptoLseRepository.coinsFromRest(raw);
            assertEquals(new java.math.BigDecimal(raw).movePointLeft(8).doubleValue(), coins);
            assertEquals(coins, CryptoLseRepository.roundCoins(coins));
            assertEquals(raw, Math.round(coins * 1e8));
        }
        assertEquals(0.0, CryptoLseRepository.coinsFromRest(Double.NaN));
        assertEquals(0.0, CryptoLseRepository.coinsFromRest(-5));
        assertEquals(0.0, CryptoLseRepository.coinsFromRest(Double.POSITIVE_INFINITY));

        // Sums of converted minutes stay exact at 8 decimals: the measured four minutes add up to
        // what the export would publish for the bucket (2,897,167,000 raw).
        double sum = 0;
        for (int i = 0; i < MEASURED_RAW.length; i++) sum += bars.get(i).volume();
        assertEquals(28.97167, CryptoLseRepository.roundCoins(sum));
        assertEquals(CryptoLseRepository.coinsFromRest(2_897_167_000L), CryptoLseRepository.roundCoins(sum));
    }

    @Test void volumeStaysAPlainJsonNumber() {
        JsonMapper json = JsonMapper.builder().build();
        // Postgres symbols: whole numbers, written as integers exactly as before.
        var whole = json.readTree(json.writeValueAsString(new OhlcData("2026-12-11", 1.0, 2.0, 0.5, 1.5, 9L)));
        assertEquals(java.util.Set.of("time", "open", "high", "low", "close", "volume"),
                java.util.Set.copyOf(whole.propertyNames()));
        assertTrue(whole.get("volume").isIntegralNumber());
        assertEquals("9", whole.get("volume").toString());
        assertTrue(json.writeValueAsString(new OhlcData("1", 1.0, 2.0, 0.5, 1.5, 123456789012L)).contains("\"volume\":123456789012"));
        assertTrue(json.writeValueAsString(new OhlcData("1", 1.0, 2.0, 0.5, 1.5, null)).contains("\"volume\":null"));
        // Crypto: coins.
        assertTrue(json.writeValueAsString(new OhlcData("1", 1.0, 2.0, 0.5, 1.5, 0.25)).contains("\"volume\":0.25"));
    }

    @Test void cryptoFullFetchClampsTheLookbackInUtc() {
        when(crypto.findBars(any(), any(), any())).thenReturn(List.of());
        var service = service();
        var captor = org.mockito.ArgumentCaptor.forClass(Long.class);
        long now = Instant.now().getEpochSecond();

        service.getHistoricalData("ETH-USD", "max", "1m");
        verify(crypto).findBars(eq("ETH-USD"), eq("1m"), captor.capture());
        assertEquals(now - 30 * 86_400L, captor.getValue(), 120); // 1m never reaches past 30 days

        service.getHistoricalData("ETH-USD", "1d", "5m");
        verify(crypto).findBars(eq("ETH-USD"), eq("5m"), captor.capture());
        assertEquals(now - 8 * 86_400L, captor.getValue(), 120);

        service.getHistoricalData("ETH-USD", "max", "1d");
        verify(crypto).findBars("ETH-USD", "1d", null);
    }

    @Test void sinceShortCircuitsOnTheSeriesVersion() {
        long bucket = Math.floorDiv(Instant.now().getEpochSecond() - 7200, 900) * 900;
        when(crypto.read(eq("BTC-USD"), eq("5m"), any())).thenReturn(new Series(series(bucket, 300, 4), 5_000L));
        var service = service();

        // The client already holds the bars of this version.
        var current = service.getHistoricalDataSince("BTC-USD", "15m", bucket, 5_000L);
        assertTrue(current.getData().isEmpty());
        assertEquals(5_000L, current.getLastFetched());
        assertEquals("since", current.getPeriod());

        // Any other (or absent) lastFetched gets the delta, read from the start of the 15m bucket.
        var delta = service.getHistoricalDataSince("btc-usd", "15m", bucket + 300, 4_999L);
        verify(crypto, atLeastOnce()).read("BTC-USD", "5m", bucket);
        assertEquals(List.of(String.valueOf(bucket), String.valueOf(bucket + 900)), times(delta));
        assertEquals(5_000L, delta.getLastFetched());
        assertEquals("since", delta.getPeriod());
        assertEquals(2, service.getHistoricalDataSince("BTC-USD", "15m", bucket, null).getData().size());
        // A value from before a backend restart can be ahead of the new version: still a delta.
        assertEquals(2, service.getHistoricalDataSince("BTC-USD", "15m", bucket, 9_999L).getData().size());

        // Crypto switched off, or nothing can be said about the pair.
        when(crypto.read(eq("SOL-USD"), eq("1m"), any())).thenReturn(new Series(List.of(), null));
        var none = service.getHistoricalDataSince("SOL-USD", "1m", bucket, null);
        assertTrue(none.getData().isEmpty());
        assertNull(none.getLastFetched());
        verify(crypto, never()).findBars(any(), any(), any());
        verifyNoInteractions(postgres);
    }

    @Test void sinceEndToEndReturnsADeltaOnlyWhenBarsChanged() {
        // The real repository behind the service: what the chart's poll loop actually exercises.
        var clock = new TestClock(Instant.now().truncatedTo(java.time.temporal.ChronoUnit.SECONDS).toString());
        long last = Math.floorDiv(clock.instant().getEpochSecond(), 300) * 300;
        var bars = store.computeIfAbsent("BTCUSDT/5m", k -> new ConcurrentSkipListMap<>());
        for (long t = last - 3600; t <= last; t += 300) bars.put(t, 1.0);
        var service = new HistoricalDataService(postgres, repository(clock));
        ReflectionTestUtils.setField(service, "self", service);

        var full = service.getHistoricalData("BTC-USD", "1d", "5m");
        assertEquals(13, full.getData().size());
        assertEquals(1, requests.size());

        var first = service.getHistoricalDataSince("BTC-USD", "5m", last, null);
        assertEquals(List.of(String.valueOf(last)), times(first));
        assertNotNull(first.getLastFetched());
        assertEquals(0.25, first.getData().get(0).getVolume());

        clock.advanceSeconds(31);
        var unchanged = service.getHistoricalDataSince("BTC-USD", "5m", last, first.getLastFetched());
        assertTrue(unchanged.getData().isEmpty());
        assertEquals(first.getLastFetched(), unchanged.getLastFetched());
        assertEquals(2, requests.size());

        bars.put(last, 4.0);
        clock.advanceSeconds(31);
        var moved = service.getHistoricalDataSince("BTC-USD", "5m", last, unchanged.getLastFetched());
        assertEquals(List.of(String.valueOf(last)), times(moved));
        assertEquals(4.0, moved.getData().get(0).getClose());
        assertNotEquals(first.getLastFetched(), moved.getLastFetched());
        assertEquals(3, requests.size());
        verifyNoInteractions(postgres);
    }

    @Test void cryptoFailureIsAnsweredNotThrown() {
        // An exception leaving these methods would count against the breaker shared with the
        // Postgres symbols when they run under it, and enough of those blank ES/NQ.
        when(crypto.findBars(any(), any(), any())).thenThrow(new MarketDataException("Crypto bar source unavailable", 503));
        when(crypto.read(any(), any(), any())).thenThrow(new MarketDataException("Crypto bar source unavailable", 503));
        var service = service();

        for (String[] call : new String[][]{{"1d", "1m"}, {"5d", "5m"}, {"1y", "1d"}}) {
            var full = service.getHistoricalData("BTC-USD", call[0], call[1]);
            assertTrue(full.isUnavailable());
            assertTrue(full.getData().isEmpty());
            assertEquals("BTC-USD", full.getSymbol());
        }
        var since = service.getHistoricalDataSince("BTC-USD", "5m", 1_000L, 900L);
        assertTrue(since.getData().isEmpty());
        assertNull(since.getLastFetched()); // the client must not think it is up to date
        assertEquals("since", since.getPeriod());

        // Anything unexpected is answered the same way.
        reset(crypto);
        when(crypto.read(any(), any(), any())).thenThrow(new IllegalStateException("X-API-Key: " + KEY));
        var odd = service.getHistoricalDataSince("BTC-USD", "5m", 1_000L, null);
        assertTrue(odd.getData().isEmpty());
        assertNull(odd.getLastFetched());
        verifyNoInteractions(postgres);
    }

    @Test void sinceForCryptoStaysOutsideThePostgresRetryAndBreaker() throws Exception {
        // The public method is a plain dispatcher; only the Postgres half carries the annotations
        // (they are applied by a Spring proxy, so this is what decides who shares the breaker).
        var dispatcher = HistoricalDataService.class.getMethod("getHistoricalDataSince",
                String.class, String.class, long.class, Long.class);
        var guarded = HistoricalDataService.class.getMethod("getHistoricalDataSincePostgres",
                String.class, String.class, long.class, Long.class);
        var breaker = io.github.resilience4j.circuitbreaker.annotation.CircuitBreaker.class;
        var retry = io.github.resilience4j.retry.annotation.Retry.class;
        assertNull(dispatcher.getAnnotation(breaker));
        assertNull(dispatcher.getAnnotation(retry));
        assertEquals("historicalData", guarded.getAnnotation(breaker).name());
        assertEquals("getHistoricalSinceFallback", guarded.getAnnotation(breaker).fallbackMethod());
        assertNotNull(guarded.getAnnotation(retry));

        when(crypto.read(any(), any(), any())).thenReturn(new Series(List.of(), 7L));
        when(postgres.findMaxFetchedAtBySymbolAndIntervalType("NQ=F", "5m")).thenReturn(null);
        var real = new HistoricalDataService(postgres, crypto);
        var proxy = mock(HistoricalDataService.class);
        ReflectionTestUtils.setField(real, "self", proxy);

        real.getHistoricalDataSince("BTC-USD", "5m", 1_000L, null);
        verifyNoInteractions(proxy);
        real.getHistoricalDataSince("NQ=F", "5m", 1_000L, 5L);
        verify(proxy).getHistoricalDataSincePostgres("NQ=F", "5m", 1_000L, 5L);
    }

    @Test void recentYahooBarsAreNotServedForCrypto() {
        // /api/historical/recent is Yahoo's feed; the chart splices it over the last day of bars.
        var live = mock(com.example.api_server.service.LiveHistoricalService.class);
        var controller = new com.example.api_server.controller.HistoricalDataController(service(), live);
        var answer = controller.getRecent1mBars("btc-usd");
        assertEquals("BTC-USD", answer.getSymbol());
        assertEquals("1m", answer.getInterval());
        assertTrue(answer.getData().isEmpty());
        verifyNoInteractions(live);

        var yahoo = new HistoricalDataResponse("NQ=F", "1d", "1m", "now", List.of());
        when(live.getRecent1mBars("NQ=F")).thenReturn(yahoo);
        assertSame(yahoo, controller.getRecent1mBars("NQ=F"));
    }

    @Test void repeatedCryptoOutageIsOneServiceWarning() {
        when(crypto.findBars(any(), any(), any())).thenThrow(new MarketDataException("Crypto bar source unavailable", 503));
        when(crypto.read(any(), any(), any())).thenThrow(new MarketDataException("Crypto bar source unavailable", 503));
        var serviceLogs = new ListAppender<ILoggingEvent>();
        serviceLogs.start();
        var serviceLogger = (Logger) LoggerFactory.getLogger(HistoricalDataService.class);
        serviceLogger.addAppender(serviceLogs);
        try {
            var service = service();
            for (int i = 0; i < 20; i++) {
                assertTrue(service.getHistoricalData("BTC-USD", "1d", "1m").isUnavailable());
                service.getHistoricalDataSince("ETH-USD", "5m", 1_000L, null);
            }
            assertEquals(1, serviceLogs.list.stream().filter(e -> e.getLevel() == Level.WARN).count());
        } finally {
            serviceLogger.detachAppender(serviceLogs);
        }
    }

    @org.springframework.context.annotation.Configuration
    @org.springframework.cache.annotation.EnableCaching
    static class CachedServiceConfig {
        @org.springframework.context.annotation.Bean CacheManager cacheManager() {
            return new ConcurrentMapCacheManager();
        }
        @org.springframework.context.annotation.Bean SupabaseHistoricalDataRepository postgres() {
            return mock(SupabaseHistoricalDataRepository.class);
        }
        @org.springframework.context.annotation.Bean CryptoLseRepository crypto() {
            return mock(CryptoLseRepository.class);
        }
        @org.springframework.context.annotation.Bean HistoricalDataService service(
                SupabaseHistoricalDataRepository postgres, CryptoLseRepository crypto) {
            return new HistoricalDataService(postgres, crypto);
        }
    }

    @Test void cryptoSkipsTheResponseCachesAndAnOutageIsNeverCached() {
        try (var context = new org.springframework.context.annotation.AnnotationConfigApplicationContext(
                CachedServiceConfig.class)) {
            var lse = context.getBean(CryptoLseRepository.class);
            var db = context.getBean(SupabaseHistoricalDataRepository.class);
            var service = context.getBean(HistoricalDataService.class);
            long t0 = epoch("2026-01-05T00:00:00Z");

            for (String[] call : new String[][]{{"1d", "1m"}, {"5d", "5m"}, {"1y", "1d"}}) { // one per cache bucket
                String period = call[0], interval = call[1];
                when(lse.findBars(eq("BTC-USD"), eq(interval), any()))
                        .thenThrow(new MarketDataException("Crypto bar source unavailable", 503))
                        .thenReturn(series(t0, 60, 3))
                        .thenReturn(series(t0, 60, 4));

                assertTrue(service.getHistoricalData("BTC-USD", period, interval).isUnavailable());
                // The source is back: the outage answer was not kept.
                var recovered = service.getHistoricalData("BTC-USD", period, interval);
                assertFalse(recovered.isUnavailable());
                assertEquals(3, recovered.getData().size());
                // Nor is a good answer: the repository holds the series, the next fetch sees its newest bars.
                assertEquals(4, service.getHistoricalData("BTC-USD", period, interval).getData().size());
                verify(lse, org.mockito.Mockito.times(3)).findBars(eq("BTC-USD"), eq(interval), any());
            }

            // A cached method called directly still keeps a crypto outage out of its cache.
            when(lse.findBars(eq("ETH-USD"), eq("5m"), any()))
                    .thenThrow(new MarketDataException("Crypto bar source unavailable", 503))
                    .thenReturn(series(t0, 300, 3));
            assertTrue(service.getHistoricalDataMediumCached("ETH-USD", "5d", "5m").isUnavailable());
            assertEquals(3, service.getHistoricalDataMediumCached("ETH-USD", "5d", "5m").getData().size());

            // Other symbols are cached exactly as before, empty answers included.
            when(db.findBarsBySymbolAndIntervalSince(eq("NQ=F"), eq("5m"), any())).thenReturn(List.of());
            service.getHistoricalData("NQ=F", "5d", "5m");
            service.getHistoricalData("NQ=F", "5d", "5m");
            verify(db, org.mockito.Mockito.times(1)).findBarsBySymbolAndIntervalSince(eq("NQ=F"), eq("5m"), any());
        }
    }

    @Test void nonCryptoSymbolsStillReadPostgres() {
        var bar = new HistoricalBar(LocalDateTime.of(2026, 12, 11, 0, 0), 1.0, 2.0, 0.5, 1.5, 9L);
        when(postgres.findBarsBySymbolAndIntervalSince(eq("QQQ"), eq("1d"), any())).thenReturn(List.of(bar));
        when(postgres.findBarsBySymbolAndIntervalSince(eq("NQ=F"), eq("5m"), any())).thenReturn(List.of());
        when(postgres.findMaxFetchedAtBySymbolAndIntervalType("NQ=F", "5m")).thenReturn(LocalDateTime.of(2026, 12, 11, 15, 0));
        var service = service();

        var daily = service.getHistoricalData("qqq", "1mo", "1d");
        assertEquals(List.of("2026-12-11"), times(daily));
        assertEquals(9L, daily.getData().get(0).getVolume());
        service.getHistoricalDataSince("NQ=F", "5m", 1_000L, null);

        verify(postgres).findBarsBySymbolAndIntervalSince(eq("QQQ"), eq("1d"), any());
        verify(postgres).findBarsBySymbolAndIntervalSince(eq("NQ=F"), eq("5m"), any());
        verifyNoInteractions(crypto);
    }
}
