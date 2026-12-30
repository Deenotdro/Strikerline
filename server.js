
const express = require("express");
const kalshi = require("./kalshi");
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
clock();
setInterval(update,2000);
setInterval(updateProof,5000);
setInterval(clock,1000);
</script>
</body>
</html>`);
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
function v4Analysis(asset) { const rows=market[asset].candles||[]; if(rows.length<35)return {direction:"WAIT",setup:"COLLECTING DATA",score:0,confidence:"INSUFFICIENT"}; const five=v4Aggregate(rows,5),fifteen=v4Aggregate(rows,15),b1=v4Bias(rows),b5=v4Bias(five),b15=v4Bias(fifteen),p=v4Pattern(rows),cl=rows.map(c=>c.close),r=rsi(cl),fast=ema(cl,9),slow=ema(cl,21),last=rows[rows.length-1],recent=rows.slice(-21,-1),hi=Math.max(...recent.map(c=>c.high)),lo=Math.min(...recent.map(c=>c.low)); let up=0,down=0,flipUp=0,flipDown=0; const ur=[],dr=[]; if(b1==="UP"){up++;ur.push("1m trend up");} if(b1==="DOWN"){down++;dr.push("1m trend down");} if(b5==="UP"){up++;ur.push("5m confirms up");} if(b5==="DOWN"){down++;dr.push("5m confirms down");} if(b15==="UP")up++; if(b15==="DOWN")down++; if(p==="HAMMER"||p==="BULLISH ENGULFING"){flipUp+=2;ur.push(p);} if(p==="SHOOTING STAR"||p==="BEARISH ENGULFING"){flipDown+=2;dr.push(p);} if(last.low<lo&&last.close>lo){flipUp+=2;ur.push("Failed breakdown reclaim");} if(last.high>hi&&last.close<hi){flipDown+=2;dr.push("Failed breakout rejection");} if(last.close>hi)up++; if(last.close<lo)down++; if(r>=50&&r<70&&fast>slow)up++; if(r<=50&&r>30&&fast<slow)down++; let direction="WAIT",setup="NO SETUP",score=0,reasons=["No aligned setup"]; if(flipUp>=2&&b1!=="DOWN"&&b5!=="DOWN"&&flipUp>flipDown){direction="BUY";setup="FLIP UP";score=Math.min(95,55+flipUp*7);reasons=ur;} else if(flipDown>=2&&b1!=="UP"&&b5!=="UP"&&flipDown>flipUp){direction="SELL";setup="FLIP DOWN";score=Math.min(95,55+flipDown*7);reasons=dr;} else if(up>=3&&b1==="UP"&&b5==="UP"&&up>down){direction="BUY";setup="RIDE UP";score=Math.min(95,50+up*8);reasons=ur;} else if(down>=3&&b1==="DOWN"&&b5==="DOWN"&&down>up){direction="SELL";setup="RIDE DOWN";score=Math.min(95,50+down*8);reasons=dr;} if(p==="DOJI"||((b1==="UP"&&b5==="DOWN")||(b1==="DOWN"&&b5==="UP"))){direction="WAIT";setup=p==="DOJI"?"DOJI / WAIT":"TIMEFRAME CONFLICT";score=0;reasons=["Setup vetoed by indecision or timeframe conflict"];} return {direction,setup,score,confidence:score>=78?"STRONG":score>=65?"MODERATE":score?"EARLY":"NO TRADE",pattern:p,rsi:Number(r.toFixed(1)),bias:{m1:b1,m5:b5,m15:b15},support:lo,resistance:hi,reasons}; }
app.get("/api/v4", (req,res)=>{ res.set("Cache-Control","no-store"); const byAsset={}; for(const a of ASSETS) byAsset[a]=v4Analysis(a); const done=proof.filter(t=>t.status!=="OPEN"),wins=done.filter(t=>t.status==="WIN").length; const pnl=done.reduce((s,t)=>s+(t.pnl||0),0); res.json({version:"4.0",markets:market,analysis:byAsset,proof:{total:proof.length,resolved:done.length,open:proof.filter(t=>t.status==="OPEN").length,wins,losses:done.filter(t=>t.status==="LOSS").length,winRate:done.length?Number((wins/done.length*100).toFixed(1)):0,pnl:Number(pnl.toFixed(2)),trades:proof.slice(0,50)},risk:{locked:V4_RISK.locked,reason:V4_RISK.reason,dailyPnl:V4_RISK.dailyPnl,dailyStop:30,lossStreak:V4_RISK.lossStreak,lossStreakStop:3},window:{remainingMs:900000-(Date.now()%900000),entryWindow:Math.floor((Date.now()%900000)/60000)>=3&&Math.floor((Date.now()%900000)/60000)<=4}}); });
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
      return /(BTC|BITCOIN|ETH|ETHER|XRP|RIPPLE)/.test(s) && /(15M|15 MIN|15-MIN|15 MINUTE)/.test(s);
    });
    res.set("Cache-Control", "no-store");
    res.json({ markets: matches.map(m => ({ ticker:m.ticker, title:m.title, subtitle:m.subtitle, status:m.status, close_time:m.close_time, yes_bid_dollars:m.yes_bid_dollars, yes_ask_dollars:m.yes_ask_dollars })), scanned:rows.length, note:"Only first 100 open markets scanned; confirm each contract's rules and settlement source before use." });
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
  console.log("STRIKELINE SCARFACE EDITION online on " + PORT);
});
