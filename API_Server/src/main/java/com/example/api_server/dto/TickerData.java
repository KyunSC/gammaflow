package com.example.api_server.dto;

public class TickerData {
    private String symbol;
    private Double price;
    private Long volume;
    private Double previousClose;
    /** True for a SIMULATED quote (public demo crypto); null otherwise and then left out of the JSON. */
    private Boolean simulated;
    /**
     * Epoch seconds (UTC) of the tick the price comes from, when the source reports one (crypto:
     * the LSE stream's tick time, or now for a simulated quote). Null otherwise and then left out
     * of the JSON, so every other symbol's quote is unchanged.
     */
    private Long asOf;

    @com.fasterxml.jackson.annotation.JsonInclude(com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL)
    public Long getAsOf() {
        return asOf;
    }

    public void setAsOf(Long asOf) {
        this.asOf = asOf;
    }

    @com.fasterxml.jackson.annotation.JsonInclude(com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL)
    public Boolean getSimulated() {
        return simulated;
    }

    public void setSimulated(Boolean simulated) {
        this.simulated = simulated;
    }

    public String getSymbol() {
        return symbol;
    }

    public void setSymbol(String symbol) {
        this.symbol = symbol;
    }

    public Double getPrice() {
        return price;
    }

    public void setPrice(Double price) {
        this.price = price;
    }

    public Long getVolume() {
        return volume;
    }

    public void setVolume(Long volume) {
        this.volume = volume;
    }

    public Double getPreviousClose() {
        return previousClose;
    }

    public void setPreviousClose(Double previousClose) {
        this.previousClose = previousClose;
    }
}
