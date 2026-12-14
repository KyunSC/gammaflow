package com.example.api_server.dto;

public class OhlcData {
    private String time;
    private Double open;
    private Double high;
    private Double low;
    private Double close;
    /**
     * A whole number (Long) for everything read from Postgres or Yahoo; crypto volume is in coins
     * and arrives as a Double. Either way it serialises as a plain JSON number.
     */
    private Number volume;

    public OhlcData() {
    }

    public OhlcData(String time, Double open, Double high, Double low, Double close, Number volume) {
        this.time = time;
        this.open = open;
        this.high = high;
        this.low = low;
        this.close = close;
        this.volume = volume;
    }

    public String getTime() { return time; }
    public void setTime(String time) { this.time = time; }

    public Double getOpen() { return open; }
    public void setOpen(Double open) { this.open = open; }

    public Double getHigh() { return high; }
    public void setHigh(Double high) { this.high = high; }

    public Double getLow() { return low; }
    public void setLow(Double low) { this.low = low; }

    public Double getClose() { return close; }
    public void setClose(Double close) { this.close = close; }

    public Number getVolume() { return volume; }
    public void setVolume(Number volume) { this.volume = volume; }
}
