package com.example.api_server.service;

import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneId;
import java.util.List;
import java.util.TreeSet;

/**
 * How to ask Yahoo's chart endpoint for futures bars. Since 2026-12-30 it answers futures requests of under about a
 * week (1d, 2d, 5d; every bar length) with HTTP 200, no error and no rows, while 7d still works and is as fresh. So
 * callers ask for {@link #RANGE} and keep the newest days they wanted. Prices read from the answer's {@code meta} are
 * not affected, and neither are other symbols.
 */
final class YahooFutures {

    static final String RANGE = "7d";

    private static final ZoneId NEW_YORK = ZoneId.of("America/New_York");

    private YahooFutures() {}

    static boolean isFuture(String symbol) {
        return symbol.endsWith("=F");
    }

    /**
     * Epoch second at which the newest {@code days} New York calendar days in {@code timestamps} begin, which is what
     * Yahoo's own 1d and 5d cover. {@code Long.MIN_VALUE} (keep everything) when there are no more days than that.
     */
    static long newestDaysFrom(List<?> timestamps, int days) {
        TreeSet<LocalDate> seen = new TreeSet<>();
        for (Object t : timestamps) {
            if (t instanceof Number n) seen.add(Instant.ofEpochSecond(n.longValue()).atZone(NEW_YORK).toLocalDate());
        }
        if (seen.size() <= days) return Long.MIN_VALUE;
        LocalDate first = null;
        for (int i = 0; i < days; i++) first = seen.pollLast();
        return first.atStartOfDay(NEW_YORK).toEpochSecond();
    }
}
