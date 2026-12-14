package com.example.api_server.repository.lse;

import com.example.api_server.exception.MarketDataException;
import jakarta.annotation.PreDestroy;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.DateTimeException;
import java.time.Duration;
import java.time.Instant;
import java.time.LocalDate;
import java.time.LocalDateTime;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Flow;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicLong;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/**
 * Crypto OHLCV bars from the London Strategic Edge (LSE) data API. Crypto bars are not in Postgres.
 *
 * <p>Source: {@code GET https://download.londonstrategicedge.com/v3/export?market=crypto&symbol=BTCUSDT
 * &data=candles&timeframe=5m&from=…&to=…&format=csv}, key in the {@code X-API-Key} header. LSE
 * quotes crypto in Tether, so our {@code BTC-USD} is its {@code BTCUSDT} and prices are USDT prices.
 *
 * <p>The free plan allows 60 calls a minute (failed ones count) and a single download open at a
 * time per key, while the chart polls every few seconds per open tab. So this class never passes a
 * request through. It holds one in-memory series per (symbol, stored interval):
 * <ul>
 *   <li>the first read loads from the caller's cutoff to now in one export;</li>
 *   <li>later reads top the series up from its last bar (inclusive, so a still-forming bar is
 *       replaced), at most once per {@link #refreshWindow refresh window};</li>
 *   <li>a read that reaches further back than what is held fetches only the missing head.</li>
 * </ul>
 * All downloads run on one thread (the "one download at a time" permit), callers of a series share
 * its in-flight refresh, and only a caller whose range is not held waits for the download: a
 * top-up is awaited briefly and otherwise what is held is served (stale-while-revalidate).
 *
 * <p>The API key is a credential. It is sent only as a header, only to an https host (or this
 * machine, for tests), redirects are never followed, and nothing leaving this class (log line,
 * exception message, return value) contains it or an underlying exception message.
 */
@Component
public class CryptoLseRepository {

    /** One bar; {@code t} is the UTC epoch second of the bar start. Volume is in coins, so fractional. */
    public record Bar(long t, double open, double high, double low, double close, double volume) {}

    /**
     * What is held for a series from a cutoff on. {@code version} is null when nothing can be said
     * (crypto disabled or the request is not valid); otherwise it changes exactly when the held
     * bars change (a new bar, or the developing one updated), so a /since client that echoes it
     * back unchanged already has everything.
     */
    public record Series(List<Bar> bars, Long version) {
        static final Series NONE = new Series(List.of(), null);
    }

    public static final Set<String> INTERVALS = Set.of("1m", "5m", "1h", "1d");
    public static final String DEFAULT_BASE_URL = "https://download.londonstrategicedge.com";
    /** The pairs the frontend offers; {@code crypto.lse.symbols} replaces the list. */
    public static final String DEFAULT_SYMBOLS = "BTC-USD,ETH-USD,SOL-USD";
    /** Upper bound on the configured list, so it cannot undo the memory and budget bounds. */
    public static final int MAX_SYMBOLS = 12;

    private static final Logger logger = LoggerFactory.getLogger(CryptoLseRepository.class);
    private static final String UNAVAILABLE = "Crypto bar source unavailable";
    private static final Pattern SYMBOL = Pattern.compile("^[A-Z0-9]{1,15}-USD$");
    /** Printable ASCII without spaces: anything else cannot be a header value (or is not a key). */
    private static final Pattern KEY = Pattern.compile("^[\\x21-\\x7E]{1,256}$");
    private static final Pattern TIME = Pattern.compile(
            "^(\\d{4})-(\\d{2})-(\\d{2})[ T](\\d{2}):(\\d{2}):(\\d{2})(?:\\.\\d+)?(?:Z|\\+00:?00)?$");
    private static final Pattern DATE = Pattern.compile("^\\d{4}-\\d{2}-\\d{2}$");
    private static final Pattern ERROR_CODE = Pattern.compile("^[a-z0-9-]{1,40}$");
    private static final DateTimeFormatter STAMP = DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm:ss'Z'");
    private static final JsonMapper JSON = JsonMapper.builder().build();

