"use strict";

const BASE_KALSHI = "https://external-api-read.kalshi.com/trade-api/v2";
const BASE_COINBASE = "https://api.exchange.coinbase.com";
const ASSETS = [
  { asset: "BTC", series: "KXBTC15M" },
  { asset: "ETH", series: "KXETH15M" },
  { asset: "XRP", series: "KXXRP15M" },
  { asset: "SOL", series: "KXSOL15M" },
  { asset: "DOGE", series: "KXDOGE15M" }
];
const TIMEFRAMES = { "1m": 60, "5m": 300, "15m": 900 };
const ENTRY_OFFSETS_SECONDS = [180, 240];
const HOLD_SECONDS = 900;
const TAKER_MULTIPLIER = 1;
const TAKER_RATE = 0.07;

function roundUpCenticent(value) {
  return Math.ceil((value - 1e-10) * 10000) / 10000;
}
function takerFee(price, contracts = 1, multiplier = TAKER_MULTIPLIER) {
  return roundUpCenticent(multiplier * TAKER_RATE * contracts * price * (1 - price));
}
function ema(values, period) {
  if (values.length < period) return null;
  const k = 2 / (period + 1);
  let out = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < values.length; i++) out = (values[i] - out) * k + out;
  return out;
}
function rsi(values, period = 14) {
  if (values.length < period + 1) return 50;
  let gains = 0, losses = 0;
  for (let i = values.length - period; i < values.length; i++) {
    const d = values[i] - values[i - 1];
    if (d > 0) gains += d;
    else losses += Math.abs(d);
  }
  if (losses === 0) return 100;
  const rs = gains / losses;
  return 100 - 100 / (1 + rs);
}
function bias(rows) {
  if (rows.length < 25) return "UNKNOWN";
  const closes = rows.map(x => x.close);
  const fast = ema(closes, 9), slow = ema(closes, 21), last = closes.at(-1);
  return fast > slow && last > fast ? "UP" :
    fast < slow && last < fast ? "DOWN" : "NEUTRAL";
}
function pattern(rows) {
  if (rows.length < 2) return "NONE";
  const c = rows.at(-1), p = rows.at(-2);
  const range = Math.max(c.high - c.low, 1e-10);
  const body = Math.abs(c.close - c.open);
  const lower = Math.min(c.open, c.close) - c.low;
  const upper = c.high - Math.max(c.open, c.close);
  if (body / range < 0.1) return "DOJI";
  if (lower / range > 0.48 && upper / range < 0.22 && c.close > c.open) return "HAMMER";
  if (upper / range > 0.48 && lower / range < 0.22 && c.close < p.close) return "SHOOTING STAR";
  if (c.close > c.open && p.close < p.open && c.close > p.open && c.open < p.close) return "BULLISH ENGULFING";
  if (c.close < c.open && p.close > p.open && c.close < p.open && c.open > p.close) return "BEARISH ENGULFING";
  return "NONE";
}

