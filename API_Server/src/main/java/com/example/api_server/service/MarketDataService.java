package com.example.api_server.service;

import com.example.api_server.dto.MarketDataResponse;
import com.example.api_server.dto.TickerData;
import com.example.api_server.entity.MarketDataEntity;
import com.example.api_server.repository.synthetic.SyntheticCryptoRepository;
import com.example.api_server.repository.supabase.SupabaseMarketDataRepository;
import io.github.resilience4j.circuitbreaker.annotation.CircuitBreaker;
import io.github.resilience4j.retry.annotation.Retry;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.cache.annotation.Cacheable;
import org.springframework.stereotype.Service;

import java.time.LocalDateTime;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

@Service
public class MarketDataService {

    private static final Logger logger = LoggerFactory.getLogger(MarketDataService.class);
    private final SupabaseMarketDataRepository localRepository;
    private final LiveMarketDataService liveMarketDataService;
    /** Simulated crypto for the public demo; see {@link #simulatedQuote}. */
    private final SyntheticCryptoRepository syntheticCrypto;

    public MarketDataService(SupabaseMarketDataRepository localRepository,
                             LiveMarketDataService liveMarketDataService,
                             SyntheticCryptoRepository syntheticCrypto) {
        this.localRepository = localRepository;
        this.liveMarketDataService = liveMarketDataService;
        this.syntheticCrypto = syntheticCrypto;
    }

    /**
     * The quote for a crypto pair whose chart is simulated here (no LSE key, fallback on): last
     * price and 00:00 UTC price of the same simulated path, flagged {@code simulated}, so the
     * dashboard card and the live tick agree with the chart instead of showing a real Yahoo price
     * at an unrelated level. Null for every other symbol and whenever LSE is enabled.
     */
    public TickerData simulatedQuote(String symbol) {
        SyntheticCryptoRepository.Quote quote = syntheticCrypto == null ? null : syntheticCrypto.quote(symbol);
        if (quote == null) return null;
        TickerData ticker = new TickerData();
        ticker.setSymbol(symbol.toUpperCase());
        ticker.setPrice(quote.price());
        ticker.setPreviousClose(quote.previousClose());
        ticker.setSimulated(true);
        return ticker;
    }

    @Cacheable(value = "marketData", key = "#tickers.toString()")
    @Retry(name = "marketData")
    @CircuitBreaker(name = "marketData", fallbackMethod = "getMarketDataFallback")
    public MarketDataResponse getMarketData(List<String> tickers) {
        logger.info("Fetching market data for tickers: {} from Supabase", tickers);

        MarketDataResponse response = new MarketDataResponse();
        response.setTimestamp(LocalDateTime.now().format(DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss")));

        List<TickerData> tickerDataList = new ArrayList<>();

        for (String symbol : tickers) {
            TickerData simulated = simulatedQuote(symbol);
            if (simulated != null) {
                tickerDataList.add(simulated);
                continue;
            }
            TickerData tickerData = new TickerData();
            tickerData.setSymbol(symbol.toUpperCase());

            MarketDataEntity entity = null;
            try {
                entity = localRepository.findFirstBySymbolOrderByTimestampDesc(symbol.toUpperCase());
            } catch (Exception e) {
                logger.warn("DB lookup failed for {}: {} — falling back to live tick", symbol, e.getMessage());
            }

            TickerData liveTick = fetchLiveTick(symbol);
            Double livePrice = liveTick == null ? null : liveTick.getPrice();
            if (livePrice != null) {
                tickerData.setPrice(livePrice);
                tickerData.setVolume(liveTick.getVolume());
            } else if (entity != null) {
                tickerData.setPrice(entity.getPrice());
                tickerData.setVolume(entity.getVolume());
            } else {
                tickerData.setPrice(null);
                tickerData.setVolume(null);
            }

            tickerData.setPreviousClose(liveTick == null ? null : liveTick.getPreviousClose());

            tickerDataList.add(tickerData);
        }

        response.setTickers(tickerDataList);
        logger.info("Successfully fetched {} tickers from Supabase", tickerDataList.size());

        return response;
    }

    private TickerData fetchLiveTick(String symbol) {
        try {
            MarketDataResponse live = liveMarketDataService.getLivePrice(symbol);
            if (live == null || live.getTickers() == null || live.getTickers().isEmpty()) {
                return null;
            }
            return live.getTickers().get(0);
        } catch (Exception ex) {
            logger.warn("Live fallback failed for {}: {}", symbol, ex.getMessage());
            return null;
        }
    }

    public MarketDataResponse getMarketDataFallback(List<String> tickers, Exception ex) {
        logger.warn("Circuit breaker fallback triggered for tickers: {}. Reason: {}", tickers, ex.getMessage());

        MarketDataResponse fallbackResponse = new MarketDataResponse();
        fallbackResponse.setTimestamp(LocalDateTime.now().format(DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss")));

        List<TickerData> fallbackTickers = tickers.stream()
                .map(symbol -> {
                    TickerData tickerData = new TickerData();
                    tickerData.setSymbol(symbol);
                    tickerData.setPrice(null);
                    return tickerData;
                })
                .toList();

        fallbackResponse.setTickers(fallbackTickers.isEmpty() ? Collections.emptyList() : fallbackTickers);
        return fallbackResponse;
    }
}
