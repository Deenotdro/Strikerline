
const express = require("express");
const app = express();
const PORT = process.env.PORT || 10000;

app.use(express.json());

const ASSETS = ["BTC", "ETH", "XRP"];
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
  const data = await getJSON(
    `${BASE}/products/${asset}-USD/ticker`
  );

  market[asset].price = Number(data.price);
  market[asset].lastUpdate = Date.now();
  market[asset].error = null;
}

async function updateCandles(asset) {
  const data = await getJSON(
    `${BASE}/products/${asset}-USD/candles?granularity=60`
  );

  market[asset].candles = data
    .slice(0, 100)
    .reverse()
    .map(c => ({
      time: Number(c[0]),
      low: Number(c[1]),
      high: Number(c[2]),
      open: Number(c[3]),
      close: Number(c[4]),
      volume: Number(c[5])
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

  proof.unshift({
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
    status: "OPEN"
  });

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

  const analysis = {
    direction,
    setup,
    score,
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
<title>STRIKELINE | Private Market Terminal</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:#090909;color:#eee9df;font-family:Arial,sans-serif;padding:20px}
header{border-bottom:1px solid #49351e;padding:8px 0 19px;margin-bottom:24px}
.brand{font-family:Georgia,serif;font-size:32px;letter-spacing:5px;color:#d8b77a}
.subtitle{font-size:10px;letter-spacing:3px;color:#89775c;margin-top:7px}
.topline{display:flex;justify-content:space-between;gap:10px;align-items:center;flex-wrap:wrap}
.live{font-size:10px;color:#c8a66a;letter-spacing:2px}
.dot{display:inline-block;width:7px;height:7px;border-radius:50%;background:#46c58a;margin-right:7px}
.section{font-family:Georgia,serif;color:#d8b77a;letter-spacing:2px;font-size:17px;margin:27px 0 13px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:13px}
.card{background:linear-gradient(145deg,#171717,#101010);border:1px solid #49351e;border-radius:8px;padding:17px;box-shadow:0 8px 24px #0008}
.name{color:#ad9872;font-size:11px;letter-spacing:2px}
.price{font-size:27px;font-weight:bold;margin:13px 0;color:#f1e8d8}
.small{font-size:11px;color:#998f80;line-height:1.6}
.signal{font-family:Georgia,serif;font-size:23px;font-weight:bold;margin:13px 0}
.buy{color:#48c58a}
.sell{color:#d74a48}
.wait{color:#c7a45e}
.score{font-size:11px;color:#c8b58f;margin:8px 0}
.reason{font-size:11px;color:#b9b0a2;line-height:1.8;margin-top:10px}
.stat{font-family:Georgia,serif;font-size:25px;color:#e0c38c;margin:10px 0}
.tablewrap{overflow-x:auto}
table{width:100%;border-collapse:collapse;min-width:580px;font-size:11px}
th{text-align:left;color:#c8a66a;letter-spacing:1px;padding:12px 8px;border-bottom:1px solid #49351e}
td{padding:12px 8px;border-bottom:1px solid #28221b;color:#d8d0c4}
.good{color:#48c58a}
.bad{color:#d74a48}
.neutral{color:#c7a45e}
.footer{color:#746b5d;font-size:10px;line-height:1.8;margin:25px 0}
</style>
</head>
<body>
<header>
 <div class="topline">
  <div>
   <div class="brand">STRIKELINE</div>
   <div class="subtitle">PRIVATE MARKET INTELLIGENCE</div>
  </div>
  <div class="live"><span class="dot"></span>SYSTEM MONITORING</div>
 </div>
</header>

<div class="section">01 / LIVE MARKETS</div>
<div class="grid" id="markets"></div>

<div class="section">02 / FLIP + RIDE HUNTER</div>
<div class="grid" id="signals"></div>

<div class="section">03 / KALSHI CONTRACT DISCOVERY</div>
<div class="card" id="kalshi-contracts"><div class="small">Scanning active Kalshi contracts for BTC, ETH, and XRP...</div></div>

<div class="section">03 / PROOF ENGINE</div>
<div class="grid" id="stats"></div>

<div class="section">PER-ASSET PERFORMANCE</div>
<div class="grid" id="assets"></div>

<div class="section">SIGNAL LEDGER / LAST 50</div>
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

<div class="section">15-MINUTE WINDOW</div>
<div class="card">
 <div class="small">LOCAL CLOCK COUNTDOWN</div>
 <div class="stat" id="countdown">--:--</div>
 <div class="small">Display timer only. Not a verified Kalshi contract timer.</div>
</div>

<div class="footer">
STRIKELINE PAPER PROOF MODE · Hypothetical $100 position per signal.
Results are based on Coinbase spot prices, not Kalshi contract fills or settlement.
Signal scores are heuristic scores, not win probabilities.
History currently resets when the server restarts. No real-money orders are placed.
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
function renderMarkets(data){
 document.getElementById("markets").innerHTML=Object.entries(data).map(([asset,m])=>\`
 <div class="card">
  <div class="name">\${asset} / USD</div>
  <div class="price">\${money(m.price)}</div>
  <div class="small">Updated: \${m.lastUpdate?new Date(m.lastUpdate).toLocaleTimeString():"--"}</div>
  <div class="small">\${m.error?"Feed issue: "+m.error:"Live price feed"}</div>
 </div>\`).join("");

 document.getElementById("signals").innerHTML=Object.entries(data).map(([asset,m])=>{
  const a=m.analysis||{};
  const cls=a.direction==="BUY"?"buy":a.direction==="SELL"?"sell":"wait";
  return \`
  <div class="card">
   <div class="name">\${asset} · \${a.setup||"COLLECTING DATA"}</div>
   <div class="signal \${cls}">\${a.direction||"WAIT"}</div>
   <div class="score">SIGNAL SCORE: \${a.score||0}/100</div>
   <div class="small">RSI: \${a.rsi??"--"}</div>
   <div class="reason">\${(a.reasons||["Waiting for analysis"]).map(x=>"• "+x).join("<br>")}</div>
  </div>\`;
 }).join("");
}
function escapeHtml(value){
 return String(value??"").replace(/[&<>"']/g,ch=>({"&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;","'":"&#39;"}[ch]));
}
async function updateKalshiContracts(){
 const el=document.getElementById("kalshi-contracts");
 try{
  const response=await fetch("/api/kalshi/crypto-markets",{cache:"no-store"});
  const data=await response.json();
  if(!response.ok)throw new Error(data.message||"Kalshi market scan failed");
  const markets=data.markets||[];
  if(!markets.length){
   el.innerHTML="<div class='small'>No active BTC, ETH, or XRP contracts found in the current scan.</div>";
  }else{
   el.innerHTML=markets.map(function(m){
    return "<div style='padding:12px 0;border-bottom:1px solid #28221b'>"+
     "<div class='name'>"+escapeHtml(m.asset)+" · "+(m.is15MinuteMatch?"15-MINUTE TEXT MATCH":"DURATION NOT VERIFIED")+"</div>"+
     "<div style='margin:7px 0;font-size:13px;color:#eee9df'>"+escapeHtml(m.title||m.ticker)+"</div>"+
     "<div class='small'>Ticker: "+escapeHtml(m.ticker)+" · Closes: "+escapeHtml(m.closeTime||m.expirationTime||"not provided")+"</div>"+
     "<div class='small'>YES bid/ask: "+escapeHtml(m.yesBid??"--")+" / "+escapeHtml(m.yesAsk??"--")+" · NO bid/ask: "+escapeHtml(m.noBid??"--")+" / "+escapeHtml(m.noAsk??"--")+"</div>"+
     "<div class='small'>Orderbook: "+(m.orderbookError?"Unavailable":m.orderbook?"Retrieved":"Not checked")+"</div></div>";
   }).join("");
  }
  el.innerHTML+="<div class='small' style='padding-top:12px'>Scanned "+escapeHtml(data.scannedOpenMarkets)+" open markets · "+escapeHtml(data.fifteenMinuteMatches)+" possible 15-minute title matches. Discovery only; no orders are placed.</div>";
 }catch(error){
  el.innerHTML="<div class='small'>Kalshi discovery unavailable: "+escapeHtml(error.message)+"</div>";
 }
}
async function updateProof(){
 try{
  const response=await fetch("/api/proof",{cache:"no-store"});
  const data=await response.json();
  const s=data.stats;

  document.getElementById("stats").innerHTML=\`
   <div class="card"><div class="name">RESOLVED SIGNALS</div><div class="stat">\${s.resolved}</div><div class="small">Open: \${s.open}</div></div>
   <div class="card"><div class="name">WIN RATE</div><div class="stat">\${s.winRate}%</div><div class="small">\${s.wins} wins · \${s.losses} losses · \${s.flats} flat</div></div>
   <div class="card"><div class="name">SIMULATED P&L</div><div class="stat \${s.pnl>=0?"good":"bad"}">\${dollars(s.pnl)}</div><div class="small">Hypothetical $100 positions</div></div>
   <div class="card"><div class="name">MAX DRAWDOWN</div><div class="stat">\${s.maxDrawdown}%</div><div class="small">Based on resolved paper results</div></div>
  \`;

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
updateProof();
updateKalshiContracts();
clock();
setInterval(update,2000);
setInterval(updateProof,5000);
setInterval(updateKalshiContracts,30000);
setInterval(clock,1000);
</script>
</body>
</html>`);
});

require("./kalshi").attachKalshiRoutes(app);

app.listen(PORT, () => {
  console.log("STRIKELINE SCARFACE EDITION online on " + PORT);
});
