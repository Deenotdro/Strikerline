"use strict";

const BASE = "https://external-api-read.kalshi.com/trade-api/v2";
const SERIES = ["KXBTC15M", "KXETH15M", "KXXRP15M", "KXSOL15M", "KXDOGE15M"];

async function getJson(path) {
  const response = await fetch(BASE + path, {
    headers: { "User-Agent": "STRIKELINE-ARCHIVE-PROBE/1.0", "Accept": "application/json" },
    signal: AbortSignal.timeout(20000)
  });
  if (!response.ok) {
    const body = (await response.text()).slice(0, 300);
    throw new Error("HTTP " + response.status + " for " + path + ": " + body);
  }
  return response.json();
}

function unix(value) {
  const parsed = Date.parse(value || "");
  return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : null;
}

async function probeSeries(series) {
  const payload = await getJson("/historical/markets?series_ticker=" +
    encodeURIComponent(series) + "&limit=5&mve_filter=exclude");
  const markets = (payload.markets || []).filter(m =>
    ["yes", "no"].includes(String(m.result || "").toLowerCase()));
  const sample = markets[0];
  const output = {
    series,
    rawMarkets: (payload.markets || []).length,
    settledMarkets: markets.length,
    hasNextPage: Boolean(payload.cursor),
    sample: sample ? {
      ticker: sample.ticker,
      result: sample.result,
      open_time: sample.open_time || null,
      close_time: sample.close_time || null,
      settled_time: sample.settled_time || sample.settled_at || null
    } : null,
    candleProbe: null
  };

  if (sample) {
    const close = unix(sample.close_time || sample.expected_expiration_time || sample.latest_expiration_time);
    const open = unix(sample.open_time) ?? (close == null ? null : close - 900);
    if (open != null) {
      const start = open + 180;
      const end = open + 300;
      const candles = await getJson("/historical/markets/" + encodeURIComponent(sample.ticker) +
        "/candlesticks?start_ts=" + start + "&end_ts=" + end + "&period_interval=1");
      const rows = candles.candlesticks || [];
      const first = rows[0] || null;
      output.candleProbe = {
        count: rows.length,
        responseKeys: Object.keys(candles),
        candleKeys: first ? Object.keys(first) : [],
        sampleCandle: first
      };
    }
  }
  return output;
}

async function main() {
  const cutoff = await getJson("/historical/cutoff");
  console.log("KALSHI HISTORICAL CUTOFF");
  console.log(JSON.stringify(cutoff, null, 2));
  const results = await Promise.all(SERIES.map(probeSeries));
  console.log("KALSHI ARCHIVE PROBE");
  console.log(JSON.stringify(results, null, 2));
  const total = results.reduce((sum, item) => sum + item.settledMarkets, 0);
  console.log("ARCHIVE_PROBE_TOTAL_SETTLED_MARKETS=" + total);
  if (total === 0) throw new Error("Historical endpoint returned zero settled markets across all tested series");
}

main().catch(error => {
  console.error("Archive probe failed:", error && error.stack || error);
  process.exitCode = 1;
});
