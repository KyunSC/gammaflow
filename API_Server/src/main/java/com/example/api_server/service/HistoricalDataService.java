package com.example.api_server.service;

import com.example.api_server.dto.HistoricalBar;
import com.example.api_server.dto.HistoricalDataResponse;
import com.example.api_server.dto.OhlcData;
import com.example.api_server.exception.MarketDataException;
import com.example.api_server.repository.lse.CryptoLseRepository;
import com.example.api_server.repository.synthetic.SyntheticCryptoRepository;
import com.example.api_server.repository.supabase.SupabaseHistoricalDataRepository;
import io.github.resilience4j.circuitbreaker.annotation.CircuitBreaker;
import io.github.resilience4j.retry.annotation.Retry;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.cache.annotation.Cacheable;
import org.springframework.context.annotation.Lazy;
import org.springframework.stereotype.Service;

import java.time.DayOfWeek;
import java.time.Instant;
import java.time.LocalDate;
import java.time.LocalDateTime;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.stream.Collectors;

@Service
public class HistoricalDataService {

    private static final Logger logger = LoggerFactory.getLogger(HistoricalDataService.class);

    private final SupabaseHistoricalDataRepository localRepository;
    /** Crypto (*-USD) bars come from London Strategic Edge (held in memory there), never from Postgres. */
    private final CryptoLseRepository cryptoRepository;
    /**
     * Simulated crypto bars for a deployment without an LSE key (the public demo). It answers only
     * while the LSE repository is not enabled, and every response built from it is flagged
     * {@code simulated}; null means there is none.
     */
    private final SyntheticCryptoRepository syntheticCrypto;

    /**
     * Proxy reference to self so internal calls go through Spring's AOP and
     * @Cacheable actually fires. Without this, the dispatcher's call to
     * {@code getHistoricalData*Cached} bypasses the proxy and skips caching.
     */
    @Autowired
    @Lazy
    private HistoricalDataService self;

    public HistoricalDataService(SupabaseHistoricalDataRepository localRepository,
                                 CryptoLseRepository cryptoRepository) {
        this(localRepository, cryptoRepository, null);
    }

    @Autowired
    public HistoricalDataService(SupabaseHistoricalDataRepository localRepository,
                                 CryptoLseRepository cryptoRepository,
                                 SyntheticCryptoRepository syntheticCrypto) {
        this.localRepository = localRepository;
        this.cryptoRepository = cryptoRepository;
        this.syntheticCrypto = syntheticCrypto;
    }

    /** Intervals whose last bar is immutable within a session → cache aggressively. */
    private static final Set<String> LONG_CACHE_INTERVALS = Set.of("1d", "1wk");

    /**
     * Keeps a crypto outage out of the response caches, so the chart recovers on the next request
     * instead of after the bucket's TTL (up to an hour). Other symbols are not affected. The
     * dispatcher no longer routes crypto through these caches at all (see getHistoricalData); this
     * still guards a direct call to one of the cached methods.
     */
    static final String CRYPTO_OUTAGE =
            "#result != null and #result.unavailable and #symbol.toUpperCase().endsWith('-USD')";

    /**
     * Dispatcher: routes to a cache bucket based on (interval, period).
     * <ul>
     *   <li>1d/1wk → long bucket (1h TTL).</li>
     *   <li>1m on the same-day live view → short bucket (90s TTL) so a period
     *       switch back to "today" picks up the developing bar quickly.</li>
     *   <li>Everything else intraday → medium bucket (5 min TTL). Ingestion
     *       runs every 5 min, so a longer TTL doesn't reduce real freshness —
     *       it just amortizes the big full-fetch payloads across cache hits.
     *       /since handles fine-grained polling regardless.</li>
     * </ul>
     * Crypto (*-USD) skips these buckets: its repository already holds each series in memory and
     * tops it up every 20 s to 10 min depending on the interval, so a response cache in front would
     * only add up to 5 min (intraday) or an hour (daily) of staleness without saving an upstream
     * call. It also skips the retry and breaker shared with the Postgres symbols; a crypto failure
     * is answered inside loadHistoricalData, never thrown.
     */
    public HistoricalDataResponse getHistoricalData(String symbol, String period, String interval) {
        if (isCrypto(symbol)) {
            return loadHistoricalData(symbol, period, interval);
        }
        if (LONG_CACHE_INTERVALS.contains(interval)) {
            return self.getHistoricalDataLongCached(symbol, period, interval);
        }
        if ("1m".equals(interval) && "1d".equals(period)) {
            return self.getHistoricalDataShortCached(symbol, period, interval);
        }
        return self.getHistoricalDataMediumCached(symbol, period, interval);
    }

