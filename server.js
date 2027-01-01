
const express = require("express");
const learner = require("./learning");
const learnerV5 = require("./learning-v5");
const kalshi = require("./kalshi");
const app = express();
const PORT = process.env.PORT || 10000;

app.use(express.json());

const CRYPTO_ASSETS = ["BTC", "ETH", "XRP", "SOL", "DOGE"];
const COMMODITY_SYMBOLS = { GOLD:"XAU", SILVER:"XAG", COPPER:"XCU-FUT", PLATINUM:"XPT", WTI:"WTIOIL-FUT" };
const ASSETS = [...CRYPTO_ASSETS, ...Object.keys(COMMODITY_SYMBOLS)];
const COMMODITY_API_BASE = "https://api.commoditypriceapi.com/v3";
const commodityCache = { fetchedAt: 0, payload: null };
let commodityInFlight = null;
const COMMODITY_CACHE_MS = 120000; // 2-minute batch cache protects the 7-day trial quota.

const BASE = "https://api.exchange.coinbase.com";
const POSITION_SIZE = 100;
const HOLD_TIME = 15 * 60 * 1000;

const market = {};
const proof = [];
const lastSignal = {};

for (const asset of ASSETS) {
  market[asset] = {
    price: null,
    candles: [],
    candlesByTimeframe: { "1m": [], "5m": [], "15m": [] },
    analysis: null,
    lastUpdate: null,
    error: null,
    source: COMMODITY_SYMBOLS[asset] ? "CommodityPriceAPI derived market reference" : "Coinbase spot",
    feedStatus: "WAITING FOR DATA"
  };
  lastSignal[asset] = "WAIT";
}

async function getJSON(url) {
  const response = await fetch(url, {
    headers: { "User-Agent": "STRIKELINE/2.0" },
    signal: AbortSignal.timeout(8000)
  });

  if (!response.ok) {
    throw new Error("Market feed error: " + response.status);
  }

  return response.json();
}

