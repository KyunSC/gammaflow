package com.example.api_server.repository.lse;

import jakarta.annotation.PreDestroy;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.WebSocket;
import java.nio.ByteBuffer;
import java.time.Clock;
import java.time.DateTimeException;
import java.time.Duration;
import java.time.Instant;
import java.time.LocalDateTime;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.TreeMap;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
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
 * Live crypto ticks from London Strategic Edge's WebSocket feed, so the live edge of a crypto
 * chart comes from the same vendor as its history ({@link CryptoLseRepository}).
 *
 * <p>Protocol (the vendor's own client, lse/client.py): connect to the bare socket URL with no
 * credential, wait for the server's first message ("welcome"), send
 * {@code {"action":"auth","api_key":…}}, receive {@code "authenticated"} with {@code tier} and the
 * {@code symbols} catalogue, then {@code {"action":"subscribe","symbol":…}} per symbol. Data is
 * {@code "tick"} messages only ({@code symbol, price, bid, ask, volume, ts}); there are no candles.
 * {@code {"action":"ping"}} goes out every 25 s.
 *
 * <p>What is kept, per pair: the last tick, and UTC one-minute bars built from the ticks' own
 * timestamps (about three days of them). Nothing is invented: a minute without ticks has no bar,
 * and each bar remembers whether it was seen from its first second ({@code fromStart}) and whether
 * the connection held until a later bar began ({@code unbroken}). A tick's {@code volume} is that
 * trade's size in coins (per trade, not cumulative: measured 2026-12-14, a minute's summed tick
 * volume x 1e8 is the export candle's volume exactly), so a bar's volume is the sum of its ticks'.
 *
 * <p>Lifecycle: nothing is connected until the first crypto request ({@link #touch}); the socket
 * is closed again once no crypto request has arrived for {@link #IDLE_MILLIS}, and on shutdown.
 * One connection at a time. Every protocol step runs on one thread. A connection that drops is
 * retried after 3 s, doubling to a minute; a refused key (or any error before authentication) is
 * latched as fatal and only retried after {@link #FATAL_PAUSE_MILLIS}.
 *
 * <p>The API key is a credential: it appears in the auth frame and nowhere else. Log lines, the
 * status map and exceptions carry fixed words, server error <em>codes</em> and exception class
 * names only, never a server message or an exception message.
 */
@Component
public class CryptoLseStream {

    public static final String DEFAULT_URL = "wss://london-ws.londonstrategicedge.com";

    /** The newest tick of a pair; {@code epochSeconds} is the tick's own time, not its arrival. */
    public record Tick(double price, long epochSeconds, long epochMillis) {}

    /**
     * One UTC minute built from ticks; {@code t} is the epoch second of its start.
     * {@code fromStart}: an earlier minute was already streaming on the same connection, so the
     * open is the minute's first trade. {@code unbroken}: no disconnect while it was the newest bar.
     * {@code volume}: the summed sizes of its trades, in coins at 8 decimals.
     */
    public record Minute(long t, double open, double high, double low, double close, double volume,
                         boolean fromStart, boolean unbroken) {
        public Minute(long t, double open, double high, double low, double close, boolean fromStart, boolean unbroken) {
            this(t, open, high, low, close, 0, fromStart, unbroken);
        }

        /** Exact as far as the feed tells: usable as part of a coarser bar. */
        public boolean whole() {
            return fromStart && unbroken;
        }
    }

    enum State { OFF, IDLE, CONNECTING, AUTHENTICATED, WAITING, FATAL }

    static final long PING_MILLIS = 25_000;
    /** No crypto request for this long: the socket is closed until the next one. */
    static final long IDLE_MILLIS = 15 * 60_000;
    /** Connect, welcome and authentication together must take no longer than this. */
    static final long CONNECT_DEADLINE_MILLIS = 20_000;
    /**
     * No message at all (no pong, no tick) for this long while authenticated means the connection
     * is dead: a healthy one answers a ping every 25 s, so three in a row went unanswered.
     */
    static final long STALL_MILLIS = 90_000;
    /**
     * A tick is a live price only while its connection is authenticated and it arrived no longer
     * ago than this. Older, or from a connection that is gone, there is no live price.
     */
    static final long MAX_TICK_AGE_MILLIS = 120_000;
    static final long BACKOFF_MIN_MILLIS = 3_000;
    static final long BACKOFF_MAX_MILLIS = 60_000;
    /** A connection that stayed authenticated this long resets the back-off. */
    static final long STABLE_MILLIS = 30_000;
    /** A fatal refusal is tried again only after this long, and only when crypto is requested. */
    static final long FATAL_PAUSE_MILLIS = 30 * 60_000;
    private static final long FATAL_WARN_EVERY_MILLIS = 10 * 60_000;
    /** An unlisted symbol spelling that draws neither an ack nor a tick gives way to the next one. */
    static final long SUBSCRIBE_WAIT_MILLIS = 10_000;
    static final int MAX_MINUTES = 3 * 1_440;
    /** One text message, fragments joined. Larger ones are dropped (their head is still inspected). */
    static final int MAX_MESSAGE_CHARS = 8 * 1024 * 1024;
    private static final int SNIFF_CHARS = 4_096;
    /**
     * A tick stamped further ahead of this machine's clock than this is not believed (ticks arrive
     * about 0.2 s after their own time). Well under a minute on purpose: a tick can then open the
     * next minute at most this early, and ticks of the current minute are still placed.
     */
    static final long FUTURE_SLACK_MILLIS = 10_000;
    private static final Duration SEND_TIMEOUT = Duration.ofSeconds(5);
    private static final Duration CONNECT_TIMEOUT = Duration.ofSeconds(10);
    private static final int RECENT_TICKS = 40;
    private static final java.util.Set<String> FATAL_CODES = java.util.Set.of("INVALID_KEY", "MISSING_KEY", "QUOTA_EXCEEDED");

    private static final Logger logger = LoggerFactory.getLogger(CryptoLseStream.class);
    private static final JsonMapper JSON = JsonMapper.builder().build();
    private static final Pattern KEY = Pattern.compile("^[\\x21-\\x7E]{1,256}$");
    private static final Pattern CODE = Pattern.compile("^[A-Za-z0-9_-]{1,40}$");
    private static final Pattern PLAIN_TIME = Pattern.compile(
            "^(\\d{4}-\\d{2}-\\d{2})[ T](\\d{2}:\\d{2}:\\d{2})(\\.\\d{1,9})?$");
    private static final Pattern SNIFF_TYPE = Pattern.compile("\"type\"\\s*:\\s*\"([A-Za-z_]{1,30})\"");
    private static final Pattern SNIFF_TIER = Pattern.compile("\"tier\"\\s*:\\s*\"([^\"]{0,40})\"");

    /** One minute while it is built. Guarded by its {@link Pair}. */
    private static final class Building {
        final long t;
        double open, high, low, close;
        long firstMillis, lastMillis;
        boolean fromStart;
        boolean broken;
        /** Summed trade sizes in coins; a tick without a usable size adds nothing. */
        double coins;
        // Tick volume as sent, for the status page.
        int ticks, volumeMissing;
        double volumeSum, volumeFirst = Double.NaN, volumeLast = Double.NaN, volumeMin = Double.NaN, volumeMax = Double.NaN;
        boolean volumeNonDecreasing = true, volumeIntegers = true;

        Building(long t, double price, long millis) {
            this.t = t;
            open = high = low = close = price;
            firstMillis = lastMillis = millis;
        }
    }

    private record RawTick(long epochMillis, long arrivedMillis, double price, String volume, String bid, String ask) {}

    private static final class Pair {
        final String pair;
        volatile boolean wanted;
        volatile long wantedSinceMillis;
        // Connection-scoped; session thread only (volatile for the status page).
        List<String> candidates = List.of();
        int candidate = -1;
        volatile String streamSymbol;
        volatile boolean confirmed;
        volatile boolean exhausted;
        long sentAtMillis;
        /** Order of the subscribe frames on this connection: the server answers them in order. */
        long sentOrder;
        long connectionTicks;
        long connectionFirstMinute = Long.MIN_VALUE;
        // Data; guarded by this.
        final TreeMap<Long, Building> minutes = new TreeMap<>();
        final ArrayDeque<RawTick> recent = new ArrayDeque<>();
        Tick last;
        long lastArrivedMillis;
        /** When {@link #last} arrived, by our clock. */
        long lastAcceptedMillis;
        long ticks, replayed, badPrice, badTime, stale, future;
        long changes;

        Pair(String pair) {
            this.pair = pair;
        }
    }

    private final String key;
    private final URI uri;
    private final Clock clock;
    private final long housekeepMillis;
    /** REST-style pair (BTCUSDT) -> state, for every allowlisted symbol. Fixed after construction. */
    private final Map<String, Pair> pairs = new LinkedHashMap<>();
    /** Alphanumeric upper-case stream spelling -> pair: BTCUSDT and BTCUSD both mean BTCUSDT. */
    private final Map<String, Pair> byForm = new HashMap<>();
    private final ScheduledExecutorService session;

    private volatile boolean on;
    private volatile String offReason;
    private volatile boolean closing;
    private volatile State state;
    private volatile String fatalCode;
    private volatile long fatalUntilMillis;
    private volatile String tier;
    private volatile String lastErrorCode;
    private volatile String lastLoss;
    private volatile long reconnects;
    private volatile long connects;
    private volatile long lastTouchMillis;
    private volatile long connectStartedMillis;
    private volatile long authenticatedAtMillis;
    private volatile long lastInboundMillis;
    private volatile int catalogueSize = -1;
    private volatile int catalogueCrypto = -1;
    private volatile long unmappedTicks;
    private volatile long malformed;
    private volatile long oversized;
    private final List<String> unmappedSymbols = new java.util.concurrent.CopyOnWriteArrayList<>();
    private final AtomicLong lastFatalWarnMillis = new AtomicLong(Long.MIN_VALUE);

    // Session thread only.
    // Volatile only so shutdown() can close them from its own thread if the session thread is stuck.
    private volatile HttpClient client;
    private volatile WebSocket socket;
    private long generation;
    private boolean greeted;
    private long lastPingMillis;
    private long backoffMillis = BACKOFF_MIN_MILLIS;
    private long reconnectAtMillis;
    private long subscribeOrder;
    /** Crypto rows of the catalogue by alphanumeric form; rows without a category in the second map. */
    private Map<String, String> catalogue = Map.of();
    private Map<String, String> uncategorised = Map.of();

    @Autowired
    public CryptoLseStream(@Value("${crypto.lse.api-key:}") String apiKey,
                           @Value("${crypto.lse.stream-url:" + DEFAULT_URL + "}") String url,
                           @Value("${crypto.lse.stream-enabled:true}") boolean enabled,
                           @Value("${crypto.lse.symbols:" + CryptoLseRepository.DEFAULT_SYMBOLS + "}") String symbols) {
        this(apiKey, url, enabled, symbols, Clock.systemUTC(), 1_000);
    }

    /** Tests inject the clock every deadline is read from, and how often the deadlines are checked. */
    public CryptoLseStream(String apiKey, String url, boolean enabled, String symbols, Clock clock,
                           long housekeepMillis) {
        this.clock = clock;
        this.housekeepMillis = Math.max(1, housekeepMillis);
        String k = apiKey == null ? "" : apiKey.trim();
        String u = url == null || url.isBlank() ? DEFAULT_URL : url.trim();
        URI parsed = allowedUrl(u);
        String reason = null;
        if (!enabled) reason = "disabled";
        else if (k.isEmpty() || !KEY.matcher(k).matches()) reason = "no-key";
        else if (parsed == null) {
            reason = "bad-url";
            logger.warn("crypto.lse.stream-url is not a wss URL: the live crypto feed is OFF (bars still come from the REST export)");
        }
        this.key = reason == null ? k : "";
        this.uri = parsed;
        for (String symbol : CryptoLseRepository.parseSymbols(symbols)) {
            String pair = CryptoLseRepository.pair(symbol);
            if (pair == null) continue;
            Pair p = new Pair(pair);
            pairs.put(pair, p);
            byForm.put(pair, p);
            byForm.putIfAbsent(pair.substring(0, pair.length() - 1), p); // BTCUSD
        }
        this.on = reason == null;
        this.offReason = reason;
        this.state = on ? State.IDLE : State.OFF;
        if (on) {
            ScheduledThreadPoolExecutor executor = new ScheduledThreadPoolExecutor(1, r -> {
                Thread t = new Thread(r, "crypto-lse-stream");
                t.setDaemon(true);
                return t;
            });
            executor.setRemoveOnCancelPolicy(true);
            executor.setExecuteExistingDelayedTasksAfterShutdownPolicy(false);
            this.session = executor;
            executor.scheduleWithFixedDelay(this::housekeepSafely, this.housekeepMillis, this.housekeepMillis,
                    TimeUnit.MILLISECONDS);
        } else {
            this.session = null;
        }
    }

    // ------------------------------------------------------------------ API

    /** True when the stream may be used: switched on, a usable key, a wss URL, and REST enabled. */
    public boolean isOn() {
        return on && !closing;
    }

    /**
     * The REST repository is not enabled, so nothing may stream either. Called once by the
     * repository that owns this stream; there is no way back on.
     */
    void switchOff(String reason) {
        if (!on) return;
        on = false;
        offReason = reason;
        shutdown();
        state = State.OFF;
    }

    /**
     * A crypto request for {@code pair} (the REST spelling, {@code BTCUSDT}) just arrived: keeps
     * the connection alive, opens it when there is none, and subscribes the pair. Never blocks.
     */
    public void touch(String pair) {
        if (!isOn()) return;
        Pair p = pairs.get(pair);
        if (p == null) return;
        long now = clock.millis();
        lastTouchMillis = now;
        boolean added = !p.wanted;
        if (added) p.wantedSinceMillis = now;
        p.wanted = true;
        State s = state;
        if (s == State.IDLE || (s == State.FATAL && now >= fatalUntilMillis) || (added && s == State.AUTHENTICATED)) {
            submit(this::reconcile);
        }
    }

    /**
     * The newest tick of a pair while it is a live price: the stream is authenticated and the tick
     * arrived within {@link #MAX_TICK_AGE_MILLIS}. Null otherwise (nothing received, the connection
     * closed, refused, waiting to reconnect, or silent), so a price never outlives its connection.
     */
    public Tick lastTick(String pair) {
        Pair p = pairs.get(pair);
        if (p == null) return null;
        synchronized (p) {
            return fresh(p);
        }
    }

    /** Caller holds {@code p}. */
    private Tick fresh(Pair p) {
        if (p.last == null || state != State.AUTHENTICATED || !isOn()) return null;
        return clock.millis() - p.lastAcceptedMillis <= MAX_TICK_AGE_MILLIS ? p.last : null;
    }

    /**
     * As {@link #lastTick}, waiting up to {@code maxMillis} for the first tick when the connection
     * was opened, or the pair first asked for, in the last few seconds (the dashboard's first
     * request wakes the stream). A stream that is refused, waiting to reconnect or silent for
     * longer is not waited for.
     */
    public Tick awaitTick(String pair, long maxMillis) {
        Pair p = pairs.get(pair);
        if (p == null) return null;
        long deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(maxMillis);
        synchronized (p) {
            while (fresh(p) == null) {
                State s = state;
                // IDLE with a request just made: the connect it asked for has not started yet.
                boolean starting = isOn() && (s == State.IDLE && p.wanted
                        || (s == State.CONNECTING || s == State.AUTHENTICATED)
                                && clock.millis() - Math.max(connectStartedMillis, p.wantedSinceMillis) < 10_000);
                long left = TimeUnit.NANOSECONDS.toMillis(deadline - System.nanoTime());
                if (!starting || left <= 0) break;
                try {
                    p.wait(Math.min(left, 100));
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                    break;
                }
            }
            return fresh(p);
        }
    }

    /** What {@link #minutes} returns: the bars, ascending, and a counter that moves when they change. */
    public record Live(List<Minute> minutes, long changes) {
        static final Live NONE = new Live(List.of(), 0);
    }

    /** A snapshot of the live-built minutes of a pair. */
    public Live minutes(String pair) {
        Pair p = pairs.get(pair);
        if (p == null) return Live.NONE;
        synchronized (p) {
            if (p.minutes.isEmpty()) return new Live(List.of(), p.changes);
            List<Minute> out = new ArrayList<>(p.minutes.size());
            for (Building b : p.minutes.values()) {
                out.add(new Minute(b.t, b.open, b.high, b.low, b.close, CryptoLseRepository.roundCoins(b.coins), b.fromStart, !b.broken));
            }
            return new Live(out, p.changes);
        }
    }

    @PreDestroy
    void shutdown() {
        if (closing) return;
        closing = true;
        ScheduledExecutorService executor = session;
        if (executor == null) return;
        // On the session thread, so it cannot race a connect; awaited, so a restarted application
        // context (devtools) opens its socket only after this one is gone.
        try {
            executor.submit(() -> {
                generation++;
                closeSocket("shutdown");
                closeClient();
            }).get(3, TimeUnit.SECONDS);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        } catch (Exception e) {
            // rejected, failed or too slow (the session thread may be blocked in a send): closed below
        }
        // Not left to the queued task: if it never ran, the socket would stay open in this JVM
        // while a restarted context opens a second one on the same key.
        WebSocket ws = socket;
        socket = null;
        if (ws != null) {
            try {
                ws.abort();
            } catch (RuntimeException e) {
                // best effort
            }
        }
        closeClient();
        executor.shutdownNow();
        if (state != State.OFF && state != State.FATAL) state = State.IDLE;
    }

    // --------------------------------------------------------------- session

    private void submit(Runnable task) {
        ScheduledExecutorService executor = session;
        if (executor == null) return;
        try {
            executor.execute(() -> {
                try {
                    task.run();
                } catch (RuntimeException e) {
                    logger.warn("LSE stream task failed: {}", e.getClass().getSimpleName());
                }
            });
        } catch (RejectedExecutionException shuttingDown) {
            // nothing to do
        }
    }

    private void housekeepSafely() {
        try {
            housekeep();
        } catch (RuntimeException e) {
            logger.warn("LSE stream housekeeping failed: {}", e.getClass().getSimpleName());
        }
    }

    /** Opens a connection or subscribes newly wanted pairs, whichever the state calls for. */
    private void reconcile() {
        if (!isOn()) return;
        long now = clock.millis();
        switch (state) {
            case IDLE -> connect(now);
            case FATAL -> {
                if (now >= fatalUntilMillis) {
                    fatalCode = null;
                    backoffMillis = BACKOFF_MIN_MILLIS;
                    connect(now);
                }
            }
            case AUTHENTICATED -> subscribeWanted(now);
            default -> { }
        }
    }

    private void housekeep() {
        if (!isOn()) return;
        long now = clock.millis();
        boolean idle = now - lastTouchMillis >= IDLE_MILLIS;
        switch (state) {
            case CONNECTING -> {
                if (now - connectStartedMillis >= CONNECT_DEADLINE_MILLIS) lost(generation, "timeout");
            }
            case AUTHENTICATED -> {
                if (idle) {
                    generation++;
                    closeSocket("idle");
                    endConnection();
                    backoffMillis = BACKOFF_MIN_MILLIS;
                    state = State.IDLE;
                    logger.info("LSE crypto stream closed: no crypto request for {} min", IDLE_MILLIS / 60_000);
                    return;
                }
                // Measured from the last message received, never from the last ping sent: a ping
                // goes out every 25 s, so a deadline counted from it would never be reached.
                if (now - lastInboundMillis >= STALL_MILLIS) {
                    lost(generation, "stalled");
                    return;
                }
                if (now - lastPingMillis >= PING_MILLIS) {
                    lastPingMillis = now;
                    WebSocket ws = socket;
                    if (ws != null) {
                        if (!send(ws, "{\"action\":\"ping\"}")) return;
                        try {
                            ws.sendPing(ByteBuffer.allocate(0));
                        } catch (RuntimeException pendingPing) {
                            // the previous protocol ping is still going out
                        }
                    }
                }
                for (Pair p : pairs.values()) {
                    if (p.wanted && p.streamSymbol != null && !p.confirmed && p.connectionTicks == 0
                            && now - p.sentAtMillis >= SUBSCRIBE_WAIT_MILLIS
                            && p.candidate + 1 < p.candidates.size()) {
                        advance(p, now);
                    }
                }
            }
            case WAITING -> {
                if (idle) state = State.IDLE;
                else if (now >= reconnectAtMillis) connect(now);
            }
            default -> { }
        }
    }

    private void connect(long now) {
        long gen = ++generation;
        state = State.CONNECTING;
        connectStartedMillis = now;
        lastInboundMillis = now;
        greeted = false;
        connects++;
        CompletableFuture<WebSocket> opening;
        try {
            if (client == null) {
                // Redirects are never followed (the default): the key goes to the configured host only.
                client = HttpClient.newBuilder().connectTimeout(CONNECT_TIMEOUT).build();
            }
            opening = client.newWebSocketBuilder().connectTimeout(CONNECT_TIMEOUT).buildAsync(uri, new Listener(gen));
        } catch (RuntimeException e) {
            lost(gen, "connect-" + e.getClass().getSimpleName());
            return;
        }
        opening.whenComplete((ws, error) -> submit(() -> {
            if (gen != generation || closing) {
                if (ws != null) ws.abort();
            } else if (error != null) {
                Throwable cause = error.getCause() == null ? error : error.getCause();
                lost(gen, "connect-" + cause.getClass().getSimpleName());
            } else if (socket == null) {
                socket = ws;
            }
        }));
    }

    /** The connection of generation {@code gen} is gone (or never came up): back off and retry. */
    private void lost(long gen, String why) {
        if (gen != generation || closing) return;
        generation++;
        closeSocket(null);
        boolean wasStable = state == State.AUTHENTICATED && clock.millis() - authenticatedAtMillis >= STABLE_MILLIS;
        endConnection();
        if (state == State.FATAL) return;
        lastLoss = why;
        long now = clock.millis();
        if (now - lastTouchMillis >= IDLE_MILLIS) {
            state = State.IDLE;
            backoffMillis = BACKOFF_MIN_MILLIS;
            return;
        }
        if (wasStable) backoffMillis = BACKOFF_MIN_MILLIS;
        reconnects++;
        reconnectAtMillis = now + backoffMillis;
        logger.debug("LSE crypto stream lost ({}): retry in {} ms", why, backoffMillis);
        backoffMillis = Math.min(backoffMillis * 2, BACKOFF_MAX_MILLIS);
        state = State.WAITING;
    }

    /** Never retried on its own: a key or plan the socket refuses stays refused. */
    private void fatal(String code) {
        generation++;
        closeSocket("refused");
        endConnection();
        long now = clock.millis();
        fatalCode = code;
        fatalUntilMillis = now + FATAL_PAUSE_MILLIS;
        state = State.FATAL;
        long last = lastFatalWarnMillis.get();
        if ((last == Long.MIN_VALUE || now - last >= FATAL_WARN_EVERY_MILLIS) && lastFatalWarnMillis.compareAndSet(last, now)) {
            logger.warn("LSE refused the live crypto stream ({}): no live crypto price, bars still come from the REST "
                    + "export; not retried for {} min. Check that LSE_API_KEY is valid and that its plan streams crypto",
                    code, FATAL_PAUSE_MILLIS / 60_000);
        }
    }

    /** Forgets what belonged to the connection; the bars stay (the last tick stops being a live price). */
    private void endConnection() {
        authenticatedAtMillis = 0;
        catalogue = Map.of();
        uncategorised = Map.of();
        for (Pair p : pairs.values()) {
            p.candidates = List.of();
            p.candidate = -1;
            p.streamSymbol = null;
            p.confirmed = false;
            p.exhausted = false;
            p.connectionTicks = 0;
            p.connectionFirstMinute = Long.MIN_VALUE;
            synchronized (p) {
                // Trades of the newest minute may be missed from here on.
                Map.Entry<Long, Building> newest = p.minutes.lastEntry();
                if (newest != null && !newest.getValue().broken) {
                    newest.getValue().broken = true;
                    p.changes++;
                }
                p.notifyAll();
            }
        }
    }

    private void closeSocket(String reason) {
        WebSocket ws = socket;
        socket = null;
        if (ws == null) return;
        if (reason != null) {
            try {
                ws.sendClose(WebSocket.NORMAL_CLOSURE, reason).get(1, TimeUnit.SECONDS);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            } catch (Exception e) {
                // closing anyway
            }
        }
        ws.abort();
    }

    private void closeClient() {
        HttpClient c = client;
        client = null;
        if (c == null) return;
        try {
            c.shutdownNow();
        } catch (RuntimeException e) {
            // best effort
        }
    }

    /** False when the frame could not be sent; the connection is then given up. */
    private boolean send(WebSocket ws, String text) {
        try {
            ws.sendText(text, true).get(SEND_TIMEOUT.toMillis(), TimeUnit.MILLISECONDS);
            return true;
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        } catch (Exception e) {
            // The frame may be the auth frame: nothing about the failure is logged but its kind.
            logger.debug("LSE crypto stream send failed: {}", e.getClass().getSimpleName());
        }
        lost(generation, "send-failed");
        return false;
    }

    private final class Listener implements WebSocket.Listener {
        private final long gen;
        private StringBuilder buffer = new StringBuilder();
        private boolean overflow;

        Listener(long gen) {
            this.gen = gen;
        }

        @Override public void onOpen(WebSocket ws) {
            ws.request(1);
        }

        @Override public CompletionStage<?> onText(WebSocket ws, CharSequence data, boolean last) {
            if (!overflow && buffer.length() + data.length() > MAX_MESSAGE_CHARS) overflow = true;
            if (!overflow) {
                buffer.append(data);
            } else if (buffer.length() < SNIFF_CHARS) {
                buffer.append(data, 0, Math.min(data.length(), SNIFF_CHARS - buffer.length()));
            }
            if (!last) {
                ws.request(1);
                return null;
            }
            boolean dropped = overflow;
            String text = dropped ? buffer.substring(0, Math.min(buffer.length(), SNIFF_CHARS)) : buffer.toString();
            if (buffer.capacity() > 64 * 1024) buffer = new StringBuilder();
            else buffer.setLength(0);
            overflow = false;
            // The next frame is asked for only once this one is handled: the feed cannot outrun us.
            submit(() -> {
                try {
                    onMessage(gen, ws, text, dropped);
                } finally {
                    ws.request(1);
                }
            });
            return null;
        }

        @Override public CompletionStage<?> onBinary(WebSocket ws, ByteBuffer data, boolean last) {
            ws.request(1);
            return null;
        }

        @Override public CompletionStage<?> onClose(WebSocket ws, int statusCode, String reason) {
            submit(() -> lost(gen, "closed-" + statusCode));
            return null;
        }

        @Override public void onError(WebSocket ws, Throwable error) {
            String kind = error == null ? "error" : error.getClass().getSimpleName();
            submit(() -> lost(gen, "error-" + kind));
        }
    }

    private void onMessage(long gen, WebSocket ws, String text, boolean dropped) {
        if (gen != generation || closing) return;
        if (socket == null) socket = ws;
        long now = clock.millis();
        lastInboundMillis = now;

        String type;
        JsonNode message = null;
        if (dropped) {
            // Too large to keep (a catalogue of everything the key can stream): only its type is read.
            oversized++;
            Matcher m = SNIFF_TYPE.matcher(text);
            type = m.find() ? m.group(1) : "";
        } else {
            try {
                message = JSON.readTree(text);
            } catch (RuntimeException e) {
                malformed++;
                message = null;
            }
            if (message == null || !message.isObject()) {
                if (message != null) malformed++;
                type = "";
                message = null;
            } else {
                type = text(message.get("type"));
            }
        }

        if (!greeted) {
            // The first message is the server's greeting; an error instead is a refusal.
            greeted = true;
            if ("error".equals(type)) {
                fatal(code(message));
                return;
            }
            if (!send(ws, JSON.createObjectNode().put("action", "auth").put("api_key", key).toString())) return;
            if (!"welcome".equals(type)) logger.debug("LSE crypto stream greeted with an unexpected message type");
            return;
        }

        switch (type) {
            case "authenticated" -> {
                if (state != State.CONNECTING) return;
                String sniffedTier = null;
                if (message == null) {
                    Matcher m = SNIFF_TIER.matcher(text);
                    if (m.find()) sniffedTier = m.group(1);
                }
                tier = clean(message == null ? sniffedTier : text(message.get("tier")), 32);
                learnCatalogue(message == null ? null : message.get("symbols"));
                authenticatedAtMillis = now;
                lastPingMillis = now;
                state = State.AUTHENTICATED;
                logger.info("LSE crypto stream authenticated (tier {}, {} symbols listed, {} crypto)",
                        tier, catalogueSize, catalogueCrypto);
                subscribeWanted(now);
            }
            case "tick" -> {
                if (state == State.AUTHENTICATED && message != null) onTick(message, now);
            }
            case "subscribed" -> {
                if (message != null) acknowledge(text(message.get("symbol")));
            }
            case "error" -> {
                String code = code(message);
                lastErrorCode = code;
                if (state != State.AUTHENTICATED || FATAL_CODES.contains(code)) {
                    fatal(code);
                } else {
                    refuseOldestPending(now);
                }
            }
            default -> { } // pong, unsubscribed, anything new: no action
        }
    }

    private void learnCatalogue(JsonNode symbols) {
        Map<String, String> crypto = new HashMap<>();
        Map<String, String> plain = new HashMap<>();
        int size = -1, cryptoRows = -1;
        if (symbols != null && symbols.isArray()) {
            size = 0;
            cryptoRows = 0;
            for (JsonNode row : symbols) {
                size++;
                String symbol = row.isObject() ? text(row.get("symbol")) : text(row);
                if (symbol.isEmpty() || symbol.length() > 40) continue;
                String category = row.isObject() ? text(row.get("category")) : "";
                boolean isCrypto = "crypto".equalsIgnoreCase(category);
                if (isCrypto) cryptoRows++;
                String form = form(symbol);
                // Only the spellings of pairs this server may ask for are kept.
                if (!byForm.containsKey(form)) continue;
                if (isCrypto) crypto.putIfAbsent(form, symbol);
                else if (category.isEmpty()) plain.putIfAbsent(form, symbol);
            }
        }
        catalogue = crypto;
        uncategorised = plain;
        catalogueSize = size;
        catalogueCrypto = cryptoRows;
    }

    /**
     * The spellings to subscribe {@code pair} under, in order. The catalogue's crypto row whose
     * alphanumeric form is the pair itself (BTCUSDT), else the dollar pair (BTCUSD); when neither
     * is listed, the REST spelling and then the slashed dollar pair of the vendor's examples.
     */
    List<String> candidates(String pair) {
        String dollar = pair.substring(0, pair.length() - 1);
        for (Map<String, String> listed : List.of(catalogue, uncategorised)) {
            if (listed.containsKey(pair)) return List.of(listed.get(pair));
            if (listed.containsKey(dollar)) return List.of(listed.get(dollar));
        }
        return List.of(pair, dollar.substring(0, dollar.length() - 3) + "/USD");
    }

    private void subscribeWanted(long now) {
        for (Pair p : pairs.values()) {
            if (state != State.AUTHENTICATED) return; // a send failed
            if (!p.wanted || p.candidate >= 0) continue;
            p.candidates = candidates(p.pair);
            advance(p, now);
        }
    }

    /** Subscribes the pair under its next spelling. */
    private void advance(Pair p, long now) {
        p.candidate++;
        if (p.candidate >= p.candidates.size()) {
            p.exhausted = true;
            p.streamSymbol = null;
            return;
        }
        String symbol = p.candidates.get(p.candidate);
        p.streamSymbol = symbol;
        p.confirmed = false;
        p.sentAtMillis = now;
        p.sentOrder = ++subscribeOrder;
        WebSocket ws = socket;
        if (ws != null) send(ws, JSON.createObjectNode().put("action", "subscribe").put("symbol", symbol).toString());
    }

    private void acknowledge(String symbol) {
        Pair named = symbol.isEmpty() ? null : byForm.get(form(symbol));
        if (named != null && named.streamSymbol != null) {
            named.confirmed = true;
            return;
        }
        if (!symbol.isEmpty()) return; // an ack for something else
        for (Pair p : pairs.values()) {
            if (p.streamSymbol != null && !p.confirmed) {
                p.confirmed = true;
                return;
            }
        }
    }

    /** A non-fatal error after a subscribe: taken as the answer to the oldest unconfirmed one. */
    private void refuseOldestPending(long now) {
        Pair oldest = null;
        for (Pair p : pairs.values()) {
            if (p.streamSymbol == null || p.confirmed || p.connectionTicks > 0) continue;
            if (oldest == null || p.sentOrder < oldest.sentOrder) oldest = p;
        }
        if (oldest != null) advance(oldest, now);
    }

    private void onTick(JsonNode message, long now) {
        String symbol = text(message.get("symbol"));
        Pair p = byForm.get(form(symbol));
        if (p == null || !p.wanted) {
            unmappedTicks++;
            if (unmappedSymbols.size() < 8) {
                String shown = clean(symbol, 20);
                if (!unmappedSymbols.contains(shown)) unmappedSymbols.add(shown);
            }
            return;
        }
        p.confirmed = true; // a tick proves the subscription whatever the ack looked like
        p.connectionTicks++;

        JsonNode replay = message.get("replay");
        boolean replayed = replay != null && (replay.isBoolean() ? replay.booleanValue() : "true".equalsIgnoreCase(text(replay)));
        double price = number(message.get("price"));
        Long millis = parseTime(message.get("ts"));

        synchronized (p) {
            p.lastArrivedMillis = now;
            if (replayed) {
                p.replayed++;
                return;
            }
            if (!Double.isFinite(price) || price <= 0) {
                p.badPrice++;
                return;
            }
            if (millis == null) {
                p.badTime++;
                return;
            }
            if (millis > now + FUTURE_SLACK_MILLIS) {
                p.future++;
                return;
            }
            long minute = Math.floorDiv(millis, 60_000L) * 60;
            if (!p.minutes.isEmpty() && minute < p.minutes.lastKey() - 60) {
                // Older than the bar being built by more than a minute: too late to place.
                p.stale++;
                return;
            }
            if (p.connectionFirstMinute == Long.MIN_VALUE) p.connectionFirstMinute = minute;

            boolean changed = false;
            Building bar = p.minutes.get(minute);
            if (bar == null) {
                bar = new Building(minute, price, millis);
                // The minute the connection's first tick fell in was joined part-way through.
                bar.fromStart = minute > p.connectionFirstMinute;
                p.minutes.put(minute, bar);
                while (p.minutes.size() > MAX_MINUTES) p.minutes.pollFirstEntry();
                changed = true;
            } else {
                if (millis < bar.firstMillis) {
                    bar.firstMillis = millis;
                    if (bar.open != price) changed = true;
                    bar.open = price;
                }
                if (millis >= bar.lastMillis) {
                    bar.lastMillis = millis;
                    if (bar.close != price) changed = true;
                    bar.close = price;
                }
                if (price > bar.high) {
                    bar.high = price;
                    changed = true;
                }
                if (price < bar.low) {
                    bar.low = price;
                    changed = true;
                }
            }
            // The trade's size in coins. A missing, non-numeric or negative size adds nothing;
            // the tick's price still counts.
            double size = number(message.get("volume"));
            if (Double.isFinite(size) && size > 0) {
                bar.coins += size;
                changed = true;
            }
            observeVolume(bar, message.get("volume"));
            if (p.last == null || millis >= p.last.epochMillis()) {
                p.last = new Tick(price, Math.floorDiv(millis, 1000L), millis);
                p.lastAcceptedMillis = now;
            }
            p.ticks++;
            if (changed) p.changes++;
            p.recent.addLast(new RawTick(millis, now, price, raw(message.get("volume")), raw(message.get("bid")),
                    raw(message.get("ask"))));
            while (p.recent.size() > RECENT_TICKS) p.recent.pollFirst();
            p.notifyAll();
        }
    }

    /** Statistics of the tick volumes as sent, for the status page; the bar's own volume is {@code coins}. */
    private static void observeVolume(Building bar, JsonNode node) {
        bar.ticks++;
        double v = number(node);
        if (!Double.isFinite(v)) {
            bar.volumeMissing++;
            return;
        }
        if (Double.isNaN(bar.volumeFirst)) {
            bar.volumeFirst = bar.volumeMin = bar.volumeMax = v;
        } else {
            if (v < bar.volumeLast) bar.volumeNonDecreasing = false;
            bar.volumeMin = Math.min(bar.volumeMin, v);
            bar.volumeMax = Math.max(bar.volumeMax, v);
        }
        if (v != Math.rint(v)) bar.volumeIntegers = false;
        bar.volumeLast = v;
        bar.volumeSum += v;
    }

    // ---------------------------------------------------------------- status

    /**
     * What the stream is doing, for {@code /api/historical/crypto-status}. No key, no server
     * message text: states, counters, times, error codes and the catalogue's symbol spellings.
     */
    public Map<String, Object> status() {
        long now = clock.millis();
        Map<String, Object> out = new LinkedHashMap<>();
        State s = state;
        out.put("state", s.name().toLowerCase(Locale.ROOT));
        if (s == State.OFF) out.put("offReason", offReason);
        if (fatalCode != null) {
            out.put("fatalCode", fatalCode);
            out.put("retryAfter", iso(fatalUntilMillis));
        }
        out.put("url", uri == null ? null : uri.getScheme() + "://" + uri.getHost() + (uri.getPort() > 0 ? ":" + uri.getPort() : ""));
        out.put("tier", tier);
        out.put("connects", connects);
        out.put("reconnects", reconnects);
        out.put("lastLoss", lastLoss);
        out.put("lastErrorCode", lastErrorCode);
        out.put("authenticatedAt", authenticatedAtMillis == 0 ? null : iso(authenticatedAtMillis));
        out.put("lastMessageAt", lastInboundMillis == 0 ? null : iso(lastInboundMillis));
        out.put("lastRequestAt", lastTouchMillis == 0 ? null : iso(lastTouchMillis));
        out.put("idleCloseAfterSeconds", IDLE_MILLIS / 1000);
        out.put("catalogueSymbols", catalogueSize < 0 ? null : catalogueSize);
        out.put("catalogueCrypto", catalogueCrypto < 0 ? null : catalogueCrypto);
        out.put("malformedMessages", malformed);
        out.put("oversizedMessages", oversized);
        out.put("unmappedTicks", unmappedTicks);
        out.put("unmappedSymbols", List.copyOf(unmappedSymbols));

        List<Map<String, Object>> list = new ArrayList<>();
        for (Pair p : pairs.values()) {
            Map<String, Object> row = new LinkedHashMap<>();
            row.put("pair", p.pair);
            row.put("wanted", p.wanted);
            row.put("streamSymbol", p.streamSymbol);
            row.put("confirmed", p.confirmed);
            row.put("spellingsExhausted", p.exhausted);
            synchronized (p) {
                row.put("ticks", p.ticks);
                row.put("ignored", Map.of("replay", p.replayed, "price", p.badPrice, "time", p.badTime,
                        "stale", p.stale, "future", p.future));
                if (p.last != null) {
                    row.put("lastTickIsLive", fresh(p) != null);
                    row.put("lastTickTime", iso(p.last.epochMillis()));
                    row.put("lastTickPrice", p.last.price());
                    row.put("lastTickAgeSeconds", (now - p.last.epochMillis()) / 1000.0);
                    row.put("lastTickArrivedAt", iso(p.lastArrivedMillis));
                } else {
                    row.put("lastTickTime", null);
                }
                row.put("liveMinutes", p.minutes.size());
                if (!p.minutes.isEmpty()) {
                    row.put("firstLiveMinute", iso(p.minutes.firstKey() * 1000));
                    row.put("lastLiveMinute", iso(p.minutes.lastKey() * 1000));
                }
                // Tick volume per minute as sent (trade sizes in coins); barVolume is what the bar carries.
                List<Map<String, Object>> volume = new ArrayList<>();
                int shown = 0;
                for (Building b : p.minutes.descendingMap().values()) {
                    if (shown++ == 4) break;
                    Map<String, Object> v = new LinkedHashMap<>();
                    v.put("minute", iso(b.t * 1000));
                    v.put("fromStart", b.fromStart);
                    v.put("unbroken", !b.broken);
                    v.put("ticks", b.ticks);
                    v.put("barVolume", CryptoLseRepository.roundCoins(b.coins));
                    v.put("volumeMissing", b.volumeMissing);
                    v.put("volumeSum", b.volumeSum);
                    v.put("volumeFirst", finite(b.volumeFirst));
                    v.put("volumeLast", finite(b.volumeLast));
                    v.put("volumeMin", finite(b.volumeMin));
                    v.put("volumeMax", finite(b.volumeMax));
                    v.put("volumeNonDecreasing", b.volumeNonDecreasing);
                    v.put("volumeAllIntegers", b.volumeIntegers);
                    volume.add(v);
                }
                row.put("tickVolumeByMinute", volume);
                List<Map<String, Object>> recent = new ArrayList<>();
                for (RawTick t : p.recent) {
                    Map<String, Object> r = new LinkedHashMap<>();
                    r.put("ts", iso(t.epochMillis()));
                    r.put("arrivedAfterMillis", t.arrivedMillis() - t.epochMillis());
                    r.put("price", t.price());
                    r.put("volume", t.volume());
                    r.put("bid", t.bid());
                    r.put("ask", t.ask());
                    recent.add(r);
                }
                row.put("recentTicks", recent);
            }
            list.add(row);
        }
        out.put("pairs", list);
        return out;
    }

    /**
     * The whole live minutes of a pair with their tick volume as sent (minute start -> {ticks,
     * volume sum, first volume, last volume, open, high, low, close, bar volume in coins}), for
     * comparing with the REST candle of the same minute once the export has it.
     */
    public Map<Long, double[]> tickVolumeByMinute(String pair) {
        Pair p = pairs.get(pair);
        Map<Long, double[]> out = new TreeMap<>();
        if (p == null) return out;
        synchronized (p) {
            for (Building b : p.minutes.values()) {
                if (b.fromStart && !b.broken) out.put(b.t, new double[]{b.ticks, b.volumeSum, b.volumeFirst, b.volumeLast, b.open, b.high, b.low, b.close,
                        CryptoLseRepository.roundCoins(b.coins)});
            }
        }
        return out;
    }

    // ----------------------------------------------------------------- tools

    private static Double finite(double v) {
        return Double.isFinite(v) ? v : null;
    }

    private static String iso(long epochMillis) {
        return Instant.ofEpochMilli(epochMillis).toString();
    }

    private static String text(JsonNode node) {
        return node != null && node.isString() ? node.asString() : "";
    }

    /** A scalar exactly as the server wrote it (shortened), for the status page; null when absent. */
    private String raw(JsonNode node) {
        if (node == null || node.isNull() || node.isContainer()) return null;
        return clean(node.isString() ? node.asString() : node.toString(), 32);
    }

    private static double number(JsonNode node) {
        if (node == null) return Double.NaN;
        if (node.isNumber()) return node.doubleValue();
        if (node.isString()) {
            try {
                return Double.parseDouble(node.asString().trim());
            } catch (NumberFormatException e) {
                return Double.NaN;
            }
        }
        return Double.NaN;
    }

    /** The "code" of an error message when it looks like a code, else "unknown". Never the message. */
    private static String code(JsonNode message) {
        String code = message == null ? "" : text(message.get("code"));
        return CODE.matcher(code).matches() ? code : "unknown";
    }

    /** Letters and digits only, upper-cased: {@code BTC/USD}, {@code btc-usd} and {@code BTCUSD} are one form. */
    static String form(String symbol) {
        StringBuilder out = new StringBuilder(symbol.length());
        for (int i = 0; i < symbol.length() && out.length() < 24; i++) {
            char c = symbol.charAt(i);
            if (c < 128 && Character.isLetterOrDigit(c)) out.append(Character.toUpperCase(c));
        }
        return out.toString();
    }

    /** Server-provided text made safe to show: a short run of plain characters, and never the key. */
    private String clean(String value, int max) {
        if (value == null) return null;
        if (!key.isEmpty() && value.contains(key)) return "[redacted]";
        StringBuilder out = new StringBuilder();
        for (int i = 0; i < value.length() && out.length() < max; i++) {
            char c = value.charAt(i);
            if (c < 128 && (Character.isLetterOrDigit(c) || " _./+:-".indexOf(c) >= 0)) out.append(c);
        }
        return out.toString();
    }

    /**
     * A tick's {@code ts} as epoch milliseconds: an ISO-8601 instant ({@code 2026-06-04T16:32:00Z},
     * fractions and offsets allowed) or the same without a zone, read as UTC. Null for anything else.
     */
    static Long parseTime(JsonNode node) {
        if (node == null || !node.isString()) return null;
        String text = node.asString().trim();
        if (text.isEmpty() || text.length() > 40) return null;
        try {
            return Instant.parse(text).toEpochMilli();
        } catch (DateTimeException notAnInstant) {
            // fall through
        }
        try {
            return OffsetDateTime.parse(text).toInstant().toEpochMilli();
        } catch (DateTimeException notAnOffset) {
            // fall through
        }
        Matcher m = PLAIN_TIME.matcher(text);
        if (!m.matches()) return null;
        try {
            return LocalDateTime.parse(m.group(1) + "T" + m.group(2) + (m.group(3) == null ? "" : m.group(3)))
                    .toInstant(ZoneOffset.UTC).toEpochMilli();
        } catch (DateTimeException e) {
            return null;
        }
    }

    /** wss anywhere; plain ws only towards this machine (tests). No credentials or query in the URL. */
    private static URI allowedUrl(String url) {
        try {
            URI uri = URI.create(url);
            String host = uri.getHost();
            if (host == null || uri.getRawQuery() != null || uri.getRawUserInfo() != null) return null;
            if ("wss".equalsIgnoreCase(uri.getScheme())) return uri;
            boolean local = host.equals("127.0.0.1") || host.equals("localhost");
            return "ws".equalsIgnoreCase(uri.getScheme()) && local ? uri : null;
        } catch (RuntimeException e) {
            return null;
        }
    }
}