    @Cacheable(value = "historicalData", key = "#symbol + '-' + #period + '-' + #interval",
            unless = CRYPTO_OUTAGE)
    @Retry(name = "historicalData")
    @CircuitBreaker(name = "historicalData", fallbackMethod = "getHistoricalDataFallback")
    public HistoricalDataResponse getHistoricalDataShortCached(String symbol, String period, String interval) {
        return loadHistoricalData(symbol, period, interval);
    }

    @Cacheable(value = "historicalDataMedium", key = "#symbol + '-' + #period + '-' + #interval",
            unless = CRYPTO_OUTAGE)
    @Retry(name = "historicalData")
    @CircuitBreaker(name = "historicalData", fallbackMethod = "getHistoricalDataFallback")
    public HistoricalDataResponse getHistoricalDataMediumCached(String symbol, String period, String interval) {
        return loadHistoricalData(symbol, period, interval);
    }

    @Cacheable(value = "historicalDataLong", key = "#symbol + '-' + #period + '-' + #interval",
            unless = CRYPTO_OUTAGE)
    @Retry(name = "historicalData")
    @CircuitBreaker(name = "historicalData", fallbackMethod = "getHistoricalDataFallback")
    public HistoricalDataResponse getHistoricalDataLongCached(String symbol, String period, String interval) {
        return loadHistoricalData(symbol, period, interval);
    }

    private HistoricalDataResponse loadHistoricalData(String symbol, String period, String interval) {
        if (isCrypto(symbol)) {
            // Answered here, never thrown: this method runs under the "historicalData" retry and
            // circuit breaker shared with the Postgres symbols when a cached method is called
            // directly, and a crypto outage (LSE down, key rejected, rate limit) must not open
            // that breaker for ES/NQ/SPY/QQQ.
            try {
                return loadCryptoData(symbol, period, interval);
            } catch (RuntimeException e) {
                logCryptoUnavailable("", symbol, interval, e);
                return unavailableResponse(symbol, period, interval);
            }
        }
        logger.info("Fetching historical data for {} with period={}, interval={} from Supabase", symbol, period, interval);

        // Pick the smallest stored interval that still satisfies the request, so we
        // transfer as few rows as possible from Supabase (egress-sensitive).
        String queryInterval = storedIntervalFor(interval);

        // Bound the DB query by date. Use a generous buffer so weekends/holidays
        // don't leave the period empty; precise trimming happens in filterByPeriod
        // anchored on the most recent bar.
        LocalDateTime dbCutoff = dbCutoffFor(period, LocalDateTime.now());

        // Hard floor on lookback per stored interval. Protects against
        // period=max (or an unknown period) pulling years of 1m bars in a
        // single response. Also clamps absurdly long periods on small
        // intervals (e.g. period=10y at interval=1m). Numbers chosen for a
        // ~600 KB-per-fetch ceiling after projection.
        LocalDateTime minCutoff = maxLookbackFor(queryInterval, LocalDateTime.now());
        if (minCutoff != null && (dbCutoff == null || dbCutoff.isBefore(minCutoff))) {
            if (dbCutoff != null) {
                logger.info("Clamped lookback for {} {} (requested cutoff {} → {})",
                        symbol, interval, dbCutoff, minCutoff);
            }
            dbCutoff = minCutoff;
        }

        List<HistoricalBar> data = dbCutoff == null
                ? localRepository.findBarsBySymbolAndInterval(symbol.toUpperCase(), queryInterval)
                : localRepository.findBarsBySymbolAndIntervalSince(
                        symbol.toUpperCase(), queryInterval, dbCutoff);

        if (data.isEmpty()) {
            logger.warn("No historical data found for {} with interval {} (query={}, cutoff={})",
                    symbol, interval, queryInterval, dbCutoff);
        } else {
            logger.info("Found {} {} records for {} (requested interval={}, cutoff={})",
                    data.size(), queryInterval, symbol, interval, dbCutoff);
        }

        data = aggregate(data, queryInterval, interval);
        data = filterByPeriod(data, period);
        return buildResponseFromBars(symbol, period, interval, data);
    }