    private static final Duration CONNECT_TIMEOUT = Duration.ofSeconds(5);
    /**
     * Deadline for one whole exchange: connect, headers and the complete body. LSE builds the file
     * whole before the first byte goes out, so a 50k-row cold load needs more than a blob read did.
     */
    static final Duration REQUEST_TIMEOUT = Duration.ofSeconds(30);
    /** How long a poll waits for the top-up it triggered or joined before serving what is held. */
    static final Duration TOP_UP_WAIT = Duration.ofMillis(1500);
    /** The largest cold load (5m x 6 months, ~53k rows) is about 4 MB of CSV. */
    static final int MAX_BODY_BYTES = 32 * 1024 * 1024;
    /**
     * Calls allowed in any rolling 60 s, counted when sent, successful or not. LSE's free plan
     * allows 60; 45 leaves room for clock skew between us and their window and for the user's own
     * scripts on the same key. Twelve series (3 pairs x 4 intervals) all being watched need ~20.
     */
    static final int CALLS_PER_MINUTE = 45;
    /** Back-off when a 429 names no Retry-After (LSE's own figure for a busy download slot). */
    private static final long DEFAULT_RETRY_AFTER_SECONDS = 5;
    private static final long MAX_RETRY_AFTER_SECONDS = 86_400; // rows-exhausted: until 00:00 UTC
    /**
     * Back-off for a spent daily row or weekly data allowance when LSE names no Retry-After: those
     * last until 00:00 UTC (or Monday), so asking again every few seconds only burns calls.
     */
    static final long QUOTA_RETRY_AFTER_SECONDS = 15 * 60;
    /** At most one rate-limit warning in this long; the rest are logged at debug. */
    private static final long RATE_WARN_EVERY_MILLIS = 60_000;
    /** A series whose history-limit answer could not be used is left alone this long. */
    static final long HISTORY_PAUSE_MILLIS = 10 * 60_000;
    /** A rejected key or plan is not retried on every poll: each failed call still counts. */
    private static final long AUTH_PAUSE_MILLIS = 60_000;
    private static final long AUTH_WARN_EVERY_MILLIS = 10 * 60_000;
    /** After any other failure a series is left alone this long (the chart retries after 5 s). */
    static final long FAILURE_PAUSE_MILLIS = 10_000;
    /** A series nobody has read for this long is dropped; the next read is a cold load again. */
    static final long IDLE_EVICT_MILLIS = 30 * 60_000;
    static final int MAX_SERIES = 48;
    /** Hard cap per series; the lookbacks below keep every interval well under it (~55k bars). */
    static final int MAX_BARS = 100_000;
    private static final long SWEEP_EVERY_MILLIS = 60_000;

    /** Immutable state of a series; replaced whole, so readers never see a half-merged list. */
    private record Held(List<Bar> bars, long coveredFrom, long version, long refreshedAtMillis) {}

    private static final class Entry {
        final String pair;
        final String interval;
        volatile Held held;
        volatile long lastReadMillis;
        volatile long retryAtMillis;
        /**
         * Earliest bar start the plan allows for this series (from a 403 history-limit), 0 when
         * unknown. Exports are clamped to it, so the limit is hit once, not on every read.
         */
        volatile long floorSeconds;
        /** Guarded by this: the one refresh of this series that is queued or running. */
        CompletableFuture<Void> inflight;
        /** Guarded by this: earliest cutoff a waiting caller needs, MAX_VALUE when none. */
        long wantedFrom = Long.MAX_VALUE;

        Entry(String pair, String interval) {
            this.pair = pair;
            this.interval = interval;
        }
    }

