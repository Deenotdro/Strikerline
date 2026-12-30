
const express = require("express");
const app = express();
const PORT = process.env.PORT || 10000;

app.use(express.json());
app.use(express.static("public"));

const ASSETS = ["BTC", "ETH", "XRP"];
const cache = {};
const candles = {};
const signals = {};
const errors = {};

for (const asset of ASSETS) {
  cache[asset] = { price: null, previous: null, change: 0, updated: null };
  candles[asset] = [];
  signals[asset] = { direction: "WAIT", setup: "STARTING", score: 0 };
  errors[asset] = null;
}

let lastCandleUpdate = null;
let lastTickerUpdate = null;
let tickerBusy = false;
let candleBusy = false;

async function requestJSON(url) {
  const response = await fetch(url, {
    headers: { "User-Agent": "STRIKELINE/3.0" },
    signal: AbortSignal.timeout(8000)
  });
  if (!response.ok) throw new Error("HTTP " + response.status);
  return response.json();
}

async function updateTicker() {
  if (tickerBusy) return;
  tickerBusy = true;

  try {
    await Promise.all(ASSETS.map(async asset => {
      try {
        const data = await requestJSON(
          `https://api.exchange.coinbase.com/products/${asset}-USD/ticker`
        );

        const price = Number(data.price);
        if (!Number.isFinite(price) || price <= 0) throw new Error("Invalid price");

        const old = cache[asset].price;
        cache[asset] = {
          price,
          previous: old,
          change: old ? ((price - old) / old) * 100 : 0,
          updated: new Date().toISOString()
        };
        errors[asset] = null;
      } catch (e) {
        errors[asset] = e.message;
      }
    }));

    lastTickerUpdate = new Date().toISOString();
  } finally {
    tickerBusy = false;
  }
}

function ema(values, period) {
  if (values.length < period) return null;
  const k = 2 / (period + 1);
  let result = values.slice(0, period).reduce((a,b)=>a+b,0) / period;
  for (let i = period; i < values.length; i++) {
    result = values[i] * k + result * (1-k);
  }
  return result;
}

function calculateRSI(values, period = 14) {
  if (values.length <= period) return null;
  let gain = 0, loss = 0;
  for (let i = values.length-period; i < values.length; i++) {
    const d = values[i] - values[i-1];
    if (d > 0) gain += d;
    else loss -= d;
  }
  if (loss === 0) return 100;
  return 100 - 100 / (1 + gain/loss);
}

function analyze(asset) {
  const list = candles[asset];
  const closes = list.map(c => c.close);

  if (closes.length < 30) {
    return {
      direction: "WAIT",
      setup: "COLLECTING DATA",
      score: 0,
      reasons: ["Waiting for at least 30 candles"]
    };
  }

  const price = cache[asset].price ?? closes.at(-1);
  const e9 = ema(closes, 9);
  const e21 = ema(closes, 21);
  const e12 = ema(closes, 12);
  const e26 = ema(closes, 26);
  const rsi = calculateRSI(closes);
  const macd = e12 - e26;

  const recent = closes.slice(-6);
  const earlier = closes.slice(-12, -6);
  const recentMove = recent.at(-1) - recent[0];
  const earlierMove = earlier.at(-1) - earlier[0];

  const trend = e9 > e21 ? "UP" : e9 < e21 ? "DOWN" : "FLAT";
  const acceleratingUp = recentMove > 0 && recentMove > earlierMove;
  const acceleratingDown = recentMove < 0 && recentMove < earlierMove;

  let direction = "WAIT";
  let setup = "NO SETUP";
  let score = 0;
  let reasons = [];

  if (trend === "UP" && macd > 0 && acceleratingUp && rsi > 50 && rsi < 75) {
    direction = "BUY";
    setup = "RIDE";
    score = 70;
    reasons = ["EMA trend up", "MACD positive", "Momentum accelerating"];
  } else if (trend === "DOWN" && macd < 0 && acceleratingDown && rsi < 50 && rsi > 25) {
    direction = "SELL";
    setup = "RIDE";
    score = 70;
    reasons = ["EMA trend down", "MACD negative", "Momentum accelerating"];
  }

  if (trend === "UP" && rsi >= 70 && macd < 0) {
    direction = "SELL";
    setup = "FLIP WATCH";
    score = 55;
    reasons = ["High RSI", "MACD weakening"];
  } else if (trend === "DOWN" && rsi <= 30 && macd > 0) {
    direction = "BUY";
    setup = "FLIP WATCH";
    score = 55;
    reasons = ["Low RSI", "MACD recovering"];
  }

  return {
    direction, setup, score, reasons,
    price, trend, rsi,
    ema9: e9, ema21: e21, macd,
    candleCount: closes.length,
    candleUpdated: lastCandleUpdate
  };
}

async function updateCandles() {
  if (candleBusy) return;
  candleBusy = true;

  try {
    await Promise.all(ASSETS.map(async asset => {
      try {
        const raw = await requestJSON(
          `https://api.exchange.coinbase.com/products/${asset}-USD/candles?granularity=60`
        );

        candles[asset] = raw.map(c => ({
          time: c[0],
          low: Number(c[1]),
          high: Number(c[2]),
          open: Number(c[3]),
          close: Number(c[4]),
          volume: Number(c[5])
        })).sort((a,b)=>a.time-b.time).slice(-200);

        signals[asset] = analyze(asset);
      } catch (e) {
        errors[asset] = e.message;
      }
    }));

    lastCandleUpdate = new Date().toISOString();
  } finally {
    candleBusy = false;
  }
}

