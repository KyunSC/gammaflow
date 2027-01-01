package com.example.api_server.service;

import com.example.api_server.dto.HistoricalDataResponse;
import com.example.api_server.dto.OhlcData;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.cache.annotation.Cacheable;
import org.springframework.core.ParameterizedTypeReference;
import org.springframework.stereotype.Service;
import org.springframework.web.reactive.function.client.WebClient;

import java.time.Duration;
import java.time.LocalDateTime;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * Serves recent 1m OHLC bars by calling Yahoo Finance's chart endpoint
 * directly — never reads from Supabase, never triggers an Azure Function.
 * Used by the chart UI on 1m intervals so the developing candle rolls over
 * at every minute boundary instead of waiting for the 5-minute ingestion
 * timer. Cached per-symbol so many viewers share a single upstream call.
 */
@Service
public class LiveHistoricalService {

    private static final Logger logger = LoggerFactory.getLogger(LiveHistoricalService.class);

    /** Volatility indices the IV-wall chart indicator reads (VIX for ES, VXN for NQ). */
    public static final Set<String> VOL_INDICES = Set.of("^VIX", "^VXN");

    private final WebClient webClient;

    public LiveHistoricalService(WebClient webClient) {
        this.webClient = webClient;
    }

    /**
     * Cached per symbol — see the {@code liveHistoricalData} bucket in
     * {@link com.example.api_server.config.CacheConfig} for the TTL.
     */
    @Cacheable(value = "liveHistoricalData", key = "#symbol")
    public HistoricalDataResponse getRecent1mBars(String symbol) {
        String normalized = symbol.toUpperCase();
        logger.debug("Live 1m bars cache miss for {} — calling Yahoo Finance", normalized);

        if (YahooFutures.isFuture(normalized)) {
            HistoricalDataResponse today = fetch1m(normalized, YahooFutures.RANGE, 1);
            if (!today.getData().isEmpty()) return today;
        }
        return fetch1m(normalized, "1d", 0);
    }

    private HistoricalDataResponse fetch1m(String normalized, String range, int keepDays) {
        Map<String, Object> body;
        try {
            body = webClient.get()
                    .uri(uri -> uri
                            .path("/v8/finance/chart/{symbol}")
                            .queryParam("interval", "1m")
                            .queryParam("range", range)
                            .build(normalized))
                    .retrieve()
                    .bodyToMono(new ParameterizedTypeReference<Map<String, Object>>() {})
                    .timeout(Duration.ofSeconds(6))
                    .block();
        } catch (Exception ex) {
            logger.warn("Live 1m fetch for {} failed: {}", normalized, ex.getMessage());
            return emptyResponse(normalized);
        }

        return buildResponse(normalized, body, "1m", 60, keepDays);
    }

    /**
     * About three months of daily bars for a volatility index, fetched from Yahoo. ^VXN is not ingested into
     * Supabase, so the IV-wall indicator reads both indices here. The last bar can be today's developing one;
     * callers use the close dated before the session. Cached per symbol in {@code liveVolIndexDaily} (1h).
     */
    @Cacheable(value = "liveVolIndexDaily", key = "#symbol.toUpperCase()")
    public HistoricalDataResponse getVolIndexDaily(String symbol) {
        String normalized = symbol.toUpperCase();
        if (!VOL_INDICES.contains(normalized)) {
            throw new IllegalArgumentException("unsupported volatility index: " + symbol);
        }
        Map<String, Object> body;
        try {
            body = webClient.get()
                    .uri(uri -> uri
                            .path("/v8/finance/chart/{symbol}")
                            .queryParam("interval", "1d")
                            .queryParam("range", "3mo")
                            .build(normalized))
                    .retrieve()
                    .bodyToMono(new ParameterizedTypeReference<Map<String, Object>>() {})
                    .timeout(Duration.ofSeconds(6))
                    .block();
        } catch (Exception ex) {
            logger.warn("Daily fetch for {} failed: {}", normalized, ex.getMessage());
            return wrap(normalized, List.of(), "1d");
        }
        return buildResponse(normalized, body, "1d", 1, 0);
    }