    private final String key;
    private final String base;
    /** Upper-cased symbols that may be asked of LSE; anything else is answered empty, no call. */
    private final Set<String> symbols;
    private final Clock clock;
    private final Duration requestTimeout;
    private final Duration topUpWait;
    private final int maxBodyBytes;
    private final HttpClient client = HttpClient.newBuilder()
            .connectTimeout(CONNECT_TIMEOUT)
            // The key travels in a header: never let a redirect carry it to another host.
            .followRedirects(HttpClient.Redirect.NEVER)
            .build();
    /** One thread = one download at a time for the key, across every series. */
    private final ExecutorService downloader = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "crypto-lse");
        t.setDaemon(true);
        return t;
    });
    private final Map<String, Entry> entries = new ConcurrentHashMap<>();
    private final ArrayDeque<Long> recentCalls = new ArrayDeque<>();
    private final AtomicLong backoffUntilMillis = new AtomicLong();
    private final AtomicLong lastAuthWarnMillis = new AtomicLong(Long.MIN_VALUE);
    private final AtomicLong lastRateWarnMillis = new AtomicLong(Long.MIN_VALUE);
    private final AtomicLong lastSweepMillis = new AtomicLong();

    @Autowired
    public CryptoLseRepository(@Value("${crypto.lse.api-key:}") String apiKey,
                               @Value("${crypto.lse.base-url:" + DEFAULT_BASE_URL + "}") String baseUrl,
                               @Value("${crypto.lse.symbols:" + DEFAULT_SYMBOLS + "}") String symbols) {
        this(apiKey, baseUrl, symbols, Clock.systemUTC(), REQUEST_TIMEOUT, TOP_UP_WAIT, MAX_BODY_BYTES);
    }

    public CryptoLseRepository(String apiKey, String baseUrl, Clock clock) {
        this(apiKey, baseUrl, clock, REQUEST_TIMEOUT, TOP_UP_WAIT, MAX_BODY_BYTES);
    }

    public CryptoLseRepository(String apiKey, String baseUrl, Clock clock, Duration requestTimeout,
                               Duration topUpWait, int maxBodyBytes) {
        this(apiKey, baseUrl, DEFAULT_SYMBOLS, clock, requestTimeout, topUpWait, maxBodyBytes);
    }

    /**
     * Tests shorten the timeout, choose how long a poll waits for its top-up, and cap the body.
     * {@code symbols} is a comma-separated allowlist (blank = {@link #DEFAULT_SYMBOLS}); entries
     * that are not well-formed pairs are dropped, as is anything past {@link #MAX_SYMBOLS}.
     */
    public CryptoLseRepository(String apiKey, String baseUrl, String symbols, Clock clock,
                               Duration requestTimeout, Duration topUpWait, int maxBodyBytes) {
        this.symbols = parseSymbols(symbols);
        String k = apiKey == null ? "" : apiKey.trim();
        String url = baseUrl == null || baseUrl.isBlank() ? DEFAULT_BASE_URL : baseUrl.trim().replaceAll("/+$", "");
        if (!k.isEmpty() && !KEY.matcher(k).matches()) {
            // Never echo the value: it is a credential.
            logger.warn("LSE_API_KEY is not a usable header value: the real crypto feed is OFF (simulated bars are served instead if crypto.simulated.enabled is true, otherwise none)");
            k = "";
        }
        if (!k.isEmpty() && !isAllowedBase(url)) {
            logger.warn("crypto.lse.base-url is not an https URL: the real crypto feed is OFF (simulated bars are served instead if crypto.simulated.enabled is true, otherwise none)");
            k = "";
        }
        this.key = k;
        this.base = url;
        this.clock = clock;
        this.requestTimeout = requestTimeout;
        this.topUpWait = topUpWait;
        this.maxBodyBytes = maxBodyBytes;
    }

    @PreDestroy
    void shutdown() {
        downloader.shutdownNow();
    }

    public boolean isEnabled() {
        return !key.isEmpty();
    }

    /**
     * Bars of one stored interval from the bar containing {@code fromEpochSeconds} on (the
     * interval's whole lookback when null, and never further back than it), ascending and unique
     * by t. Empty when disabled, when the symbol or interval is
     * not valid, or when LSE has nothing for the pair.
     *
     * @throws MarketDataException (503, fixed message) when the range is not held and cannot be loaded
     */
    public List<Bar> findBars(String symbol, String interval, Long fromEpochSeconds) {
        return read(symbol, interval, fromEpochSeconds).bars();
    }

    /** As {@link #findBars}, together with the series version (the /since freshness value). */
    public Series read(String symbol, String interval, Long fromEpochSeconds) {
        String pair = pair(symbol);
        if (!isEnabled() || pair == null || interval == null || !INTERVALS.contains(interval)) return Series.NONE;
        // The endpoint is public: a made-up pair must not cost one of the key's calls or a series slot.
        if (!symbols.contains(normalize(symbol))) return Series.NONE;

        long nowMillis = clock.millis();
        long from = clampFrom(interval, fromEpochSeconds, nowMillis / 1000);
        sweep(nowMillis);
        Entry entry = entries.computeIfAbsent(pair + "/" + interval, k -> new Entry(pair, interval));
        entry.lastReadMillis = nowMillis;

        // Two rounds: a caller that joins a refresh already running may find that it was started
        // before this caller's earlier cutoff was known, and then needs one of its own.
        for (int round = 0; round < 2; round++) {
            Held held = entry.held;
            boolean missing = held == null || from < held.coveredFrom();
            boolean due = !missing && nowMillis - held.refreshedAtMillis() >= refreshWindow(interval).toMillis();
            if (!missing && !due) break;
            CompletableFuture<Void> refresh = schedule(entry, from, missing);
            if (missing) {
                // Nothing to serve for this range: this is the only caller that waits for a download.
                if (refresh == null) throw new MarketDataException(UNAVAILABLE, 503);
                await(refresh, requestTimeout.plusSeconds(10), true);
            } else {
                if (refresh != null) await(refresh, topUpWait, false);
                break;
            }
        }
        Held held = entry.held;
        if (held == null || from < held.coveredFrom()) throw new MarketDataException(UNAVAILABLE, 503);
        return new Series(tail(held.bars(), from), held.version());
    }

    /**
     * How stale a held series may get before a read tops it up. Each top-up is one of the 45 calls
     * a minute, so the window is the price of freshness per series:
     * <ul>
     *   <li>1m: 20 s. The chart polls every 5 s; three calls a minute keep the forming candle moving.</li>
     *   <li>5m (also feeds 15m/30m): 30 s, two calls a minute.</li>
     *   <li>1h (also feeds 4h): 2 min. The forming hour moves little in that time.</li>
     *   <li>1d (also feeds 1wk): 10 min. Daily charts re-fetch in full once a minute; this absorbs it.</li>
     * </ul>
     * All twelve series of three pairs watched at once cost about 17 calls a minute.
     */
    static Duration refreshWindow(String interval) {
        return switch (interval) {
            case "1m" -> Duration.ofSeconds(20);
            case "5m" -> Duration.ofSeconds(30);
            case "1h" -> Duration.ofMinutes(2);
            default -> Duration.ofMinutes(10);
        };
    }

    /**
     * Furthest a series reaches back, in seconds: slightly more than the service ever asks for
     * (30 days of 1m, 6 months of 5m, 5 years of 1h), and for 1d just inside the free plan's ten
     * years. It bounds both the size of a cold export and the memory a series can take.
     */
    static long lookbackSeconds(String interval) {
        return 86_400L * switch (interval) {
            case "1m" -> 31;
            case "5m" -> 190;
            case "1h" -> 1_840;
            default -> 3_645;
        };
    }

    static long widthSeconds(String interval) {
        return switch (interval) {
            case "1m" -> 60;
            case "5m" -> 300;
            case "1h" -> 3_600;
            default -> 86_400;
        };
    }

    /** The well-formed pairs of a comma-separated list, upper-cased; the default list when none is. */
    public static Set<String> parseSymbols(String list) {
        java.util.LinkedHashSet<String> out = new java.util.LinkedHashSet<>();
        for (String source : new String[]{list == null ? "" : list, DEFAULT_SYMBOLS}) {
            for (String part : source.split(",")) {
                String sym = normalize(part.trim());
                if (sym != null && out.size() < MAX_SYMBOLS) out.add(sym);
            }
            if (!out.isEmpty()) break;
        }
        return Set.copyOf(out);
    }

    /** Upper-cased symbol if it is a well-formed crypto pair, else null. */
    static String normalize(String symbol) {
        if (symbol == null) return null;
        String upper = symbol.toUpperCase(Locale.ROOT);
        return SYMBOL.matcher(upper).matches() ? upper : null;
    }

    /**
     * LSE's name for one of our symbols: {@code BTC-USD -> BTCUSDT}. Null when the symbol is not a
     * well-formed pair; the result is only letters and digits, so it is safe in a URL.
     */
    public static String pair(String symbol) {
        String sym = normalize(symbol);
        return sym == null ? null : sym.substring(0, sym.length() - "-USD".length()) + "USDT";
    }

    /** The export URL for bars with {@code from <= t < to}. Carries no credential. */
    static String exportUrl(String base, String pair, String interval, long from, long to) {
        return base + "/v3/export?market=crypto&symbol=" + pair + "&data=candles&timeframe=" + interval
                + "&from=" + encode(stamp(from)) + "&to=" + encode(stamp(to)) + "&format=csv";
    }

    /** UTC timestamp with seconds (LSE refuses one without), T and Z so the query needs no space. */
    static String stamp(long epochSeconds) {
        return STAMP.format(LocalDateTime.ofEpochSecond(epochSeconds, 0, ZoneOffset.UTC));
    }

    private static long clampFrom(String interval, Long from, long nowSeconds) {
        long floor = nowSeconds - lookbackSeconds(interval);
        long f = from == null ? floor : Math.max(from, floor);
        // On the bar grid, so the bar containing the cutoff is included (and a 1d cutoff is a UTC day).
        long width = widthSeconds(interval);
        return Math.floorDiv(Math.min(f, nowSeconds), width) * width;
    }

    private static List<Bar> tail(List<Bar> bars, long from) {
        int lo = 0, hi = bars.size();
        while (lo < hi) {
            int mid = (lo + hi) >>> 1;
            if (bars.get(mid).t() < from) lo = mid + 1; else hi = mid;
        }
        return lo == 0 ? bars : bars.subList(lo, bars.size());
    }

    // ------------------------------------------------------------ refreshing

    /**
     * The refresh this caller should wait on: the series' queued or running one, or a new one.
     * Null when no call may be made right now (back-off after a 429 or a rejected key, or the
     * series just failed).
     */
    private CompletableFuture<Void> schedule(Entry entry, long from, boolean missing) {
        synchronized (entry) {
            if (missing) entry.wantedFrom = Math.min(entry.wantedFrom, from);
            if (entry.inflight != null) return entry.inflight;
            long now = clock.millis();
            if (now < backoffUntilMillis.get() || now < entry.retryAtMillis) return null;
            CompletableFuture<Void> refresh = new CompletableFuture<>();
            entry.inflight = refresh;
            try {
                downloader.execute(() -> run(entry, refresh));
            } catch (RejectedExecutionException shuttingDown) {
                entry.inflight = null;
                return null;
            }
            return refresh;
        }
    }

    private void run(Entry entry, CompletableFuture<Void> refresh) {
        Throwable failure = null;
        try {
            long wanted;
            synchronized (entry) {
                wanted = entry.wantedFrom;
                entry.wantedFrom = Long.MAX_VALUE;
            }
            refresh(entry, wanted);
        } catch (Throwable t) {
            failure = t;
            // Never shortens a longer pause the failure itself set (history-limit).
            entry.retryAtMillis = Math.max(entry.retryAtMillis, clock.millis() + FAILURE_PAUSE_MILLIS);
            if (!(t instanceof MarketDataException)) {
                logger.warn("LSE refresh of {} {} failed: {}", entry.pair, entry.interval, t.getClass().getSimpleName());
            }
        }
        synchronized (entry) {
            entry.inflight = null;
        }
        if (failure == null) refresh.complete(null);
        else refresh.completeExceptionally(new MarketDataException(UNAVAILABLE, 503));
    }

    /** Runs on the download thread only, so a series is never refreshed twice at once. */
    private void refresh(Entry entry, long wanted) {
        Held held = entry.held;
        long nowMillis = clock.millis();
        long now = nowMillis / 1000;
        // Exclusive upper bound, a minute ahead so a forming bar is not cut off by clock skew.
        long to = now + 60;

        if (held == null) {
            if (wanted == Long.MAX_VALUE) return; // evicted between the read and this run
            if (!permit()) throw new MarketDataException(UNAVAILABLE, 503);
            List<Bar> bars = trim(export(entry, wanted, to), entry.interval, now);
            entry.held = new Held(bars, wanted, nextVersion(null, now), nowMillis);
            return;
        }

        if (wanted < held.coveredFrom()) {
            // Only the missing head: up to the first held bar, which the exclusive bound leaves out.
            boolean empty = held.bars().isEmpty();
            long headTo = empty ? to : held.bars().get(0).t();
            List<Bar> merged = held.bars();
            if (headTo > wanted) {
                if (!permit()) throw new MarketDataException(UNAVAILABLE, 503);
                merged = merge(held.bars(), export(entry, wanted, headTo));
            }
            boolean changed = !merged.equals(held.bars());
            held = new Held(trim(merged, entry.interval, now), wanted,
                    changed ? nextVersion(held.version(), now) : held.version(),
                    empty ? nowMillis : held.refreshedAtMillis());
            entry.held = held;
        }

        if (nowMillis - held.refreshedAtMillis() < refreshWindow(entry.interval).toMillis()) return;
        // Budget spent or backing off: keep serving what is held and try on a later read.
        if (!permit()) return;
        // From the last bar inclusive: it may have been forming when it was read.
        long tailFrom = held.bars().isEmpty() ? held.coveredFrom() : held.bars().get(held.bars().size() - 1).t();
        // A daily bar is stamped with its session date, but LSE's own "time" for it can differ
        // (its docs show a first-trade time), and whether the export filters on that time is not
        // documented. Asking from one day earlier costs one extra row and cannot miss the forming
        // day either way; merge() de-duplicates.
        if ("1d".equals(entry.interval) && !held.bars().isEmpty()) tailFrom -= 86_400;
        List<Bar> merged = merge(held.bars(), export(entry, tailFrom, to));
        boolean changed = !merged.equals(held.bars());
        long floor = now - lookbackSeconds(entry.interval) - 86_400;
        entry.held = new Held(trim(merged, entry.interval, now), Math.max(held.coveredFrom(), floor),
                changed ? nextVersion(held.version(), now) : held.version(), nowMillis);
    }

    /**
     * Epoch seconds of the change, pushed forward if needed so it is never reused. Wall-clock based
     * rather than a counter so a value a browser kept from before a restart does not collide with
     * a fresh one.
     */
    private static long nextVersion(Long previous, long nowSeconds) {
        return previous == null ? nowSeconds : Math.max(previous + 1, nowSeconds);
    }

    /** Both ascending and unique by t; on the same t the bar from {@code fresh} wins. */
    static List<Bar> merge(List<Bar> held, List<Bar> fresh) {
        if (fresh.isEmpty()) return held;
        if (held.isEmpty()) return fresh;
        List<Bar> out = new ArrayList<>(held.size() + fresh.size());
        int i = 0, j = 0;
        while (i < held.size() || j < fresh.size()) {
            if (j == fresh.size()) out.add(held.get(i++));
            else if (i == held.size()) out.add(fresh.get(j++));
            else if (held.get(i).t() < fresh.get(j).t()) out.add(held.get(i++));
            else if (held.get(i).t() > fresh.get(j).t()) out.add(fresh.get(j++));
            else {
                out.add(fresh.get(j++));
                i++;
            }
        }
        return List.copyOf(out);
    }

    /** Drops bars older than the interval's lookback (plus a day of slack) and enforces the hard cap. */
    private static List<Bar> trim(List<Bar> bars, String interval, long nowSeconds) {
        List<Bar> kept = tail(bars, nowSeconds - lookbackSeconds(interval) - 86_400);
        if (kept.size() > MAX_BARS) kept = kept.subList(kept.size() - MAX_BARS, kept.size());
        return kept.size() == bars.size() ? bars : List.copyOf(kept);
    }

    private static void await(CompletableFuture<Void> refresh, Duration limit, boolean required) {
        try {
            refresh.get(limit.toMillis(), TimeUnit.MILLISECONDS);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            if (required) throw new MarketDataException(UNAVAILABLE, 503);
        } catch (ExecutionException | TimeoutException e) {
            // The refresh logged its own failure; a slow one keeps running for the next caller.
            if (required) throw new MarketDataException(UNAVAILABLE, 503);
        }
    }

    /** True, and the call is counted, when one more call fits the budget and no back-off is running. */
    private boolean permit() {
        long now = clock.millis();
        if (now < backoffUntilMillis.get()) return false;
        synchronized (recentCalls) {
            while (!recentCalls.isEmpty() && now - recentCalls.peekFirst() >= 60_000) recentCalls.pollFirst();
            if (recentCalls.size() >= CALLS_PER_MINUTE) return false;
            recentCalls.addLast(now);
            return true;
        }
    }

    /** Forgets series nobody reads any more, and the least recently read ones past {@link #MAX_SERIES}. */
    private void sweep(long nowMillis) {
        long last = lastSweepMillis.get();
        boolean crowded = entries.size() >= MAX_SERIES;
        if (!crowded && nowMillis - last < SWEEP_EVERY_MILLIS) return;
        if (!lastSweepMillis.compareAndSet(last, nowMillis)) return;
        entries.values().removeIf(e -> nowMillis - e.lastReadMillis >= IDLE_EVICT_MILLIS && idle(e));
        if (entries.size() >= MAX_SERIES) {
            entries.values().stream()
                    .filter(CryptoLseRepository::idle)
                    .sorted(Comparator.comparingLong(e -> e.lastReadMillis))
                    .limit(entries.size() - MAX_SERIES + 1L)
                    .toList()
                    .forEach(e -> entries.values().remove(e));
        }
    }

    private static boolean idle(Entry entry) {
        synchronized (entry) {
            return entry.inflight == null;
        }
    }

    // ------------------------------------------------------------------ HTTP

    /**
     * One export, parsed. Empty when LSE has no rows for the selection (404). The caller has
     * already taken a {@link #permit}.
     */
    private List<Bar> export(Entry entry, long from, long to) {
        String what = entry.pair + " " + entry.interval;
        // A history limit learnt earlier: do not ask below it again.
        from = Math.max(from, entry.floorSeconds);
        if (from >= to) return List.of();
        HttpResponse<byte[]> response = get(exportUrl(base, entry.pair, entry.interval, from, to), what);
        int status = response.statusCode();
        if (status == 403 && "history-limit".equals(errorCode(response.body()))) {
            // The plan does not reach that far back. Not a key problem and not other series'
            // problem: remember where it does reach for this series and take that, once.
            Long earliest = earliest(response.body());
            if (earliest == null || earliest <= from) {
                entry.retryAtMillis = clock.millis() + HISTORY_PAUSE_MILLIS;
                logger.warn("LSE history limit for {} from {}, and its answer names no usable earliest time: "
                        + "leaving this series alone for {} min", what, stamp(from), HISTORY_PAUSE_MILLIS / 60_000);
                throw new MarketDataException(UNAVAILABLE, 503);
            }
            entry.floorSeconds = earliest;
            logger.info("LSE history limit for {}: reading from {}", what, stamp(earliest));
            if (earliest >= to) return List.of(); // nothing in this range is in the plan
            if (!permit()) throw new MarketDataException(UNAVAILABLE, 503); // clamped on the next try
            from = earliest;
            response = get(exportUrl(base, entry.pair, entry.interval, from, to), what);
            status = response.statusCode();
        }
        if (status == 200) {
            try {
                List<Bar> bars = parseCsv(response.body(), entry.interval);
                logger.debug("LSE {} from {}: {} bars", what, stamp(from), bars.size());
                return bars;
            } catch (IOException | RuntimeException e) {
                logger.warn("LSE {} answered an unreadable file ({})", what, e.getClass().getSimpleName());
                throw new MarketDataException(UNAVAILABLE, 503);
            }
        }
        if (status == 404) return List.of(); // symbol-unknown / data-unavailable: nothing stored
        String code = errorCode(response.body());
        Long retryAfter = retryAfter(response);
        if (status == 429 || (status == 503 && retryAfter != null)) {
            // 503 exports-busy carries Retry-After too (LSE's queue is full): the same global
            // back-off, or every other series would keep knocking and each refusal counts as a call.
            long seconds = retryAfter != null ? retryAfter
                    : "rows-exhausted".equals(code) || "allowance-exhausted".equals(code)
                            ? QUOTA_RETRY_AFTER_SECONDS : DEFAULT_RETRY_AFTER_SECONDS;
            long now = clock.millis();
            backoffUntilMillis.accumulateAndGet(now + seconds * 1000, Math::max);
            long last = lastRateWarnMillis.get();
            if ((last == Long.MIN_VALUE || now - last >= RATE_WARN_EVERY_MILLIS)
                    && lastRateWarnMillis.compareAndSet(last, now)) {
                logger.warn("LSE rate limit (HTTP {} {}): no calls for {} s, serving held crypto bars", status, code, seconds);
            } else {
                logger.debug("LSE rate limit (HTTP {} {}): no calls for {} s", status, code, seconds);
            }
        } else if (status == 401 || status == 403) {
            long now = clock.millis();
            backoffUntilMillis.accumulateAndGet(now + AUTH_PAUSE_MILLIS, Math::max);
            long last = lastAuthWarnMillis.get();
            if ((last == Long.MIN_VALUE || now - last >= AUTH_WARN_EVERY_MILLIS)
                    && lastAuthWarnMillis.compareAndSet(last, now)) {
                logger.warn("LSE refused the crypto request (HTTP {} {}): check that LSE_API_KEY is set to a "
                        + "valid key whose plan includes the crypto market", status, code);
            }
        } else {
            logger.warn("LSE {} answered HTTP {} ({})", what, status, code);
        }
        throw new MarketDataException(UNAVAILABLE, 503);
    }

    /** The "code" of an LSE error body if it looks like one of theirs, else "unknown". Never the message. */
    private static String errorCode(byte[] body) {
        try {
            JsonNode code = JSON.readTree(body).get("code");
            if (code != null && code.isString() && ERROR_CODE.matcher(code.asString()).matches()) return code.asString();
        } catch (RuntimeException notJson) {
            // fall through
        }
        return "unknown";
    }

    /** The "earliest" of a history-limit body as epoch seconds (a date or a timestamp), or null. */
    private static Long earliest(byte[] body) {
        try {
            JsonNode node = JSON.readTree(body).get("earliest");
            if (node == null || !node.isString()) return null;
            String text = node.asString().trim();
            // The day after a bare date, to be safely inside the limit.
            if (DATE.matcher(text).matches()) return LocalDate.parse(text).plusDays(1).atStartOfDay(ZoneOffset.UTC).toEpochSecond();
            Long t = parseTime(text);
            return t == null ? null : t + 1;
        } catch (RuntimeException e) {
            return null;
        }
    }

    /** Seconds LSE asks us to wait (Retry-After header, else the body's retry_after), or null. */
    private static Long retryAfter(HttpResponse<byte[]> response) {
        Double seconds = null;
        try {
            String header = response.headers().firstValue("Retry-After").orElse(null);
            if (header != null) {
                seconds = Double.parseDouble(header.trim());
            } else {
                JsonNode body = JSON.readTree(response.body()).get("retry_after");
                if (body != null && body.isNumber()) seconds = body.doubleValue();
            }
        } catch (RuntimeException e) {
            // not a number of seconds, or not a JSON body
        }
        if (seconds == null || !Double.isFinite(seconds)) return null;
        return Math.max(1, Math.min((long) Math.ceil(seconds), MAX_RETRY_AFTER_SECONDS));
    }

    /**
     * Parses an LSE candle CSV. Columns are found by header name ({@code time, open, high, low,
     * close, volume}; {@code trades} and anything else is ignored). {@code time} is a UTC
     * {@code YYYY-MM-DD HH:MM:SS}, optionally with a fraction, a T or a trailing Z. Daily files
     * carry the session's {@code date} as well, and a daily bar is stamped with that date at
     * 00:00 UTC whatever its time says. Rows that do not parse to finite numbers are skipped; the
     * rest come back ascending and unique by t (the last row for a t wins).
     */
    public static List<Bar> parseCsv(byte[] body, String interval) throws IOException {
        String text = new String(body, StandardCharsets.UTF_8);
        if (!text.isEmpty() && text.charAt(0) == '﻿') text = text.substring(1);
        String[] lines = text.split("\\r?\\n");
        if (text.isBlank()) return List.of();
        List<String> header = splitCsv(lines[0]);
        int time = -1, open = -1, high = -1, low = -1, close = -1, volume = -1, date = -1;
        for (int i = 0; i < header.size(); i++) {
            switch (header.get(i).trim().toLowerCase(Locale.ROOT)) {
                case "time" -> time = i;
                case "open" -> open = i;
                case "high" -> high = i;
                case "low" -> low = i;
                case "close" -> close = i;
                case "volume" -> volume = i;
                case "date" -> date = i;
                default -> { }
            }
        }
        if (time < 0 || open < 0 || high < 0 || low < 0 || close < 0) throw new IOException("Not a candle file");
        boolean daily = "1d".equals(interval);
        TreeMap<Long, Bar> bars = new TreeMap<>();
        for (int n = 1; n < lines.length; n++) {
            if (lines[n].isBlank()) continue;
            List<String> row = splitCsv(lines[n]);
            Long t = daily && date >= 0 ? parseDate(cell(row, date)) : null;
            if (t == null) {
                t = parseTime(cell(row, time));
                if (t != null && daily) t = Math.floorDiv(t, 86_400L) * 86_400L;
            }
            double o = number(cell(row, open)), h = number(cell(row, high)),
                    l = number(cell(row, low)), c = number(cell(row, close));
            if (t == null || t < 0 || t > 4_102_444_800L
                    || !Double.isFinite(o) || !Double.isFinite(h) || !Double.isFinite(l) || !Double.isFinite(c)) {
                continue;
            }
            double v = volume < 0 ? 0 : number(cell(row, volume));
            if (!Double.isFinite(v) || v < 0) v = 0;
            bars.put(t, new Bar(t, o, h, l, c, v));
        }
        return List.copyOf(bars.values());
    }

    /** Fields of one CSV line; double quotes may wrap a field and are doubled inside one. */
    static List<String> splitCsv(String line) {
        List<String> out = new ArrayList<>();
        StringBuilder field = new StringBuilder();
        boolean quoted = false;
        for (int i = 0; i < line.length(); i++) {
            char ch = line.charAt(i);
            if (quoted) {
                if (ch != '"') field.append(ch);
                else if (i + 1 < line.length() && line.charAt(i + 1) == '"') {
                    field.append('"');
                    i++;
                } else quoted = false;
            } else if (ch == '"') {
                quoted = true;
            } else if (ch == ',') {
                out.add(field.toString());
                field.setLength(0);
            } else {
                field.append(ch);
            }
        }
        out.add(field.toString());
        return out;
    }

    private static String cell(List<String> row, int index) {
        return index < row.size() ? row.get(index).trim() : "";
    }

    private static double number(String cell) {
        if (cell.isEmpty()) return Double.NaN;
        try {
            return Double.parseDouble(cell);
        } catch (NumberFormatException e) {
            return Double.NaN;
        }
    }

    private static Long parseTime(String cell) {
        Matcher m = TIME.matcher(cell);
        if (!m.matches()) return null;
        try {
            return LocalDateTime.of(Integer.parseInt(m.group(1)), Integer.parseInt(m.group(2)),
                    Integer.parseInt(m.group(3)), Integer.parseInt(m.group(4)), Integer.parseInt(m.group(5)),
                    Integer.parseInt(m.group(6))).toEpochSecond(ZoneOffset.UTC);
        } catch (DateTimeException e) {
            return null;
        }
    }

    private static Long parseDate(String cell) {
        if (!DATE.matcher(cell).matches()) return null;
        try {
            return LocalDate.parse(cell).atStartOfDay(ZoneOffset.UTC).toEpochSecond();
        } catch (DateTimeException e) {
            return null;
        }
    }

    /**
     * The response of one GET, body size-capped. {@code what} is the only thing that may be logged.
     *
     * <p>The deadline covers the whole exchange. {@link HttpRequest#timeout} alone stops at the
     * response headers, so a connection that stalls mid-body would otherwise hold the download
     * thread (and with it every series) for good; here the body is collected asynchronously and
     * the exchange is cancelled at the deadline.
     */
    private HttpResponse<byte[]> get(String url, String what) {
        CompletableFuture<HttpResponse<byte[]>> call = null;
        try {
            HttpRequest request = HttpRequest.newBuilder(URI.create(url))
                    .timeout(requestTimeout)
                    .header("X-API-Key", key)
                    .header("Accept", "text/csv, application/json")
                    .GET().build();
            call = client.sendAsync(request, info -> new CappedBody(maxBodyBytes));
            return call.get(requestTimeout.toMillis(), TimeUnit.MILLISECONDS);
        } catch (InterruptedException e) {
            call.cancel(true);
            Thread.currentThread().interrupt();
            throw unavailable(what, e);
        } catch (TimeoutException e) {
            call.cancel(true); // drops the connection
            throw unavailable(what, e);
        } catch (ExecutionException e) {
            throw unavailable(what, e.getCause() instanceof Exception cause ? cause : e);
        } catch (RuntimeException e) {
            throw unavailable(what, e);
        }
    }

    /** Collects a response body in memory and fails the exchange once it exceeds {@code limit} bytes. */
    private static final class CappedBody implements HttpResponse.BodySubscriber<byte[]> {
        private final int limit;
        private final CompletableFuture<byte[]> result = new CompletableFuture<>();
        private final ByteArrayOutputStream buffer = new ByteArrayOutputStream();
        private Flow.Subscription subscription;

        CappedBody(int limit) {
            this.limit = limit;
        }

        @Override public CompletionStage<byte[]> getBody() {
            return result;
        }

        @Override public void onSubscribe(Flow.Subscription s) {
            subscription = s;
            s.request(Long.MAX_VALUE);
        }

        @Override public void onNext(List<ByteBuffer> items) {
            if (result.isDone()) return;
            for (ByteBuffer item : items) {
                if (buffer.size() + item.remaining() > limit) {
                    subscription.cancel();
                    result.completeExceptionally(new IOException("Export too large"));
                    return;
                }
                byte[] chunk = new byte[item.remaining()];
                item.get(chunk);
                buffer.write(chunk, 0, chunk.length);
            }
        }

        @Override public void onError(Throwable error) {
            result.completeExceptionally(error);
        }

        @Override public void onComplete() {
            result.complete(buffer.toByteArray());
        }
    }

    /**
     * Logs the series and the exception type only. The message and cause are dropped on purpose:
     * nothing from the HTTP layer is trusted to stay clear of the request headers.
     */
    private static MarketDataException unavailable(String what, Exception e) {
        logger.warn("LSE {} failed: {}", what, e.getClass().getSimpleName());
        return new MarketDataException(UNAVAILABLE, 503);
    }

    /** https anywhere; plain http only towards this machine (tests). */
    private static boolean isAllowedBase(String url) {
        try {
            URI uri = URI.create(url);
            String host = uri.getHost();
            if (host == null || uri.getRawQuery() != null || uri.getRawUserInfo() != null) return false;
            if ("https".equalsIgnoreCase(uri.getScheme())) return true;
            return "http".equalsIgnoreCase(uri.getScheme())
                    && (host.equals("127.0.0.1") || host.equals("localhost"));
        } catch (RuntimeException e) {
            return false;
        }
    }

    private static String encode(String value) {
        return URLEncoder.encode(value, StandardCharsets.UTF_8);
    }
}
