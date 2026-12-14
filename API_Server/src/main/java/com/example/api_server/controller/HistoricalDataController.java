package com.example.api_server.controller;

import com.example.api_server.dto.HistoricalDataResponse;
import com.example.api_server.service.HistoricalDataService;
import com.example.api_server.service.LiveHistoricalService;
import io.github.resilience4j.ratelimiter.annotation.RateLimiter;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/historical")
@CrossOrigin(origins = {"http://localhost:5173", "http://localhost:5174"})
public class HistoricalDataController {

    private final HistoricalDataService historicalDataService;
    private final LiveHistoricalService liveHistoricalService;

    public HistoricalDataController(HistoricalDataService historicalDataService,
                                    LiveHistoricalService liveHistoricalService) {
        this.historicalDataService = historicalDataService;
        this.liveHistoricalService = liveHistoricalService;
    }

    @GetMapping
    @RateLimiter(name = "marketDataApi")
    public HistoricalDataResponse getHistoricalData(
            @RequestParam String symbol,
            @RequestParam(defaultValue = "1mo") String period,
            @RequestParam(defaultValue = "1d") String interval) {
        return historicalDataService.getHistoricalData(symbol, period, interval);
    }

    /**
     * Incremental fetch for live polling. Client passes {@code since} = epoch
     * seconds of the last bucket it already has; response contains only bars
     * with bucket start &gt;= since. The first returned bar (if any) should
     * replace the client's last bar, since it may still be developing.
     *
     * Optional {@code lastFetched} is the {@code lastFetched} value the
     * client received on its previous poll. When supplied, the server
     * short-circuits without querying OHLC rows if ingestion hasn't written
     * anything new since that timestamp.
     */
    @GetMapping("/since")
    @RateLimiter(name = "marketDataApi")
    public HistoricalDataResponse getHistoricalDataSince(
            @RequestParam String symbol,
            @RequestParam(defaultValue = "1d") String interval,
            @RequestParam long since,
            @RequestParam(required = false) Long lastFetched) {
        return historicalDataService.getHistoricalDataSince(symbol, interval, since, lastFetched);
    }

    /**
     * Recent 1m bars fetched live from Yahoo, bypassing Supabase and the
     * Azure Function ingestion path. Lets the chart roll its developing
     * candle over at minute boundaries between 5-minute ingestion runs
     * without burning DB egress.
     */
    @GetMapping("/recent")
    @RateLimiter(name = "marketDataApi")
    public HistoricalDataResponse getRecent1mBars(@RequestParam String symbol) {
        // Crypto bars come from London Strategic Edge (USDT prices, volume in coins). Yahoo's
        // BTC-USD is another feed in other units, and the chart splices these bars over the last
        // day of what it holds, so crypto gets nothing here; /since keeps its candle moving.
        if (symbol != null && symbol.toUpperCase(java.util.Locale.ROOT).endsWith("-USD")) {
            return new HistoricalDataResponse(symbol.toUpperCase(java.util.Locale.ROOT), "1d", "1m",
                    java.time.LocalDateTime.now().format(
                            java.time.format.DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss")),
                    java.util.List.of());
        }
        return liveHistoricalService.getRecent1mBars(symbol);
    }

    /**
     * About three months of daily bars for ^VIX or ^VXN, fetched live from Yahoo (^VXN is not ingested).
     * Feeds the chart's IV-wall indicator. Any other symbol is a 400.
     */
    @GetMapping("/vol-index")
    @RateLimiter(name = "marketDataApi")
    public org.springframework.http.ResponseEntity<HistoricalDataResponse> getVolIndexDaily(@RequestParam String symbol) {
        if (!LiveHistoricalService.VOL_INDICES.contains(symbol.toUpperCase())) {
            return org.springframework.http.ResponseEntity.badRequest().build();
        }
        return org.springframework.http.ResponseEntity.ok(liveHistoricalService.getVolIndexDaily(symbol));
    }
}