    /** {@code keepDays}: only the newest that many days of the answer; 0 keeps all of it. */
    private HistoricalDataResponse buildResponse(String symbol, Map<String, Object> body, String interval, long alignSeconds, int keepDays) {
        List<OhlcData> bars = new ArrayList<>();
        if (body == null) return wrap(symbol, bars, interval);

        Object chart = body.get("chart");
        if (!(chart instanceof Map<?, ?> chartMap)) return wrap(symbol, bars, interval);
        Object result = chartMap.get("result");
        if (!(result instanceof List<?> results) || results.isEmpty()) return wrap(symbol, bars, interval);
        Object first = results.get(0);
        if (!(first instanceof Map<?, ?> firstMap)) return wrap(symbol, bars, interval);

        Object timestampsRaw = firstMap.get("timestamp");
        if (!(timestampsRaw instanceof List<?> timestamps)) return wrap(symbol, bars, interval);

        Object indicatorsRaw = firstMap.get("indicators");
        if (!(indicatorsRaw instanceof Map<?, ?> indicators)) return wrap(symbol, bars, interval);
        Object quoteRaw = indicators.get("quote");
        if (!(quoteRaw instanceof List<?> quoteList) || quoteList.isEmpty()) return wrap(symbol, bars, interval);
        Object quoteFirst = quoteList.get(0);
        if (!(quoteFirst instanceof Map<?, ?> quote)) return wrap(symbol, bars, interval);

        List<?> opens = asList(quote.get("open"));
        List<?> highs = asList(quote.get("high"));
        List<?> lows = asList(quote.get("low"));
        List<?> closes = asList(quote.get("close"));
        List<?> volumes = asList(quote.get("volume"));

        // Yahoo's last 1m entry has a non-aligned timestamp (the latest
        // tick's wall-clock time) for the developing bar — and sometimes
        // it also returns a separate aligned bucket for the same minute
        // with stale OHLC. Snap every timestamp to the floor minute and
        // merge duplicates: keep the earliest open, widest high/low,
        // latest close, summed volume.
        int n = timestamps.size();
        long from = keepDays > 0 ? YahooFutures.newestDaysFrom(timestamps, keepDays) : Long.MIN_VALUE;
        for (int i = 0; i < n; i++) {
            Long ts = readLong(timestamps.get(i));
            Double open = readDouble(get(opens, i));
            Double high = readDouble(get(highs, i));
            Double low = readDouble(get(lows, i));
            Double close = readDouble(get(closes, i));
            Long volume = readLong(get(volumes, i));
            if (ts == null || ts < from || open == null || high == null || low == null || close == null) continue;

            long aligned = ts - (ts % alignSeconds);
            String alignedTime = String.valueOf(aligned);
            long vol = volume == null ? 0L : volume;

            if (!bars.isEmpty() && bars.get(bars.size() - 1).getTime().equals(alignedTime)) {
                OhlcData prev = bars.get(bars.size() - 1);
                bars.set(bars.size() - 1, new OhlcData(
                        alignedTime,
                        prev.getOpen(),
                        Math.max(prev.getHigh(), high),
                        Math.min(prev.getLow(), low),
                        close,
                        prev.getVolume().longValue() + vol));
            } else {
                bars.add(new OhlcData(alignedTime, open, high, low, close, vol));
            }
        }
        return wrap(symbol, bars, interval);
    }

    private HistoricalDataResponse wrap(String symbol, List<OhlcData> bars, String interval) {
        return new HistoricalDataResponse(
                symbol,
                "live",
                interval,
                LocalDateTime.now().format(DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss")),
                bars);
    }

    private HistoricalDataResponse emptyResponse(String symbol) {
        return wrap(symbol, List.of(), "1m");
    }

    private static List<?> asList(Object o) {
        return o instanceof List<?> l ? l : List.of();
    }

    private static Object get(List<?> l, int i) {
        return i < l.size() ? l.get(i) : null;
    }

    private static Double readDouble(Object v) {
        return v instanceof Number n ? n.doubleValue() : null;
    }

    private static Long readLong(Object v) {
        return v instanceof Number n ? n.longValue() : null;
    }
}
