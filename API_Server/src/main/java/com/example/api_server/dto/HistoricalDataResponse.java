package com.example.api_server.dto;

import java.util.List;

public class HistoricalDataResponse {
    private String symbol;
    private String period;
    private String interval;
    private String timestamp;
    private List<OhlcData> data;
    private boolean unavailable;
    public boolean isUnavailable() { return unavailable; }
    public void setUnavailable(boolean unavailable) { this.unavailable = unavailable; }

    /**
     * True when the bars are SIMULATED (generated for the public demo, where the real crypto
     * source may not be shown), null otherwise, and then left out of the JSON: every response
     * that is not simulated keeps its exact shape.
     */
    private Boolean simulated;
    @com.fasterxml.jackson.annotation.JsonInclude(com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL)
    public Boolean getSimulated() { return simulated; }
    public void setSimulated(Boolean simulated) { this.simulated = simulated; }

    /**
     * Crypto only: how many bars at the END of {@code data} were built from the live tick stream
     * rather than read from the stored candles (they are provisional: the stored candles replace
     * them, and fill any hole before them, once the vendor publishes that time). Null, and then
     * left out of the JSON, when there are none: every other response keeps its exact shape.
     */
    private Integer liveBars;
    @com.fasterxml.jackson.annotation.JsonInclude(com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL)
    public Integer getLiveBars() { return liveBars; }
    public void setLiveBars(Integer liveBars) { this.liveBars = liveBars; }

    /**
     * Epoch-second of the most recent {@code fetched_at} the server has seen
     * for this symbol/interval. Clients echo this back on the next /since
     * call so the server can short-circuit when ingestion hasn't advanced.
     */
    private Long lastFetched;

    public HistoricalDataResponse() {
    }

    public HistoricalDataResponse(String symbol, String period, String interval, String timestamp, List<OhlcData> data) {
        this.symbol = symbol;
        this.period = period;
        this.interval = interval;
        this.timestamp = timestamp;
        this.data = data;
    }

    public String getSymbol() { return symbol; }
    public void setSymbol(String symbol) { this.symbol = symbol; }

    public String getPeriod() { return period; }
    public void setPeriod(String period) { this.period = period; }

    public String getInterval() { return interval; }
    public void setInterval(String interval) { this.interval = interval; }

    public String getTimestamp() { return timestamp; }
    public void setTimestamp(String timestamp) { this.timestamp = timestamp; }

    public List<OhlcData> getData() { return data; }
    public void setData(List<OhlcData> data) { this.data = data; }

    public Long getLastFetched() { return lastFetched; }
    public void setLastFetched(Long lastFetched) { this.lastFetched = lastFetched; }
}
