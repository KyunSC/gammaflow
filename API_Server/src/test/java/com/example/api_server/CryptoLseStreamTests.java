package com.example.api_server;

import ch.qos.logback.classic.Level;
import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.read.ListAppender;
import com.example.api_server.controller.CryptoStatusController;
import com.example.api_server.controller.MarketDataController;
import com.example.api_server.dto.HistoricalDataResponse;
import com.example.api_server.dto.MarketDataResponse;
import com.example.api_server.dto.OhlcData;
import com.example.api_server.dto.TickerData;
import com.example.api_server.repository.lse.CryptoLseRepository;
import com.example.api_server.repository.lse.CryptoLseRepository.Bar;
import com.example.api_server.repository.lse.CryptoLseRepository.Series;
import com.example.api_server.repository.lse.CryptoLseStream;
import com.example.api_server.repository.lse.CryptoLseStream.Minute;
import com.example.api_server.repository.supabase.SupabaseHistoricalDataRepository;
import com.example.api_server.repository.supabase.SupabaseMarketDataRepository;
import com.example.api_server.service.HistoricalDataService;
import com.example.api_server.service.LiveMarketDataService;
import com.example.api_server.service.MarketDataService;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.BufferedInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentSkipListMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.BiConsumer;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.slf4j.LoggerFactory;
import org.springframework.test.util.ReflectionTestUtils;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyBoolean;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.*;

/**
 * The live crypto stream (LSE WebSocket) against a real localhost WebSocket server, the merge of
 * its bars on top of the REST series, and the live quote that must never come from Yahoo.
 */
class CryptoLseStreamTests {

    /** Stands in for the API key; may appear in the auth frame and nowhere else. */
    static final String KEY = "lse_TOPSECRETKEY_0123456789";
    static final String SYMBOLS = "BTC-USD,ETH-USD,SOL-USD";
    static final JsonMapper JSON = JsonMapper.builder().build();
    static final String CATALOGUE = "[{\"symbol\":\"BTC/USD\",\"category\":\"crypto\"},"
            + "{\"symbol\":\"ETH/USD\",\"category\":\"Crypto\"},{\"symbol\":\"AAPL\",\"category\":\"stocks\"}]";

    static final class TestClock extends Clock {
        volatile Instant now;
        TestClock(String iso) { now = Instant.parse(iso); }
        @Override public ZoneId getZone() { return ZoneOffset.UTC; }
        @Override public Clock withZone(ZoneId zone) { return this; }
        @Override public Instant instant() { return now; }
        void advanceSeconds(long s) { now = now.plusSeconds(s); }
    }

    // ------------------------------------------------------- WebSocket stub

    /** A minimal RFC 6455 server: handshake, masked client frames in, unmasked text/close frames out. */
    static final class WsStub {
        final ServerSocket server;
        final List<Conn> connections = new CopyOnWriteArrayList<>();
        volatile Consumer<Conn> greeting = c -> c.send("{\"type\":\"welcome\"}");
        volatile BiConsumer<Conn, JsonNode> script;
        volatile String catalogue = CATALOGUE;

        WsStub() throws IOException {
            server = new ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"));
            script = this::lse;
            Thread t = new Thread(this::accept, "ws-stub");
            t.setDaemon(true);
            t.start();
        }

        void accept() {
            while (!server.isClosed()) {
                try {
                    Socket socket = server.accept();
                    Conn conn = new Conn(this, socket);
                    connections.add(conn);
                    Thread t = new Thread(conn::run, "ws-stub-conn");
                    t.setDaemon(true);
                    t.start();
                } catch (IOException closed) {
                    return;
                }
            }
        }

        /** What the vendor's socket does with auth, subscribe and ping. */
        void lse(Conn conn, JsonNode message) {
            switch (str(message, "action")) {
                case "auth" -> {
                    if (KEY.equals(str(message, "api_key"))) {
                        conn.send("{\"type\":\"authenticated\",\"tier\":\"registered\",\"symbols\":" + catalogue + "}");
                    } else {
                        conn.send("{\"type\":\"error\",\"code\":\"INVALID_KEY\",\"message\":\"That key is not known.\"}");
                    }
                }
                case "subscribe" -> conn.send("{\"type\":\"subscribed\",\"symbol\":\"" + str(message, "symbol") + "\"}");
                case "ping" -> conn.send("{\"type\":\"pong\"}");
                default -> { }
            }
        }

        String url() {
            return "ws://127.0.0.1:" + server.getLocalPort();
        }

        Conn last() {
            return connections.get(connections.size() - 1);
        }

        void close() {
            try {
                server.close();
            } catch (IOException ignored) {
                // closing
            }
            connections.forEach(Conn::drop);
        }
    }

    static final class Conn {
        final WsStub stub;
        final Socket socket;
        /** Text frames the client sent, in order. */
        final List<String> received = new CopyOnWriteArrayList<>();
        final AtomicInteger protocolPings = new AtomicInteger();
        volatile String handshake = "";
        volatile boolean closed;
        volatile boolean closeFrame;
        volatile boolean unmaskedFrame;

        Conn(WsStub stub, Socket socket) {
            this.stub = stub;
            this.socket = socket;
        }