    /**
     * Incremental fetch: returns only bars aligned to {@code interval} whose bucket
     * start is at or after {@code sinceEpochSeconds}. Intended for live polling so
     * the client sends back the last bar it has and we return just the delta.
     *
     * The MAX(fetched_at) probe is cached, so a tight poll loop costs at most
     * one tiny timestamp query per cache TTL. When {@code lastFetchedEpoch}
     * matches the current MAX, we know ingestion hasn't written anything new
     * (including in-place updates of the developing bar) and short-circuit
     * without touching Supabase for OHLC rows. The new MAX is returned in
     * {@link HistoricalDataResponse#getLastFetched()} so the client can echo
     * it on the next poll.
     *
     * <p>Dispatcher, like {@link #getHistoricalData}: crypto is answered here, outside the
     * "historicalData" retry and circuit breaker that guard Postgres. Inside them an open breaker
     * (Supabase down) would freeze the crypto candle although LSE is fine, and crypto polls, which
     * never throw, would be counted as successes and keep the breaker from opening for ES/NQ.
     */
    public HistoricalDataResponse getHistoricalDataSince(String symbol, String interval,
                                                         long sinceEpochSeconds,
                                                         Long lastFetchedEpoch) {
        if (isCrypto(symbol)) {
            // A crypto failure is answered, not thrown. Same answer as the breaker fallback: an
            // empty delta with no lastFetched, so the client keeps its bars and asks again on its
            // next poll.
            try {
                return loadCryptoSince(symbol, interval, sinceEpochSeconds, lastFetchedEpoch);
            } catch (RuntimeException e) {
                logCryptoUnavailable("incremental ", symbol, interval, e);
                return emptyDeltaResponse(symbol, interval, null);
            }
        }
        return self.getHistoricalDataSincePostgres(symbol, interval, sinceEpochSeconds, lastFetchedEpoch);
    }

    /** The Postgres half of {@link #getHistoricalDataSince}; called through the proxy. */
    @Retry(name = "historicalData")
    @CircuitBreaker(name = "historicalData", fallbackMethod = "getHistoricalSinceFallback")
    public HistoricalDataResponse getHistoricalDataSincePostgres(String symbol, String interval,
                                                                 long sinceEpochSeconds,
                                                                 Long lastFetchedEpoch) {
        String queryInterval = storedIntervalFor(interval);
        LocalDateTime since = Instant.ofEpochSecond(sinceEpochSeconds)
                .atZone(ZoneId.systemDefault()).toLocalDateTime();

        LocalDateTime maxFetched = self.latestFetchedAt(symbol.toUpperCase(), queryInterval);
        Long maxFetchedEpoch = maxFetched == null
                ? null
                : maxFetched.atZone(ZoneId.systemDefault()).toEpochSecond();

        // No data at all yet for this symbol/interval.
        if (maxFetched == null) {
            return emptyDeltaResponse(symbol, interval, null);
        }

        // Client is already current with what ingestion has written. Skip the
        // delta query entirely — no OHLC rows pulled from Supabase.
        if (lastFetchedEpoch != null && lastFetchedEpoch >= maxFetchedEpoch) {
            return emptyDeltaResponse(symbol, interval, maxFetchedEpoch);
        }

        List<HistoricalBar> data = localRepository
                .findBarsBySymbolAndIntervalSince(symbol.toUpperCase(), queryInterval, since);

        logger.debug("Incremental fetch {} {} since {} → {} {} rows",
                symbol, interval, since, data.size(), queryInterval);

        data = aggregate(data, queryInterval, interval);
        HistoricalDataResponse response = buildResponseFromBars(symbol, "since", interval, data);
        response.setLastFetched(maxFetchedEpoch);
        return response;
    }

    private HistoricalDataResponse emptyDeltaResponse(String symbol, String interval, Long lastFetched) {
        HistoricalDataResponse response = buildResponseFromBars(symbol, "since", interval, List.of());
        response.setLastFetched(lastFetched);
        return response;
    }

    /**
     * Cached MAX(fetched_at) probe. Advances whenever ingestion writes a row
     * (including in-place updates of the developing bar), so it's a reliable
     * "anything new since you last polled?" signal that costs one timestamp
     * per cache TTL across all clients.
     */
    @Cacheable(value = "latestFetchedAt", key = "#symbol + '-' + #intervalType")
    public LocalDateTime latestFetchedAt(String symbol, String intervalType) {
        return localRepository.findMaxFetchedAtBySymbolAndIntervalType(symbol, intervalType);
    }