async function updateCommodityData(asset) {
  if (!process.env.COMMODITY_API_KEY) {
    throw new Error("COMMODITY_API_KEY is missing from the server environment");
  }
  if (commodityCache.payload && Date.now() - commodityCache.fetchedAt < COMMODITY_CACHE_MS) {
    const cachedRate = commodityCache.payload.rates && commodityCache.payload.rates[COMMODITY_SYMBOLS[asset]];
    if (cachedRate != null) return applyCommodityRate(asset, commodityCache.payload);
  }
  if (!commodityInFlight) {
    commodityInFlight = (async () => {
      const symbols = Object.values(COMMODITY_SYMBOLS).join(",");
      const url = COMMODITY_API_BASE + "/rates/latest?symbols=" + encodeURIComponent(symbols);
      const response = await fetch(url, {
        headers: { "x-api-key": process.env.COMMODITY_API_KEY, "User-Agent": "STRIKELINE/4.1" },
        signal: AbortSignal.timeout(10000)
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        const detail = payload.message || payload.error || ("HTTP " + response.status);
        throw new Error("CommodityPriceAPI: " + detail);
      }
      if (!payload.rates || typeof payload.rates !== "object") {
        throw new Error("CommodityPriceAPI returned no rates object");
      }
      commodityCache.payload = payload;
      commodityCache.fetchedAt = Date.now();
      return payload;
    })().finally(() => { commodityInFlight = null; });
  }
  const payload = await commodityInFlight;
  return applyCommodityRate(asset, payload);
}

function applyCommodityRate(asset, payload) {
  const symbol = COMMODITY_SYMBOLS[asset];
  const raw = payload.rates && payload.rates[symbol];
  const price = typeof raw === "number" ? raw : Number(raw && raw.rate);
  if (!Number.isFinite(price) || price <= 0) {
    const unresolved = payload.unresolved && payload.unresolved[symbol];
    throw new Error(unresolved && unresolved.message || ("No current rate returned for " + symbol));
  }
  const quoteTime = Number(payload.timestamp) || Math.floor(commodityCache.fetchedAt / 1000);
  const quoteAge = Math.max(0, Date.now() - quoteTime * 1000);
  market[asset].price = price;
  market[asset].lastUpdate = quoteTime * 1000;
  market[asset].fetchedAt = commodityCache.fetchedAt;
  market[asset].feedStatus = quoteAge <= 600000 ? "LATEST PROVIDER REFERENCE" : "DELAYED PROVIDER REFERENCE";
  market[asset].source = "CommodityPriceAPI · " + symbol + " · derived futures/market reference";
  market[asset].error = null;
  // This provider's intraday endpoint supplies sampled prices, not OHLC candles.
  // Never fabricate candles or issue technical signals from a single price series.
  market[asset].candles = [];
  market[asset].analysis = {
    direction: "WAIT",
    setup: "NO INTRADAY OHLC",
    score: 0,
    reasons: ["Price feed connected; reliable intraday OHLC history is not included in this feed"]
  };
  return { fetchedAt: commodityCache.fetchedAt, price, quoteTime };
}

async function updatePrice(asset) {
  if (COMMODITY_SYMBOLS[asset]) { await updateCommodityData(asset); return; }
  const data = await getJSON(BASE + "/products/" + asset + "-USD/ticker");
  market[asset].price = Number(data.price);
  market[asset].lastUpdate = Date.now();
  market[asset].fetchedAt = Date.now();
  market[asset].feedStatus = "LIVE SPOT";
  market[asset].error = null;
}

async function updateCandles(asset) {
  if (COMMODITY_SYMBOLS[asset]) {
    await updateCommodityData(asset);
    return;
  }
  // Native exchange candles prevent thin synthetic 5m/15m histories.
  const frames = { "1m": 60, "5m": 300, "15m": 900 };
  const byFrame = {};
  for (const [name, granularity] of Object.entries(frames)) {
    const data = await getJSON(BASE + "/products/" + asset + "-USD/candles?granularity=" + granularity);
    byFrame[name] = data.slice(0,100).reverse().map(c=>({
      time:Number(c[0]),low:Number(c[1]),high:Number(c[2]),open:Number(c[3]),close:Number(c[4]),volume:Number(c[5])
    }));
  }
  market[asset].candlesByTimeframe = byFrame;
  market[asset].candles = byFrame["1m"];
  market[asset].candlesUpdatedAt = Date.now();
  refreshV5Analysis(asset);
}

function ema(values, period) {
  if (values.length < period) return null;

  const multiplier = 2 / (period + 1);
  let result = values.slice(0, period)
    .reduce((a, b) => a + b, 0) / period;

  for (let i = period; i < values.length; i++) {
    result = (values[i] - result) * multiplier + result;
  }

  return result;
}

function rsi(values, period = 14) {
  if (values.length < period + 1) return 50;

  let gains = 0;
  let losses = 0;

  for (let i = values.length - period; i < values.length; i++) {
    const change = values[i] - values[i - 1];
    if (change > 0) gains += change;
    else losses += Math.abs(change);
  }

  if (losses === 0) return 100;

  const rs = gains / losses;
  return 100 - 100 / (1 + rs);
}

function createProofTrade(asset, analysis) {
  const price = market[asset].price;
  if (!price || price <= 0) return;

  const trade = {
    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
    asset,
    setup: analysis.setup,
    direction: analysis.direction,
    score: analysis.score,
    entry: price,
    exit: null,
    pnl: null,
    returnPct: null,
    createdAt: Date.now(),
    expiresAt: Date.now() + HOLD_TIME,
    status: "OPEN",
    flipRisk: analysis.flipRisk
  };
  proof.unshift(trade);
  trade.engineVersion = "v5";
  learnerV5.recordSignal(trade);
  v4Save();

  if (proof.length > 1000) proof.pop();
}

function analyze(asset) {
  const candles = market[asset].candles;
  const closes = candles.map(c => c.close);

  if (closes.length < 30) {
    market[asset].analysis = {
      direction: "WAIT",
      setup: "COLLECTING DATA",
      score: 0,
      reasons: ["Collecting candle history"]
    };
    return;
  }

  const last = candles[candles.length - 1];
  const previous = candles[candles.length - 2];
  const before = candles[candles.length - 3];

  const fast = ema(closes, 9);
  const slow = ema(closes, 21);
  const oldFast = ema(closes.slice(0, -1), 9);
  const currentRSI = rsi(closes);

  const recentMove = last.close - previous.close;
  const priorMove = previous.close - before.close;

  const bullishCandle =
    last.close > last.open &&
    last.close > previous.close;

  const bearishCandle =
    last.close < last.open &&
    last.close < previous.close;

  const lowerWick =
    Math.min(last.open, last.close) - last.low;

  const upperWick =
    last.high - Math.max(last.open, last.close);

  const candleRange = Math.max(last.high - last.low, 0.0000001);

  const bullishHammer =
    lowerWick / candleRange > 0.45 && bullishCandle;

  const bearishStar =
    upperWick / candleRange > 0.45 && bearishCandle;

  const bullishCross = oldFast <= slow && fast > slow;
  const bearishCross = oldFast >= slow && fast < slow;

  let flipUp = 0;
  let flipDown = 0;
  let rideUp = 0;
  let rideDown = 0;

  const upReasons = [];
  const downReasons = [];

  // FLIP HUNTER: reversal evidence
  if (recentMove > 0 && priorMove < 0) {
    flipUp++;
    upReasons.push("Momentum turned upward");
  }

  if (bullishHammer) {
    flipUp++;
    upReasons.push("Bullish rejection wick");
  }

  if (currentRSI < 40 && recentMove > 0) {
    flipUp++;
    upReasons.push("RSI recovery");
  }

  if (bullishCross) {
    flipUp++;
    upReasons.push("EMA bullish crossover");
  }

  if (recentMove < 0 && priorMove > 0) {
    flipDown++;
    downReasons.push("Momentum turned downward");
  }

  if (bearishStar) {
    flipDown++;
    downReasons.push("Bearish rejection wick");
  }

  if (currentRSI > 60 && recentMove < 0) {
    flipDown++;
    downReasons.push("RSI weakening");
  }

  if (bearishCross) {
    flipDown++;
    downReasons.push("EMA bearish crossover");
  }

  // RIDE HUNTER: trend continuation evidence
  if (fast > slow && last.close > fast) {
    rideUp++;
    upReasons.push("Price above bullish EMA trend");
  }

  if (fast < slow && last.close < fast) {
    rideDown++;
    downReasons.push("Price below bearish EMA trend");
  }

  if (recentMove > 0 && priorMove > 0) {
    rideUp++;
    upReasons.push("Consecutive upward candles");
  }

  if (recentMove < 0 && priorMove < 0) {
    rideDown++;
    downReasons.push("Consecutive downward candles");
  }

  if (currentRSI >= 50 && currentRSI <= 70 && fast > slow) {
    rideUp++;
    upReasons.push("Bullish RSI confirmation");
  }

  if (currentRSI <= 50 && currentRSI >= 30 && fast < slow) {
    rideDown++;
    downReasons.push("Bearish RSI confirmation");
  }

  let direction = "WAIT";
  let setup = "NO SETUP";
  let score = 0;
  let reasons = ["No confirmed setup"];

  if (flipUp >= 2 && flipUp > flipDown) {
    direction = "BUY";
    setup = "FLIP UP";
    score = Math.min(95, 55 + flipUp * 10);
    reasons = upReasons;
  } else if (flipDown >= 2 && flipDown > flipUp) {
    direction = "SELL";
    setup = "FLIP DOWN";
    score = Math.min(95, 55 + flipDown * 10);
    reasons = downReasons;
  } else if (rideUp >= 2 && rideUp > rideDown) {
    direction = "BUY";
    setup = "RIDE UP";
    score = Math.min(95, 50 + rideUp * 10);
    reasons = upReasons;
  } else if (rideDown >= 2 && rideDown > rideUp) {
    direction = "SELL";
    setup = "RIDE DOWN";
    score = Math.min(95, 50 + rideDown * 10);
    reasons = downReasons;
  }

  const learningAdjustment = direction === "WAIT" ? 0 : 
const express = require("express");
const learner = require("./learning");
const learnerV5 = require("./learning-v5");
const kalshi = require("./kalshi");
const app = express();
const PORT = process.env.PORT || 10000;

app.use(express.json());

const CRYPTO_ASSETS = ["BTC", "ETH", "XRP", "SOL", "DOGE"];
const COMMODITY_SYMBOLS = { GOLD:"XAU", SILVER:"XAG", COPPER:"XCU-FUT", PLATINUM:"XPT", WTI:"WTIOIL-FUT" };
const ASSETS = [...CRYPTO_ASSETS, ...Object.keys(COMMODITY_SYMBOLS)];
const COMMODITY_API_BASE = "https://api.commoditypriceapi.com/v3";
const commodityCache = { fetchedAt: 0, payload: null };
let commodityInFlight = null;
const COMMODITY_CACHE_MS = 120000; // 2-minute batch cache protects the 7-day trial quota.

const BASE = "https://api.exchange.coinbase.com";
const POSITION_SIZE = 100;
const HOLD_TIME = 15 * 60 * 1000;

const market = {};
const proof = [];
const lastSignal = {};

for (const asset of ASSETS) {
  market[asset] = {
    price: null,
    candles: [],
    candlesByTimeframe: { "1m": [], "5m": [], "15m": [] },
    analysis: null,
    lastUpdate: null,
    error: null,
    source: COMMODITY_SYMBOLS[asset] ? "CommodityPriceAPI derived market reference" : "Coinbase spot",
    feedStatus: "WAITING FOR DATA"
  };
  lastSignal[asset] = "WAIT";
}

async function getJSON(url) {
  const response = await fetch(url, {
    headers: { "User-Agent": "STRIKELINE/2.0" },
    signal: AbortSignal.timeout(8000)
  });

  if (!response.ok) {
    throw new Error("Market feed error: " + response.status);
  }

  return response.json();
}

async function updateCommodityData(asset) {
  if (!process.env.COMMODITY_API_KEY) {
    throw new Error("COMMODITY_API_KEY is missing from the server environment");
  }
  if (commodityCache.payload && Date.now() - commodityCache.fetchedAt < COMMODITY_CACHE_MS) {
    const cachedRate = commodityCache.payload.rates && commodityCache.payload.rates[COMMODITY_SYMBOLS[asset]];
    if (cachedRate != null) return applyCommodityRate(asset, commodityCache.payload);
  }
  if (!commodityInFlight) {
    commodityInFlight = (async () => {
      const symbols = Object.values(COMMODITY_SYMBOLS).join(",");
      const url = COMMODITY_API_BASE + "/rates/latest?symbols=" + encodeURIComponent(symbols);
      const response = await fetch(url, {
        headers: { "x-api-key": process.env.COMMODITY_API_KEY, "User-Agent": "STRIKELINE/4.1" },
        signal: AbortSignal.timeout(10000)
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        const detail = payload.message || payload.error || ("HTTP " + response.status);
        throw new Error("CommodityPriceAPI: " + detail);
      }
      if (!payload.rates || typeof payload.rates !== "object") {
        throw new Error("CommodityPriceAPI returned no rates object");
      }
      commodityCache.payload = payload;
      commodityCache.fetchedAt = Date.now();
      return payload;
    })().finally(() => { commodityInFlight = null; });
  }
  const payload = await commodityInFlight;
  return applyCommodityRate(asset, payload);
}

function applyCommodityRate(asset, payload) {
  const symbol = COMMODITY_SYMBOLS[asset];
  const raw = payload.rates && payload.rates[symbol];
  const price = typeof raw === "number" ? raw : Number(raw && raw.rate);
  if (!Number.isFinite(price) || price <= 0) {
    const unresolved = payload.unresolved && payload.unresolved[symbol];
    throw new Error(unresolved && unresolved.message || ("No current rate returned for " + symbol));
  }
  const quoteTime = Number(payload.timestamp) || Math.floor(commodityCache.fetchedAt / 1000);
  const quoteAge = Math.max(0, Date.now() - quoteTime * 1000);
  market[asset].price = price;
  market[asset].lastUpdate = quoteTime * 1000;
  market[asset].fetchedAt = commodityCache.fetchedAt;
  market[asset].feedStatus = quoteAge <= 600000 ? "LATEST PROVIDER REFERENCE" : "DELAYED PROVIDER REFERENCE";
  market[asset].source = "CommodityPriceAPI · " + symbol + " · derived futures/market reference";
  market[asset].error = null;
  // This provider's intraday endpoint supplies sampled prices, not OHLC candles.
  // Never fabricate candles or issue technical signals from a single price series.
  market[asset].candles = [];
  market[asset].analysis = {
    direction: "WAIT",
    setup: "NO INTRADAY OHLC",
    score: 0,
    reasons: ["Price feed connected; reliable intraday OHLC history is not included in this feed"]
  };
  return { fetchedAt: commodityCache.fetchedAt, price, quoteTime };
}

async function updatePrice(asset) {
  if (COMMODITY_SYMBOLS[asset]) { await updateCommodityData(asset); return; }
  const data = await getJSON(BASE + "/products/" + asset + "-USD/ticker");
  market[asset].price = Number(data.price);
  market[asset].lastUpdate = Date.now();
  market[asset].fetchedAt = Date.now();
  market[asset].feedStatus = "LIVE SPOT";
  market[asset].error = null;
}

async function updateCandles(asset) {
  if (COMMODITY_SYMBOLS[asset]) {
    await updateCommodityData(asset);
    return;
  }
  // Native exchange candles prevent thin synthetic 5m/15m histories.
  const frames = { "1m": 60, "5m": 300, "15m": 900 };
  const byFrame = {};
  for (const [name, granularity] of Object.entries(frames)) {
    const data = await getJSON(BASE + "/products/" + asset + "-USD/candles?granularity=" + granularity);
    byFrame[name] = data.slice(0,100).reverse().map(c=>({
      time:Number(c[0]),low:Number(c[1]),high:Number(c[2]),open:Number(c[3]),close:Number(c[4]),volume:Number(c[5])
    }));
  }
  market[asset].candlesByTimeframe = byFrame;
  market[asset].candles = byFrame["1m"];
  market[asset].candlesUpdatedAt = Date.now();
  refreshV5Analysis(asset);
}

function ema(values, period) {
  if (values.length < period) return null;

  const multiplier = 2 / (period + 1);
  let result = values.slice(0, period)
    .reduce((a, b) => a + b, 0) / period;

  for (let i = period; i < values.length; i++) {
    result = (values[i] - result) * multiplier + result;
  }

  return result;
}

function rsi(values, period = 14) {
  if (values.length < period + 1) return 50;

  let gains = 0;
  let losses = 0;

  for (let i = values.length - period; i < values.length; i++) {
    const change = values[i] - values[i - 1];
    if (change > 0) gains += change;
    else losses += Math.abs(change);
  }

  if (losses === 0) return 100;

  const rs = gains / losses;
  return 100 - 100 / (1 + rs);
}

function createProofTrade(asset, analysis) {
  const price = market[asset].price;
  if (!price || price <= 0) return;

  const trade = {
    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
    asset,
    setup: analysis.setup,
    direction: analysis.direction,
    score: analysis.score,
    entry: price,
    exit: null,
    pnl: null,
    returnPct: null,
    createdAt: Date.now(),
    expiresAt: Date.now() + HOLD_TIME,
    status: "OPEN",
    flipRisk: analysis.flipRisk
  };
  proof.unshift(trade);
  trade.engineVersion = "v5";
  learnerV5.recordSignal(trade);
  v4Save();

  if (proof.length > 1000) proof.pop();
}

function analyze(asset) {
  const candles = market[asset].candles;
  const closes = candles.map(c => c.close);

  if (closes.length < 30) {
    market[asset].analysis = {
      direction: "WAIT",
      setup: "COLLECTING DATA",
      score: 0,
      reasons: ["Collecting candle history"]
    };
    return;
  }

  const last = candles[candles.length - 1];
  const previous = candles[candles.length - 2];
  const before = candles[candles.length - 3];

  const fast = ema(closes, 9);
  const slow = ema(closes, 21);
  const oldFast = ema(closes.slice(0, -1), 9);
  const currentRSI = rsi(closes);

  const recentMove = last.close - previous.close;
  const priorMove = previous.close - before.close;

  const bullishCandle =
    last.close > last.open &&
    last.close > previous.close;

  const bearishCandle =
    last.close < last.open &&
    last.close < previous.close;

  const lowerWick =
    Math.min(last.open, last.close) - last.low;

  const upperWick =
    last.high - Math.max(last.open, last.close);

  const candleRange = Math.max(last.high - last.low, 0.0000001);

  const bullishHammer =
    lowerWick / candleRange > 0.45 && bullishCandle;

  const bearishStar =
    upperWick / candleRange > 0.45 && bearishCandle;

  const bullishCross = oldFast <= slow && fast > slow;
  const bearishCross = oldFast >= slow && fast < slow;

  let flipUp = 0;
  let flipDown = 0;
  let rideUp = 0;
  let rideDown = 0;

  const upReasons = [];
  const downReasons = [];

  // FLIP HUNTER: reversal evidence
  if (recentMove > 0 && priorMove < 0) {
    flipUp++;
    upReasons.push("Momentum turned upward");
  }

  if (bullishHammer) {
    flipUp++;
    upReasons.push("Bullish rejection wick");
  }

  if (currentRSI < 40 && recentMove > 0) {
    flipUp++;
    upReasons.push("RSI recovery");
  }

  if (bullishCross) {
    flipUp++;
    upReasons.push("EMA bullish crossover");
  }

  if (recentMove < 0 && priorMove > 0) {
    flipDown++;
    downReasons.push("Momentum turned downward");
  }

  if (bearishStar) {
    flipDown++;
    downReasons.push("Bearish rejection wick");
  }

  if (currentRSI > 60 && recentMove < 0) {
    flipDown++;
    downReasons.push("RSI weakening");
  }

  if (bearishCross) {
    flipDown++;
    downReasons.push("EMA bearish crossover");
  }

  // RIDE HUNTER: trend continuation evidence
  if (fast > slow && last.close > fast) {
    rideUp++;
    upReasons.push("Price above bullish EMA trend");
  }

  if (fast < slow && last.close < fast) {
    rideDown++;
    downReasons.push("Price below bearish EMA trend");
  }

  if (recentMove > 0 && priorMove > 0) {
    rideUp++;
    upReasons.push("Consecutive upward candles");
  }

  if (recentMove < 0 && priorMove < 0) {
    rideDown++;
    downReasons.push("Consecutive downward candles");
  }

  if (currentRSI >= 50 && currentRSI <= 70 && fast > slow) {
    rideUp++;
    upReasons.push("Bullish RSI confirmation");
  }

  if (currentRSI <= 50 && currentRSI >= 30 && fast < slow) {
    rideDown++;
    downReasons.push("Bearish RSI confirmation");
  }

  let direction = "WAIT";
  let setup = "NO SETUP";
  let score = 0;
  let reasons = ["No confirmed setup"];

  if (flipUp >= 2 && flipUp > flipDown) {
    direction = "BUY";
    setup = "FLIP UP";
    score = Math.min(95, 55 + flipUp * 10);
    reasons = upReasons;
  } else if (flipDown >= 2 && flipDown > flipUp) {
    direction = "SELL";
    setup = "FLIP DOWN";
    score = Math.min(95, 55 + flipDown * 10);
    reasons = downReasons;
  } else if (rideUp >= 2 && rideUp > rideDown) {
    direction = "BUY";
    setup = "RIDE UP";
    score = Math.min(95, 50 + rideUp * 10);
    reasons = upReasons;
  } else if (rideDown >= 2 && rideDown > rideUp) {
    direction = "SELL";
    setup = "RIDE DOWN";
    score = Math.min(95, 50 + rideDown * 10);
    reasons = downReasons;
  }

  const learningAdjustment = direction === "WAIT" ? 0 : learner.getAdjustment(asset, setup, direction);
  score = Math.max(0, Math.min(99, score + learningAdjustment));
  const opposingEvidence = direction === "BUY" ? flipDown : direction === "SELL" ? flipUp : Math.max(flipUp, flipDown);
  const flipRisk = direction === "WAIT" ? 50 : Math.min(95, 15 + opposingEvidence * 18);
  const analysis = {
    direction,
    setup,
    score,
    flipRisk,
    learningAdjustment,
    lockCandidate: direction !== "WAIT" && score >= 85 && flipRisk <= 25,
    rsi: Number(currentRSI.toFixed(1)),
    ema9: Number(fast.toFixed(4)),
    ema21: Number(slow.toFixed(4)),
    reasons,
    updated: Date.now()
  };

  market[asset].analysis = analysis;

  // Record only a new signal transition, not every refresh.
  const key = direction === "WAIT"
    ? "WAIT"
    : setup + "_" + direction;

  if (key !== lastSignal[asset]) {
    lastSignal[asset] = key;

    if (direction !== "WAIT") {
      createProofTrade(asset, analysis);
    }
  }
}

function resolveProofTrades() {
  const now = Date.now();

  for (const trade of proof) {
    if (trade.status !== "OPEN" || now < trade.expiresAt) {
      continue;
    }

    const exit = market[trade.asset].price;
    if (!exit || !trade.entry) continue;

    const movement = (exit - trade.entry) / trade.entry;
    const signedMovement =
      trade.direction === "BUY" ? movement : -movement;

    trade.exit = exit;
    trade.returnPct = signedMovement * 100;
    trade.pnl = POSITION_SIZE * signedMovement;
    trade.status = trade.pnl > 0 ? "WIN" :
      trade.pnl < 0 ? "LOSS" : "FLAT";
    trade.resolvedAt = now;
    if (trade.engineVersion === "v5") learnerV5.resolveSignal(trade.id, trade.status, trade.pnl);
    else learner.resolveSignal(trade.id, trade.status, trade.pnl);
    v4Save();
  }
}

function getProofStats() {
  const resolved = proof.filter(t =>
    t.status === "WIN" ||
    t.status === "LOSS" ||
    t.status === "FLAT"
  );

  const wins = resolved.filter(t => t.status === "WIN").length;
  const losses = resolved.filter(t => t.status === "LOSS").length;
  const flats = resolved.filter(t => t.status === "FLAT").length;
  const totalPnL = resolved.reduce((sum, t) => sum + t.pnl, 0);

  let equity = 1000;
  let peak = 1000;
  let maxDrawdown = 0;

  for (const trade of [...resolved].reverse()) {
    equity += trade.pnl;
    peak = Math.max(peak, equity);
    const drawdown = peak > 0 ? (peak - equity) / peak * 100 : 0;
    maxDrawdown = Math.max(maxDrawdown, drawdown);
  }

  const byAsset = {};

  for (const asset of ASSETS) {
    const list = resolved.filter(t => t.asset === asset);
    const assetWins = list.filter(t => t.status === "WIN").length;

    byAsset[asset] = {
      trades: list.length,
      wins: assetWins,
      losses: list.filter(t => t.status === "LOSS").length,
      winRate: list.length
        ? Number((assetWins / list.length * 100).toFixed(1))
        : 0,
      pnl: Number(list.reduce((sum, t) => sum + t.pnl, 0).toFixed(2))
    };
  }

  return {
    total: proof.length,
    resolved: resolved.length,
    open: proof.filter(t => t.status === "OPEN").length,
    wins,
    losses,
    flats,
    winRate: resolved.length
      ? Number((wins / resolved.length * 100).toFixed(1))
      : 0,
    pnl: Number(totalPnL.toFixed(2)),
    maxDrawdown: Number(maxDrawdown.toFixed(2)),
    byAsset
  };
}

async function refreshPrices() {
  await Promise.all(ASSETS.map(async asset => {
    try {
      await updatePrice(asset);
    } catch (error) {
      market[asset].error = error.message;
      if (market[asset].price != null) market[asset].feedStatus = "LAST GOOD QUOTE · " + error.message;
    }
  }));

  resolveProofTrades();
}

async function refreshCandles() {
  await Promise.all(ASSETS.map(async asset => {
    try {
      await updateCandles(asset);
    } catch (error) {
      market[asset].error = error.message;
      if (market[asset].price != null) market[asset].feedStatus = "LAST GOOD QUOTE · " + error.message;
    }
  }));
}

setInterval(refreshPrices, 2000);
setInterval(refreshCandles, 60000);

refreshPrices();
refreshCandles();

app.get("/api/markets", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json(market);
});

app.get("/api/proof", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({
    stats: getProofStats(),
    trades: proof.slice(0, 50)
  });
});

app.get("/api/learning", (req, res) => { res.set("Cache-Control", "no-store"); res.json(learner.getStats()); });

app.get("/api/health", (req, res) => {
  res.json({
    status: "online",
    assets: ASSETS,
    commodityAssets: Object.keys(COMMODITY_SYMBOLS),
    commodityProvider: process.env.COMMODITY_API_KEY ? "CommodityPriceAPI · batched derived reference feed · 2-minute cache" : "CommodityPriceAPI · API key missing",
    commoditySignalStatus: "WAIT until reliable intraday OHLC history is available; sampled prices are not OHLC candles",
    priceRefresh: "2 seconds",
    analysisRefresh: "60 seconds · native 1m/5m/15m candles",
    proofEngine: true,
    realTrading: false
  });
});

app.get("/v5", (req, res) => {
  res.sendFile(require("path").join(__dirname, "public", "v5.html"));
});

app.get("/", (req, res) => {
  res.sendFile(require("path").join(__dirname, "public", "terminal.html"));
});

// STRIKELINE V4 additions
const fs = require("fs");
const path = require("path");
const V4_FILE = path.join(__dirname, "strikeline-v4-data.json");
const V4_RISK = { day: new Date().toISOString().slice(0,10), dailyPnl: 0, lossStreak: 0, locked: false, reason: "" };
function v4Save() { try { fs.writeFileSync(V4_FILE, JSON.stringify({ proof: proof, risk: V4_RISK }, null, 2)); } catch (e) { console.error("V4 save:", e.message); } }
function v4Load() { try { const x=JSON.parse(fs.readFileSync(V4_FILE,"utf8")); if(Array.isArray(x.proof)){ proof.length=0; proof.push(...x.proof.slice(0,1000)); } if(x.risk && x.risk.day===V4_RISK.day) Object.assign(V4_RISK,x.risk); } catch (_) {} }
v4Load();
function v4Aggregate(rows, mins) { const out={}; for(const c of rows){const k=Math.floor(c.time/(mins*60))*(mins*60); if(!out[k]) out[k]={time:k,open:c.open,high:c.high,low:c.low,close:c.close,volume:c.volume}; else {out[k].high=Math.max(out[k].high,c.high);out[k].low=Math.min(out[k].low,c.low);out[k].close=c.close;out[k].volume+=c.volume;}} return Object.keys(out).sort().map(k=>out[k]); }
function v4Bias(rows) { if(rows.length<25)return "UNKNOWN"; const v=rows.map(c=>c.close), a=ema(v,9), b=ema(v,21), p=v[v.length-1]; return a>b&&p>a?"UP":a<b&&p<a?"DOWN":"NEUTRAL"; }
function v4Pattern(rows) { if(rows.length<2)return "NONE"; const c=rows[rows.length-1],p=rows[rows.length-2],r=Math.max(c.high-c.low,1e-10),body=Math.abs(c.close-c.open),lo=Math.min(c.open,c.close)-c.low,hi=c.high-Math.max(c.open,c.close); if(body/r<.1)return "DOJI"; if(lo/r>.48&&hi/r<.22&&c.close>c.open)return "HAMMER"; if(hi/r>.48&&lo/r<.22&&c.close<p.close)return "SHOOTING STAR"; if(c.close>c.open&&p.close<p.open&&c.close>p.open&&c.open<p.close)return "BULLISH ENGULFING"; if(c.close<c.open&&p.close>p.open&&c.close<p.open&&c.open>p.close)return "BEARISH ENGULFING"; return "NONE"; }
function v4Analysis(asset) {
  const candleAgeMs = Date.now() - (market[asset].candlesUpdatedAt || 0);
  if (candleAgeMs > 120000) return { direction: "WAIT", setup: "STALE CANDLE DATA", score: 0, confidence: "DATA STALE", pattern: "NONE", bias: { m1: "UNKNOWN", m5: "UNKNOWN", m15: "UNKNOWN" }, reasons: ["Native candle feed has not refreshed within 2 minutes; no new signals allowed"] };
  const frames = market[asset].candlesByTimeframe || {};
  const rows = frames["1m"] || market[asset].candles || [];
  const five = frames["5m"] || [];
  const fifteen = frames["15m"] || [];
  const counts = { m1: rows.length, m5: five.length, m15: fifteen.length };
  if (rows.length < 35 || five.length < 25 || fifteen.length < 25) {
    return {
      direction: "WAIT", setup: "COLLECTING NATIVE TIMEFRAMES", score: 0,
      confidence: "INSUFFICIENT", pattern: "NONE",
      bias: { m1: rows.length >= 25 ? v4Bias(rows) : "UNKNOWN", m5: five.length >= 25 ? v4Bias(five) : "UNKNOWN", m15: fifteen.length >= 25 ? v4Bias(fifteen) : "UNKNOWN" },
      sampleCounts: counts,
      reasons: ["Waiting for 35 one-minute and 25 native five-/fifteen-minute candles"]
    };
  }
  const b1 = v4Bias(rows), b5 = v4Bias(five), b15 = v4Bias(fifteen);
  const p = v4Pattern(rows), cl = rows.map(c => c.close), currentRsi = rsi(cl);
  const fast = ema(cl, 9), slow = ema(cl, 21), last = rows[rows.length - 1];
  const recent = rows.slice(-21, -1);
  const hi = Math.max(...recent.map(c => c.high)), lo = Math.min(...recent.map(c => c.low));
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
  let direction = "WAIT", setup = "NO SETUP", score = 0, reasons = ["No aligned setup"];
  if (flipUp >= 2 && b1 !== "DOWN" && b5 !== "DOWN" && flipUp > flipDown) {
    direction = "BUY"; setup = "FLIP UP"; score = Math.min(95, 55 + flipUp * 7); reasons = upReasons;
  } else if (flipDown >= 2 && b1 !== "UP" && b5 !== "UP" && flipDown > flipUp) {
    direction = "SELL"; setup = "FLIP DOWN"; score = Math.min(95, 55 + flipDown * 7); reasons = downReasons;
  } else if (up >= 3 && b1 === "UP" && b5 === "UP" && up > down) {
    direction = "BUY"; setup = "RIDE UP"; score = Math.min(95, 50 + up * 8); reasons = upReasons;
  } else if (down >= 3 && b1 === "DOWN" && b5 === "DOWN" && down > up) {
    direction = "SELL"; setup = "RIDE DOWN"; score = Math.min(95, 50 + down * 8); reasons = downReasons;
  }
  if (p === "DOJI" || (b1 === "UP" && b5 === "DOWN") || (b1 === "DOWN" && b5 === "UP")) {
    direction = "WAIT"; setup = p === "DOJI" ? "DOJI / WAIT" : "TIMEFRAME CONFLICT"; score = 0;
    reasons = ["Setup vetoed by indecision or 1m/5m conflict"];
  }
  const learningAdjustment = direction === "WAIT" ? 0 : learnerV5.getAdjustment(asset, setup, direction);
  score = Math.max(0, Math.min(99, score + learningAdjustment));
  const flipRisk = direction === "WAIT" ? 50 : Math.min(95, 15 + (direction === "BUY" ? flipDown : flipUp) * 18);
  return {
    direction, setup, score, learningAdjustment, flipRisk,
    lockCandidate: direction !== "WAIT" && score >= 82 && flipRisk <= 25,
    confidence: score >= 82 ? "STRONG" : score >= 70 ? "READY" : score >= 60 ? "EARLY" : score ? "WEAK" : "NO TRADE",
    pattern: p, rsi: Number(currentRsi.toFixed(1)),
    bias: { m1: b1, m5: b5, m15: b15 }, sampleCounts: counts,
    support: lo, resistance: hi, reasons
  };
}
function refreshV5Analysis(asset) {
  const analysis = v4Analysis(asset);
  market[asset].analysis = analysis;
  const key = analysis.direction === "WAIT" ? "WAIT" : analysis.setup + "_" + analysis.direction;
  if (key !== lastSignal[asset]) {
    lastSignal[asset] = key;
    if (analysis.direction !== "WAIT" && analysis.score >= 60) createProofTrade(asset, analysis);
  }
}
function v3Probability(asset, setup, direction) {
  // Empirical Coinbase spot-paper hit rate, NOT a Kalshi contract probability.
  // Beta(10,10) shrinkage reduces extreme estimates from small samples.
  const stats = learnerV5.getStats();
  const group = (stats.groups || []).find(g =>
    g.asset === asset && g.setup === setup && g.direction === direction
  );
  const wins = group ? Number(group.wins || 0) : 0;
  const losses = group ? Number(group.losses || 0) : 0;
  const samples = wins + losses;
  const posteriorMean = (wins + 10) / (samples + 20);
  const enough = samples >= 30;
  return {
    value: enough ? Number((posteriorMean * 100).toFixed(1)) : null,
    rawWinRate: samples ? Number((wins / samples * 100).toFixed(1)) : null,
    samples,
    status: enough ? "EMPIRICAL_SPOT_PAPER" : "INSUFFICIENT_SAMPLE",
    note: "Historical spot-paper outcomes; not a calibrated Kalshi settlement probability."
  };
}
app.get("/api/v4", (req,res)=>{ res.set("Cache-Control","no-store"); const byAsset={}; for(const a of ASSETS) { byAsset[a]=v4Analysis(a); byAsset[a].probability=v3Probability(a,byAsset[a].setup,byAsset[a].direction); } const marketView={}; for(const [asset,m] of Object.entries(market)) { const {candles,candlesByTimeframe,...view}=m; marketView[asset]=view; } const v5Trades=proof.filter(t=>t.engineVersion==="v5"); const done=v5Trades.filter(t=>t.status!=="OPEN"),wins=done.filter(t=>t.status==="WIN").length; const pnl=done.reduce((s,t)=>s+(t.pnl||0),0); res.json({version:"5.0",markets:marketView,analysis:byAsset,proof:{total:v5Trades.length,legacyArchived:proof.length-v5Trades.length,resolved:done.length,open:v5Trades.filter(t=>t.status==="OPEN").length,wins,losses:done.filter(t=>t.status==="LOSS").length,winRate:done.length?Number((wins/done.length*100).toFixed(1)):0,pnl:Number(pnl.toFixed(2)),trades:v5Trades.slice(0,50)},risk:{locked:V4_RISK.locked,reason:V4_RISK.reason,dailyPnl:V4_RISK.dailyPnl,dailyStop:30,lossStreak:V4_RISK.lossStreak,lossStreakStop:3},window:{remainingMs:900000-(Date.now()%900000),entryWindow:Math.floor((Date.now()%900000)/60000)>=3&&Math.floor((Date.now()%900000)/60000)<=4}}); });
app.get("/v4", (req,res)=>{ res.type("html").send([
"<!doctype html><html><head><meta name='viewport' content='width=device-width,initial-scale=1'><title>STRIKELINE V4</title><style>",
"body{margin:0;padding:16px;background:#090909;color:#eee8dc;font:14px Arial}.logo{font: bold 30px Georgia;letter-spacing:5px;color:#d8b77a}.sub,.small{color:#a99c89;font-size:11px;line-height:1.7}.section{font:16px Georgia;color:#d8b77a;letter-spacing:2px;margin:24px 0 12px}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:10px}.card{background:#151515;border:1px solid #49351e;border-radius:8px;padding:14px}.price,.stat{font-size:24px;margin:12px 0}.buy{color:#55c98d}.sell{color:#e0645d}.wait{color:#d8b77a}.pill{color:#d8b77a;border:1px solid #594326;border-radius:12px;padding:4px 7px;font-size:10px}.table{overflow:auto}table{width:100%;min-width:600px;border-collapse:collapse;font-size:11px}td,th{text-align:left;padding:9px;border-bottom:1px solid #30291f}th{color:#d8b77a}.foot{color:#817767;font-size:10px;line-height:1.7;margin-top:24px}</style></head><body>",
"<div class='logo'>STRIKELINE</div><div class='sub'>V4 · MULTI-TIMEFRAME PAPER COMMAND</div><div class='section'>KALSHI API LINK</div><div class='card'><div id='kalshiStatus' class='small'>Checking integration status...</div><button onclick='testKalshi()' style='margin-top:12px;background:#b89455;color:#090909;border:0;border-radius:5px;padding:11px 15px;font-weight:bold'>TEST ACCOUNT CONNECTION</button><div id='kalshiResult' class='small' style='margin-top:10px'>Read-only connection test. Live order submission is disabled.</div></div><div class='section'>LIVE MARKETS + SIGNAL RADAR</div><div id='radar' class='grid'></div><div class='section'>15-MINUTE MISSION CLOCK + RISK</div><div id='control' class='grid'></div><div class='section'>PROOF ENGINE</div><div id='proof' class='grid'></div><div class='section'>SIGNAL LEDGER</div><div class='card table'><table><thead><tr><th>ASSET</th><th>SETUP</th><th>SIDE</th><th>ENTRY</th><th>EXIT</th><th>RESULT</th><th>P&L</th></tr></thead><tbody id='ledger'></tbody></table></div><div class='foot'>Paper simulation only. Coinbase spot is not Kalshi contract pricing or settlement. No fees, spread, slippage or real orders. Scores are heuristic, not win probabilities. JSON persistence requires a persistent Render disk to survive restarts.</div>",
"<script>async function testKalshi(){const token=prompt('Enter STRIKELINE_CONTROL_TOKEN from Render Environment');if(!token)return;const out=document.getElementById('kalshiResult');out.textContent='Testing signed Kalshi connection...';try{const r=await fetch('/api/kalshi/test',{method:'POST',headers:{'x-strikeline-control-token':token}});const d=await r.json();const detail=typeof d.error==='string'?d.error:d.error&&typeof d.error==='object'?JSON.stringify(d.error):String(d.error||'Unknown error');out.textContent=d.connected?'CONNECTED · '+d.mode.toUpperCase()+' · positions '+d.positionRows+' · orders '+d.orderRows+' · LIVE ORDERS DISABLED':'NOT CONNECTED · '+detail+' · CODE '+(d.code||'UNKNOWN');}catch(e){out.textContent='Connection test failed: '+e.message}}fetch('/api/kalshi/status').then(r=>r.json()).then(d=>{document.getElementById('kalshiStatus').textContent='KALSHI · '+d.mode.toUpperCase()+' · credentials '+(d.credentialsConfigured?'configured':'not configured')+' · execution '+d.executionMode;}).catch(()=>{});function cash(n){return n==null?'--':'$'+Number(n).toLocaleString('en-US',{maximumFractionDigits:4})}function pnl(n){return n==null?'--':(n>=0?'+':'-')+'$'+Math.abs(n).toFixed(2)}async function go(){try{let d=await(await fetch('/api/v4',{cache:'no-store'})).json(),a=d.analysis;document.getElementById('radar').innerHTML=Object.keys(a).map(k=>{let x=a[k],m=d.markets[k],cl=x.direction==='BUY'?'buy':x.direction==='SELL'?'sell':'wait';return '<div class=card><b>'+k+' / USD</b><div class=price>'+cash(m.price)+'</div><div class='+cl+' style='+'font-size:22px;font-weight:bold>'+x.direction+' · '+x.setup+'</div><span class=pill>'+x.confidence+' · '+x.score+'/100</span><div class=small>1m '+x.bias.m1+' · 5m '+x.bias.m5+' · 15m '+x.bias.m15+'</div><div class=small>Pattern '+x.pattern+' · RSI '+(x.rsi??'--')+'</div><div class=small>Support '+(x.support??'--')+' · Resistance '+(x.resistance??'--')+'</div><div class=small>'+((x.reasons||[]).join(' · '))+'</div></div>'}).join('');let s=d.proof,r=d.risk,sec=Math.ceil(d.window.remainingMs/1000);document.getElementById('control').innerHTML='<div class=card><b>WINDOW COUNTDOWN</b><div class=stat>'+String(Math.floor(sec/60)).padStart(2,'0')+':'+String(sec%60).padStart(2,'0')+'</div><div class=small>'+(d.window.entryWindow?'Preferred minute 3–4 window':'Monitoring; preferred minute 3–4')+'</div></div><div class=card><b>RISK COMMANDER</b><div class=stat>'+(r.locked?'LOCKED':'CLEAR')+'</div><div class=small>Paper daily P&L '+pnl(r.dailyPnl)+' · loss streak '+r.lossStreak+'/3<br>'+(r.reason||'Paper guardrails active')+'</div></div>';document.getElementById('proof').innerHTML='<div class=card>RESOLVED<div class=stat>'+s.resolved+'</div><div class=small>Open '+s.open+'</div></div><div class=card>WIN RATE<div class=stat>'+s.winRate+'%</div><div class=small>'+s.wins+' wins · '+s.losses+' losses</div></div><div class=card>SIMULATED P&L<div class=stat>'+pnl(s.pnl)+'</div><div class=small>Hypothetical $100 positions</div></div>';document.getElementById('ledger').innerHTML=s.trades.map(t=>'<tr><td>'+t.asset+'</td><td>'+t.setup+'</td><td>'+t.direction+'</td><td>'+cash(t.entry)+'</td><td>'+cash(t.exit)+'</td><td>'+t.status+'</td><td>'+pnl(t.pnl)+'</td></tr>').join('')}catch(e){console.log(e)}}go();setInterval(go,2000)</script></body></html>"
].join("")); });

app.get("/api/kalshi/crypto-markets", async (req, res) => {
  try {
    const raw = await kalshi.request("/markets?limit=100&status=open");
    const rows = raw.markets || [];
    const matches = rows.filter(m => {
      const s = ((m.ticker || "") + " " + (m.title || "") + " " + (m.subtitle || "")).toUpperCase();
      return /(BTC|BITCOIN|ETH|ETHER|XRP|RIPPLE|SOL|SOLANA|DOGE|DOGECOIN)/.test(s) && /(15M|15 MIN|15-MIN|15 MINUTE)/.test(s);
    });
    res.set("Cache-Control", "no-store");
    res.json({ markets: matches.map(m => ({ ticker:m.ticker, title:m.title, subtitle:m.subtitle, status:m.status, close_time:m.close_time, yes_bid_dollars:m.yes_bid_dollars, yes_ask_dollars:m.yes_ask_dollars, no_bid_dollars:m.no_bid_dollars, no_ask_dollars:m.no_ask_dollars })), scanned:rows.length, note:"Only first 100 open markets scanned; confirm each contract's rules and settlement source before use." });
  } catch (e) {
    res.status(e.status || 502).json({ error:e.message, code:e.code || "MARKET_DISCOVERY_FAILED" });
  }
});

app.get("/api/kalshi/status", (req, res) => {
  const c = kalshi.config(); res.set("Cache-Control", "no-store");
  res.json({ provider:"Kalshi", mode:c.mode, credentialsConfigured:kalshi.credentialsReady(), liveOrderSubmission:false, executionMode:"READ_ONLY_AND_DRY_RUN" });
});
app.post("/api/kalshi/test", async (req, res) => {
  const expected=process.env.STRIKELINE_CONTROL_TOKEN||""; const supplied=req.get("x-strikeline-control-token")||"";
  const expectedBytes=Buffer.from(expected); const suppliedBytes=Buffer.from(supplied);
  if (!expected || suppliedBytes.length!==expectedBytes.length || !require("crypto").timingSafeEqual(suppliedBytes,expectedBytes)) return res.status(401).json({connected:false,error:"Control token missing or invalid"});
  try { const s=await kalshi.getAccountSnapshot(); res.set("Cache-Control","no-store"); res.json({connected:true,mode:kalshi.config().mode,balanceRead:true,positionsRead:true,ordersRead:true,positionRows:(s.positions.market_positions||[]).length,orderRows:(s.orders.orders||[]).length,liveOrderSubmission:false}); }
  catch(e) {
    const rawMessage = e && e.message !== undefined ? e.message : e;
    const message = typeof rawMessage === "string"
      ? rawMessage
      : rawMessage && typeof rawMessage === "object"
        ? (rawMessage.message || rawMessage.error || JSON.stringify(rawMessage))
        : String(rawMessage || "Unknown Kalshi connection error");
    res.status(e && e.status || 502).json({
      connected: false,
      error: String(message),
      code: e && e.code || "KALSHI_CONNECTION_FAILED"
    });
  }
});
// Intentionally no order-create endpoint: live order submission is disabled.

app.listen(PORT, () => {
  console.log("STRIKELINE V4 online on " + PORT + " · commodity provider: " + (process.env.COMMODITY_API_KEY ? "CommodityPriceAPI" : "API key missing"));
});
