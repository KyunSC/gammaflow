package com.example.api_server.repository.synthetic;

import com.example.api_server.repository.lse.CryptoLseRepository;
import com.example.api_server.repository.lse.CryptoLseRepository.Bar;
import com.example.api_server.repository.lse.CryptoLseRepository.Series;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

/**
 * SIMULATED crypto bars for the public demo. Not market data: the levels are arbitrary and the
 * path is random. The London Strategic Edge licence does not allow its bars on a public site, so
 * a deployment without {@code LSE_API_KEY} shows these instead of an empty chart, and every
 * response built from them is flagged {@code simulated}.
 *
 * <p>Active only when the LSE repository is NOT enabled and {@code crypto.simulated.enabled} is
 * true. With a key set this class never answers, not even while LSE is down: real and simulated
 * bars must never share a series.
 *
 * <p><b>Model.</b> Nothing is stored. Per symbol there is one log-price path g(k) on a 15-second
 * grid (k = UTC epoch second / 15), a pure function of (symbol, k):
 * <pre>
 *   g(k) = m(k) * sum_{j &lt; 13} a_j n_j(k)  +  sum_{13 &lt;= j &lt; 21} a_j n_j(k)
 * </pre>
 * where n_j is value noise (hashed uniform lattice values every 2^j grid steps, linearly
 * interpolated), a_j = sigma0 * sqrt(2^j) gives roughly Brownian scaling from 15 s up to the top
 * period of about six months, and m(k) in [0.15, 1.85] is a slow modulator (about 4 h and 3 day
 * periods) on the sub-day octaves: volatility clustering. Between grid points the path is the
 * straight line joining them. The path is bounded, so the price stays within a fixed band around
 * the symbol's anchor and is always positive.
 *
 * <p><b>Bars.</b> A bar [t, t + w) of any interval is read off that one path: open = g at t,
 * close = g at t + w, high/low = max/min of the grid points in [t, t + w] (the exact extremes of
 * a piecewise-linear path). So, exactly and for every interval: a bar opens at the previous bar's
 * close; opens and closes agree across intervals at shared boundaries; high >= max(open, close),
 * low <= min(open, close); and a coarse bar's high/low equal the max/min of the finer bars it
 * contains. The developing bar is the same reading of [t, now] with close = the path at now
 * (whole seconds), so its high/low only widen and it ends as the closed bar. Volume is a sum of
 * per-grid-step amounts (daily cycle, scaled by the same modulator), so finer bars add up to the
 * coarser one up to float rounding.
 *
 * <p>Closed UTC days are memoised per symbol (hourly extremes and volumes); the memo holds only
 * values that are a pure function of (symbol, day), so dropping it or restarting changes nothing.
 */
@Component
public class SyntheticCryptoRepository {

    /** Grid step of the path, seconds. Every bar boundary of every interval is a grid point. */
    static final int STEP = 15;
    private static final int STEPS_PER_HOUR = 3600 / STEP;
    private static final int STEPS_PER_DAY = 86_400 / STEP;
    private static final int OCTAVES = 21;
    /** Octaves below this (periods up to 2^12 steps, about 17 h) are scaled by the modulator. */
    private static final int FINE_OCTAVES = 13;
    /** Sets the volatility: about 60% annualised on 5m to 1d returns (see the tests). */
    static final double SIGMA0 = 3.4e-4;
    private static final double[] AMP = new double[OCTAVES];
    /** Share of a day's volume per grid step: a mild cycle peaking at 15:00 UTC. */
    private static final double[] CYCLE = new double[STEPS_PER_DAY];
    static {
        for (int j = 0; j < OCTAVES; j++) AMP[j] = SIGMA0 * Math.sqrt((double) (1L << j));
        for (int i = 0; i < STEPS_PER_DAY; i++) {
            CYCLE[i] = 1 + 0.35 * Math.cos(2 * Math.PI * (i / (double) STEPS_PER_DAY - 15.0 / 24));
        }
    }
    private static final int MOD_A = 40, MOD_B = 41, VOLUME = 50; // hash streams beside the octaves
    private static final double VOLUME_MEAN = 0.8;                // of 0.4 + 1.2 r^2, r uniform in [0, 1)

    private static final Logger logger = LoggerFactory.getLogger(SyntheticCryptoRepository.class);

    /** Day chunks one pair can need: the 10 years of daily bars (hourly bars reuse the same days). */
    static final int CHUNKS_PER_SYMBOL = 3_700;
    /** Floor of the memo's size in day chunks (about 0.9 KB each); see {@link #maxChunks}. */
    static final int MAX_CHUNKS = 16_000;
    /** Per chunk: 24 x (high, low, volume), then the 25 hour-boundary values. Log prices. */
    private static final int CHUNK = 24 * 3 + 25;

