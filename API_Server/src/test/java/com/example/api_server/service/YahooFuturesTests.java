package com.example.api_server.service;

import com.example.api_server.config.WebClientConfig;
import com.example.api_server.dto.OhlcData;
import com.example.api_server.repository.supabase.SupabaseHistoricalDataRepository;
import com.example.api_server.repository.supabase.SupabaseMarketDataRepository;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.web.reactive.function.client.WebClient;

import java.net.InetSocketAddress;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.time.LocalDate;
import java.time.LocalDateTime;
import java.time.ZoneId;
import java.util.List;
import java.util.Set;
import java.util.TreeSet;
import java.util.concurrent.CopyOnWriteArrayList;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyDouble;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.atLeastOnce;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;

/** Against a local stand-in for Yahoo that has rows only for the ranges in {@code filled}. Invented prices. */
class YahooFuturesTests {

    private static final ZoneId NY = ZoneId.of("America/New_York");
    private static final LocalDate LAST = LocalDate.of(2026, 12, 31);
    private static final Set<String> SINCE_DEC_30 = Set.of("7d", "1mo", "3mo");

    private final List<String> asked = new CopyOnWriteArrayList<>();
    private Set<String> filled = SINCE_DEC_30;
    private HttpServer server;
    private WebClient webClient;

    @BeforeEach
    void start() throws Exception {
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/", exchange -> {
            String query = exchange.getRequestURI().getRawQuery();
            String interval = param(query, "interval"), range = param(query, "range");
            asked.add(interval + " " + range);
            byte[] body = chart(filled.contains(range) ? 8 : 0, interval).getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().add("Content-Type", "application/json");
            exchange.sendResponseHeaders(200, body.length);
            try (var out = exchange.getResponseBody()) { out.write(body); }
        });
        server.start();
        WebClientConfig config = new WebClientConfig();   // the real one, with its response size limit
        ReflectionTestUtils.setField(config, "yahooFinanceUrl", "http://127.0.0.1:" + server.getAddress().getPort());
        ReflectionTestUtils.setField(config, "connectTimeout", 5000);
        ReflectionTestUtils.setField(config, "readTimeout", 10000);
        webClient = config.webClient(config.webClientBuilder());
    }

    @AfterEach
    void stop() { server.stop(0); }

    private static String param(String query, String name) {
        for (String p : query.split("&")) {
            if (p.startsWith(name + "=")) return URLDecoder.decode(p.substring(name.length() + 1), StandardCharsets.UTF_8);
        }
        return null;
    }

    /** Bars from 00:00 to 16:59 New York on each of the last {@code days} days; none gives the empty answer Yahoo sends. */
    private static String chart(int days, String interval) {
        if (days == 0) return "{\"chart\":{\"result\":[{\"meta\":{\"regularMarketPrice\":27471.0},\"indicators\":{\"quote\":[{}]}}],\"error\":null}}";
        int step = switch (interval) { case "1m" -> 60; case "5m" -> 300; case "1h" -> 3600; default -> 86400; };
        StringBuilder t = new StringBuilder(), px = new StringBuilder();
        for (int d = days - 1; d >= 0; d--) {
            long start = LAST.minusDays(d).atStartOfDay(NY).toEpochSecond();
            for (long s = start; s < start + 17 * 3600; s += step) {
                if (t.length() > 0) { t.append(','); px.append(','); }
                t.append(s); px.append("27471.123456789");
            }
        }
        String p = "[" + px + "]";
        return "{\"chart\":{\"result\":[{\"meta\":{},\"timestamp\":[" + t + "],\"indicators\":{\"quote\":[{\"open\":" + p + ",\"high\":" + p
                + ",\"low\":" + p + ",\"close\":" + p + ",\"volume\":" + p + "}]}}],\"error\":null}}";
    }

    private static Set<LocalDate> daysOf(List<OhlcData> bars) {
        Set<LocalDate> out = new TreeSet<>();
        for (OhlcData b : bars) out.add(Instant.ofEpochSecond(Long.parseLong(b.getTime())).atZone(NY).toLocalDate());
        return out;
    }

    @Test
    void live1mBarsOfAFutureComeFromTheWeekAndAreTodaysOnly() {
        assertThat(chart(8, "1m").length()).isGreaterThan(256 * 1024);   // more than WebClient takes by default
        List<OhlcData> bars = new LiveHistoricalService(webClient).getRecent1mBars("nq=f").getData();
        assertThat(asked).containsExactly("1m 7d");
        assertThat(daysOf(bars)).containsExactly(LAST);
        assertThat(bars).hasSize(17 * 60);
    }

    @Test
    void theShortRangeIsTheSpareForFuturesAndTheOnlyOneForOthers() {
        filled = Set.of("1d");
        assertThat(new LiveHistoricalService(webClient).getRecent1mBars("ES=F").getData()).isNotEmpty();
        assertThat(asked).containsExactly("1m 7d", "1m 1d");
        asked.clear();
        assertThat(new LiveHistoricalService(webClient).getRecent1mBars("SPY").getData()).isNotEmpty();
        assertThat(asked).containsExactly("1m 1d");
        filled = Set.of();
        assertThat(new LiveHistoricalService(webClient).getRecent1mBars("ES=F").getData()).isEmpty();
    }

    @Test
    void ingestionStoresTheSameDaysAsBefore() {
        SupabaseHistoricalDataRepository stored = mock(SupabaseHistoricalDataRepository.class);
        MarketDataIngestionService service = new MarketDataIngestionService(webClient, mock(SupabaseMarketDataRepository.class), stored);
        service.ingestIntraday(List.of("RTY=F"), false);
        service.ingestDaily(List.of("RTY=F"));
        assertThat(asked).containsExactly("1m 7d", "5m 7d", "1h 7d", "1d 7d");
        assertThat(storedDays(stored, "1m")).containsExactly(LAST);
        assertThat(storedDays(stored, "5m")).containsExactly(LAST);
        assertThat(storedDays(stored, "1h")).hasSize(5).contains(LAST, LAST.minusDays(4));
        assertThat(storedDays(stored, "1d")).hasSize(5).contains(LAST, LAST.minusDays(4));
    }

    private static Set<LocalDate> storedDays(SupabaseHistoricalDataRepository repo, String interval) {
        ArgumentCaptor<LocalDateTime> at = ArgumentCaptor.forClass(LocalDateTime.class);
        verify(repo, atLeastOnce()).upsertBar(eq("RTY=F"), at.capture(), eq(interval), anyDouble(), anyDouble(), anyDouble(), anyDouble(), anyLong(), any());
        Set<LocalDate> out = new TreeSet<>();
        for (LocalDateTime t : at.getAllValues()) out.add(t.toLocalDate());   // 00:00 to 16:59 New York is one UTC day in winter
        return out;
    }

    @Test
    void theNewestDaysAreNewYorkDays() {
        long evening = LAST.minusDays(1).atTime(23, 30).atZone(NY).toEpochSecond();   // already the 31st in UTC
        long morning = LAST.atTime(9, 30).atZone(NY).toEpochSecond();
        assertThat(YahooFutures.newestDaysFrom(List.of(evening, morning), 1)).isEqualTo(LAST.atStartOfDay(NY).toEpochSecond());
        assertThat(YahooFutures.newestDaysFrom(List.of(evening, morning), 2)).isEqualTo(Long.MIN_VALUE);
        assertThat(YahooFutures.newestDaysFrom(List.of(), 1)).isEqualTo(Long.MIN_VALUE);
    }
}
