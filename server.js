
const express = require("express");
const learner = require("./learning");
const app = express();
const PORT = process.env.PORT || 10000;

app.use(express.json());

const ASSETS = ["BTC", "ETH", "XRP", "GOLD", "SILVER", "WTI", "COPPER"];
const YAHOO_SYMBOLS = { GOLD: "GC=F", SILVER: "SI=F", WTI: "CL=F", COPPER: "HG=F" };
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
    analysis: null,
    lastUpdate: null,
    error: null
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

async function updatePrice(asset) {
  if (YAHOO_SYMBOLS[asset]) return;
  const data = await getJSON(`${BASE}/products/${asset}-USD/ticker`);
  market[asset].price = Number(data.price);
  market[asset].lastUpdate = Date.now();
  market[asset].error = null;
}

async function updateCandles(asset) {
  if (YAHOO_SYMBOLS[asset]) {
    const symbol = encodeURIComponent(YAHOO_SYMBOLS[asset]);
    const data = await getJSON(`https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?range=1d&interval=1m`);
    const result = data.chart && data.chart.result && data.chart.result[0];
    if (!result || !result.timestamp || !result.indicators || !result.indicators.quote || !result.indicators.quote[0]) throw new Error("Commodity reference feed returned no candles");
    const q = result.indicators.quote[0];
    market[asset].candles = result.timestamp.map((time, i) => ({
      time: Number(time),
      low: q.low && q.low[i] != null ? Number(q.low[i]) : NaN,
      high: q.high && q.high[i] != null ? Number(q.high[i]) : NaN,
      open: q.open && q.open[i] != null ? Number(q.open[i]) : NaN,
      close: q.close && q.close[i] != null ? Number(q.close[i]) : NaN,
      volume: q.volume && q.volume[i] != null ? Number(q.volume[i]) : 0
    })).filter(c => [c.low,c.high,c.open,c.close].every(Number.isFinite)).slice(-100);
    const last = market[asset].candles[market[asset].candles.length - 1];
    if (last) {
      market[asset].price = last.close;
      market[asset].lastUpdate = last.time * 1000;
      market[asset].error = Date.now() - market[asset].lastUpdate > 120000 ? "Commodity reference quote is over 2 minutes old" : null;
    }
    analyze(asset);
    return;
  }
  const data = await getJSON(`${BASE}/products/${asset}-USD/candles?granularity=60`);
  market[asset].candles = data.slice(0, 100).reverse().map(c => ({
    time: Number(c[0]), low: Number(c[1]), high: Number(c[2]), open: Number(c[3]), close: Number(c[4]), volume: Number(c[5])
  }));
  analyze(asset);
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

  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  const trade = {
    id,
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
  learner.recordSignal(trade);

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
    learner.getAdjustment(asset, setup, direction);
  score = Math.max(0, Math.min(99, score + learningAdjustment));

  // Estimated reversal risk is a heuristic based on opposing reversal evidence.
  // It is not a calibrated probability or a guarantee.
  const opposingEvidence = direction === "BUY" ? flipDown :
    direction === "SELL" ? flipUp : Math.max(flipUp, flipDown);
  const flipRisk = direction === "WAIT" ? 50 :
    Math.min(95, 15 + opposingEvidence * 18);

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
    learner.resolveSignal(trade.id, trade.status, trade.pnl);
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
    }
  }));
}

setInterval(refreshPrices, 2000);
setInterval(refreshCandles, 15000);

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

app.get("/api/learning", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json(learner.getStats());
});

app.get("/api/health", (req, res) => {
  res.json({
    status: "online",
    assets: ASSETS,
    priceRefresh: "2 seconds",
    analysisRefresh: "15 seconds",
    proofEngine: true,
    realTrading: false
  });
});

app.get("/", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.sendFile(require("path").join(__dirname, "public", "terminal.html"));
});

require("./kalshi").attachKalshiRoutes(app);

app.listen(PORT, () => {
  console.log("STRIKELINE Blackout terminal online on " + PORT);
});