    public HistoricalDataResponse getHistoricalSinceFallback(String symbol, String interval,
                                                              long sinceEpochSeconds,
                                                              Long lastFetchedEpoch, Exception ex) {
        logger.warn("Circuit breaker fallback for incremental {} {}. Reason: {}", symbol, interval, ex.getMessage());
        return new HistoricalDataResponse(
                symbol.toUpperCase(), "since", interval,
                LocalDateTime.now().format(DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss")),
                List.of());
    }

    /** Pick the coarsest stored interval that still produces the requested bars. */
    private String storedIntervalFor(String requested) {
        return switch (requested) {
            case "1m" -> "1m";
            case "5m" -> "5m";
            case "15m" -> "5m";
            case "30m" -> "5m";
            case "1h" -> "1h";
            case "4h" -> "1h";
            case "1d" -> "1d";
            case "1wk" -> "1d";
            default -> "1m";
        };
    }

    /** Aggregate stored bars up to the requested interval. */
    private List<HistoricalBar> aggregate(List<HistoricalBar> data,
                                          String stored, String requested) {
        if (stored.equals(requested)) return data;
        return switch (requested) {
            case "15m" -> aggregateToNMinutes(data, 15);
            case "30m" -> aggregateToNMinutes(data, 30);
            case "4h" -> aggregateToNMinutes(data, 240);
            case "1wk" -> aggregateToWeekly(data);
            default -> data;
        };
    }

    /**
     * Loose cutoff for the DB query: period plus a buffer for weekends/holidays.
     * Return null to disable DB-level filtering (period=max or unknown).
     */
    private LocalDateTime dbCutoffFor(String period, LocalDateTime now) {
        return switch (period) {
            case "1d" -> now.minusDays(8);
            case "5d" -> now.minusDays(12);
            case "10d" -> now.minusDays(17);
            case "14d" -> now.minusDays(21);
            case "1mo" -> now.minusMonths(1).minusDays(7);
            case "3mo" -> now.minusMonths(3).minusDays(7);
            case "6mo" -> now.minusMonths(6).minusDays(7);
            case "1y" -> now.minusYears(1).minusDays(7);
            case "2y" -> now.minusYears(2).minusDays(7);
            case "5y" -> now.minusYears(5).minusDays(7);
            case "10y" -> now.minusYears(10).minusDays(7);
            default -> null;
        };
    }

    /**
     * Hard floor on how far back the DB query may reach, per stored interval.
     * Keeps any single response under ~600 KB after projection even on
     * worst-case inputs (period=max, or absurd period/interval pairings).
     * <ul>
     *   <li>1m stored → 30 days (~11k rows)</li>
     *   <li>5m stored → 6 months (~14k rows)</li>
     *   <li>1h stored → 5 years (~12k rows)</li>
     *   <li>1d stored → no cap (rows are cheap)</li>
     * </ul>
     */
    private LocalDateTime maxLookbackFor(String storedInterval, LocalDateTime now) {
        return switch (storedInterval) {
            case "1m" -> now.minusDays(30);
            case "5m" -> now.minusMonths(6);
            case "1h" -> now.minusYears(5);
            default -> null;
        };
    }

    private static final Set<String> INTRADAY_INTERVALS = Set.of("1m", "2m", "5m", "15m", "30m", "60m", "90m", "1h", "4h");

    private List<HistoricalBar> filterByPeriod(List<HistoricalBar> data, String period) {
        if (period.equals("max") || data.isEmpty()) {
            return data;
        }

        // Anchor the cutoff off the most recent bar rather than wall-clock now().
        // Intraday data is only ingested during market hours, so using now() would
        // filter out everything over weekends/overnight for short periods like 1d.
        LocalDateTime anchor = data.get(data.size() - 1).date();
        LocalDateTime cutoff = periodToCutoff(period, anchor);
        if (cutoff == null) {
            return data;
        }

        return data.stream()
                .filter(e -> !e.date().isBefore(cutoff))
                .collect(Collectors.toList());
    }

    private LocalDateTime periodToCutoff(String period, LocalDateTime anchor) {
        return switch (period) {
            case "1d" -> anchor.minusDays(1);
            case "5d" -> anchor.minusDays(5);
            case "10d" -> anchor.minusDays(10);
            case "14d" -> anchor.minusDays(14);
            case "1mo" -> anchor.minusMonths(1);
            case "3mo" -> anchor.minusMonths(3);
            case "6mo" -> anchor.minusMonths(6);
            case "1y" -> anchor.minusYears(1);
            case "2y" -> anchor.minusYears(2);
            case "5y" -> anchor.minusYears(5);
            case "10y" -> anchor.minusYears(10);
            default -> null;
        };
    }

    private List<HistoricalBar> aggregateToNMinutes(List<HistoricalBar> minuteData, int n) {
        List<HistoricalBar> result = new ArrayList<>();
        if (minuteData.isEmpty()) return result;

        // Group 1m bars into time-aligned buckets
        LinkedHashMap<LocalDateTime, List<HistoricalBar>> grouped = new LinkedHashMap<>();
        for (HistoricalBar e : minuteData) {
            LocalDateTime dt = e.date();
            int totalMinutes = dt.getHour() * 60 + dt.getMinute();
            int bucketMinutes = (totalMinutes / n) * n;
            LocalDateTime bucketKey = dt.toLocalDate().atStartOfDay().plusMinutes(bucketMinutes);
            grouped.computeIfAbsent(bucketKey, k -> new ArrayList<>()).add(e);
        }

        for (Map.Entry<LocalDateTime, List<HistoricalBar>> entry : grouped.entrySet()) {
            List<HistoricalBar> bars = entry.getValue();
            HistoricalBar first = bars.get(0);
            double high = bars.stream().mapToDouble(HistoricalBar::high).max().orElse(0);
            double low = bars.stream().mapToDouble(HistoricalBar::low).min().orElse(0);
            long volume = bars.stream().mapToLong(b -> b.volume() == null ? 0L : b.volume()).sum();
            result.add(new HistoricalBar(
                    entry.getKey(),
                    first.open(), high, low,
                    bars.get(bars.size() - 1).close(),
                    volume));
        }
        return result;
    }

    private List<HistoricalBar> aggregateToWeekly(List<HistoricalBar> dailyData) {
        List<HistoricalBar> result = new ArrayList<>();
        if (dailyData.isEmpty()) return result;

        LinkedHashMap<LocalDate, List<HistoricalBar>> grouped = new LinkedHashMap<>();
        for (HistoricalBar e : dailyData) {
            // Group by Monday of the week
            LocalDate weekStart = e.date().toLocalDate().with(DayOfWeek.MONDAY);
            grouped.computeIfAbsent(weekStart, k -> new ArrayList<>()).add(e);
        }

        for (Map.Entry<LocalDate, List<HistoricalBar>> entry : grouped.entrySet()) {
            List<HistoricalBar> bars = entry.getValue();
            HistoricalBar first = bars.get(0);
            double high = bars.stream().mapToDouble(HistoricalBar::high).max().orElse(0);
            double low = bars.stream().mapToDouble(HistoricalBar::low).min().orElse(0);
            long volume = bars.stream().mapToLong(b -> b.volume() == null ? 0L : b.volume()).sum();
            result.add(new HistoricalBar(
                    entry.getKey().atStartOfDay(),
                    first.open(), high, low,
                    bars.get(bars.size() - 1).close(),
                    volume));
        }
        return result;
    }

    private HistoricalDataResponse buildResponseFromBars(String symbol, String period, String interval,
                                                         List<HistoricalBar> bars) {
        boolean intraday = INTRADAY_INTERVALS.contains(interval);
        List<OhlcData> data = bars.stream()
                .filter(b -> b.open() != null && b.high() != null && b.low() != null && b.close() != null)
                .map(b -> new OhlcData(
                        intraday
                                ? String.valueOf(b.date().atZone(ZoneId.systemDefault()).toEpochSecond())
                                : b.date().toLocalDate().toString(),
                        b.open(),
                        b.high(),
                        b.low(),
                        b.close(),
                        b.volume()
                ))
                .collect(Collectors.toList());

        return new HistoricalDataResponse(
                symbol.toUpperCase(),
                period,
                interval,
                LocalDateTime.now().format(DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss")),
                data
        );
    }

    // ---------------------------------------------------------------- crypto

    private static boolean isCrypto(String symbol) {
        return symbol != null && symbol.toUpperCase(Locale.ROOT).endsWith("-USD");
    }

    /**
     * Full fetch for a crypto pair, from the LSE-backed repository. Same lookback clamps,
     * aggregation targets and response shape as the Postgres path, but every step works on UTC
     * epoch seconds: the bars are held that way, and going through LocalDateTime in the JVM's
     * zone (as the Postgres path does) would shift times and 4h/1wk buckets on a machine that
     * is not running in UTC.
     */
    private HistoricalDataResponse loadCryptoData(String symbol, String period, String interval) {
        String sym = symbol.toUpperCase(Locale.ROOT);
        String stored = storedIntervalFor(interval);
        LocalDateTime now = LocalDateTime.now(ZoneOffset.UTC);
        LocalDateTime cutoff = dbCutoffFor(period, now);
        LocalDateTime minCutoff = maxLookbackFor(stored, now);
        if (minCutoff != null && (cutoff == null || cutoff.isBefore(minCutoff))) {
            cutoff = minCutoff;
        }
        Long from = cutoff == null ? null : cutoff.toEpochSecond(ZoneOffset.UTC);

        boolean simulated = isSimulated(sym);
        List<CryptoLseRepository.Bar> bars = simulated
                ? syntheticCrypto.read(sym, stored, from).bars()
                : cryptoRepository.findBars(sym, stored, from);
        if (simulated) {
            logger.debug("Generated {} simulated {} crypto bars for {} (requested interval={}, period={})",
                    bars.size(), stored, sym, interval, period);
        } else {
            logger.info("Found {} {} crypto bars for {} (requested interval={}, period={})",
                    bars.size(), stored, sym, interval, period);
        }

        // Simulated only (the real path is left as it was): the lookback edge is not on a 15m/30m/
        // 4h/1wk bucket, so the first bucket would be built from part of its bars and change as
        // the edge slides. Start on a whole bucket instead.
        if (simulated) bars = dropPartialLeadingBucket(bars, interval);
        bars = aggregateCrypto(bars, stored, interval);
        bars = filterCryptoByPeriod(bars, period);
        return flag(buildCryptoResponse(sym, period, interval, bars), simulated);
    }

    /**
     * Incremental fetch for a crypto pair. The repository's series version plays the role of
     * MAX(fetched_at): it changes exactly when the held bars change (a new bar, or the developing
     * one updated), so a client that echoes the current one back already has everything. Compared
     * for equality, not order: after a restart the version starts again from the wall clock, and a
     * client holding any other value should simply get a delta.
     */
    private HistoricalDataResponse loadCryptoSince(String symbol, String interval,
                                                   long sinceEpochSeconds, Long lastFetchedEpoch) {
        String sym = symbol.toUpperCase(Locale.ROOT);
        String stored = storedIntervalFor(interval);

        // Start on the requested interval's bucket so the first (possibly developing) bar comes
        // back whole, and never reach further back than a full fetch would.
        long since = sinceEpochSeconds;
        long bucket = cryptoBucketSeconds(interval);
        if (bucket > 0) since = Math.floorDiv(since, bucket) * bucket;
        LocalDateTime minCutoff = maxLookbackFor(stored, LocalDateTime.now(ZoneOffset.UTC));
        if (minCutoff != null) since = Math.max(since, minCutoff.toEpochSecond(ZoneOffset.UTC));

        // Bars and version come from one read, so the version always describes these bars.
        // Simulated bars: the version is the clock's second, which is also how finely the developing
        // close is read, so it changes whenever the bar would.
        boolean simulated = isSimulated(sym);
        CryptoLseRepository.Series series = simulated
                ? syntheticCrypto.read(sym, stored, since)
                : cryptoRepository.read(sym, stored, since);
        Long version = series.version();
        if (version == null) {
            return flag(emptyDeltaResponse(symbol, interval, null), simulated);
        }
        if (version.equals(lastFetchedEpoch)) {
            return flag(emptyDeltaResponse(symbol, interval, version), simulated);
        }

        List<CryptoLseRepository.Bar> bars = aggregateCrypto(series.bars(), stored, interval);
        HistoricalDataResponse response = buildCryptoResponse(sym, "since", interval, bars);
        response.setLastFetched(version);
        return flag(response, simulated);
    }

    /**
     * True when this pair is answered from the simulated source: no LSE key here, the fallback is
     * on, and the pair is on the allowlist. With a key it is never true, an LSE outage included.
     */
    private boolean isSimulated(String upperSymbol) {
        return syntheticCrypto != null && !cryptoRepository.isEnabled() && syntheticCrypto.serves(upperSymbol);
    }

    private static HistoricalDataResponse flag(HistoricalDataResponse response, boolean simulated) {
        if (simulated) response.setSimulated(true);
        return response;
    }

    /** Width of an aggregated intraday bucket in seconds, 0 when the interval is served as stored. */
    private static long cryptoBucketSeconds(String interval) {
        return switch (interval) {
            case "15m" -> 900;
            case "30m" -> 1800;
            case "4h" -> 14_400;
            default -> 0;
        };
    }

    /** Drops stored bars before the first one that starts a bucket of the requested interval. */
    public static List<CryptoLseRepository.Bar> dropPartialLeadingBucket(List<CryptoLseRepository.Bar> bars,
                                                                  String requested) {
        long width = cryptoBucketSeconds(requested);
        boolean weekly = "1wk".equals(requested);
        if (width == 0 && !weekly) return bars;
        int i = 0;
        while (i < bars.size()) {
            long t = bars.get(i).t();
            boolean boundary = weekly
                    ? Instant.ofEpochSecond(t).atZone(ZoneOffset.UTC).getDayOfWeek() == DayOfWeek.MONDAY
                    : Math.floorMod(t, width) == 0;
            if (boundary) break;
            i++;
        }
        return i == 0 ? bars : bars.subList(i, bars.size());
    }

    /**
     * 15m/30m from 5m, 4h from 1h (buckets on the UTC clock), 1wk from 1d (weeks start Monday UTC).
     *
     * <p>A bucket that contains a bar built from the live tick stream ({@code Bar.live}) is kept
     * only when it is exact: its stored bars run without a hole from the bucket's start, and to
     * its end unless it is the newest bucket (still forming). Otherwise the bucket is left out,
     * so the hole between where the REST export ends and where the stream began stays a hole
     * instead of becoming a bar made from part of its time. Such a bar has volume 0, like the
     * live bars in it. Buckets of REST bars only are built as before.
     */
    private List<CryptoLseRepository.Bar> aggregateCrypto(List<CryptoLseRepository.Bar> bars,
                                                              String stored, String requested) {
        if (stored.equals(requested) || bars.isEmpty()) return bars;
        long width = cryptoBucketSeconds(requested);
        boolean weekly = "1wk".equals(requested);
        if (width == 0 && !weekly) return bars;

        LinkedHashMap<Long, List<CryptoLseRepository.Bar>> grouped = new LinkedHashMap<>();
        for (CryptoLseRepository.Bar bar : bars) {
            long key = weekly
                    ? Instant.ofEpochSecond(bar.t()).atZone(ZoneOffset.UTC).toLocalDate()
                            .with(DayOfWeek.MONDAY).atStartOfDay(ZoneOffset.UTC).toEpochSecond()
                    : Math.floorDiv(bar.t(), width) * width;
            grouped.computeIfAbsent(key, k -> new ArrayList<>()).add(bar);
        }
        long storedWidth = switch (stored) {
            case "5m" -> 300;
            case "1h" -> 3_600;
            default -> 86_400;
        };
        long bucketWidth = weekly ? 7 * 86_400 : width;
        List<CryptoLseRepository.Bar> result = new ArrayList<>(grouped.size());
        int index = 0;
        for (Map.Entry<Long, List<CryptoLseRepository.Bar>> entry : grouped.entrySet()) {
            boolean newest = ++index == grouped.size();
            List<CryptoLseRepository.Bar> group = entry.getValue();
            boolean live = group.stream().anyMatch(CryptoLseRepository.Bar::live);
            if (live && !exactBucket(group, entry.getKey(), storedWidth, bucketWidth, newest)) continue;
            double high = group.stream().mapToDouble(CryptoLseRepository.Bar::high).max().orElse(0);
            double low = group.stream().mapToDouble(CryptoLseRepository.Bar::low).min().orElse(0);
            double volume = live ? 0 : roundCoins(group.stream().mapToDouble(CryptoLseRepository.Bar::volume).sum());
            result.add(new CryptoLseRepository.Bar(entry.getKey(), group.get(0).open(), high, low,
                    group.get(group.size() - 1).close(), volume, live));
        }
        return result;
    }

    /** True when the stored bars cover the bucket from its start without a hole (and to its end, unless it is still forming). */
    private static boolean exactBucket(List<CryptoLseRepository.Bar> group, long start, long storedWidth,
                                       long bucketWidth, boolean forming) {
        long expected = start;
        for (CryptoLseRepository.Bar bar : group) {
            if (bar.t() != expected) return false;
            expected += storedWidth;
        }
        return forming || expected == start + bucketWidth;
    }

    /** Coin volumes are fractional; 8 decimals (one satoshi) keeps float noise out of the summed JSON. */
    private static double roundCoins(double volume) {
        return Math.rint(volume * 1e8) / 1e8;
    }

    /** Same rule as {@link #filterByPeriod}: the period is counted back from the most recent bar. */
    private List<CryptoLseRepository.Bar> filterCryptoByPeriod(List<CryptoLseRepository.Bar> bars,
                                                                   String period) {
        if (period.equals("max") || bars.isEmpty()) return bars;
        LocalDateTime anchor = LocalDateTime.ofEpochSecond(bars.get(bars.size() - 1).t(), 0, ZoneOffset.UTC);
        LocalDateTime cutoff = periodToCutoff(period, anchor);
        if (cutoff == null) return bars;
        long cutoffEpoch = cutoff.toEpochSecond(ZoneOffset.UTC);
        return bars.stream().filter(b -> b.t() >= cutoffEpoch).collect(Collectors.toList());
    }

    /** Intraday time = the bar's UTC epoch second; daily/weekly = its UTC date. */
    private HistoricalDataResponse buildCryptoResponse(String symbol, String period, String interval,
                                                       List<CryptoLseRepository.Bar> bars) {
        boolean intraday = INTRADAY_INTERVALS.contains(interval);
        List<OhlcData> data = bars.stream()
                .map(b -> new OhlcData(
                        intraday
                                ? String.valueOf(b.t())
                                : Instant.ofEpochSecond(b.t()).atZone(ZoneOffset.UTC).toLocalDate().toString(),
                        b.open(), b.high(), b.low(), b.close(), b.volume()))
                .collect(Collectors.toList());
        HistoricalDataResponse response = new HistoricalDataResponse(
                symbol.toUpperCase(Locale.ROOT),
                period,
                interval,
                LocalDateTime.now().format(DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss")),
                data
        );
        // Live-built bars only ever follow the stored ones, so they are a tail. The client uses
        // the count to ask again from the last stored bar, so that tail is replaced on every poll.
        int live = 0;
        while (live < bars.size() && bars.get(bars.size() - 1 - live).live()) live++;
        if (live > 0) response.setLiveBars(live);
        return response;
    }

    /**
     * What may be logged about a crypto failure. The repository's own exception carries a fixed
     * message; anything else is named by type only, so nothing from the HTTP layer reaches a log.
     */
    private static String describe(RuntimeException e) {
        return e instanceof MarketDataException
                ? e.getMessage() : e.getClass().getSimpleName();
    }

    /** One WARN a minute at most; a chart with no bars asks again every few seconds per tab. */
    private static final long CRYPTO_WARN_EVERY_MILLIS = 60_000;
    private final java.util.concurrent.atomic.AtomicLong lastCryptoWarnMillis =
            new java.util.concurrent.atomic.AtomicLong(Long.MIN_VALUE);

    /**
     * The repository reports the cause (rejected key, rate limit, ...) once and then refuses every
     * read until its pause is over, so repeating a WARN here per request would bury that line.
     */
    private void logCryptoUnavailable(String kind, String symbol, String interval, RuntimeException e) {
        long now = System.currentTimeMillis();
        long last = lastCryptoWarnMillis.get();
        if ((last == Long.MIN_VALUE || now - last >= CRYPTO_WARN_EVERY_MILLIS)
                && lastCryptoWarnMillis.compareAndSet(last, now)) {
            logger.warn("Crypto bars unavailable for {}{} {}: {} (further failures in the next minute are logged at debug)",
                    kind, symbol, interval, describe(e));
        } else {
            logger.debug("Crypto bars unavailable for {}{} {}: {}", kind, symbol, interval, describe(e));
        }
    }

    public HistoricalDataResponse getHistoricalDataFallback(String symbol, String period, String interval, Exception ex) {
        logger.warn("Circuit breaker fallback for historical data {}. Reason: {}", symbol, ex.getMessage());
        return unavailableResponse(symbol, period, interval);
    }

    private HistoricalDataResponse unavailableResponse(String symbol, String period, String interval) {
        // Preserve the chart's empty fallback while distinguishing outages for research consumers.
        HistoricalDataResponse response = new HistoricalDataResponse(
                symbol.toUpperCase(),
                period,
                interval,
                LocalDateTime.now().format(DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss")),
                List.of()
        );
        response.setUnavailable(true);
        return response;
    }
}