    private final boolean enabled;
    private final Set<String> symbols;
    private final CryptoLseRepository lse;
    private final Clock clock;
    /**
     * Past this many chunks the memo is simply cleared. Sized so every pair on the allowlist fits
     * with its whole history (about 3.3 MB a pair, 40 MB at the 12-pair maximum): a smaller cap
     * would be cleared in the middle of each pass over the pairs and nothing would stay memoised.
     */
    private final int maxChunks;
    private final ConcurrentHashMap<String, double[]> chunks = new ConcurrentHashMap<>();

    @Autowired
    public SyntheticCryptoRepository(@Value("${crypto.simulated.enabled:true}") boolean enabled,
                                     @Value("${crypto.lse.symbols:" + CryptoLseRepository.DEFAULT_SYMBOLS + "}") String symbols,
                                     CryptoLseRepository lse) {
        this(enabled, symbols, lse, Clock.systemUTC());
        // Say it once at startup: otherwise only the UI badge tells simulated from real.
        if (isActive()) logger.warn(modeDescription());
        else logger.info(modeDescription());
    }

    /** One line for the startup log: which crypto source this instance answers with. */
    public String modeDescription() {
        if (isActive()) {
            return "Crypto bars are SIMULATED (demo data, not market data; no usable LSE_API_KEY) for " + symbols;
        }
        return enabled
                ? "Crypto bars come from London Strategic Edge; simulated bars are not used"
                : "Simulated crypto bars are switched off (crypto.simulated.enabled=false)";
    }

    /** Day chunks memoised now (tests). */
    public int memoSize() {
        return chunks.size();
    }

    /** {@code lse} may be null (tests): then only the flag decides. */
    public SyntheticCryptoRepository(boolean enabled, String symbols, CryptoLseRepository lse, Clock clock) {
        this.enabled = enabled;
        this.symbols = CryptoLseRepository.parseSymbols(symbols);
        this.lse = lse;
        this.clock = clock;
        this.maxChunks = Math.max(MAX_CHUNKS, this.symbols.size() * CHUNKS_PER_SYMBOL);
    }

    /** Simulated bars are what crypto shows here: the flag is on and there is no real source. */
    public boolean isActive() {
        return enabled && (lse == null || !lse.isEnabled());
    }

    /** True when this symbol is answered with simulated bars (active, and on the allowlist). */
    public boolean serves(String symbol) {
        return symbol != null && isActive() && symbols.contains(symbol.toUpperCase(Locale.ROOT));
    }

    /** Simulated last price and the price at 00:00 UTC today, for the dashboard card; {@code asOf} is the clock's epoch second the price was read at. */
    public record Quote(double price, double previousClose, long asOf) {}

    public Quote quote(String symbol) {
        if (!serves(symbol)) return null;
        Sym sym = new Sym(symbol.toUpperCase(Locale.ROOT));
        long now = Math.floorDiv(clock.millis(), 1000L);
        long k = now / STEP;
        Scratch s = new Scratch();
        fill(sym, k, 2, s);
        double last = lerp(s.log[0], s.log[1], now % STEP);
        fill(sym, (now / 86_400) * STEPS_PER_DAY, 1, s);
        return new Quote(sym.price(last), sym.price(s.log[0]), now);
    }

    /**
     * Bars of one stored interval (1m, 5m, 1h, 1d) from the bar containing {@code fromEpochSeconds}
     * (the interval's whole lookback when null, never further back) up to the developing bar, with
     * the freshness version: the clock's epoch second, since the developing close is read at whole
     * seconds. Nothing (and a null version) when this symbol is not served.
     */
    public Series read(String symbol, String interval, Long fromEpochSeconds) {
        if (!serves(symbol) || interval == null || !CryptoLseRepository.INTERVALS.contains(interval)) {
            return new Series(List.of(), null);
        }
        long now = Math.floorDiv(clock.millis(), 1000L);
        return new Series(bars(symbol.toUpperCase(Locale.ROOT), interval, fromEpochSeconds, now), now);
    }