// Mirrors the production V5 rule set. Learning adjustments are deliberately
// disabled here to prevent future outcomes leaking into historical decisions.
function analyseAt(frames, entryTime) {
  const available = {};
  for (const [name, seconds] of Object.entries(TIMEFRAMES)) {
    available[name] = (frames[name] || []).filter(c => c.time + seconds <= entryTime).slice(-100);
    const last = available[name].at(-1);
    if (!last || entryTime - (last.time + seconds) > seconds * 2) return { direction: "WAIT", lockCandidate: false, reason: "STALE_OR_MISSING_" + name };
  }
  const one = available["1m"], five = available["5m"], fifteen = available["15m"];
  if (one.length < 35 || five.length < 25 || fifteen.length < 25) return { direction: "WAIT", lockCandidate: false, reason: "INSUFFICIENT_CANDLES" };

  const b1 = bias(one), b5 = bias(five), b15 = bias(fifteen);
  const p = pattern(one);
  const closes = one.map(c => c.close);
  const currentRsi = rsi(closes);
  const fast = ema(closes, 9), slow = ema(closes, 21), last = one.at(-1);
  const recent = one.slice(-21, -1);
  const hi = Math.max(...recent.map(c => c.high));
  const lo = Math.min(...recent.map(c => c.low));
  let up = 0, down = 0, flipUp = 0, flipDown = 0;
  const upReasons = [], downReasons = [];
  if (b1 === "UP") { up++; upReasons.push("1m trend up"); }
  if (b1 === "DOWN") { down++; downReasons.push("1m trend down"); }
  if (b5 === "UP") { up++; upReasons.push("5m confirms up"); }
  if (b5 === "DOWN") { down++; downReasons.push("5m confirms down"); }
  if (b15 === "UP") up++;
  if (b15 === "DOWN") down++;
  if (p === "HAMMER" || p === "BULLISH ENGULFING") { flipUp += 2; upReasons.push(p); }
  if (p === "SHOOTING STAR" || p === "BEARISH ENGULFING") { flipDown += 2; downReasons.push(p); }
  if (last.low < lo && last.close > lo) { flipUp += 2; upReasons.push("Failed breakdown reclaim"); }
  if (last.high > hi && last.close < hi) { flipDown += 2; downReasons.push("Failed breakout rejection"); }
  if (last.close > hi) up++;
  if (last.close < lo) down++;
  if (currentRsi >= 50 && currentRsi < 70 && fast > slow) up++;
  if (currentRsi <= 50 && currentRsi > 30 && fast < slow) down++;

  let direction = "WAIT", setup = "NO SETUP", score = 0;
  if (flipUp >= 2 && b1 !== "DOWN" && b5 !== "DOWN" && flipUp > flipDown) {
    direction = "BUY"; setup = "FLIP UP"; score = Math.min(95, 55 + flipUp * 7);
  } else if (flipDown >= 2 && b1 !== "UP" && b5 !== "UP" && flipDown > flipUp) {
    direction = "SELL"; setup = "FLIP DOWN"; score = Math.min(95, 55 + flipDown * 7);
  } else if (up >= 3 && b1 === "UP" && b5 === "UP" && up > down) {
    direction = "BUY"; setup = "RIDE UP"; score = Math.min(95, 50 + up * 8);
  } else if (down >= 3 && b1 === "DOWN" && b5 === "DOWN" && down > up) {
    direction = "SELL"; setup = "RIDE DOWN"; score = Math.min(95, 50 + down * 8);
  }
  if (p === "DOJI" || (b1 === "UP" && b5 === "DOWN") || (b1 === "DOWN" && b5 === "UP")) {
    direction = "WAIT"; setup = p === "DOJI" ? "DOJI / WAIT" : "TIMEFRAME CONFLICT"; score = 0;
  }
  const opposing = direction === "BUY" ? flipDown : direction === "SELL" ? flipUp : Math.max(flipUp, flipDown);
  const flipRisk = direction === "WAIT" ? 50 : Math.min(95, 15 + opposing * 18);
  return {
    direction, setup, score, flipRisk, bias: { m1: b1, m5: b5, m15: b15 }, pattern: p,
    lockCandidate: direction !== "WAIT" && score >= 82 && flipRisk <= 25
  };
}

function normalCdf(x) {
  const sign = x < 0 ? -1 : 1;
  const z = Math.abs(x) / Math.sqrt(2);
  const t = 1 / (1 + 0.3275911 * z);
  const erf = 1 - (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t) * Math.exp(-z * z);
  return 0.5 * (1 + sign * erf);
}

// Research-only fair-value baseline: zero-drift lognormal approximation using
// the Kalshi opening target and trailing Coinbase 1m realized volatility.
function fairValueAt(frames, entryTime, offset, target) {
  const rows = (frames["1m"] || []).filter(c => c.time + 60 <= entryTime).slice(-100);
  if (rows.length < 61 || !(target > 0)) return null;
  const last = rows.at(-1);
  if (entryTime - (last.time + 60) > 120) return null;
  const returns = [];
  for (let i = rows.length - 60; i < rows.length; i++) {
    const previous = rows[i - 1].close;
    const current = rows[i].close;
    if (!(previous > 0 && current > 0)) return null;
    returns.push(Math.log(current / previous));
  }
  const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
  const variance = returns.reduce((a, b) => a + (b - mean) ** 2, 0) / returns.length;
  const sigmaPerMinute = Math.sqrt(variance);
  const remainingMinutes = (HOLD_SECONDS - offset) / 60;
  const effectiveMinutes = remainingMinutes - 1 / 3;
  if (!(sigmaPerMinute > 0 && effectiveMinutes > 0)) return null;
  const horizonSigma = sigmaPerMinute * Math.sqrt(effectiveMinutes);
  const z = Math.log(last.close / target) / horizonSigma;
  return {
    spot: last.close,
    target,
    sigmaPerMinute,
    probabilityYes: normalCdf(z),
    remainingMinutes
  };
}

