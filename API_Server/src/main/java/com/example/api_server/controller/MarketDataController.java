package com.example.api_server.controller;

import com.example.api_server.dto.MarketDataResponse;
import com.example.api_server.service.LiveMarketDataService;
import com.example.api_server.service.MarketDataService;
import io.github.resilience4j.ratelimiter.annotation.RateLimiter;
import org.springframework.web.bind.annotation.CrossOrigin;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import java.util.List;

@RestController
@RequestMapping("/api/market")
@CrossOrigin(origins = "http://localhost:5173")
public class MarketDataController {

    private final MarketDataService marketDataService;
    private final LiveMarketDataService liveMarketDataService;

    public MarketDataController(MarketDataService marketDataService,
                                LiveMarketDataService liveMarketDataService) {
        this.marketDataService = marketDataService;
        this.liveMarketDataService = liveMarketDataService;
    }

    @GetMapping
    @RateLimiter(name = "marketDataApi")
    public MarketDataResponse getMarketData(
            @RequestParam(required = false, defaultValue = "") List<String> tickers) {
        return marketDataService.getMarketData(tickers);
    }

    /**
     * Live tick for the developing bar. Hits Yahoo Finance directly (no
     * Supabase read) and is cached in-memory so many clients share one
     * upstream call per TTL.
     *
     * Crypto (*-USD) never goes to Yahoo while its bars come from London
     * Strategic Edge: the answer is the last tick of LSE's live stream with
     * its own time in {@code asOf}, or a ticker without a price when there is
     * none. The chart paints a tick only onto the bar whose bucket holds it.
     */
    @GetMapping("/live")
    @RateLimiter(name = "marketDataApi")
    public MarketDataResponse getLiveMarketData(@RequestParam String symbol) {
        // Simulated crypto (public demo): the tick comes from the same simulated path as the chart.
        com.example.api_server.dto.TickerData simulated = marketDataService.simulatedQuote(symbol);
        if (simulated != null) {
            MarketDataResponse response = new MarketDataResponse();
            response.setTimestamp(String.valueOf(java.time.Instant.now().getEpochSecond()));
            response.setTickers(List.of(simulated));
            return response;
        }
        com.example.api_server.dto.TickerData lse = marketDataService.lseQuote(symbol, 0, false);
        if (lse != null) {
            MarketDataResponse response = new MarketDataResponse();
            response.setTimestamp(String.valueOf(java.time.Instant.now().getEpochSecond()));
            response.setTickers(List.of(lse));
            return response;
        }
        return liveMarketDataService.getLivePrice(symbol);
    }
}
