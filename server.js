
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
  res.send(`<!DOCTYPE html>
<html>
<head>
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>STRIKELINE | Street Market Board</title>
<style>
*{box-sizing:border-box}
:root{color-scheme:dark}
body{margin:0;background:#090807;color:#f3eee8;font-family:Inter,Arial,sans-serif;padding:20px}
header{border-bottom:1px solid #49301f;padding:8px 0 19px;margin-bottom:24px}
.brand{font-size:30px;font-weight:900;letter-spacing:3px;color:#fff7ed;text-shadow:0 2px 18px #f28c2844}
.subtitle,.name{font-size:10px;letter-spacing:1.7px;color:#b99a7d;margin-top:7px}
.topline{display:flex;justify-content:space-between;gap:10px;align-items:center;flex-wrap:wrap}
.live{font-size:10px;color:#c5ad98;letter-spacing:1px}
.dot{display:inline-block;width:7px;height:7px;border-radius:50%;background:#f28c28;margin-right:7px;box-shadow:0 0 10px #f28c2866}
.section{color:#ff9d38;letter-spacing:1.2px;font-size:14px;font-weight:850;margin:27px 0 13px;text-transform:uppercase}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:13px}
.card{background:linear-gradient(145deg,#21160f,#100c09);border:1px solid #684126;border-radius:12px;padding:17px;box-shadow:0 8px 24px #0009}
.price{font-size:27px;font-weight:750;margin:13px 0;color:#fff7ed}
.small{font-size:11px;color:#bba895;line-height:1.6}
.signal{font-size:22px;font-weight:800;margin:13px 0}
.buy,.good{color:#56d69a}.sell,.bad{color:#ff6868}.wait,.neutral{color:#f2a34a}
.score{font-size:11px;color:#d2b89e;margin:8px 0}
.reason{font-size:11px;color:#c4ad98;line-height:1.8;margin-top:10px}
.stat{font-size:25px;font-weight:750;color:#fff4e8;margin:10px 0}
.tablewrap{overflow-x:auto}
table{width:100%;border-collapse:collapse;min-width:580px;font-size:11px}
th{text-align:left;color:#d4ad88;letter-spacing:1px;padding:12px 8px;border-bottom:1px solid #563824}
td{padding:12px 8px;border-bottom:1px solid #352419;color:#eadbcd}
.footer{color:#a58e79;font-size:10px;line-height:1.8;margin:25px 0}
.gate{display:flex;gap:7px;align-items:center;font-size:11px;line-height:1.5;color:#d0bba8}
.gate .pass{color:#56d69a;font-weight:900}.gate .fail{color:#ff6868;font-weight:900}
.flip-meter{height:15px;background:#33251b;border:1px solid #80502d;border-radius:99px;overflow:hidden;margin:8px 0 13px}
.flip-fill{height:100%;transition:width .25s ease;border-radius:99px}
.lock{display:flex;align-items:center;justify-content:center;gap:8px;padding:12px;border-radius:9px;font-size:12px;font-weight:900;letter-spacing:.8px;margin-top:14px;width:100%}
.locked{background:#173326;color:#78f0b5;border:1px solid #3a9b69;box-shadow:0 0 18px #3a9b6922}
.unlocked{background:#392318;color:#ffad5a;border:1px solid #a65c28}
a{color:#ff9d38!important;text-decoration:none;font-weight:800}a:hover{color:#ffd09a!important;text-decoration:underline}\n@media(max-width:600px){body{padding:13px}.brand{font-size:25px}.grid{grid-template-columns:1fr}.card{padding:15px}.price{font-size:25px}.section{margin-top:23px}}
</style>
</head>
<body>
<header>
 <div class="topline">
  <div>
   <div class="brand">STRIKELINE</div>
   <div class="subtitle">STREET SMART MARKET SIGNALS</div>
  </div>
  <div class="live"><span class="dot"></span>SYSTEM MONITORING</div>
 </div>
</header>

<div class="section">01 / LIVE PRICE CHECK</div>
<div class="card"><div class="name">KALSHI CONTRACT PRICES</div><div class="small">See the actual Kalshi YES and NO prices here.</div><p><a href="/kalshi" style="color:#d8b77a">OPEN KALSHI PRICES →</a></p></div>
<div class="grid" id="markets"></div>

<div class="section">02 / BUY · SELL · WAIT SIGNALS</div>
<div class="grid" id="signals"></div>

<div class="section">03 / TRACK RECORD (PAPER ONLY)</div>
<div class="grid" id="stats"></div>

<div class="section">SIGNAL LEARNING</div>
<div class="grid" id="learning"></div>

<div class="section">RESULTS BY MARKET</div>
<div class="grid" id="assets"></div>

<div class="section">RECENT SIGNALS</div>
<div class="card tablewrap">
<table>
<thead>
<tr>
<th>ASSET</th><th>SETUP</th><th>SIDE</th>
<th>ENTRY</th><th>EXIT</th><th>RESULT</th><th>P&L</th>
</tr>
</thead>
<tbody id="history">
<tr><td colspan="7">Waiting for signals...</td></tr>
</tbody>
</table>
</div>

<div class="section">15-MINUTE TIMER</div>
<div class="card">
 <div class="small">TIME LEFT IN THIS 15-MINUTE BLOCK</div>
 <div class="stat" id="countdown">--:--</div>
 <div class="small">Simple clock only. Check the Kalshi market for its actual close time.</div>
</div>

<div class="footer">
STRIKELINE TRACKING MODE · Simulated $100 per signal.
Learning only adjusts scores after enough paper results. It does not change BUY/SELL direction or place orders.
Results use Coinbase price movement, not actual Kalshi trades or payouts.
Signal strength is a score, not the chance of winning.
Paper history can reset when the server restarts. No real-money orders are being placed.
</div>

<script>
function money(n){
 if(n===null||n===undefined)return "--";
 return "$"+Number(n).toLocaleString("en-US",{maximumFractionDigits:4});
}
function dollars(n){
 if(n===null||n===undefined)return "--";
 return (n>=0?"+":"-")+"$"+Math.abs(n).toFixed(2);
}
let latestKalshiMarkets=[];
function renderMarkets(data){
 document.getElementById("markets").innerHTML=Object.entries(data).map(([asset,m])=>\`
 <div class="card"><div class="name">\${asset} / USD · SPOT REFERENCE</div><div class="price">\${money(m.price)}</div>
 <div class="small">Updated: \${m.lastUpdate?new Date(m.lastUpdate).toLocaleTimeString():"--"}</div><div class="small">\${m.error?"Feed issue: "+m.error:"\${YAHOO_SYMBOLS[asset] ? "Yahoo Finance futures reference · refreshes every 15 seconds" : "Coinbase spot reference feed"}"}</div></div>\`).join("");
 document.getElementById("signals").innerHTML=Object.entries(data).map(([asset,m])=>{
  const a=m.analysis||{}, cls=a.direction==="BUY"?"buy":a.direction==="SELL"?"sell":"wait";
  const contract=latestKalshiMarkets.filter(x=>x.asset===asset).sort((x,y)=>(Date.parse(x.closeTime)||Infinity)-(Date.parse(y.closeTime)||Infinity))[0];
  const ask=a.direction==="BUY"?contract?.yesAsk:a.direction==="SELL"?contract?.noAsk:null;
  const bid=a.direction==="BUY"?contract?.yesBid:a.direction==="SELL"?contract?.noBid:null;
  const spread=ask!==null&&ask!==undefined&&bid!==null&&bid!==undefined?ask-bid:null;
  const gates=[["BUY or SELL signal",a.direction==="BUY"||a.direction==="SELL"],["Signal strength 85+",Number(a.score)>=85],["Flip risk 25% or less",Number(a.flipRisk)<=25],["Kalshi market is open",!!contract],["Kalshi price is available",ask!==null&&ask!==undefined],["Price gap 5¢ or less",spread!==null&&spread>=0&&spread<=0.05],["Signal is up to date",!!a.updated&&Date.now()-a.updated<=30000],["Kalshi price is up to date",!!contract?.fetchedAt&&Date.now()-contract.fetchedAt<=10000]];
  const unlocked=gates.every(g=>g[1]);
  const flipRisk=Number.isFinite(Number(a.flipRisk))?Math.max(0,Math.min(100,Number(a.flipRisk))):50;
  const flipColor=flipRisk<=25?"#16A34A":flipRisk<50?"#D97706":"#DC2626";
  return \`<div class="card"><div class="name">\${asset} · \${a.setup==="FLIP UP"?"REVERSAL UP":a.setup==="FLIP DOWN"?"REVERSAL DOWN":a.setup==="RIDE UP"?"TREND UP":a.setup==="RIDE DOWN"?"TREND DOWN":a.setup||"GETTING DATA"}</div>
   <div class="signal \${cls}">\${a.direction||"WAIT"}</div><div class="score">SIGNAL STRENGTH: \${a.score||0}/100 · NOT A WIN GUARANTEE</div>
   <div class="small" style="display:flex;justify-content:space-between;margin-top:12px"><span>FLIP RISK (ESTIMATE)</span><b>\${flipRisk}%</b></div>
   <div class="flip-meter" role="meter" aria-label="Estimated flip risk" aria-valuemin="0" aria-valuemax="100" aria-valuenow="\${flipRisk}"><div class="flip-fill" style="width:\${flipRisk}%;background:\${flipColor}"></div></div>
   <div class="small">KALSHI ENTRY PRICE: \${ask===null||ask===undefined?"—":"$"+ask.toFixed(2)} · PRICE GAP: \${spread===null?"—":(spread*100).toFixed(1)+"¢"}</div>
   <div class="reason">\${gates.map(([label,ok])=>'<div class="gate"><span class="'+(ok?"pass":"fail")+'">'+(ok?"✓":"✕")+'</span><span>'+label+'</span></div>').join("")}</div>
   <div class="lock \${unlocked?"locked":"unlocked"}">\${unlocked?"🔒 STRONG SETUP — ALL CHECKS PASS":"🔓 NO LOCK — CHECKS NOT MET"}</div>
   <div class="small" style="margin-top:8px">\${unlocked?"Every safety check passed. Still not a guaranteed win.":"One or more checks failed. Wait for a cleaner setup."}</div></div>\`;
 }).join("");
}
async function refreshKalshiGate(){try{const r=await fetch("/api/kalshi/markets",{cache:"no-store"});const d=await r.json();latestKalshiMarkets=r.ok?(d.markets||[]):[];}catch(e){latestKalshiMarkets=[];}}
async function updateProof(){
 try{
  const response=await fetch("/api/proof",{cache:"no-store"});
  const data=await response.json();
  const learningResponse=await fetch("/api/learning",{cache:"no-store"});
  const learning=await learningResponse.json();
  const s=data.stats;

  document.getElementById("stats").innerHTML=\`
   <div class="card"><div class="name">RESOLVED SIGNALS</div><div class="stat">\${s.resolved}</div><div class="small">Open: \${s.open}</div></div>
   <div class="card"><div class="name">WIN RATE</div><div class="stat">\${s.winRate}%</div><div class="small">\${s.wins} wins · \${s.losses} losses · \${s.flats} flat</div></div>
   <div class="card"><div class="name">SIMULATED P&L</div><div class="stat \${s.pnl>=0?"good":"bad"}">\${dollars(s.pnl)}</div><div class="small">Hypothetical $100 positions</div></div>
   <div class="card"><div class="name">MAX DRAWDOWN</div><div class="stat">\${s.maxDrawdown}%</div><div class="small">Based on resolved paper results</div></div>
  \`;

  document.getElementById("learning").innerHTML=\`
   <div class="card"><div class="name">LEARNING STATUS</div><div class="stat">\${learning.resolved||0}</div><div class="small">Resolved outcomes used · \${learning.open||0} pending</div></div>
   <div class="card"><div class="name">MINIMUM SAMPLE</div><div class="stat">\${learning.minimumSamplesPerGroup||20}</div><div class="small">Resolved outcomes per asset/setup/side before score adjustment</div></div>
   <div class="card"><div class="name">MAX ADJUSTMENT</div><div class="stat">±\${learning.maxScoreAdjustment||8}</div><div class="small">Score points · direction is never changed by learning</div></div>
   <div class="card"><div class="name">LEARNING MODEL</div><div class="stat">ADAPTIVE</div><div class="small">Learns from paper outcomes; small samples do not influence scoring</div></div>\`;

  document.getElementById("assets").innerHTML=Object.entries(s.byAsset).map(([asset,a])=>\`
   <div class="card">
    <div class="name">\${asset}</div>
    <div class="stat">\${a.winRate}%</div>
    <div class="small">\${a.trades} resolved · \${a.wins} wins · \${a.losses} losses</div>
    <div class="small">Simulated P&L: \${dollars(a.pnl)}</div>
   </div>\`).join("");

  document.getElementById("history").innerHTML=data.trades.length
   ?data.trades.map(t=>\`
    <tr>
     <td>\${t.asset}</td>
     <td>\${t.setup}</td>
     <td class="\${t.direction==="BUY"?"good":"bad"}">\${t.direction}</td>
     <td>\${money(t.entry)}</td>
     <td>\${money(t.exit)}</td>
     <td class="\${t.status==="WIN"?"good":t.status==="LOSS"?"bad":"neutral"}">\${t.status}</td>
     <td class="\${t.pnl===null?"neutral":t.pnl>=0?"good":"bad"}">\${dollars(t.pnl)}</td>
    </tr>\`).join("")
   :'<tr><td colspan="7">Waiting for first confirmed signal...</td></tr>';
 }catch(e){}
}
async function update(){
 try{
  const response=await fetch("/api/markets",{cache:"no-store"});
  if(!response.ok)throw new Error("Market feed unavailable");
  renderMarkets(await response.json());
 }catch(e){}
}
function clock(){
 const now=new Date();
 const seconds=now.getMinutes()*60+now.getSeconds();
 const left=900-(seconds%900);
 document.getElementById("countdown").textContent=
  String(Math.floor(left/60)).padStart(2,"0")+":"+
  String(left%60).padStart(2,"0");
}
update();
refreshKalshiGate();
updateProof();
clock();
setInterval(update,2000);
setInterval(refreshKalshiGate,2000);
setInterval(updateProof,5000);
setInterval(clock,1000);
</script>
</body>
</html>`);
});

require("./kalshi").attachKalshiRoutes(app);

app.listen(PORT, () => {
  console.log("STRIKELINE Blackout terminal online on " + PORT);
});