function brierScore(samples, key) {
  if (!samples.length) return null;
  const score = samples.reduce((sum, sample) => sum + (sample[key] - sample.outcome) ** 2, 0) / samples.length;
  return Number(score.toFixed(5));
}
function chronologicalBrierSplit(samples, key) {
  const ordered = [...samples].sort((a, b) => Date.parse(a.openedAt) - Date.parse(b.openedAt));
  const cut = Math.floor(ordered.length * 0.7);
  return {
    older70: brierScore(ordered.slice(0, cut), key),
    newer30: brierScore(ordered.slice(cut), key)
  };
}

async function getJson(url, label) {
  let lastError;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const response = await fetch(url, {
        headers: { "User-Agent": "STRIKELINE-V5-RESEARCH/1.0", "Accept": "application/json" },
        signal: AbortSignal.timeout(20000)
      });
      if (response.status === 429 || response.status >= 500) {
        const retryAfter = Number(response.headers.get("retry-after"));
        const wait = Number.isFinite(retryAfter) && retryAfter > 0
          ? Math.min(30000, retryAfter * 1000)
          : Math.min(30000, 2000 * (2 ** attempt));
        await new Promise(resolve => setTimeout(resolve, wait));
        lastError = new Error(label + " HTTP " + response.status);
        continue;
      }
      if (!response.ok) throw new Error(label + " HTTP " + response.status + ": " + (await response.text()).slice(0, 300));
      return await response.json();
    } catch (error) {
      lastError = error;
      if (attempt < 4) await new Promise(resolve => setTimeout(resolve, 300 * (2 ** attempt)));
    }
  }
  throw lastError || new Error(label + " failed");
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  }));
  return results;
}

function seconds(value) {
  const n = Date.parse(value);
  return Number.isFinite(n) ? Math.floor(n / 1000) : null;
}
function quoteValue(obj) {
  if (!obj) return null;
  const n = Number(obj.open_dollars ?? obj.open);
  return Number.isFinite(n) ? n : null;
}

function normalizeMarkets(rows, source) {
  return (rows || []).filter(m => {
    const result = String(m.result || "").toLowerCase();
    return result === "yes" || result === "no";
  }).map(m => {
    const close = seconds(m.close_time || m.expected_expiration_time || m.latest_expiration_time);
    const open = seconds(m.open_time) ?? (close == null ? null : close - HOLD_SECONDS);
    return { ...m, openTs: open, closeTs: close, dataSource: source };
  }).filter(m => m.openTs != null && m.closeTs != null && m.closeTs - m.openTs >= 840 && m.closeTs - m.openTs <= 960);
}