        void run() {
            try {
                InputStream in = new BufferedInputStream(socket.getInputStream());
                StringBuilder head = new StringBuilder();
                int b;
                while ((b = in.read()) >= 0) {
                    head.append((char) b);
                    int n = head.length();
                    if (n >= 4 && head.charAt(n - 4) == '\r' && head.charAt(n - 3) == '\n'
                            && head.charAt(n - 2) == '\r' && head.charAt(n - 1) == '\n') break;
                }
                handshake = head.toString();
                String key = "";
                for (String line : handshake.split("\r\n")) {
                    if (line.toLowerCase().startsWith("sec-websocket-key:")) key = line.substring(line.indexOf(':') + 1).trim();
                }
                String accept = Base64.getEncoder().encodeToString(MessageDigest.getInstance("SHA-1")
                        .digest((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").getBytes(StandardCharsets.US_ASCII)));
                synchronized (this) {
                    OutputStream out = socket.getOutputStream();
                    out.write(("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                            + "Sec-WebSocket-Accept: " + accept + "\r\n\r\n").getBytes(StandardCharsets.US_ASCII));
                    out.flush();
                }
                stub.greeting.accept(this);
                while (true) {
                    int b0 = in.read();
                    if (b0 < 0) break;
                    int b1 = in.read();
                    int opcode = b0 & 0x0f;
                    boolean masked = (b1 & 0x80) != 0;
                    long length = b1 & 0x7f;
                    if (length == 126) {
                        length = (in.read() << 8) | in.read();
                    } else if (length == 127) {
                        length = 0;
                        for (int i = 0; i < 8; i++) length = (length << 8) | in.read();
                    }
                    byte[] mask = masked ? in.readNBytes(4) : new byte[4];
                    byte[] payload = in.readNBytes((int) length);
                    for (int i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
                    if (!masked) unmaskedFrame = true;
                    if (opcode == 8) {
                        closeFrame = true;
                        frame(8, payload, true);
                        break;
                    } else if (opcode == 9) {
                        protocolPings.incrementAndGet();
                        frame(10, payload, true);
                    } else if (opcode == 1) {
                        String text = new String(payload, StandardCharsets.UTF_8);
                        received.add(text);
                        stub.script.accept(this, JSON.readTree(text));
                    }
                }
            } catch (Exception gone) {
                // the client went away, or the test dropped the socket
            } finally {
                closed = true;
                drop();
            }
        }

        synchronized void frame(int opcode, byte[] payload, boolean fin) throws IOException {
            OutputStream out = socket.getOutputStream();
            out.write((fin ? 0x80 : 0) | opcode);
            int n = payload.length;
            if (n < 126) {
                out.write(n);
            } else if (n < 65_536) {
                out.write(126);
                out.write(n >> 8);
                out.write(n & 0xff);
            } else {
                out.write(127);
                for (int i = 7; i >= 0; i--) out.write((int) (((long) n >> (8 * i)) & 0xff));
            }
            out.write(payload);
            out.flush();
        }

        void send(String text) {
            try {
                frame(1, text.getBytes(StandardCharsets.UTF_8), true);
            } catch (IOException gone) {
                // the client went away
            }
        }

        /** One text message as a text frame without FIN followed by a continuation frame. */
        void sendInTwoFrames(String text) {
            byte[] bytes = text.getBytes(StandardCharsets.US_ASCII);
            int half = bytes.length / 2;
            try {
                synchronized (this) {
                    frame(1, java.util.Arrays.copyOfRange(bytes, 0, half), false);
                    frame(0, java.util.Arrays.copyOfRange(bytes, half, bytes.length), true);
                }
            } catch (IOException gone) {
                // the client went away
            }
        }

        void drop() {
            try {
                socket.close();
            } catch (IOException ignored) {
                // closing
            }
        }

        List<JsonNode> frames() {
            List<JsonNode> out = new ArrayList<>();
            for (String text : received) out.add(JSON.readTree(text));
            return out;
        }

        List<String> subscribed() {
            List<String> out = new ArrayList<>();
            for (JsonNode frame : frames()) {
                if ("subscribe".equals(str(frame, "action"))) out.add(str(frame, "symbol"));
            }
            return out;
        }
    }

    static String str(JsonNode node, String field) {
        JsonNode value = node.get(field);
        return value != null && value.isString() ? value.asString() : "";
    }

    static String tick(String symbol, double price, String ts) {
        return tick(symbol, price, ts, "0.0015");
    }

    /** {@code volume} is the JSON value of the tick's volume (the trade's size in coins); null leaves the field out. */
    static String tick(String symbol, double price, String ts, String volume) {
        return "{\"type\":\"tick\",\"symbol\":\"" + symbol + "\",\"price\":" + price + ",\"bid\":" + (price - 0.01)
                + ",\"ask\":" + (price + 0.01) + (volume == null ? "" : ",\"volume\":" + volume)
                + ",\"ts\":\"" + ts + "\",\"name\":\"x\",\"replay\":false}";
    }

    // ----------------------------------------------------------- REST stub

    static final DateTimeFormatter CSV_TIME = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss").withZone(ZoneOffset.UTC);

    HttpServer rest;
    /** "BTCUSDT/1m" -> bar start -> close. */
    final Map<String, ConcurrentSkipListMap<Long, Double>> store = new ConcurrentHashMap<>();
    final List<String> restPaths = new CopyOnWriteArrayList<>();
    final List<String> restKeys = new CopyOnWriteArrayList<>();

    void handleRest(HttpExchange exchange) throws IOException {
        try {
            Map<String, String> params = new HashMap<>();
            String raw = exchange.getRequestURI().getRawQuery();
            for (String part : (raw == null ? "" : raw).split("&")) {
                int eq = part.indexOf('=');
                if (eq > 0) params.put(part.substring(0, eq), URLDecoder.decode(part.substring(eq + 1), StandardCharsets.UTF_8));
            }
            String path = exchange.getRequestURI().getPath();
            restPaths.add(path + "?" + raw);
            restKeys.add(String.valueOf(exchange.getRequestHeaders().getFirst("X-API-Key")));
            int status = 200;
            String body;
            switch (path) {
                case "/v3/preview" -> {
                    var bars = store.get(params.get("symbol") + "/" + params.get("timeframe"));
                    StringBuilder rows = new StringBuilder();
                    if (bars != null) {
                        for (var e : bars.tailMap(bars.lastKey() - 9 * ("1d".equals(params.get("timeframe")) ? 86_400 : 60)).entrySet()) {
                            if (rows.length() > 0) rows.append(',');
                            rows.append("{\"time\":\"").append(CSV_TIME.format(Instant.ofEpochSecond(e.getKey())))
                                    .append("\",\"open\":1.0,\"high\":3.0,\"low\":0.5,\"close\":").append(e.getValue())
                                    .append(",\"volume\":448612000,\"trades\":7}"); // raw: 1e-8 coins
                        }
                    }
                    // A server that echoed the key in a message must not get it into our answer.
                    body = "{\"market\":\"crypto\",\"columns\":[\"time\"],\"rows\":[" + rows + "],\"availability\":{\"candles\":"
                            + "{\"available\":null}},\"message\":\"echo " + KEY + "\"}";
                }
                case "/v3/pairs" -> body = "{\"market\":\"crypto\",\"pairs\":[{\"symbol\":\"WBTCUSDT\",\"tick_last\":\"2020-01-01\"},"
                        + "{\"symbol\":\"BTCUSDT\",\"active\":true,\"tick_count\":4133075525,\"tick_count_status\":\"counted\","
                        + "\"tick_count_as_of\":\"2026-12-14T00:30:00Z\",\"tick_first\":\"2017-08-17\",\"tick_last\":\"2026-12-13\"}]}";
                case "/v3/overview" -> body = "{\"stats\":{},\"history\":{\"rows\":4862034,\"first\":\"2017-08-17 04:00:00\","
                        + "\"last\":\"2026-12-13 23:59:00\",\"as_of\":\"2026-12-14T05:45:00Z\"}}";
                case "/v3/export" -> {
                    var bars = store.get(params.get("symbol") + "/" + params.get("timeframe"));
                    long from = Instant.parse(params.get("from")).getEpochSecond();
                    long to = Instant.parse(params.get("to")).getEpochSecond();
                    StringBuilder csv = new StringBuilder("\"time\",\"open\",\"high\",\"low\",\"close\",\"volume\",\"trades\"\n");
                    int rows = 0;
                    if (bars != null) {
                        for (var e : bars.subMap(from, to).entrySet()) {
                            csv.append('"').append(CSV_TIME.format(Instant.ofEpochSecond(e.getKey()))).append("\",1.0,3.0,0.5,")
                                    .append(e.getValue()).append(",448612000,7\n");
                            rows++;
                        }
                    }
                    status = rows == 0 ? 404 : 200;
                    body = rows == 0 ? "{\"code\":\"data-unavailable\",\"message\":\"No stored data\"}" : csv.toString();
                }
                default -> {
                    status = 404;
                    body = "{\"code\":\"not-found\"}";
                }
            }
            byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
            exchange.sendResponseHeaders(status, bytes.length);
            exchange.getResponseBody().write(bytes);
        } finally {
            exchange.close();
        }
    }

    void publish(String series, long step, String first, String last, double close) {
        var bars = store.computeIfAbsent(series, k -> new ConcurrentSkipListMap<>());
        for (long t = epoch(first); t <= epoch(last); t += step) bars.put(t, close);
    }

    // -------------------------------------------------------------- fixture

    WsStub ws;
    TestClock clock = new TestClock("2026-12-14T12:02:30Z");
    ListAppender<ILoggingEvent> logs;
    final List<CryptoLseStream> streams = new ArrayList<>();
    final List<CryptoLseRepository> repositories = new ArrayList<>();

    @BeforeEach void start() throws Exception {
        ws = new WsStub();
        rest = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        rest.createContext("/", this::handleRest);
        rest.start();
        logs = new ListAppender<>();
        logs.start();
        ((Logger) LoggerFactory.getLogger(CryptoLseStream.class)).addAppender(logs);
        ((Logger) LoggerFactory.getLogger(CryptoLseRepository.class)).addAppender(logs);
    }

    @AfterEach void stop() {
        streams.forEach(s -> ReflectionTestUtils.invokeMethod(s, "shutdown"));
        repositories.forEach(r -> ReflectionTestUtils.invokeMethod(r, "shutdown"));
        ws.close();
        rest.stop(0);
        ((Logger) LoggerFactory.getLogger(CryptoLseStream.class)).detachAppender(logs);
        ((Logger) LoggerFactory.getLogger(CryptoLseRepository.class)).detachAppender(logs);
    }

    CryptoLseStream stream() {
        return stream(KEY, ws.url(), true);
    }

    /** Deadlines are checked every 10 ms against the test clock. */
    CryptoLseStream stream(String key, String url, boolean enabled) {
        var stream = new CryptoLseStream(key, url, enabled, SYMBOLS, clock, 10);
        streams.add(stream);
        return stream;
    }

    CryptoLseRepository repository(CryptoLseStream stream) {
        var repo = new CryptoLseRepository(KEY, "http://127.0.0.1:" + rest.getAddress().getPort(), SYMBOLS, clock,
                Duration.ofSeconds(10), Duration.ofSeconds(10), 4 * 1024 * 1024, stream);
        repositories.add(repo);
        return repo;
    }

    static long epoch(String iso) {
        return Instant.parse(iso).getEpochSecond();
    }

    static void await(BooleanSupplier condition, String what) {
        long deadline = System.nanoTime() + Duration.ofSeconds(10).toNanos();
        while (!condition.getAsBoolean()) {
            if (System.nanoTime() > deadline) fail("Timed out waiting for: " + what);
            pause(5);
        }
    }

    static void pause(long millis) {
        try {
            Thread.sleep(millis);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }

    static String state(CryptoLseStream stream) {
        return (String) stream.status().get("state");
    }

    @SuppressWarnings("unchecked")
    static Map<String, Object> pairStatus(CryptoLseStream stream, String pair) {
        for (Map<String, Object> row : (List<Map<String, Object>>) stream.status().get("pairs")) {
            if (pair.equals(row.get("pair"))) return row;
        }
        throw new AssertionError("No pair " + pair);
    }

    /** Ticks of a pair the stream has dealt with so far, kept or ignored. */
    @SuppressWarnings("unchecked")
    static long seen(CryptoLseStream stream, String pair) {
        Map<String, Object> row = pairStatus(stream, pair);
        long n = (Long) row.get("ticks");
        for (Object ignored : ((Map<String, Object>) row.get("ignored")).values()) n += (Long) ignored;
        return n;
    }

    /** Opens the stream for BTC and waits until the subscription is acknowledged. */
    Conn connected(CryptoLseStream stream) {
        stream.touch("BTCUSDT");
        await(() -> "authenticated".equals(state(stream)) && Boolean.TRUE.equals(pairStatus(stream, "BTCUSDT").get("confirmed")),
                "authenticated and subscribed");
        return ws.last();
    }

    void assertNoSecretLogged() {
        for (ILoggingEvent event : logs.list) {
            String text = event.getFormattedMessage()
                    + (event.getThrowableProxy() == null ? "" : event.getThrowableProxy().getMessage());
            assertFalse(text.contains("TOPSECRET") || text.contains(KEY), text);
        }
    }

    static Bar bar(long t, double o, double h, double l, double c) {
        return new Bar(t, o, h, l, c, 5.0);
    }

    static Minute minute(String iso, double price, boolean whole) {
        return new Minute(epoch(iso), price, price + 1, price - 1, price + 0.5, 0.1, whole, true);
    }

    // ------------------------------------------------------------- protocol

    @Test void nothingIsConnectedUntilTheFirstCryptoRequest() {
        var stream = stream();
        assertTrue(stream.isOn());
        pause(80);
        assertEquals("idle", state(stream));
        assertEquals(0, ws.connections.size());
        assertNull(stream.lastTick("BTCUSDT"));

        stream.touch("DOGEUSDT"); // not on the allowlist: no connection for it
        pause(80);
        assertEquals(0, ws.connections.size());
    }

    @Test void authenticatesAfterTheWelcomeThenSubscribesAndTheKeyIsOnlyInTheAuthFrame() {
        List<Integer> sentBeforeWelcome = new CopyOnWriteArrayList<>();
        ws.greeting = conn -> {
            pause(150);
            sentBeforeWelcome.add(conn.received.size());
            conn.send("{\"type\":\"welcome\",\"message\":\"hello\"}");
        };
        var stream = stream();
        Conn conn = connected(stream);

        assertEquals(List.of(0), sentBeforeWelcome); // the client speaks only after the server did
        List<JsonNode> frames = conn.frames();
        assertEquals(2, frames.size());
        assertEquals("{\"action\":\"auth\",\"api_key\":\"" + KEY + "\"}", conn.received.get(0));
        assertEquals("{\"action\":\"subscribe\",\"symbol\":\"BTC/USD\"}", conn.received.get(1));
        assertFalse(conn.unmaskedFrame);

        // No credential in the opening handshake (URL, headers), in any other frame, log or status.
        assertTrue(conn.handshake.startsWith("GET / HTTP/1.1"), conn.handshake);
        assertFalse(conn.handshake.contains(KEY) || conn.handshake.contains("TOPSECRET"), conn.handshake);
        assertFalse(conn.handshake.toLowerCase().contains("x-api-key"));
        for (int i = 1; i < conn.received.size(); i++) assertFalse(conn.received.get(i).contains(KEY));
        assertNoSecretLogged();
        String status = JSON.writeValueAsString(stream.status());
        assertFalse(status.contains(KEY) || status.contains("TOPSECRET"), status);

        assertEquals("registered", stream.status().get("tier"));
        assertEquals(3, stream.status().get("catalogueSymbols"));
        assertEquals(2, stream.status().get("catalogueCrypto"));
        assertEquals(1, ws.connections.size());

        // A second pair is subscribed on the same connection, once.
        stream.touch("ETHUSDT");
        stream.touch("ETHUSDT");
        stream.touch("BTCUSDT");
        await(() -> conn.subscribed().size() == 2, "ETH subscribed");
        pause(60);
        assertEquals(List.of("BTC/USD", "ETH/USD"), conn.subscribed());
        assertEquals(1, ws.connections.size());
    }

    @Test void streamSymbolsComeFromTheCatalogueWithAFallbackWhenUnlisted() {
        // BTC: the Tether spelling is listed and wins over the dollar one. ETH: only the dollar pair.
        // SOL: listed, but not as crypto, so it is not trusted: REST spelling first, then SOL/USD.
        ws.catalogue = "[{\"symbol\":\"BTC/USD\",\"category\":\"crypto\"},{\"symbol\":\"BTC/USDT\",\"category\":\"crypto\"},"
                + "{\"symbol\":\"ETH/USD\",\"category\":\"crypto\"},{\"symbol\":\"SOLUSD\",\"category\":\"stocks\"}]";
        ws.script = (conn, message) -> {
            if ("subscribe".equals(str(message, "action")) && "SOLUSDT".equals(str(message, "symbol"))) {
                conn.send("{\"type\":\"error\",\"code\":\"UNKNOWN_SYMBOL\",\"message\":\"no such symbol\"}");
            } else {
                ws.lse(conn, message);
            }
        };
        var stream = stream();
        stream.touch("BTCUSDT");
        stream.touch("ETHUSDT");
        stream.touch("SOLUSDT");
        await(() -> ws.connections.size() == 1 && ws.last().subscribed().size() == 4, "four subscribes");
        Conn conn = ws.last();
        assertEquals(Set.of("BTC/USDT", "ETH/USD", "SOLUSDT", "SOL/USD"), Set.copyOf(conn.subscribed()));
        assertTrue(conn.subscribed().indexOf("SOLUSDT") < conn.subscribed().indexOf("SOL/USD"));
        await(() -> Boolean.TRUE.equals(pairStatus(stream, "SOLUSDT").get("confirmed")), "SOL confirmed");
        assertEquals("BTC/USDT", pairStatus(stream, "BTCUSDT").get("streamSymbol"));
        assertEquals("ETH/USD", pairStatus(stream, "ETHUSDT").get("streamSymbol"));
        assertEquals("SOL/USD", pairStatus(stream, "SOLUSDT").get("streamSymbol"));
        assertEquals("UNKNOWN_SYMBOL", stream.status().get("lastErrorCode"));
        assertEquals("authenticated", state(stream)); // a refused symbol is not a refused key

        // Inbound symbols are mapped back the same way, whatever their punctuation.
        conn.send(tick("SOL/USD", 150.5, "2026-12-14T12:02:10Z"));
        conn.send(tick("BTC/USDT", 47_000, "2026-12-14T12:02:11Z"));
        conn.send(tick("AAPL", 200, "2026-12-14T12:02:11Z"));
        await(() -> stream.lastTick("BTCUSDT") != null, "ticks");
        assertEquals(150.5, stream.lastTick("SOLUSDT").price());
        assertEquals(47_000, stream.lastTick("BTCUSDT").price());
        assertNull(stream.lastTick("ETHUSDT"));
        await(() -> (Long) stream.status().get("unmappedTicks") == 1, "unmapped tick counted");
        assertEquals(List.of("AAPL"), stream.status().get("unmappedSymbols"));
    }

    @Test void anUnlistedSpellingThatDrawsNoAnswerGivesWayToTheNextOne() {
        ws.catalogue = "[]";
        ws.script = (conn, message) -> {
            if (!"subscribe".equals(str(message, "action"))) ws.lse(conn, message); // subscribes are never acknowledged
        };
        var stream = stream();
        stream.touch("BTCUSDT");
        await(() -> ws.connections.size() == 1 && ws.last().subscribed().size() == 1, "first spelling");
        Conn conn = ws.last();
        assertEquals(List.of("BTCUSDT"), conn.subscribed());
        pause(80);
        assertEquals(1, conn.subscribed().size()); // not before the wait is over

        clock.advanceSeconds(10);
        stream.touch("BTCUSDT");
        await(() -> conn.subscribed().size() == 2, "second spelling");
        assertEquals(List.of("BTCUSDT", "BTC/USD"), conn.subscribed());
        clock.advanceSeconds(10);
        stream.touch("BTCUSDT");
        pause(80);
        assertEquals(2, conn.subscribed().size()); // nothing left to try
        assertEquals(Boolean.FALSE, pairStatus(stream, "BTCUSDT").get("confirmed"));

        // A tick is as good as an acknowledgement.
        conn.send(tick("BTC/USD", 47_000, "2026-12-14T12:02:40Z"));
        await(() -> Boolean.TRUE.equals(pairStatus(stream, "BTCUSDT").get("confirmed")), "confirmed by a tick");
    }

    @Test void ticksAreParsedAndUnusableOnesIgnored() {
        var stream = stream();
        Conn conn = connected(stream);
        conn.send(tick("BTC/USD", 47_500.25, "2026-12-14T12:02:10.250Z"));
        await(() -> seen(stream, "BTCUSDT") == 1, "first tick");
        var first = stream.lastTick("BTCUSDT");
        assertEquals(47_500.25, first.price());
        assertEquals(epoch("2026-12-14T12:02:10Z"), first.epochSeconds());
        assertEquals(epoch("2026-12-14T12:02:10Z") * 1000 + 250, first.epochMillis());

        conn.send(tick("BTC/USD", 1, "2026-12-14T12:02:11Z").replace("\"replay\":false", "\"replay\":true"));
        conn.send(tick("BTC/USD", 0, "2026-12-14T12:02:12Z"));
        conn.send(tick("BTC/USD", -5, "2026-12-14T12:02:12Z"));
        conn.send(tick("BTC/USD", 2, "2026-12-14T12:02:12Z").replace("\"price\":2.0", "\"price\":\"NaN\""));
        conn.send(tick("BTC/USD", 2, "2026-12-14T12:02:12Z").replace("\"price\":2.0", "\"price\":null"));
        conn.send(tick("BTC/USD", 3, "yesterday"));
        conn.send(tick("BTC/USD", 3, "2026-12-14T12:02:12Z").replace("\"ts\":\"2026-12-14T12:02:12Z\"", "\"ts\":1797249732"));
        conn.send(tick("BTC/USD", 4, "2026-12-14T11:59:59Z"));  // older than the bar being built by more than a minute
        conn.send(tick("BTC/USD", 5, "2026-12-14T12:05:00Z"));  // further ahead of our clock than a feed can be
        conn.send("not json");
        conn.send("[1,2,3]");
        conn.send("{\"type\":\"something-new\",\"x\":1}");
        await(() -> seen(stream, "BTCUSDT") == 10, "all ticks dealt with");
        await(() -> (Long) stream.status().get("malformedMessages") == 2, "malformed counted");

        assertEquals(Map.of("replay", 1L, "price", 4L, "time", 2L, "stale", 1L, "future", 1L),
                pairStatus(stream, "BTCUSDT").get("ignored"));
        assertEquals(first, stream.lastTick("BTCUSDT")); // none of them moved the price
        assertEquals("authenticated", state(stream));

        // Other timestamp spellings of the same instant are read: an offset, and no zone at all (UTC).
        conn.send(tick("BTC/USD", 47_501, "2026-12-14T13:02:20+01:00"));
        await(() -> seen(stream, "BTCUSDT") == 11, "offset time");
        assertEquals(epoch("2026-12-14T12:02:20Z"), stream.lastTick("BTCUSDT").epochSeconds());
        conn.send(tick("BTC/USD", 47_502, "2026-12-14 12:02:21.5"));
        await(() -> seen(stream, "BTCUSDT") == 12, "plain time");
        assertEquals(epoch("2026-12-14T12:02:21Z"), stream.lastTick("BTCUSDT").epochSeconds());
        // A late tick is still placed in its bar but is not the last price.
        conn.send(tick("BTC/USD", 40_000, "2026-12-14T12:02:05Z"));
        await(() -> seen(stream, "BTCUSDT") == 13, "late tick");
        assertEquals(47_502, stream.lastTick("BTCUSDT").price());
        assertEquals(40_000, stream.minutes("BTCUSDT").minutes().get(0).low());
    }

    @Test void aMessageSplitOverFramesIsOneMessage() {
        var stream = stream();
        Conn conn = connected(stream);
        conn.sendInTwoFrames(tick("BTC/USD", 47_500, "2026-12-14T12:02:10Z"));
        conn.sendInTwoFrames(tick("BTC/USD", 47_501, "2026-12-14T12:02:11Z"));
        await(() -> seen(stream, "BTCUSDT") == 2, "fragmented ticks");
        assertEquals(47_501, stream.lastTick("BTCUSDT").price());
        assertEquals(0L, stream.status().get("malformedMessages"));
    }

    @Test void aCatalogueTooLargeToKeepStillAuthenticates() {
        // Larger than one message may be: it is dropped, but its head says what it was.
        StringBuilder huge = new StringBuilder("[");
        while (huge.length() < 8 * 1024 * 1024 + 1000) huge.append("{\"symbol\":\"BTC/USD\",\"category\":\"crypto\"},");
        huge.append("{\"symbol\":\"AAPL\",\"category\":\"stocks\"}]");
        ws.catalogue = huge.toString();
        var stream = stream();
        stream.touch("BTCUSDT");
        await(() -> "authenticated".equals(state(stream)) && ws.last().subscribed().size() == 1, "authenticated");
        assertEquals("registered", stream.status().get("tier"));
        assertEquals(1L, stream.status().get("oversizedMessages"));
        assertNull(stream.status().get("catalogueSymbols"));
        assertEquals(List.of("BTCUSDT"), ws.last().subscribed()); // no catalogue: the fallback spellings
    }

    @Test void minuteBarsAreBuiltFromTickTimesAcrossAMinuteBoundary() {
        clock = new TestClock("2026-12-14T12:03:30Z");
        var stream = stream();
        Conn conn = connected(stream);
        long before = stream.minutes("BTCUSDT").changes();

        conn.send(tick("BTC/USD", 100, "2026-12-14T12:00:10Z"));
        conn.send(tick("BTC/USD", 105, "2026-12-14T12:00:50Z"));
        conn.send(tick("BTC/USD", 103, "2026-12-14T12:01:05.100Z"));
        conn.send(tick("BTC/USD", 107, "2026-12-14T12:01:20Z"));
        conn.send(tick("BTC/USD", 101, "2026-12-14T12:01:30Z"));
        conn.send(tick("BTC/USD", 110, "2026-12-14T12:00:59.900Z")); // late, but within a minute of the bar being built
        conn.send(tick("BTC/USD", 102, "2026-12-14T12:01:05.050Z")); // earlier than the bar's first tick: the true open
        conn.send(tick("BTC/USD", 99, "2026-12-14T12:03:00Z"));      // 12:02 had no trade
        await(() -> seen(stream, "BTCUSDT") == 8, "ticks");

        var live = stream.minutes("BTCUSDT");
        assertTrue(live.changes() > before);
        assertEquals(List.of(
                // The minute the connection joined part-way through: not from its start.
                // Volume: the summed sizes of the minute's ticks (0.0015 each), late ones included.
                new Minute(epoch("2026-12-14T12:00:00Z"), 100, 110, 100, 110, 0.0045, false, true),
                new Minute(epoch("2026-12-14T12:01:00Z"), 102, 107, 101, 101, 0.006, true, true),
                // No bar for 12:02: a minute without ticks is not invented.
                new Minute(epoch("2026-12-14T12:03:00Z"), 99, 99, 99, 99, 0.0015, true, true)), live.minutes());
        assertFalse(live.minutes().get(0).whole());
        assertTrue(live.minutes().get(1).whole());
        assertEquals(99, stream.lastTick("BTCUSDT").price());

        // The same price again with no size changes nothing; a new extreme does, and so does a
        // trade at the same price (the bar's volume grows).
        long changes = live.changes();
        conn.send(tick("BTC/USD", 99, "2026-12-14T12:03:01Z", null));
        await(() -> seen(stream, "BTCUSDT") == 9, "repeat");
        assertEquals(changes, stream.minutes("BTCUSDT").changes());
        conn.send(tick("BTC/USD", 98, "2026-12-14T12:03:02Z"));
        await(() -> seen(stream, "BTCUSDT") == 10, "new low");
        assertTrue(stream.minutes("BTCUSDT").changes() > changes);
        long afterLow = stream.minutes("BTCUSDT").changes();
        conn.send(tick("BTC/USD", 98, "2026-12-14T12:03:03Z"));
        await(() -> seen(stream, "BTCUSDT") == 11, "same price, more volume");
        assertTrue(stream.minutes("BTCUSDT").changes() > afterLow);
        assertEquals(0.0045, stream.minutes("BTCUSDT").minutes().get(2).volume());

        // The status page shows the tick volumes as sent beside what the bar carries.
        @SuppressWarnings("unchecked")
        var volume = ((List<Map<String, Object>>) pairStatus(stream, "BTCUSDT").get("tickVolumeByMinute")).get(0);
        assertEquals(4, volume.get("ticks"));
        assertEquals(1, volume.get("volumeMissing"));
        assertEquals(0.0045, (Double) volume.get("volumeSum"), 1e-12);
        assertEquals(0.0045, volume.get("barVolume"));
    }

    @Test void aLiveBarsVolumeIsTheSumOfItsTicksSizesInCoins() {
        clock = new TestClock("2026-12-14T07:33:30Z");
        var stream = stream();
        Conn conn = connected(stream);
        conn.send(tick("BTC/USD", 47300, "2026-12-14T07:31:50Z")); // the minute the stream joined
        // 07:32, as measured: sizes that add up to 2.81781 BTC; the export published 281781000.
        String[] sizes = {"0.5", "0.00001", "1.2", "0.11779", "\"1.00001\""}; // a number sent as a string counts
        double price = 47318.25;
        int sent = 1;
        for (String size : sizes) conn.send(tick("BTC/USD", price + sent, "2026-12-14T07:32:0" + sent++ + "Z", size));
        // No usable size: the tick adds no volume, and its price still makes the bar's high and close.
        for (String size : new String[]{null, "null", "\"\"", "\"abc\"", "\"NaN\"", "-0.5", "0", "\"Infinity\""}) {
            conn.send(tick("BTC/USD", price + 100 + sent, "2026-12-14T07:32:" + (10 + sent++) + "Z", size));
        }
        int expected = sent;
        await(() -> seen(stream, "BTCUSDT") == expected, "ticks");

        Minute minute = stream.minutes("BTCUSDT").minutes().get(1);
        assertEquals(epoch("2026-12-14T07:32:00Z"), minute.t());
        assertEquals(2.81781, minute.volume()); // exactly, no float noise
        assertEquals(CryptoLseRepository.coinsFromRest(281_781_000L), minute.volume());
        assertEquals(price + 100 + sent - 1, minute.high());
        assertEquals(price + 100 + sent - 1, minute.close());
        assertEquals(price + 1, minute.open());
        assertEquals(14L, pairStatus(stream, "BTCUSDT").get("ticks")); // every tick was taken
    }

    /** The minutes measured on 2026-12-14 (see CryptoLseTests): raw export volume and the tick sum in coins. */
    @Test void aBucketFoldedFromRestAndLiveMinutesHasTheVolumeTheExportPublishesForIt() {
        long[] raw = CryptoLseTests.MEASURED_RAW;
        double[] coins = CryptoLseTests.MEASURED_COINS;
        long t0 = epoch("2026-12-14T07:30:00Z");
        // REST 1m: 07:29 .. 07:33 (07:30 and 07:31 carry 456606000 and 1 raw); 07:33 is its last bar.
        List<Bar> restMinutes = List.of(
                new Bar(t0 - 60, 1, 2, 0.5, 1.5, CryptoLseRepository.coinsFromRest(999)),
                new Bar(t0, 10, 12, 9, 11, CryptoLseRepository.coinsFromRest(456_606_000L)),
                new Bar(t0 + 60, 11, 13, 10, 12, CryptoLseRepository.coinsFromRest(1)),
                new Bar(t0 + 120, 12, 14, 11, 13, CryptoLseRepository.coinsFromRest(raw[0])),
                new Bar(t0 + 180, 13, 15, 12, 14, CryptoLseRepository.coinsFromRest(5))); // still forming when read
        // Live: 07:32 .. 07:34, whole, with the measured tick sums.
        List<Minute> minutes = List.of(
                new Minute(t0 + 120, 12, 14, 11, 13, coins[0], true, true),
                new Minute(t0 + 180, 13, 15, 12, 14, coins[1], true, true),
                new Minute(t0 + 240, 14, 16, 13, 15, coins[2], true, true));
        List<Bar> folded = CryptoLseRepository.foldLive(minutes, restMinutes, t0 - 300, 300);
        // 07:30, 07:31, 07:32 from REST (final), 07:33 and 07:34 live: the raw volumes add up to
        // what the export's own 5m candle would carry.
        long published = 456_606_000L + 1 + raw[0] + raw[1] + raw[2];
        assertEquals(List.of(new Bar(t0, 10, 16, 9, 15, CryptoLseRepository.coinsFromRest(published), true)), folded);
        assertEquals("21.36536001", String.valueOf(folded.get(0).volume()));

        // An hour of live minutes whose sizes do not add up cleanly in binary still does at 8 decimals.
        List<Minute> hour = new ArrayList<>();
        long units = 0;
        for (int i = 0; i < 60; i++) {
            long u = 10_000_001L * (i + 1) + 7;
            units += u;
            hour.add(new Minute(t0 + 1_800 + 60L * i, 1, 2, 0.5, 1.5, CryptoLseRepository.coinsFromRest(u), true, true));
        }
        List<Bar> hourly = CryptoLseRepository.foldLive(hour, List.of(), t0, 3_600);
        assertEquals(1, hourly.size());
        assertEquals(CryptoLseRepository.coinsFromRest(units), hourly.get(0).volume());
    }

    @Test void onlyAboutThreeDaysOfMinutesAreKept() {
        clock = new TestClock("2026-12-10T00:00:30Z");
        var stream = stream();
        Conn conn = connected(stream);
        int minutes = 3 * 1_440 + 25;
        for (int i = 0; i < minutes; i++) {
            Instant t = Instant.parse("2026-12-10T00:00:00Z").plusSeconds(60L * i);
            clock.now = t.plusSeconds(30);
            stream.touch("BTCUSDT");
            conn.send(tick("BTC/USD", 100 + i, t.toString()));
            // One at a time, so the test clock never runs ahead of the ticks in flight.
            double price = 100 + i;
            long deadline = System.nanoTime() + Duration.ofSeconds(10).toNanos();
            while (stream.lastTick("BTCUSDT") == null || stream.lastTick("BTCUSDT").price() != price) {
                if (System.nanoTime() > deadline) fail("Timed out at minute " + i);
                Thread.onSpinWait();
            }
        }
        await(() -> seen(stream, "BTCUSDT") == minutes, "all minutes");
        var kept = stream.minutes("BTCUSDT").minutes();
        assertEquals(3 * 1_440, kept.size());
        assertEquals(epoch("2026-12-10T00:25:00Z"), kept.get(0).t());
    }

    // ------------------------------------------------------------ lifecycle

    @Test void aRefusedKeyIsLatchedAndNotRetriedUntilALongPause() {
        ((Logger) LoggerFactory.getLogger(CryptoLseStream.class)).setLevel(Level.DEBUG);
        var stream = stream("lse_WRONGKEY_TOPSECRET", ws.url(), true);
        stream.touch("BTCUSDT");
        await(() -> "fatal".equals(state(stream)), "fatal");
        assertEquals("INVALID_KEY", stream.status().get("fatalCode"));
        await(() -> ws.last().closed, "socket closed");
        assertNull(stream.lastTick("BTCUSDT"));

        // Not on the next request, not after the usual back-off, not after ten minutes.
        for (int i = 0; i < 20; i++) {
            clock.advanceSeconds(30);
            stream.touch("BTCUSDT");
            pause(15);
        }
        assertEquals(1, ws.connections.size());
        assertEquals("fatal", state(stream));

        var warnings = logs.list.stream().filter(e -> e.getLevel() == Level.WARN).toList();
        assertEquals(1, warnings.size());
        assertTrue(warnings.get(0).getFormattedMessage().contains("INVALID_KEY"));
        assertFalse(warnings.get(0).getFormattedMessage().contains("not known")); // the server's sentence is not repeated
        for (ILoggingEvent event : logs.list) assertFalse(event.getFormattedMessage().contains("TOPSECRET"));
        assertFalse(JSON.writeValueAsString(stream.status()).contains("TOPSECRET"));

        // After the long pause a crypto request may try once more.
        clock.advanceSeconds(30 * 60);
        pause(60);
        assertEquals(1, ws.connections.size()); // and only a request does
        stream.touch("BTCUSDT");
        await(() -> ws.connections.size() == 2, "one more attempt");
        await(() -> "fatal".equals(state(stream)) && ws.last().closed, "refused again");
    }

    @Test void anyErrorBeforeAuthenticationAndAQuotaErrorAfterItAreFatal() {
        ws.greeting = c -> c.send("{\"type\":\"error\",\"code\":\"MAINTENANCE\",\"message\":\"down\"}");
        var early = stream();
        early.touch("BTCUSDT");
        await(() -> "fatal".equals(state(early)), "fatal before the greeting");
        assertEquals("MAINTENANCE", early.status().get("fatalCode"));
        assertTrue(ws.last().received.isEmpty()); // the key was never sent

        ws.greeting = c -> c.send("{\"type\":\"welcome\"}");
        var late = stream();
        Conn conn = connected(late);
        conn.send("{\"type\":\"error\",\"code\":\"QUOTA_EXCEEDED\",\"message\":\"too many\"}");
        await(() -> "fatal".equals(state(late)), "fatal after authentication");
        assertEquals("QUOTA_EXCEEDED", late.status().get("fatalCode"));
        clock.advanceSeconds(120);
        late.touch("BTCUSDT");
        pause(80);
        assertEquals(2, ws.connections.size());

        // An error code that is not a code is not echoed.
        ws.greeting = c -> c.send("{\"type\":\"error\",\"code\":\"" + KEY + " <b>\",\"message\":\"x\"}");
        var odd = stream();
        odd.touch("BTCUSDT");
        await(() -> "fatal".equals(state(odd)), "fatal");
        assertEquals("unknown", odd.status().get("fatalCode"));
        assertNoSecretLogged();
    }

    @Test void aLostConnectionIsRetriedWithBackOffAndResubscribes() {
        var stream = stream();
        Conn first = connected(stream);
        stream.touch("ETHUSDT");
        await(() -> first.subscribed().size() == 2, "both subscribed");
        first.send(tick("BTC/USD", 100, "2026-12-14T12:01:10Z"));
        first.send(tick("BTC/USD", 101, "2026-12-14T12:02:10Z"));
        await(() -> seen(stream, "BTCUSDT") == 2, "ticks");
        assertTrue(stream.minutes("BTCUSDT").minutes().get(1).whole());

        first.drop();
        await(() -> "waiting".equals(state(stream)), "waiting to reconnect");
        assertEquals(1L, stream.status().get("reconnects"));
        // The bar being built lost its connection: it is kept, but no longer counts as whole.
        var minutes = stream.minutes("BTCUSDT").minutes();
        assertEquals(2, minutes.size());
        assertFalse(minutes.get(1).unbroken());
        assertNull(stream.lastTick("BTCUSDT")); // a price does not outlive its connection
        assertEquals(101.0, pairStatus(stream, "BTCUSDT").get("lastTickPrice")); // the status page still shows it
        assertEquals(Boolean.FALSE, pairStatus(stream, "BTCUSDT").get("lastTickIsLive"));

        stream.touch("BTCUSDT");
        pause(80);
        assertEquals(1, ws.connections.size()); // not before 3 s
        clock.advanceSeconds(3);
        stream.touch("BTCUSDT");
        await(() -> ws.connections.size() == 2 && ws.last().subscribed().size() == 2, "reconnected and resubscribed");
        Conn second = ws.last();
        assertEquals("{\"action\":\"auth\",\"api_key\":\"" + KEY + "\"}", second.received.get(0));
        assertEquals(Set.of("BTC/USD", "ETH/USD"), Set.copyOf(second.subscribed()));
        await(() -> "authenticated".equals(state(stream)), "authenticated again");

        // The minute the new connection joins is not "from its start" either; the next one is.
        second.send(tick("BTC/USD", 102, "2026-12-14T12:02:40Z"));
        await(() -> seen(stream, "BTCUSDT") == 3, "tick after reconnect");
        clock.advanceSeconds(25); // 12:02:58: the tick below is within the few seconds a clock may be off
        second.send(tick("BTC/USD", 103, "2026-12-14T12:03:05Z"));
        await(() -> seen(stream, "BTCUSDT") == 4, "ticks after reconnect");
        minutes = stream.minutes("BTCUSDT").minutes();
        assertFalse(minutes.get(1).whole());
        assertEquals(102, minutes.get(1).close());
        assertTrue(minutes.get(2).whole());

        // Dropped again straight away: the pause doubles.
        second.drop();
        await(() -> "waiting".equals(state(stream)), "waiting again");
        clock.advanceSeconds(3);
        stream.touch("BTCUSDT");
        pause(80);
        assertEquals(2, ws.connections.size());
        clock.advanceSeconds(3);
        stream.touch("BTCUSDT");
        await(() -> ws.connections.size() == 3, "second reconnect after 6 s");
        assertEquals(2L, stream.status().get("reconnects"));
        assertNoSecretLogged();
    }

    @Test void pingsEvery25SecondsAndASilentConnectionIsReplaced() {
        var stream = stream();
        Conn conn = connected(stream);
        pause(60);
        assertEquals(2, conn.received.size());

        clock.advanceSeconds(25);
        stream.touch("BTCUSDT");
        await(() -> conn.received.size() == 3, "ping");
        assertEquals("{\"action\":\"ping\"}", conn.received.get(2));
        await(() -> conn.protocolPings.get() >= 1, "protocol ping");

        // From here the server says nothing at all: after 90 s without a message it is taken as dead.
        // Time passes in small steps, as it really does: pings keep going out every 25 s, and the
        // silence is counted from the last message received, not from the last ping sent.
        pause(100); // the pong for that ping has arrived
        ws.script = (c, message) -> { };
        int before = conn.received.size();
        for (int second = 1; second <= 85; second++) {
            clock.advanceSeconds(1);
            stream.touch("BTCUSDT");
            pause(15);
        }
        assertEquals("authenticated", state(stream));
        assertEquals(before + 3, conn.received.size()); // pings at 25, 50 and 75 s, all unanswered
        for (int second = 86; second <= 95 && !"waiting".equals(state(stream)); second++) {
            clock.advanceSeconds(1);
            stream.touch("BTCUSDT");
            pause(15);
        }
        await(() -> "waiting".equals(state(stream)), "stalled");
        assertEquals("stalled", stream.status().get("lastLoss"));
        assertEquals(1L, stream.status().get("reconnects"));
    }

    @Test void aTickIsALivePriceOnlyWhileItsConnectionIsUpAndItIsRecent() {
        var stream = stream();
        Conn conn = connected(stream);
        conn.send(tick("BTC/USD", 100, "2026-12-14T12:02:10Z"));
        await(() -> seen(stream, "BTCUSDT") == 1, "tick");
        assertEquals(100, stream.lastTick("BTCUSDT").price());
        assertEquals(Boolean.TRUE, pairStatus(stream, "BTCUSDT").get("lastTickIsLive"));

        // Connected, but the pair has been silent for more than two minutes: no live price.
        for (int i = 0; i < 6; i++) { // in steps, with the pongs keeping the connection alive
            clock.advanceSeconds(20);
            stream.touch("BTCUSDT");
            pause(60);
        }
        assertEquals("authenticated", state(stream));
        assertEquals(100, stream.lastTick("BTCUSDT").price()); // exactly 120 s: still in
        clock.advanceSeconds(1);
        assertNull(stream.lastTick("BTCUSDT"));
        assertNull(stream.awaitTick("BTCUSDT", 200));
        // The bars are data, not a quote: they stay.
        assertEquals(1, stream.minutes("BTCUSDT").minutes().size());

        // A new tick is a live price again; a refusal (quota) takes it away at once.
        conn.send(tick("BTC/USD", 102, "2026-12-14T12:04:31Z"));
        await(() -> seen(stream, "BTCUSDT") == 2, "tick");
        assertEquals(102, stream.lastTick("BTCUSDT").price());
        conn.send("{\"type\":\"error\",\"code\":\"QUOTA_EXCEEDED\",\"message\":\"too many\"}");
        await(() -> "fatal".equals(state(stream)), "fatal");
        assertNull(stream.lastTick("BTCUSDT"));
        assertNull(stream.awaitTick("BTCUSDT", 200));
    }

    @Test void aTickStampedAheadOfTheClockNeitherDisplacesRealTicksNorBecomesThePrice() {
        clock = new TestClock("2026-12-14T12:05:30Z");
        var stream = stream();
        Conn conn = connected(stream);
        conn.send(tick("BTC/USD", 100, "2026-12-14T12:04:50Z"));
        conn.send(tick("BTC/USD", 101, "2026-12-14T12:05:29Z"));
        conn.send(tick("BTC/USD", 999, "2026-12-14T12:07:10Z")); // 100 s ahead: not believed
        conn.send(tick("BTC/USD", 102, "2026-12-14T12:05:30Z")); // the real minute goes on
        await(() -> seen(stream, "BTCUSDT") == 4, "ticks");
        assertEquals(1L, ((Map<?, ?>) pairStatus(stream, "BTCUSDT").get("ignored")).get("future"));
        assertEquals(0L, ((Map<?, ?>) pairStatus(stream, "BTCUSDT").get("ignored")).get("stale"));
        assertEquals(102, stream.lastTick("BTCUSDT").price());
        assertEquals(epoch("2026-12-14T12:05:30Z"), stream.lastTick("BTCUSDT").epochSeconds());
        var minutes = stream.minutes("BTCUSDT").minutes();
        assertEquals(2, minutes.size()); // no 12:07 bar
        assertEquals(new Minute(epoch("2026-12-14T12:05:00Z"), 101, 102, 101, 102, 0.003, true, true), minutes.get(1));

        // Within the few seconds a clock may be off, a tick can open the next minute early; ticks
        // of the current minute are still placed (the allowance is far below a minute).
        clock.advanceSeconds(25); // 12:05:55
        conn.send(tick("BTC/USD", 103, "2026-12-14T12:06:02Z"));
        conn.send(tick("BTC/USD", 104, "2026-12-14T12:05:56Z"));
        await(() -> seen(stream, "BTCUSDT") == 6, "ticks");
        minutes = stream.minutes("BTCUSDT").minutes();
        assertEquals(3, minutes.size());
        assertEquals(104, minutes.get(1).close());
        assertEquals(104, minutes.get(1).high());
        assertEquals(0L, ((Map<?, ?>) pairStatus(stream, "BTCUSDT").get("ignored")).get("stale"));
    }

    @Test void shutdownClosesTheSocketEvenWhenTheSessionThreadIsStuck() throws Exception {
        var stream = stream();
        Conn conn = connected(stream);
        // The session thread is busy (as in a send that blocks on a dead link) and stays so for
        // longer than shutdown waits for it.
        var session = (java.util.concurrent.ExecutorService) ReflectionTestUtils.getField(stream, "session");
        var stuck = new java.util.concurrent.CountDownLatch(1);
        session.execute(() -> {
            stuck.countDown();
            try {
                Thread.sleep(30_000);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
        });
        assertTrue(stuck.await(5, java.util.concurrent.TimeUnit.SECONDS));
        ReflectionTestUtils.invokeMethod(stream, "shutdown");
        await(() -> conn.closed, "socket closed although the close task never ran");
        assertNull(ReflectionTestUtils.getField(stream, "socket"));
        assertNull(ReflectionTestUtils.getField(stream, "client"));
        assertTrue(session.isShutdown());
    }

    @Test void theSocketIsClosedWhenNobodyAsksForCryptoAndReopenedOnTheNextRequest() {
        var stream = stream();
        Conn conn = connected(stream);
        conn.send(tick("BTC/USD", 100, "2026-12-14T12:02:10Z"));
        await(() -> seen(stream, "BTCUSDT") == 1, "tick");

        quietly(14 * 60);
        assertFalse(conn.closed);
        stream.touch("BTCUSDT"); // a request: the 15 minutes start again
        quietly(14 * 60);
        assertFalse(conn.closed);

        clock.advanceSeconds(60);
        await(() -> conn.closed && "idle".equals(state(stream)), "closed when idle");
        assertTrue(conn.closeFrame); // closed properly, not just dropped
        pause(80);
        assertEquals(1, ws.connections.size()); // and not reconnected on its own
        assertEquals(0L, stream.status().get("reconnects"));
        assertNull(stream.lastTick("BTCUSDT")); // the old tick is not a live price any more
        assertNull(stream.awaitTick("BTCUSDT", 0));

        stream.touch("BTCUSDT");
        await(() -> ws.connections.size() == 2 && "authenticated".equals(state(stream)), "reopened");
        await(() -> ws.last().subscribed().equals(List.of("BTC/USD")), "subscribed again");
    }

    /** Lets time pass with no crypto request, in steps short enough for the pings to be answered. */
    void quietly(long seconds) {
        for (long done = 0; done < seconds; done += 20) {
            clock.advanceSeconds(Math.min(20, seconds - done));
            pause(40);
        }
    }

    @Test void shutdownClosesTheSocketBeforeItReturns() {
        var stream = stream();
        Conn conn = connected(stream);
        ReflectionTestUtils.invokeMethod(stream, "shutdown");
        assertFalse(stream.isOn());
        await(() -> conn.closed, "closed");
        assertTrue(conn.closeFrame);
        stream.touch("BTCUSDT");
        pause(80);
        assertEquals(1, ws.connections.size());
        assertDoesNotThrow(() -> ReflectionTestUtils.invokeMethod(stream, "shutdown")); // twice is fine
    }

    @Test void theStreamIsOffWithoutAKeyWhenSwitchedOffOrTowardsAnUnsafeUrl() {
        for (CryptoLseStream off : List.of(stream("", ws.url(), true), stream("  ", ws.url(), true),
                stream("bad key with spaces", ws.url(), true), stream(KEY, ws.url(), false),
                stream(KEY, "ws://example.com", true), stream(KEY, "https://london-ws.londonstrategicedge.com", true),
                stream(KEY, "wss://user:pw@example.com", true), stream(KEY, "wss://example.com/?api_key=x", true),
                stream(KEY, "not a url", true))) {
            assertFalse(off.isOn());
            assertEquals("off", state(off));
            off.touch("BTCUSDT");
            assertNull(off.lastTick("BTCUSDT"));
            assertNull(off.awaitTick("BTCUSDT", 50));
            assertTrue(off.minutes("BTCUSDT").minutes().isEmpty());
        }
        pause(80);
        assertEquals(0, ws.connections.size());
        assertEquals("disabled", stream(KEY, ws.url(), false).status().get("offReason"));
        assertEquals("no-key", stream("", ws.url(), true).status().get("offReason"));
        assertEquals("bad-url", stream(KEY, "ws://example.com", true).status().get("offReason"));
        assertTrue(stream(KEY, " ", true).isOn()); // blank = the real host, wss
        assertNoSecretLogged();

        // The REST repository owns the stream: without a usable REST source it never streams.
        var orphan = stream();
        var noRest = new CryptoLseRepository("", "http://127.0.0.1:" + rest.getAddress().getPort(), SYMBOLS, clock,
                Duration.ofSeconds(5), Duration.ofSeconds(5), 1024, orphan);
        repositories.add(noRest);
        assertFalse(orphan.isOn());
        assertEquals("rest-off", orphan.status().get("offReason"));
        assertTrue(noRest.read("BTC-USD", "1m", null).bars().isEmpty());
        assertNull(noRest.liveTick("BTC-USD", 0));
        pause(60);
        assertEquals(0, ws.connections.size());
    }

    // ---------------------------------------------------------------- merge

    @Test void liveMinutesGoOnTopOfTheRestSeriesAndTheGapStaysAGap() {
        clock = new TestClock("2026-12-14T12:00:40Z");
        // The export ends with yesterday's last minute, as LSE's does.
        publish("BTCUSDT/1m", 60, "2026-12-13T23:50:00Z", "2026-12-13T23:59:00Z", 1.0);
        var stream = stream();
        var repo = repository(stream);
        long from = epoch("2026-12-13T23:50:00Z");

        Series cold = repo.read("BTC-USD", "1m", from); // also what wakes the stream
        assertEquals(10, cold.bars().size());
        assertTrue(cold.bars().stream().noneMatch(Bar::live));
        await(() -> "authenticated".equals(state(stream)) && Boolean.TRUE.equals(pairStatus(stream, "BTCUSDT").get("confirmed")),
                "stream woken by the read");
        Conn conn = ws.last();
        assertEquals(cold.version(), repo.read("BTC-USD", "1m", from).version()); // nothing live yet: nothing changed

        conn.send(tick("BTC/USD", 49, "2026-12-14T11:58:30Z")); // the minute the stream joined: not a bar
        conn.send(tick("BTC/USD", 50, "2026-12-14T11:59:10Z"));
        conn.send(tick("BTC/USD", 52, "2026-12-14T11:59:40Z"));
        conn.send(tick("BTC/USD", 51, "2026-12-14T12:00:05Z"));
        await(() -> seen(stream, "BTCUSDT") == 4, "ticks");

        Series merged = repo.read("BTC-USD", "1m", from);
        assertEquals(12, merged.bars().size());
        assertEquals(cold.bars(), merged.bars().subList(0, 10)); // REST bars untouched
        // Twelve hours without a bar between them: nothing interpolated, nothing invented.
        // A live bar's volume is the sum of its ticks' sizes, in coins.
        assertEquals(List.of(new Bar(epoch("2026-12-14T11:59:00Z"), 50, 52, 50, 52, 0.003, true),
                new Bar(epoch("2026-12-14T12:00:00Z"), 51, 51, 51, 51, 0.0015, true)), merged.bars().subList(10, 12));
        assertNotEquals(cold.version(), merged.version());
        assertEquals(merged.version(), repo.read("BTC-USD", "1m", from).version());
        // A /since read sees the same tail.
        assertEquals(merged.bars().subList(10, 12), repo.read("BTC-USD", "1m", epoch("2026-12-14T11:59:00Z")).bars());
        assertEquals(51, repo.liveTick("BTC-USD", 0).price());

        // The developing candle moves: the version changes with every live change, and only then.
        conn.send(tick("BTC/USD", 53, "2026-12-14T12:00:20Z"));
        await(() -> seen(stream, "BTCUSDT") == 5, "tick");
        Series moved = repo.read("BTC-USD", "1m", from);
        assertNotEquals(merged.version(), moved.version());
        assertEquals(new Bar(epoch("2026-12-14T12:00:00Z"), 51, 53, 51, 53, 0.003, true), moved.bars().get(11));
        conn.send(tick("BTC/USD", 53, "2026-12-14T12:00:21Z", null)); // same price, no size: same bars, same version
        await(() -> seen(stream, "BTCUSDT") == 6, "tick");
        assertEquals(moved.version(), repo.read("BTC-USD", "1m", from).version());
        conn.send(tick("BTC/USD", 53, "2026-12-14T12:00:22Z")); // a trade at the same price: the volume moved
        await(() -> seen(stream, "BTCUSDT") == 7, "tick");
        Series traded = repo.read("BTC-USD", "1m", from);
        assertNotEquals(moved.version(), traded.version());
        assertEquals(new Bar(epoch("2026-12-14T12:00:00Z"), 51, 53, 51, 53, 0.0045, true), traded.bars().get(11));
        moved = traded;

        // The export catches up with 11:59 only: REST wins there, the live 12:00 bar stays on top.
        publish("BTCUSDT/1m", 60, "2026-12-14T11:59:00Z", "2026-12-14T11:59:00Z", 7.0);
        clock.advanceSeconds(21);
        Series caught = repo.read("BTC-USD", "1m", from);
        assertEquals(12, caught.bars().size());
        Bar rest = caught.bars().get(10);
        assertEquals(epoch("2026-12-14T11:59:00Z"), rest.t());
        assertEquals(7.0, rest.close());
        assertEquals(4.48612, rest.volume()); // the export's 448612000, in coins
        assertFalse(rest.live());
        assertTrue(caught.bars().get(11).live());
        assertNotEquals(moved.version(), caught.version());

        // And once it has 12:00 too, no live bar is left.
        publish("BTCUSDT/1m", 60, "2026-12-14T12:00:00Z", "2026-12-14T12:00:00Z", 8.0);
        clock.advanceSeconds(21);
        Series all = repo.read("BTC-USD", "1m", from);
        assertEquals(12, all.bars().size());
        assertTrue(all.bars().stream().noneMatch(Bar::live));
        assertEquals(8.0, all.bars().get(11).close());

        // The status page then shows the minute both sources have, side by side (11:59 is final in
        // the export now): prices to compare the instruments, volumes to read what tick volume is.
        @SuppressWarnings("unchecked")
        var series = (List<Map<String, Object>>) repo.status().get("series");
        @SuppressWarnings("unchecked")
        var same = (List<Map<String, Object>>) series.get(0).get("liveVsRestSameMinute");
        assertEquals(1, same.size());
        assertEquals("2026-12-14T11:59:00Z", same.get(0).get("minute"));
        assertEquals(List.of(1.0, 3.0, 0.5, 7.0), same.get(0).get("restOhlc"));
        assertEquals(List.of(50.0, 52.0, 50.0, 52.0), same.get(0).get("liveOhlc"));
        assertEquals(4.48612, same.get(0).get("restVolume"));
        assertEquals(448_612_000L, same.get(0).get("restVolumeRaw"));
        assertEquals(0.003, same.get(0).get("liveVolume"));
        assertEquals(false, same.get(0).get("volumeMatches"));
        assertEquals(2L, same.get(0).get("ticks"));
        assertEquals(0.003, (Double) same.get(0).get("tickVolumeSum"), 1e-12);
        assertNoSecretLogged();
    }

    @Test void aMinuteCutShortByADisconnectIsABarOnlyWhileItIsTheNewest() {
        clock = new TestClock("2026-12-14T12:00:40Z");
        publish("BTCUSDT/1m", 60, "2026-12-13T23:58:00Z", "2026-12-13T23:59:00Z", 1.0);
        var stream = stream();
        var repo = repository(stream);
        long from = epoch("2026-12-13T23:58:00Z");
        repo.read("BTC-USD", "1m", from);
        await(() -> "authenticated".equals(state(stream)) && Boolean.TRUE.equals(pairStatus(stream, "BTCUSDT").get("confirmed")),
                "stream woken by the read");
        Conn first = ws.last();
        first.send(tick("BTC/USD", 49, "2026-12-14T11:58:30Z"));
        first.send(tick("BTC/USD", 50, "2026-12-14T11:59:10Z"));
        first.send(tick("BTC/USD", 51, "2026-12-14T12:00:05Z"));
        await(() -> seen(stream, "BTCUSDT") == 3, "ticks");

        first.drop(); // at 12:00:40, in the middle of the 12:00 minute
        await(() -> "waiting".equals(state(stream)), "lost");
        // Still the newest minute: shown, like any forming bar.
        Series forming = repo.read("BTC-USD", "1m", from);
        assertEquals(List.of(epoch("2026-12-14T11:59:00Z"), epoch("2026-12-14T12:00:00Z")),
                forming.bars().stream().filter(Bar::live).map(Bar::t).toList());

        clock.advanceSeconds(50); // 12:01:30
        repo.read("BTC-USD", "1m", from);
        await(() -> ws.connections.size() == 2 && "authenticated".equals(state(stream))
                && Boolean.TRUE.equals(pairStatus(stream, "BTCUSDT").get("confirmed")), "reconnected");
        Conn second = ws.last();
        second.send(tick("BTC/USD", 60, "2026-12-14T12:01:20Z")); // the minute the new connection joined
        clock.advanceSeconds(40); // 12:02:10
        second.send(tick("BTC/USD", 61, "2026-12-14T12:02:05Z"));
        await(() -> seen(stream, "BTCUSDT") == 5, "ticks after the reconnect");

        // 12:00 stopped at the moment the stream did and a later minute exists: it is not a bar
        // (its close would be that of 12:00:05 for good). 12:01 was joined part-way: not a bar.
        Series after = repo.read("BTC-USD", "1m", from);
        assertEquals(List.of(epoch("2026-12-14T11:59:00Z"), epoch("2026-12-14T12:02:00Z")),
                after.bars().stream().filter(Bar::live).map(Bar::t).toList());
        assertNotEquals(forming.version(), after.version());
    }

    @Test void coarseBarsAreFoldedFromLiveMinutesOnlyWhenExact() {
        long restLast = epoch("2026-12-14T11:50:00Z");
        List<Minute> minutes = new ArrayList<>();
        // 11:55 is missing (the stream joined at 11:56): the 11:55 bucket cannot be exact.
        for (String t : List.of("11:56", "11:57", "11:58", "11:59", "12:00", "12:01", "12:02")) {
            minutes.add(minute("2026-12-14T" + t + ":00Z", 100 + minutes.size(), true));
        }
        // Only the forming bucket 12:00 is covered from its start: open of 12:00, close of 12:02.
        // Its volume is the three minutes' (0.1 each), without float noise.
        assertEquals(List.of(new Bar(epoch("2026-12-14T12:00:00Z"), 104, 107, 103, 106.5, 0.3, true)),
                CryptoLseRepository.foldLive(minutes, List.of(), restLast, 300));

        // With the REST 1m series holding 11:55 as a final bar, the 11:55 bucket is REST + live, exactly.
        List<Bar> restMinutes = List.of(bar(epoch("2026-12-14T11:54:00Z"), 1, 2, 0.5, 1.5),
                bar(epoch("2026-12-14T11:55:00Z"), 90, 95, 89, 91), bar(epoch("2026-12-14T11:56:00Z"), 91, 96, 90, 92));
        List<Bar> folded = CryptoLseRepository.foldLive(minutes, restMinutes, restLast, 300);
        assertEquals(2, folded.size());
        // 11:55 from REST (final: REST has moved past it); 11:56 is REST's last bar, possibly still
        // forming when it was read, so the whole live minute is used for it instead.
        // Volume: REST's 5.0 for 11:55 plus four live minutes of 0.1, all in coins.
        assertEquals(new Bar(epoch("2026-12-14T11:55:00Z"), 90, 104, 89, 103.5, 5.4, true), folded.get(0));
        // Without a live 11:56 the REST series' own last bar is not trusted, and the bucket is left out.
        assertEquals(1, CryptoLseRepository.foldLive(minutes.subList(1, minutes.size()), restMinutes, restLast, 300).size());

        // REST wins wherever it has a bar: no live bar at or before the coarse series' last bar.
        assertTrue(CryptoLseRepository.foldLive(minutes, restMinutes, epoch("2026-12-14T12:00:00Z"), 300).isEmpty());
        assertEquals(1, CryptoLseRepository.foldLive(minutes, restMinutes, epoch("2026-12-14T11:55:00Z"), 300).size());

        // A hole inside a bucket, or a minute that was not streamed whole, leaves the bucket out.
        List<Minute> hole = new ArrayList<>(minutes);
        hole.remove(5); // 12:01
        assertTrue(CryptoLseRepository.foldLive(hole, List.of(), restLast, 300).isEmpty());
        List<Minute> joined = new ArrayList<>(minutes);
        joined.set(4, minute("2026-12-14T12:00:00Z", 104, false));
        assertTrue(CryptoLseRepository.foldLive(joined, List.of(), restLast, 300).isEmpty());
        List<Minute> broken = new ArrayList<>(minutes);
        broken.set(6, new Minute(epoch("2026-12-14T12:02:00Z"), 106, 107, 105, 106.5, true, false)); // the connection dropped
        assertTrue(CryptoLseRepository.foldLive(broken, List.of(), restLast, 300).isEmpty());

        // A finished bucket needs all its minutes; later buckets are judged on their own.
        List<Minute> two = new ArrayList<>();
        for (int i = 0; i < 8; i++) two.add(minute(Instant.parse("2026-12-14T12:00:00Z").plusSeconds(60L * i).toString(), 200 + i, true));
        assertEquals(List.of(epoch("2026-12-14T12:00:00Z"), epoch("2026-12-14T12:05:00Z")),
                CryptoLseRepository.foldLive(two, List.of(), restLast, 300).stream().map(Bar::t).toList());
        two.remove(3); // 12:03 gone: the finished bucket is out, the forming one stays
        assertEquals(List.of(epoch("2026-12-14T12:05:00Z")),
                CryptoLseRepository.foldLive(two, List.of(), restLast, 300).stream().map(Bar::t).toList());

        // An hour works the same way: the 11:00 hour was joined at 11:56 and is left out, the forming
        // 12:00 hour is covered from its start. A day the stream joined part-way through adds nothing.
        assertEquals(List.of(epoch("2026-12-14T12:00:00Z")),
                CryptoLseRepository.foldLive(minutes, List.of(), epoch("2026-12-14T10:00:00Z"), 3_600).stream().map(Bar::t).toList());
        assertTrue(CryptoLseRepository.foldLive(minutes, List.of(), epoch("2026-12-13T00:00:00Z"), 86_400).isEmpty());
        assertTrue(CryptoLseRepository.foldLive(List.of(), restMinutes, restLast, 300).isEmpty());
    }

    @Test void coarseSeriesEndsWhereRestEndsPlusWholeLiveBuckets() {
        clock = new TestClock("2026-12-14T12:07:30Z");
        publish("BTCUSDT/5m", 300, "2026-12-13T23:00:00Z", "2026-12-13T23:55:00Z", 1.0);
        var stream = stream();
        var repo = repository(stream);
        long from = epoch("2026-12-13T23:00:00Z");
        Series cold = repo.read("BTC-USD", "5m", from);
        assertEquals(12, cold.bars().size());
        await(() -> "authenticated".equals(state(stream)) && Boolean.TRUE.equals(pairStatus(stream, "BTCUSDT").get("confirmed")),
                "stream woken");
        Conn conn = ws.last();

        // Joined at 12:03: the 12:00 bucket can never be exact; 12:05 is, from its first minute on.
        int sent = 0;
        for (String t : List.of("12:03:20", "12:04:10", "12:05:05", "12:06:30", "12:07:10")) {
            conn.send(tick("BTC/USD", 60 + sent++, "2026-12-14T" + t + "Z"));
        }
        int expected = sent;
        await(() -> seen(stream, "BTCUSDT") == expected, "ticks");

        Series merged = repo.read("BTC-USD", "5m", from);
        assertEquals(13, merged.bars().size());
        assertEquals(cold.bars(), merged.bars().subList(0, 12));
        assertEquals(new Bar(epoch("2026-12-14T12:05:00Z"), 62, 64, 62, 64, 0.0045, true), merged.bars().get(12));
        assertNotEquals(cold.version(), merged.version());
        // The daily and hourly series get nothing from a stream that began inside their bucket.
        publish("BTCUSDT/1h", 3_600, "2026-12-13T20:00:00Z", "2026-12-13T23:00:00Z", 1.0);
        assertTrue(repo.read("BTC-USD", "1h", epoch("2026-12-13T20:00:00Z")).bars().stream().noneMatch(Bar::live));
    }

    SupabaseHistoricalDataRepository postgres = mock(SupabaseHistoricalDataRepository.class);

    @Test void aggregatedBucketsWithLiveBarsAreKeptOnlyWhenExact() {
        CryptoLseRepository crypto = mock(CryptoLseRepository.class);
        var service = new HistoricalDataService(postgres, crypto);
        ReflectionTestUtils.setField(service, "self", service);

        long t0 = epoch("2026-12-13T23:30:00Z");
        List<Bar> bars = new ArrayList<>();
        for (int i = 0; i < 6; i++) bars.add(new Bar(t0 + 300L * i, 10, 12, 9, 11, 2.5)); // REST 23:30 .. 23:55
        bars.add(new Bar(epoch("2026-12-14T12:05:00Z"), 50, 55, 49, 51, 1, true)); // live; 12:00 is missing
        bars.add(new Bar(epoch("2026-12-14T12:10:00Z"), 51, 56, 50, 52, 1, true));
        bars.add(new Bar(epoch("2026-12-14T12:15:00Z"), 52, 57, 51, 53, 0.1, true)); // the forming 15m bucket, from its start
        bars.add(new Bar(epoch("2026-12-14T12:20:00Z"), 53, 58, 52, 54, 0.2, true));
        when(crypto.findBars(eq("BTC-USD"), eq("5m"), any())).thenReturn(bars);

        HistoricalDataResponse response = service.getHistoricalData("BTC-USD", "5d", "15m");
        List<OhlcData> data = response.getData();
        assertEquals(List.of(String.valueOf(epoch("2026-12-13T23:30:00Z")), String.valueOf(epoch("2026-12-13T23:45:00Z")),
                String.valueOf(epoch("2026-12-14T12:15:00Z"))), data.stream().map(OhlcData::getTime).toList());
        // REST buckets as before, volume summed.
        assertEquals(7.5, data.get(0).getVolume().doubleValue());
        // The 12:00 bucket would have been built from 12:05 and 12:10 alone: left out instead.
        OhlcData forming = data.get(2);
        assertEquals(52, forming.getOpen());
        assertEquals(58, forming.getHigh());
        assertEquals(51, forming.getLow());
        assertEquals(54, forming.getClose());
        assertEquals(0.3, forming.getVolume()); // the live bars' volumes summed, at 8 decimals
        // The response says how many bars at its end are live-built, so the client re-reads them.
        assertEquals(1, response.getLiveBars());
        assertTrue(JSON.writeValueAsString(response).contains("\"liveBars\":1"));
        when(crypto.findBars(eq("BTC-USD"), eq("5m"), any())).thenReturn(bars.subList(0, 6));
        HistoricalDataResponse stored = service.getHistoricalData("BTC-USD", "5d", "15m");
        assertNull(stored.getLiveBars());
        assertFalse(JSON.writeValueAsString(stored).contains("liveBars")); // no live bars: the old shape

        // The same bars through /since.
        when(crypto.read(eq("BTC-USD"), eq("5m"), any())).thenReturn(new Series(bars.subList(6, 10), 99L));
        var since = service.getHistoricalDataSince("BTC-USD", "15m", epoch("2026-12-14T12:00:00Z"), null);
        assertEquals(List.of(String.valueOf(epoch("2026-12-14T12:15:00Z"))), since.getData().stream().map(OhlcData::getTime).toList());
        assertEquals(99L, since.getLastFetched());
        assertEquals(1, since.getLiveBars());
        when(crypto.read(eq("BTC-USD"), eq("1m"), any())).thenReturn(new Series(List.of(bars.get(5), bars.get(6), bars.get(7)), 100L));
        assertEquals(2, service.getHistoricalDataSince("BTC-USD", "1m", t0, null).getLiveBars());

        // A finished bucket of live bars needs all of them.
        List<Bar> finished = new ArrayList<>(bars);
        finished.add(new Bar(epoch("2026-12-14T12:30:00Z"), 54, 59, 53, 55, 0, true));
        when(crypto.findBars(eq("BTC-USD"), eq("5m"), any())).thenReturn(finished);
        assertEquals(List.of(String.valueOf(epoch("2026-12-13T23:30:00Z")), String.valueOf(epoch("2026-12-13T23:45:00Z")),
                        String.valueOf(epoch("2026-12-14T12:30:00Z"))),
                service.getHistoricalData("BTC-USD", "5d", "15m").getData().stream().map(OhlcData::getTime).toList());
    }

    // ---------------------------------------------------------------- quote

    @Test void liveQuoteForCryptoComesFromTheStreamWithItsTimeAndNeverFromYahoo() {
        CryptoLseRepository lse = mock(CryptoLseRepository.class);
        when(lse.isEnabled()).thenReturn(true);
        var marketDb = mock(SupabaseMarketDataRepository.class);
        var yahoo = mock(LiveMarketDataService.class);
        var market = new MarketDataService(marketDb, yahoo, null, lse);
        var controller = new MarketDataController(market, yahoo);

        when(lse.liveTick(eq("BTC-USD"), anyLong())).thenReturn(new CryptoLseStream.Tick(47_546.66, 1_797_231_163L, 1_797_231_163_989L));
        MarketDataResponse live = controller.getLiveMarketData("BTC-USD");
        TickerData tick = live.getTickers().get(0);
        assertEquals("BTC-USD", tick.getSymbol());
        assertEquals(47_546.66, tick.getPrice());
        assertEquals(1_797_231_163L, tick.getAsOf());
        assertNull(tick.getSimulated());
        assertEquals("{\"asOf\":1797231163,\"previousClose\":null,\"price\":47546.66,\"symbol\":\"BTC-USD\",\"volume\":null}",
                JSON.writeValueAsString(tick));

        // No tick yet (stream connecting, silent or refused): no price and no time, in the usual shape.
        TickerData none = controller.getLiveMarketData("eth-usd").getTickers().get(0);
        assertEquals("ETH-USD", none.getSymbol());
        assertNull(none.getPrice());
        assertNull(none.getAsOf());
        assertEquals(Set.of("symbol", "price", "volume", "previousClose"),
                Set.copyOf(JSON.readTree(JSON.writeValueAsString(none)).propertyNames()));
        // A pair outside the allowlist is still crypto: nothing, rather than Yahoo's other instrument.
        assertNull(controller.getLiveMarketData("DOGE-USD").getTickers().get(0).getPrice());
        // A failing LSE layer is answered, not thrown, and says nothing about itself.
        when(lse.liveTick(eq("SOL-USD"), anyLong())).thenThrow(new IllegalStateException("X-API-Key: " + KEY));
        assertNull(controller.getLiveMarketData("SOL-USD").getTickers().get(0).getPrice());

        // The dashboard card: the same tick, the previous UTC day's close when the daily series has it.
        when(lse.previousDailyClose("BTC-USD", 1_797_231_163L)).thenReturn(47_601.7);
        var cards = market.getMarketData(List.of("BTC-USD", "ETH-USD")).getTickers();
        assertEquals(47_546.66, cards.get(0).getPrice());
        assertEquals(47_601.7, cards.get(0).getPreviousClose());
        assertEquals(1_797_231_163L, cards.get(0).getAsOf());
        assertNull(cards.get(1).getPrice());

        verify(yahoo, never()).getLivePrice(any());
        verify(marketDb, never()).findFirstBySymbolOrderByTimestampDesc(any());
    }

    @Test void liveQuoteForOtherSymbolsIsUnchanged() {
        CryptoLseRepository lse = mock(CryptoLseRepository.class);
        when(lse.isEnabled()).thenReturn(true);
        var yahoo = mock(LiveMarketDataService.class);
        var marketDb = mock(SupabaseMarketDataRepository.class);
        var market = new MarketDataService(marketDb, yahoo, null, lse);
        var controller = new MarketDataController(market, yahoo);

        TickerData nq = new TickerData();
        nq.setSymbol("NQ=F");
        nq.setPrice(26_459.75);
        nq.setVolume(46_456L);
        nq.setPreviousClose(26_322.5);
        MarketDataResponse yahooAnswer = new MarketDataResponse();
        yahooAnswer.setTimestamp("1797231190");
        yahooAnswer.setTickers(List.of(nq));
        when(yahoo.getLivePrice(any())).thenReturn(yahooAnswer);

        for (String symbol : List.of("NQ=F", "ES=F", "SPY", "^VIX", "USD", "BTC-USDX")) {
            assertSame(yahooAnswer, controller.getLiveMarketData(symbol), symbol);
        }
        assertEquals("{\"tickers\":[{\"previousClose\":26322.5,\"price\":26459.75,\"symbol\":\"NQ=F\",\"volume\":46456}],"
                + "\"timestamp\":\"1797231190\"}", JSON.writeValueAsString(yahooAnswer));
        assertEquals(26_459.75, market.getMarketData(List.of("NQ=F")).getTickers().get(0).getPrice());
        verify(lse, never()).liveTick(any(), anyLong());

        // Without a key crypto is not LSE's either: the quote path is what it was.
        when(lse.isEnabled()).thenReturn(false);
        assertSame(yahooAnswer, controller.getLiveMarketData("BTC-USD"));
        verify(lse, never()).liveTick(any(), anyLong());
    }

    @Test void theLiveTickOfTheRepositoryWakesTheStreamAndRespectsTheAllowlist() {
        var stream = stream();
        var repo = repository(stream);
        assertNull(repo.liveTick("DOGE-USD", 0));
        assertNull(repo.liveTick("NQ=F", 0));
        pause(60);
        assertEquals(0, ws.connections.size());

        // The first request waits a moment for the first tick of the stream it just woke.
        ws.script = (conn, message) -> {
            ws.lse(conn, message);
            if ("subscribe".equals(str(message, "action"))) conn.send(tick("BTC/USD", 47_500, "2026-12-14T12:02:29Z"));
        };
        var tick = repo.liveTick("btc-usd", 5_000);
        assertNotNull(tick);
        assertEquals(47_500, tick.price());
        assertEquals(epoch("2026-12-14T12:02:29Z"), tick.epochSeconds());
        assertEquals(1, ws.connections.size());
        // A stream that has been up for a while without a tick for a pair is not waited for.
        clock.advanceSeconds(60);
        long started = System.nanoTime();
        assertNull(stream.awaitTick("ETHUSDT", 5_000));
        assertTrue(System.nanoTime() - started < Duration.ofSeconds(2).toNanos());
    }

    // --------------------------------------------------------------- status

    @Test @SuppressWarnings("unchecked")
    void statusShowsSeriesStreamAndProbeWithoutAnySecret() {
        clock = new TestClock("2026-12-14T06:52:40Z");
        publish("BTCUSDT/1m", 60, "2026-12-13T23:00:00Z", "2026-12-13T23:59:00Z", 47_601.7);
        publish("BTCUSDT/1d", 86_400, "2026-12-01T00:00:00Z", "2026-12-13T00:00:00Z", 47_601.7);
        var stream = stream();
        var repo = repository(stream);
        var controller = new CryptoStatusController(repo);

        repo.read("BTC-USD", "1m", epoch("2026-12-13T23:00:00Z"));
        await(() -> "authenticated".equals(state(stream)) && Boolean.TRUE.equals(pairStatus(stream, "BTCUSDT").get("confirmed")),
                "stream woken");
        ws.last().send(tick("BTC/USD", 47_546.66, "2026-12-14T06:52:39.500Z"));
        await(() -> seen(stream, "BTCUSDT") == 1, "tick");

        var response = controller.status(null);
        assertEquals(200, response.getStatusCode().value());
        Map<String, Object> status = response.getBody();
        assertFalse(status.containsKey("probe"));
        assertEquals("2026-12-14T06:52:40Z", status.get("now"));
        List<Map<String, Object>> series = (List<Map<String, Object>>) status.get("series");
        assertEquals(1, series.size());
        Map<String, Object> minutes = series.get(0);
        assertEquals("BTCUSDT", minutes.get("pair"));
        assertEquals("1m", minutes.get("interval"));
        assertEquals(60, minutes.get("bars"));
        assertEquals("2026-12-13T23:00:00Z", minutes.get("firstBar"));
        assertEquals("2026-12-13T23:59:00Z", minutes.get("lastBar"));
        Map<String, Object> export = (Map<String, Object>) minutes.get("lastExport");
        assertEquals("2026-12-14T06:52:40Z", export.get("at"));
        assertEquals("2026-12-13T23:00:00Z", export.get("from"));
        assertEquals("2026-12-14T06:53:40Z", export.get("to"));
        assertEquals(200, export.get("httpStatus"));
        assertEquals("ok", export.get("code"));
        assertEquals(60, export.get("rows"));
        Map<String, Object> streamStatus = (Map<String, Object>) status.get("stream");
        assertEquals("authenticated", streamStatus.get("state"));
        assertEquals("registered", streamStatus.get("tier"));
        Map<String, Object> btc = pairStatus(stream, "BTCUSDT");
        assertEquals("BTC/USD", btc.get("streamSymbol"));
        assertEquals(1L, btc.get("ticks"));
        assertEquals("2026-12-14T06:52:39.500Z", btc.get("lastTickTime"));
        assertEquals(0.5, btc.get("lastTickAgeSeconds"));

        // A top-up that finds nothing newer says so: sent from the last bar, answered with that one row.
        clock.advanceSeconds(21);
        repo.read("BTC-USD", "1m", epoch("2026-12-13T23:00:00Z"));
        export = (Map<String, Object>) ((List<Map<String, Object>>) repo.status().get("series")).get(0).get("lastExport");
        assertEquals("2026-12-13T23:59:00Z", export.get("from"));
        assertEquals(1, export.get("rows"));

        // The probe asks LSE for its own newest rows.
        int callsBefore = restPaths.size();
        Map<String, Object> probe = (Map<String, Object>) controller.status("btc-usd").getBody().get("probe");
        assertEquals(4, restPaths.size() - callsBefore);
        assertTrue(restPaths.get(callsBefore).startsWith("/v3/preview?market=crypto&symbol=BTCUSDT&timeframe=1m&data=candles"));
        assertFalse(restPaths.get(callsBefore).contains("from=")); // LSE picks the newest buckets itself
        assertEquals(Boolean.FALSE, probe.get("cached"));
        Map<String, Object> preview = (Map<String, Object>) ((Map<String, Object>) probe.get("lsePreview")).get("1m");
        assertEquals(200, preview.get("httpStatus"));
        assertEquals(10, preview.get("rows"));
        assertEquals("2026-12-13 23:59:00", preview.get("lastRowTime"));
        // The row is shown as LSE sent it; its volume is labelled raw, with the coins beside it.
        assertEquals(448_612_000L, ((Number) preview.get("lastRowVolumeRaw")).longValue());
        assertEquals(4.48612, preview.get("lastRowVolumeCoins"));
        assertEquals("[redacted]", preview.get("message")); // the stub echoed the key there
        Map<String, Object> daily = (Map<String, Object>) ((Map<String, Object>) probe.get("lsePreview")).get("1d");
        assertEquals("2026-12-13 00:00:00", daily.get("lastRowTime"));
        assertEquals("2026-12-13", ((Map<String, Object>) probe.get("lsePairs")).get("tick_last"));
        assertEquals("2026-12-13 23:59:00",
                ((Map<String, Object>) ((Map<String, Object>) probe.get("lseOverview")).get("history")).get("last"));
        Map<String, Object> verdict = (Map<String, Object>) probe.get("verdict");
        assertEquals("same-newest-bar", verdict.get("1m"));
        assertEquals("unknown", verdict.get("1d")); // the daily series is not held here

        // Asked again straight away: the same answer, and no further call to LSE.
        callsBefore = restPaths.size();
        Map<String, Object> again = (Map<String, Object>) controller.status("BTC-USD").getBody().get("probe");
        assertEquals(Boolean.TRUE, again.get("cached"));
        assertEquals(callsBefore, restPaths.size());
        clock.advanceSeconds(4 * 60);
        // LSE now has a newer minute than our export returned: the probe says so.
        publish("BTCUSDT/1m", 60, "2026-12-14T00:00:00Z", "2026-12-14T00:00:00Z", 47_700);
        Map<String, Object> later = (Map<String, Object>) repo.probe("BTC-USD");
        assertEquals(Boolean.FALSE, later.get("cached"));
        assertEquals("lse-preview-is-newer-than-our-export", ((Map<String, Object>) later.get("verdict")).get("1m"));
        assertEquals(Map.of("error", "not-served"), repo.probe("DOGE-USD"));
        assertEquals(Map.of("error", "not-served"), repo.probe("NQ=F"));

        // Nothing in any of it is the key; the key itself only ever went out as the REST header.
        String everything = JSON.writeValueAsString(controller.status("BTC-USD").getBody()) + JSON.writeValueAsString(later)
                + JSON.writeValueAsString(probe);
        assertFalse(everything.contains(KEY) || everything.contains("TOPSECRET"), everything);
        assertTrue(restKeys.stream().allMatch(KEY::equals));
        assertTrue(restPaths.stream().noneMatch(p -> p.contains(KEY)));
        assertNoSecretLogged();
    }

    @Test void statusIsNotFoundWithoutTheRealSource() {
        var repo = new CryptoLseRepository("", "http://127.0.0.1:" + rest.getAddress().getPort(), SYMBOLS, clock,
                Duration.ofSeconds(5), Duration.ofSeconds(5), 1024, stream());
        repositories.add(repo);
        assertEquals(404, new CryptoStatusController(repo).status(null).getStatusCode().value());
        assertEquals(404, new CryptoStatusController(repo).status("BTC-USD").getStatusCode().value());
        assertEquals(Map.of("error", "not-served"), repo.probe("BTC-USD"));
        assertTrue(restPaths.isEmpty());
    }
}