    /** Every value depends only on (symbol, interval, bar start) and, for the last bar, now. */
    private List<Bar> bars(String symbol, String interval, Long fromEpochSeconds, long now) {
        long width = widthSeconds(interval);
        long earliest = Math.max(0, now - lookbackSeconds(interval));
        long from = fromEpochSeconds == null ? earliest : Math.max(fromEpochSeconds, earliest);
        long start = (from / width) * width;
        if (now < 0 || start > now) return List.of();

        Sym sym = new Sym(symbol);
        Scratch s = new Scratch();
        int steps = (int) (width / STEP);
        List<Bar> out = new ArrayList<>((int) ((now - start) / width) + 1);
        for (long t = start; t <= now; t += width) {
            long k0 = t / STEP;
            if (t + width > now) {
                out.add(developing(sym, t, k0, now, s));
            } else if (steps <= 20) {
                fill(sym, k0, steps + 1, s);
                out.add(closed(sym, t, s, steps));
            } else {
                long day = t / 86_400;
                if ((day + 1) * 86_400 > now) { // an hour of today: the day chunk is not complete yet
                    fill(sym, k0, steps + 1, s);
                    out.add(closed(sym, t, s, steps));
                } else {
                    double[] c = chunk(sym, day, s);
                    out.add(steps == STEPS_PER_HOUR ? hourBar(sym, t, c, (int) ((t % 86_400) / 3600)) : dayBar(sym, t, c));
                }
            }
        }
        return out;
    }

    // ------------------------------------------------------------------ bars

    private static Bar closed(Sym sym, long t, Scratch s, int steps) {
        double hi = s.log[0], lo = s.log[0], volume = 0;
        for (int i = 1; i <= steps; i++) {
            hi = Math.max(hi, s.log[i]);
            lo = Math.min(lo, s.log[i]);
        }
        for (int i = 0; i < steps; i++) volume += s.volume[i];
        return bar(sym, t, s.log[0], hi, lo, s.log[steps], volume);
    }

    /** The bar [t, now]: grid points up to now, then the point on the segment now lies in. */
    private static Bar developing(Sym sym, long t, long k0, long now, Scratch s) {
        int whole = (int) (now / STEP - k0);
        long rem = now % STEP;
        fill(sym, k0, whole + (rem == 0 ? 1 : 2), s);
        double hi = s.log[0], lo = s.log[0], volume = 0;
        for (int i = 1; i <= whole; i++) {
            hi = Math.max(hi, s.log[i]);
            lo = Math.min(lo, s.log[i]);
        }
        for (int i = 0; i < whole; i++) volume += s.volume[i];
        double close = s.log[whole];
        if (rem != 0) {
            close = lerp(s.log[whole], s.log[whole + 1], rem);
            hi = Math.max(hi, close);
            lo = Math.min(lo, close);
            volume += s.volume[whole] * (rem / (double) STEP);
        }
        return bar(sym, t, s.log[0], hi, lo, close, Math.max(volume, 1e-8));
    }

    private static Bar hourBar(Sym sym, long t, double[] c, int hour) {
        return bar(sym, t, c[72 + hour], c[hour * 3], c[hour * 3 + 1], c[72 + hour + 1], c[hour * 3 + 2]);
    }

    private static Bar dayBar(Sym sym, long t, double[] c) {
        double hi = c[0], lo = c[1], volume = 0;
        for (int h = 0; h < 24; h++) {
            hi = Math.max(hi, c[h * 3]);
            lo = Math.min(lo, c[h * 3 + 1]);
            volume += c[h * 3 + 2];
        }
        return bar(sym, t, c[72], hi, lo, c[96], volume);
    }

    private static Bar bar(Sym sym, long t, double open, double hi, double lo, double close, double volume) {
        return new Bar(t, sym.price(open), sym.price(hi), sym.price(lo), sym.price(close),
                Math.rint(volume * 1e8) / 1e8);
    }

    private static double lerp(double a, double b, long remSeconds) {
        return remSeconds == 0 ? a : a + (b - a) * (remSeconds / (double) STEP);
    }

    /** Hourly extremes, volumes and boundary values of one closed UTC day. */
    private double[] chunk(Sym sym, long day, Scratch s) {
        String key = sym.name + "/" + day;
        double[] c = chunks.get(key);
        if (c != null) return c;
        fill(sym, day * STEPS_PER_DAY, STEPS_PER_DAY + 1, s);
        c = new double[CHUNK];
        for (int h = 0; h < 24; h++) {
            int base = h * STEPS_PER_HOUR;
            double hi = s.log[base], lo = s.log[base], volume = 0;
            for (int i = 1; i <= STEPS_PER_HOUR; i++) {
                hi = Math.max(hi, s.log[base + i]);
                lo = Math.min(lo, s.log[base + i]);
            }
            for (int i = 0; i < STEPS_PER_HOUR; i++) volume += s.volume[base + i];
            c[h * 3] = hi;
            c[h * 3 + 1] = lo;
            c[h * 3 + 2] = volume;
            c[72 + h] = s.log[base];
        }
        c[96] = s.log[STEPS_PER_DAY];
        if (chunks.size() >= maxChunks) chunks.clear();
        chunks.put(key, c);
        return c;
    }

    // ------------------------------------------------------------------ path