async function getMarketPages(path, series, limit, source, includeStatus) {
  const collected = [];
  let cursor = "";
  const pageSize = 500;
  while (collected.length < limit) {
    const remaining = Math.min(pageSize, limit - collected.length);
    const url = BASE_KALSHI + path + "?series_ticker=" + encodeURIComponent(series) +
      (includeStatus ? "&status=settled" : "") + "&limit=" + remaining +
      (includeStatus ? "&mve_filter=exclude" : "") +
      (cursor ? "&cursor=" + encodeURIComponent(cursor) : "");
    const payload = await getJson(url, "Kalshi " + source + " market list " + series);
    const rawMarkets = payload.markets || [];
    const page = normalizeMarkets(rawMarkets, source);
    if (source === "historical") {
      process.stdout.write("[" + series + "] historical response keys=" + Object.keys(payload).join(",") +
        " raw=" + rawMarkets.length + " normalized=" + page.length + " cursor=" + Boolean(payload.cursor) +
        (rawMarkets[0] ? " sample=" + JSON.stringify({ ticker: rawMarkets[0].ticker, result: rawMarkets[0].result, open_time: rawMarkets[0].open_time, close_time: rawMarkets[0].close_time }) : "") + "\n");
    }
    collected.push(...page);
    cursor = payload.cursor || "";
    if (!cursor || !page.length) break;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  return collected;
}

async function getMarkets(series, limit) {
  const live = await getMarketPages("/markets", series, limit, "live", true);
  const unique = new Map(live.map(m => [m.ticker, m]));
  if (unique.size < limit) {
    const archived = await getMarketPages("/historical/markets", series, limit - unique.size, "historical", false);
    for (const market of archived) if (!unique.has(market.ticker)) unique.set(market.ticker, market);
  }
  const markets = [...unique.values()].sort((a, b) => b.openTs - a.openTs).slice(0, limit);
  if (markets.length < limit) {
    throw new Error(series + ": requested " + limit + " settled markets but only retrieved " + markets.length + " across live and historical endpoints");
  }
  process.stdout.write("[" + series + "] live=" + live.length + " archived=" + markets.filter(m => m.dataSource === "historical").length + "\n");
  return markets;
}

async function getCoinbaseCandles(product, granularity, start, end) {
  const rows = new Map();
  const step = granularity * 280;
  for (let cursor = start; cursor < end; cursor += step) {
    const chunkEnd = Math.min(end, cursor + step);
    const url = BASE_COINBASE + "/products/" + product + "/candles?granularity=" + granularity +
      "&start=" + encodeURIComponent(new Date(cursor * 1000).toISOString()) +
      "&end=" + encodeURIComponent(new Date(chunkEnd * 1000).toISOString());
    const data = await getJson(url, "Coinbase candles " + product + " " + granularity);
    for (const c of data) {
      if (!Array.isArray(c) || c.length < 6) continue;
      const time = Number(c[0]);
      if (time < start || time >= end) continue;
      rows.set(time, { time, low: Number(c[1]), high: Number(c[2]), open: Number(c[3]), close: Number(c[4]), volume: Number(c[5]) });
    }
  }
  return [...rows.values()].sort((a, b) => a.time - b.time);
}

function parseEntryQuote(candles, market, offset = ENTRY_OFFSETS_SECONDS[0]) {
  const end = market.openTs + offset + 60;
  const candle = (candles || []).find(c => Number(c.end_period_ts) === end);
  if (!candle) return null;
  const yesAsk = quoteValue(candle.yes_ask);
  const yesBid = quoteValue(candle.yes_bid);
  if (yesAsk == null || yesBid == null || yesAsk <= 0 || yesAsk > 1 || yesBid < 0 || yesBid >= 1 || yesAsk < yesBid) return null;
  return { yesAsk, yesBid, spread: yesAsk - yesBid, endPeriodTs: Number(candle.end_period_ts) };
}

// Kalshi's batch endpoint returns quote candles for up to 100 tickers per
// request, with a 10,000 ticker-period ceiling. Grouping windows by UTC hour
// keeps each request small and avoids hammering the single-market endpoint.
async function getEntryQuotes(markets) {
  const liveMarkets = markets.filter(m => m.dataSource !== "historical");
  const archivedMarkets = markets.filter(m => m.dataSource === "historical");
  const groups = new Map();
  for (const market of liveMarkets) {
    const hour = Math.floor(market.openTs / 3600);
    if (!groups.has(hour)) groups.set(hour, []);
    groups.get(hour).push(market);
  }
  const batches = [...groups.values()];
  const liveRows = await mapLimit(batches, 2, async batch => {
    const start = Math.min(...batch.map(m => m.openTs + Math.min(...ENTRY_OFFSETS_SECONDS)));
    const end = Math.max(...batch.map(m => m.openTs + Math.max(...ENTRY_OFFSETS_SECONDS) + 60));
    const tickers = batch.map(m => m.ticker);
    const url = BASE_KALSHI + "/markets/candlesticks?market_tickers=" +
      encodeURIComponent(tickers.join(",")) + "&start_ts=" + start + "&end_ts=" + end + "&period_interval=1";
    const payload = await getJson(url, "Kalshi batch entry quotes");
    return payload.markets || [];
  });
  const archivedRows = await mapLimit(archivedMarkets, 3, async market => {
    const start = market.openTs + Math.min(...ENTRY_OFFSETS_SECONDS);
    const end = market.openTs + Math.max(...ENTRY_OFFSETS_SECONDS) + 60;
    const url = BASE_KALSHI + "/historical/markets/" + encodeURIComponent(market.ticker) +
      "/candlesticks?start_ts=" + start + "&end_ts=" + end + "&period_interval=1";
    const payload = await getJson(url, "Kalshi archived entry quotes " + market.ticker);
    return { market_ticker: market.ticker, candlesticks: payload.candlesticks || [] };
  });
  const byTicker = new Map();
  for (const row of [...liveRows.flat(), ...archivedRows]) {
    const ticker = row.market_ticker || row.ticker;
    if (ticker) byTicker.set(ticker, row.candlesticks || []);
  }
  const quotes = new Map();
  for (const market of markets) {
    const candles = byTicker.get(market.ticker);
    quotes.set(market.ticker, {
      minute3: parseEntryQuote(candles, market, 180),
      minute4: parseEntryQuote(candles, market, 240)
    });
  }
  return quotes;
}

function chronologicalSplit(trades) {
  const ordered = [...trades].sort((a, b) => Date.parse(a.openedAt) - Date.parse(b.openedAt));
  const cut = Math.floor(ordered.length * 0.7);
  return { older70: summarize(ordered.slice(0, cut)), newer30: summarize(ordered.slice(cut)) };
}
function groupedSummary(trades, keyFn) {
  const groups = new Map();
  for (const trade of trades) {
    const key = keyFn(trade);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(trade);
  }
  return Object.fromEntries([...groups.entries()].map(([key, rows]) => [key, summarize(rows)]));
}

function summarize(trades) {
  const wins = trades.filter(t => t.win);
  const losses = trades.filter(t => !t.win);
  const net = trades.reduce((s, t) => s + t.net, 0);
  const fees = trades.reduce((s, t) => s + t.fee, 0);
  const averageEntry = trades.length ? trades.reduce((s, t) => s + t.entry, 0) / trades.length : null;
  const averageFee = trades.length ? fees / trades.length : null;
  const breakEven = trades.length ? trades.reduce((s, t) => s + t.entry + t.fee, 0) / trades.length : null;
  let equity = 1000, peak = 1000, maxDrawdown = 0;
  const chronological = [...trades].sort((a, b) => (Date.parse(a.openedAt) || 0) - (Date.parse(b.openedAt) || 0));
  for (const trade of chronological) {
    equity += trade.net;
    peak = Math.max(peak, equity);
    maxDrawdown = Math.max(maxDrawdown, peak > 0 ? (peak - equity) / peak * 100 : 0);
  }
  const grossWins = wins.reduce((s, t) => s + t.net, 0);
  const grossLosses = Math.abs(losses.reduce((s, t) => s + t.net, 0));
  return {
    trades: trades.length, wins: wins.length, losses: losses.length,
    winRatePct: trades.length ? Number((wins.length / trades.length * 100).toFixed(2)) : null,
    avgEntryPrice: averageEntry == null ? null : Number(averageEntry.toFixed(4)),
    avgTakerFeePerContract: averageFee == null ? null : Number(averageFee.toFixed(4)),
    breakEvenWinRatePct: breakEven == null ? null : Number((breakEven * 100).toFixed(2)),
    edgeVsBreakEvenPct: breakEven == null ? null : Number((wins.length / trades.length * 100 - breakEven * 100).toFixed(2)),
    netPnlPerOneContract: Number(net.toFixed(4)),
    grossProfitFactor: grossLosses ? Number((grossWins / grossLosses).toFixed(3)) : (grossWins > 0 ? "INF" : null),
    maxDrawdownPctOn1000Start: Number(maxDrawdown.toFixed(2)),
    feesTotal: Number(fees.toFixed(4))
  };
}

async function runBacktest({ marketsPerAsset = 500 } = {}) {
  const reports = [];
  for (const item of ASSETS) {
    process.stdout.write("\n[" + item.asset + "] loading settled 15-minute Kalshi markets...\n");
    const markets = await getMarkets(item.series, marketsPerAsset);
    if (!markets.length) {
      reports.push({ asset: item.asset, error: "No settled 15-minute markets returned" });
      continue;
    }
    const minOpen = Math.min(...markets.map(m => m.openTs));
    const maxClose = Math.max(...markets.map(m => m.closeTs));
    const warmup = 7 * 60 * 60;
    const start = minOpen - warmup;
    const end = maxClose + 60;
    const frames = {};
    for (const [name, granularity] of Object.entries(TIMEFRAMES)) {
      frames[name] = await getCoinbaseCandles(item.asset + "-USD", granularity, start, end);
    }
    process.stdout.write("[" + item.asset + "] " + markets.length + " markets; Coinbase candles " +
      Object.entries(frames).map(([k, v]) => k + "=" + v.length).join(" ") + "\n");

    const quotes = await getEntryQuotes(markets);
    const entryVariants = {};
    for (const offset of ENTRY_OFFSETS_SECONDS) {
      const variantName = offset === 180 ? "minute3" : "minute4";
      const outcomes = markets.map(market => {
        const entryTime = market.openTs + offset;
        const quotePair = quotes.get(market.ticker);
        const quote = quotePair && quotePair[variantName];
        const analysis = analyseAt(frames, entryTime);
        if (!analysis.lockCandidate) return { type: "no_signal", reason: analysis.reason || "NOT_QUALIFIED", quoteAvailable: Boolean(quote) };
        if (!quote) return { type: "no_quote", quoteAvailable: false };
        const isYes = analysis.direction === "BUY";
        const entry = isYes ? quote.yesAsk : 1 - quote.yesBid;
        if (!(entry > 0 && entry < 1)) return { type: "no_quote", quoteAvailable: false };
        const fee = takerFee(entry);
        const win = (isYes && String(market.result).toLowerCase() === "yes") ||
          (!isYes && String(market.result).toLowerCase() === "no");
        const net = (win ? 1 : 0) - entry - fee;
        return {
          type: "trade", asset: item.asset, ticker: market.ticker,
          openedAt: new Date(market.openTs * 1000).toISOString(),
          direction: analysis.direction, setup: analysis.setup, score: analysis.score,
          result: String(market.result).toLowerCase(), entry: Number(entry.toFixed(4)),
          spread: Number(quote.spread.toFixed(4)), fee, win, net: Number(net.toFixed(4)), quoteAvailable: true
        };
      });
      const trades = outcomes.filter(x => x.type === "trade");
      const noQuote = outcomes.filter(x => x.type === "no_quote").length;

      const fairSamples = [];
      const fairTrades = [];
      for (const market of markets) {
        const entryTime = market.openTs + offset;
        const quotePair = quotes.get(market.ticker);
        const quote = quotePair && quotePair[variantName];
        const target = Number(market.floor_strike);
        if (!quote || !(target > 0)) continue;
        const fair = fairValueAt(frames, entryTime, offset, target);
        if (!fair) continue;
        const outcome = String(market.result).toLowerCase() === "yes" ? 1 : 0;
        fairSamples.push({
          openedAt: new Date(market.openTs * 1000).toISOString(),
          modelProbability: fair.probabilityYes,
          marketMidProbability: (quote.yesAsk + quote.yesBid) / 2,
          outcome
        });
        const yesEntry = quote.yesAsk;
        const noEntry = 1 - quote.yesBid;
        const yesEV = fair.probabilityYes - yesEntry - takerFee(yesEntry);
        const noEV = (1 - fair.probabilityYes) - noEntry - takerFee(noEntry);
        const chooseYes = yesEV >= noEV;
        const edge = chooseYes ? yesEV : noEV;
        if (edge < 0.02) continue;
        const chosenEntry = chooseYes ? yesEntry : noEntry;
        const fee = takerFee(chosenEntry);
        const win = chooseYes ? outcome === 1 : outcome === 0;
        fairTrades.push({
          asset: item.asset, ticker: market.ticker,
          openedAt: new Date(market.openTs * 1000).toISOString(),
          direction: chooseYes ? "BUY_YES" : "BUY_NO",
          entry: Number(chosenEntry.toFixed(4)), fee, edge: Number(edge.toFixed(4)),
          fairProbabilityYes: Number(fair.probabilityYes.toFixed(4)),
          marketMidProbability: Number(((quote.yesAsk + quote.yesBid) / 2).toFixed(4)),
          win, net: Number(((win ? 1 : 0) - chosenEntry - fee).toFixed(4))
        });
      }
      entryVariants[variantName] = {
        marketsWithQualifiedSignal: trades.length + noQuote,
        signalsWithoutQuote: noQuote,
        marketQuoteCoverage: Number((outcomes.filter(x => x.quoteAvailable).length / markets.length * 100).toFixed(1)),
        noQualifiedSignal: outcomes.filter(x => x.type === "no_signal").length,
        result: summarize(trades),
        chronologicalSplit: chronologicalSplit(trades),
        bySetup: groupedSummary(trades, t => t.setup),
        byDirection: groupedSummary(trades, t => t.direction),
        byEntryPriceBand: groupedSummary(trades, t => t.entry < 0.25 ? "<25c" : t.entry < 0.5 ? "25-50c" : t.entry < 0.75 ? "50-75c" : ">=75c"),
        fairValueResearch: {
          targetCoverage: fairSamples.length,
          modelBrier: brierScore(fairSamples, "modelProbability"),
          marketMidBrier: brierScore(fairSamples, "marketMidProbability"),
          modelBrierSplit: chronologicalBrierSplit(fairSamples, "modelProbability"),
          marketMidBrierSplit: chronologicalBrierSplit(fairSamples, "marketMidProbability"),
          edgeThreshold: 0.02,
          trades: summarize(fairTrades),
          chronologicalSplit: chronologicalSplit(fairTrades)
        },
        fairTrades,
        trades
      };
    }
    reports.push({
      asset: item.asset, series: item.series, marketsFetched: markets.length,
      sampleStart: new Date(minOpen * 1000).toISOString(),
      sampleEnd: new Date(maxClose * 1000).toISOString(),
      entryVariants
    });
  }
  const allMinute3 = reports.flatMap(x => x.entryVariants && x.entryVariants.minute3 ? x.entryVariants.minute3.trades : []);
  const allMinute4 = reports.flatMap(x => x.entryVariants && x.entryVariants.minute4 ? x.entryVariants.minute4.trades : []);
  const allFairMinute3 = reports.flatMap(x => x.entryVariants && x.entryVariants.minute3 ? x.entryVariants.minute3.fairTrades : []);
  const allFairMinute4 = reports.flatMap(x => x.entryVariants && x.entryVariants.minute4 ? x.entryVariants.minute4.fairTrades : []);
  const output = {
    generatedAt: new Date().toISOString(),
    methodology: {
      strategy: "Production V5 lockCandidate rules; learning adjustment disabled to prevent look-ahead",
      entry: "Separate minute-3 and minute-4 variants; Kalshi YES ask / implied NO ask at the start of the selected minute",
      settlement: "Actual Kalshi settled result",
      fee: "Standard taker fee formula 0.07 × contracts × P × (1-P), rounded up to $0.0001; multiplier 1",
      position: "One contract per qualified signal; held to settlement",
      underlying: "Coinbase spot candles used for signal inputs; Kalshi settlement uses the contract's stated CF Benchmarks methodology",
      limitations: "Historical quote candles do not include executable size or full depth; Coinbase is a spot proxy, not CF Benchmarks; no queue position or market impact model."
    },
    byAsset: reports.map(report => {
      const entryVariants = {};
      for (const [name, variant] of Object.entries(report.entryVariants || {})) {
        const { trades, fairTrades, ...summary } = variant;
        entryVariants[name] = summary;
      }
      return { ...report, entryVariants };
    }),
    overallMinute3: summarize(allMinute3),
    overallMinute4: summarize(allMinute4),
    walkForwardMinute3: chronologicalSplit(allMinute3),
    walkForwardMinute4: chronologicalSplit(allMinute4),
    overallFairValueMinute3: summarize(allFairMinute3),
    overallFairValueMinute4: summarize(allFairMinute4),
    walkForwardFairValueMinute3: chronologicalSplit(allFairMinute3),
    walkForwardFairValueMinute4: chronologicalSplit(allFairMinute4),
    tradeCountMinute3: allMinute3.length,
    tradeCountMinute4: allMinute4.length,
    fairValueTradeCountMinute3: allFairMinute3.length,
    fairValueTradeCountMinute4: allFairMinute4.length
  };
  console.log("\nSTRIKELINE V5 HISTORICAL BACKTEST SUMMARY");
  console.log(JSON.stringify(output, null, 2));
  return output;
}

if (require.main === module) {
  const arg = process.argv.find(x => x.startsWith("--markets="));
  const marketsPerAsset = arg ? Math.max(10, Math.min(1000, Number(arg.split("=")[1]) || 120)) : 500;
  runBacktest({ marketsPerAsset }).catch(error => {
    console.error("Backtest failed:", error && error.stack || error);
    process.exitCode = 1;
  });
}

module.exports = { takerFee, analyseAt, parseEntryQuote, fairValueAt, normalCdf, summarize, chronologicalSplit, runBacktest };