app.get("/api/markets", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({
    service: "STRIKELINE V3",
    tickerUpdated: lastTickerUpdate,
    candlesUpdated: lastCandleUpdate,
    markets: ASSETS.map(asset => ({
      asset,
      ...cache[asset],
      analysis: signals[asset],
      error: errors[asset]
    }))
  });
});

app.get("/api/health", (req, res) => {
  res.json({
    status: "online",
    tickerUpdated: lastTickerUpdate,
    candleUpdated: lastCandleUpdate,
    assets: ASSETS
  });
});

app.get("/", (req, res) => {
  res.send(`<!doctype html>
<html>
<head>
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>STRIKELINE V3</title>
<style>
*{box-sizing:border-box}
body{margin:0;padding:18px;background:#080d15;color:#eaf1fa;font-family:Arial}
h1{color:#58a9ff;letter-spacing:4px}
small,.muted{color:#91a0b4}
.card{background:#141e2b;border:1px solid #2a3b50;border-radius:14px;padding:16px;margin:12px 0}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(145px,1fr));gap:10px}
.price{font-size:27px;font-weight:bold;margin:12px 0}
.signal{font-size:20px;font-weight:bold}
.green{color:#43dda1}.red{color:#ff6877}.yellow{color:#ffc65a}
</style>
</head>
<body>
<h1>STRIKELINE</h1>
<div class="muted">V3 · MULTI-ASSET MARKET INTELLIGENCE</div>

<div class="card">
<b id="connection" class="yellow">CONNECTING...</b>
<p class="muted">Ticker update: <span id="tickerTime">--</span></p>
<p class="muted">Candle update: <span id="candleTime">--</span></p>
<p>15-minute window: <b id="clock">--:--</b></p>
</div>

<h2>LIVE MARKETS</h2>
<div class="grid" id="markets"></div>

<h2>FLIP + RIDE HUNTER</h2>
<div id="signals"></div>

<div class="card">
<h2>SYSTEM STATUS</h2>
<p>Price polling: <b class="green">2-second target</b></p>
<p>Analysis polling: <b class="green">15-second target</b></p>
<p>Kalshi execution: <b class="red">NOT CONNECTED</b></p>
<p>Real-money trading: <b class="red">DISABLED</b></p>
</div>

<script>
const money=n=>"$"+Number(n).toLocaleString("en-US",{maximumFractionDigits:5});
const cls=s=>s==="BUY"?"green":s==="SELL"?"red":"yellow";

async function refresh(){
 try{
  const r=await fetch("/api/markets",{cache:"no-store"});
  if(!r.ok)throw Error("Server error");
  const data=await r.json();

  document.getElementById("connection").textContent="● SERVER CONNECTED";
  document.getElementById("connection").className="green";
  document.getElementById("tickerTime").textContent=data.tickerUpdated?new Date(data.tickerUpdated).toLocaleTimeString():"--";
  document.getElementById("candleTime").textContent=data.candlesUpdated?new Date(data.candlesUpdated).toLocaleTimeString():"--";

  let markets="",signals="";
  for(const m of data.markets){
   if(m.price===null){
    markets+=\`<div class="card"><b>\${m.asset}</b><p class="red">PRICE UNAVAILABLE</p></div>\`;
   }else{
    const arrow=m.change>0?"▲":m.change<0?"▼":"—";
    markets+=\`<div class="card">
    <b>\${m.asset}</b>
    <div class="price">\${money(m.price)}</div>
    <span class="\${m.change>=0?"green":"red"}">\${arrow} \${m.change.toFixed(5)}%</span>
    <p class="muted">Coinbase live ticker</p>
    </div>\`;
   }

   const a=m.analysis;
   signals+=\`<div class="card">
   <b>\${m.asset}</b>
   <div class="signal \${cls(a.direction)}">\${a.direction} · \${a.setup}</div>
   <p>Setup score: <b>\${a.score}/100</b></p>
   <p>Trend: \${a.trend||"--"} · RSI: \${a.rsi==null?"--":a.rsi.toFixed(1)}</p>
   <p>EMA 9: \${a.ema9==null?"--":a.ema9.toFixed(5)}</p>
   <p>EMA 21: \${a.ema21==null?"--":a.ema21.toFixed(5)}</p>
   <p class="muted">\${(a.reasons||[]).join(" · ")}</p>
   <p class="muted">Candles loaded: \${a.candleCount||0}</p>
   </div>\`;
  }

  document.getElementById("markets").innerHTML=markets;
  document.getElementById("signals").innerHTML=signals;
 }catch(e){
  document.getElementById("connection").textContent="● CONNECTION ERROR";
  document.getElementById("connection").className="red";
 }
}

function updateClock(){
 const now=new Date();
 const left=900-((now.getMinutes()%15)*60+now.getSeconds());
 document.getElementById("clock").textContent=
  String(Math.floor(left/60)).padStart(2,"0")+":"+
  String(left%60).padStart(2,"0");
}

refresh();
updateClock();
setInterval(refresh,2000);
setInterval(updateClock,1000);
</script>
</body>
</html>`);
});

async function start() {
  await updateTicker();
  await updateCandles();

  setInterval(updateTicker, 2000);
  setInterval(updateCandles, 15000);

  app.listen(PORT, "0.0.0.0", () => {
    console.log("STRIKELINE V3 online on port " + PORT);
  });
}

start().catch(err => {
  console.error("Startup error:", err);
  process.exit(1);
});
