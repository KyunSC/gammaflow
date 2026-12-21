package com.example.api_server.controller;

import com.example.api_server.repository.lse.CryptoLseRepository;
import io.github.resilience4j.ratelimiter.annotation.RateLimiter;
import java.util.Map;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

/**
 * Diagnostics for the real crypto source (London Strategic Edge): what each held series contains
 * and what was last asked of LSE for it, and what the live tick stream is doing. It exists to
 * tell "LSE has nothing newer" from "our request is wrong" and "the stream is silent" from "the
 * stream was refused". No secret is in the answer: no key, no server message text.
 *
 * <p>404 unless a key is set, i.e. on any deployment that shows simulated crypto.
 */
@RestController
@RequestMapping("/api/historical")
public class CryptoStatusController {

    private final CryptoLseRepository crypto;

    public CryptoStatusController(CryptoLseRepository crypto) {
        this.crypto = crypto;
    }

    /**
     * @param probe optional symbol (e.g. {@code BTC-USD}): also asks LSE for its own newest rows
     *              ({@code /v3/preview} 1m and 1d, the pair's tick bounds, the stored-candle
     *              bounds). Rate-limited inside the repository; a repeat returns the last answer.
     */
    @GetMapping("/crypto-status")
    @RateLimiter(name = "marketDataApi")
    public ResponseEntity<Map<String, Object>> status(@RequestParam(required = false) String probe) {
        if (!crypto.isEnabled()) return ResponseEntity.notFound().build();
        Map<String, Object> out = crypto.status();
        if (probe != null && !probe.isBlank()) out.put("probe", crypto.probe(probe));
        return ResponseEntity.ok(out);
    }
}