    /** Per-request work arrays: one UTC day plus the two points a developing bar may add. */
    private static final class Scratch {
        final double[] log = new double[STEPS_PER_DAY + 2];
        final double[] mod = new double[STEPS_PER_DAY + 2];
        final double[] volume = new double[STEPS_PER_DAY + 2];
    }

    /** Symbol constants: hash seed, the demo price level and the coins traded per grid step. */
    private static final class Sym {
        final String name;
        final long seed;
        final double anchor;
        /** 1 / price tick: cents from 100 up, finer below, so a cheap pair's small bars are not all one tick. */
        final double scale;
        Sym(String name) {
            this.name = name;
            long h = 0xcbf29ce484222325L; // FNV-1a: the same on every JVM
            for (byte b : name.getBytes(StandardCharsets.UTF_8)) h = (h ^ (b & 0xff)) * 0x100000001b3L;
            this.seed = h;
            // Arbitrary demo levels, not a claim about any market.
            this.anchor = switch (name) {
                case "BTC-USD" -> 100_000;
                case "ETH-USD" -> 4_000;
                case "SOL-USD" -> 200;
                default -> Math.rint(StrictMath.pow(10, 1.5 + uniform(h, 60, 0)) * 100) / 100; // 3 to 316
            };
            this.scale = anchor >= 100 ? 100 : anchor >= 10 ? 1_000 : 10_000;
        }
        double price(double log) {
            return Math.max(1 / scale, Math.rint(anchor * StrictMath.exp(log) * scale) / scale);
        }
        double coinsPerStep() {
            return 2e9 / anchor / STEPS_PER_DAY / VOLUME_MEAN;
        }
    }

    /**
     * Writes g(k0 .. k0+count-1) into {@code s.log} and the per-step volumes into {@code s.volume}.
     * Each value is computed by the same expression whatever k0 and count are, so any two calls
     * agree bit for bit on the grid points they share.
     */
    private static void fill(Sym sym, long k0, int count, Scratch s) {
        long seed = sym.seed;
        java.util.Arrays.fill(s.log, 0, count, 0.0);
        java.util.Arrays.fill(s.mod, 0, count, 1.0);
        for (int j = 0; j < FINE_OCTAVES; j++) addNoise(seed, j, j, AMP[j], k0, count, s.log);
        addNoise(seed, MOD_A, 10, 0.50, k0, count, s.mod);
        addNoise(seed, MOD_B, 14, 0.35, k0, count, s.mod);
        for (int i = 0; i < count; i++) s.log[i] *= s.mod[i];
        for (int j = FINE_OCTAVES; j < OCTAVES; j++) addNoise(seed, j, j, AMP[j], k0, count, s.log);

        double base = sym.coinsPerStep();
        for (int i = 0; i < count; i++) {
            long k = k0 + i;
            double r = (uniform(seed, VOLUME, k) + 1) / 2;
            s.volume[i] = base * CYCLE[(int) (k % STEPS_PER_DAY)] * s.mod[i] * (0.4 + 1.2 * r * r);
        }
    }

    /** Adds amp * (value noise with lattice spacing 2^shift) over k0 .. k0+count-1. */
    private static void addNoise(long seed, int stream, int shift, double amp, long k0, int count, double[] out) {
        double inv = 1.0 / (1L << shift);
        long k = k0;
        int i = 0;
        while (i < count) {
            long n = k >> shift;
            double a = amp * uniform(seed, stream, n);
            double d = amp * uniform(seed, stream, n + 1) - a;
            long off = k - (n << shift);
            int m = (int) Math.min(count - i, (1L << shift) - off);
            for (int q = 0; q < m; q++) out[i + q] += a + d * ((off + q) * inv);
            i += m;
            k += m;
        }
    }

    /** Hash of (seed, stream, n) to a uniform value in [-1, 1): splitmix64's finaliser. */
    private static double uniform(long seed, int stream, long n) {
        long x = seed + stream * 0x9E3779B97F4A7C15L + n * 0xD1B54A32D192ED03L;
        x = (x ^ (x >>> 30)) * 0xBF58476D1CE4E5B9L;
        x = (x ^ (x >>> 27)) * 0x94D049BB133111EBL;
        x ^= x >>> 31;
        return (x >>> 11) * 0x1.0p-52 - 1.0;
    }

    static long widthSeconds(String interval) {
        return switch (interval) {
            case "1m" -> 60;
            case "5m" -> 300;
            case "1h" -> 3_600;
            default -> 86_400;
        };
    }

    /** As far back as the real source reaches: 31 days of 1m, 190 of 5m, about 5 years of 1h, 10 of 1d. */
    static long lookbackSeconds(String interval) {
        return 86_400L * switch (interval) {
            case "1m" -> 31;
            case "5m" -> 190;
            case "1h" -> 1_840;
            default -> 3_645;
        };
    }
}
