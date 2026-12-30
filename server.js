
const express = require("express");
const app = express();
const PORT = process.env.PORT || 10000;

app.use(express.json());

const ASSETS = ["BTC", "ETH", "XRP"];
const BASE_URL = "https://api.exchange.coinbase.com";
const market = {};

for (const asset of ASSETS) {
  market[asset] = {
    price: null,
    open: null,
    high: null,
    low: null,
    volume: null,
    candles: [],
    analysis: null,
    lastUpdate: null,
    error: null
  };
}

let paper = {
  enabled: true,
  balance: 1000,
  trades: [],
  wins: 0,
  losses: 0
};

async function getJSON(url) {
  const response = await fetch(url, {
    headers: { "User-Agent": "STRIKELINE/1.0" },
    signal: AbortSignal.timeout(8000)
  });

  if (!response.ok) {
    throw new Error("Market API error: " + response.status);
  }

  return response.json();
}

async function updatePrice(asset) {
  const data = await getJSON(
    `${BASE_URL}/products/${asset}-USD/ticker`
  );

  market[asset].price = Number(data.price);
  market[asset].lastUpdate = Date.now();
  market[asset].error = null;
}

async function updateCandles(asset) {
  const data = await getJSON(
    `${BASE_URL}/products/${asset}-USD/candles?granularity=60`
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
  return 100 - (100 / (1 + rs));
}

function analyze(asset) {
  const candles = market[asset].candles;
  const closes = candles.map(c => c.close);

  if (closes.length < 30) {
    market[asset].analysis = {
      direction: "WAIT",
      setup: "COLLECTING DATA",
      score: 0,
      reasons: ["Waiting for enough candle data"]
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
    lowerWick / candleRange > 0.45 &&
    last.close > last.open;

  const bearishStar =
    upperWick / candleRange > 0.45 &&
    last.close < last.open;

  const bullishCross = oldFast <= slow && fast > slow;
  const bearishCross = oldFast >= slow && fast < slow;

  let flipUp = 0;
  let flipDown = 0;
  let rideUp = 0;
  let rideDown = 0;

  const upReasons = [];
  const downReasons = [];

  // Bullish reversal detection
  if (recentMove > 0 && priorMove < 0) {
    flipUp++;
    upReasons.push("Price momentum turned upward");
  }

  if (bullishHammer) {
    flipUp++;
    upReasons.push("Bullish rejection wick");
  }

  if (currentRSI < 40 && recentMove > 0) {
    flipUp++;
    upReasons.push("RSI recovery from lower zone");
  }

  if (bullishCross) {
    flipUp++;
    upReasons.push("EMA bullish crossover");
  }

  // Bearish reversal detection
  if (recentMove < 0 && priorMove > 0) {
    flipDown++;
    downReasons.push("Price momentum turned downward");
  }

  if (bearishStar) {
    flipDown++;
    downReasons.push("Bearish rejection wick");
  }

  if (currentRSI > 60 && recentMove < 0) {
    flipDown++;
    downReasons.push("RSI weakening from upper zone");
  }

  if (bearishCross) {
    flipDown++;
    downReasons.push("EMA bearish crossover");
  }

  // Trend continuation detection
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

  market[asset].analysis = {
    direction,
    setup,
    score,
    rsi: Number(currentRSI.toFixed(1)),
    ema9: Number(fast.toFixed(4)),
    ema21: Number(slow.toFixed(4)),
    reasons,
    updated: Date.now()
  };
}

async function refreshPrices() {
  await Promise.all(
    ASSETS.map(async asset => {
      try {
        await updatePrice(asset);
      } catch (error) {
        market[asset].error = error.message;
      }
    })
  );
}

async function refreshCandles() {
  await Promise.all(
    ASSETS.map(async asset => {
      try {
        await updateCandles(asset);
      } catch (error) {
        market[asset].error = error.message;
      }
    })
  );
}

// Live price refresh: every 2 seconds
setInterval(refreshPrices, 2000);

// Technical analysis refresh: every 15 seconds
setInterval(refreshCandles, 15000);

// Initial data
refreshPrices();
refreshCandles();

app.get("/", (req, res) => {
  res.send(`<!DOCTYPE html>
<html>
<head>
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>STRIKELINE</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:#080b12;color:#edf2fa;font-family:Arial,sans-serif;padding:18px}
h1{letter-spacing:3px;margin-bottom:4px}
.sub{color:#8592a6;font-size:12px;margin-bottom:22px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:13px}
.card{background:#111827;border:1px solid #263246;border-radius:13px;padding:17px}
.name{color:#91a0b6;font-size:13px}
.price{font-size:27px;font-weight:bold;margin:12px 0}
.small{font-size:12px;color:#9aa8ba}
.section{margin-top:27px;margin-bottom:13px;font-size:17px;letter-spacing:1px}
.signal{font-size:21px;font-weight:bold;margin:12px 0}
.buy{color:#42dc9b}
.sell{color:#ff687b}
.wait{color:#f3c969}
.score{font-size:13px;color:#a8b5c8;margin:8px 0}
.reason{font-size:12px;color:#b5c2d3;line-height:1.7}
.status{color:#46d6a0;font-size:12px;margin-top:20px}
.count{font-size:24px;font-weight:bold}
.footer{color:#69778c;font-size:11px;margin-top:25px;line-height:1.6}
</style>
</head>
<body>
<h1>STRIKELINE</h1>
<div class="sub">MULTI-ASSET MARKET INTELLIGENCE · PAPER MODE</div>

<div class="section">LIVE MARKETS</div>
<div class="grid" id="markets"></div>

<div class="section">FLIP + RIDE HUNTER</div>
<div class="grid" id="signals"></div>

<div class="section">15-MINUTE WINDOW</div>
<div class="card">
  <div class="small">Clock countdown · local device time</div>
  <div class="count" id="countdown">--:--</div>
  <div class="small">This is a clock display, not a verified Kalshi contract timer.</div>
</div>

<div class="status" id="status">Connecting to market feed...</div>
<div class="footer">
STRIKELINE signal engine is experimental. Scores are technical heuristic scores,
not probabilities of winning. Coinbase prices are not verified Kalshi settlement
prices. No real-money orders are being placed.
</div>

<script>
function money(n){
  if(n===null || n===undefined) return "--";
  return "$"+Number(n).toLocaleString("en-US",{maximumFractionDigits:4});
}

function render(data){
  document.getElementById("markets").innerHTML =
    Object.entries(data).map(([asset,m])=>\`
      <div class="card">
        <div class="name">\${asset} / USD</div>
        <div class="price">\${money(m.price)}</div>
        <div class="small">Last update: \${m.lastUpdate ? new Date(m.lastUpdate).toLocaleTimeString() : "--"}</div>
        <div class="small">\${m.error ? "Feed issue: "+m.error : "Live price feed"}</div>
      </div>\`).join("");

  document.getElementById("signals").innerHTML =
    Object.entries(data).map(([asset,m])=>{
      const a=m.analysis || {};
      const cls=a.direction==="BUY"?"buy":a.direction==="SELL"?"sell":"wait";
      return \`
      <div class="card">
        <div class="name">\${asset} · \${a.setup || "COLLECTING DATA"}</div>
        <div class="signal \${cls}">\${a.direction || "WAIT"}</div>
        <div class="score">Signal strength: \${a.score || 0}/100</div>
        <div class="small">RSI: \${a.rsi ?? "--"}</div>
        <div class="reason">\${(a.reasons || ["Waiting for analysis"]).map(x=>"• "+x).join("<br>")}</div>
      </div>\`;
    }).join("");

  document.getElementById("status").textContent =
    "SYSTEM ONLINE · Refreshing prices every 2 seconds";
}

async function update(){
  try{
    const response=await fetch("/api/markets",{cache:"no-store"});
    if(!response.ok) throw new Error("Server response "+response.status);
    const data=await response.json();
    render(data);
  }catch(e){
    document.getElementById("status").textContent="Connection issue: "+e.message;
  }
}

function clock(){
  const now=new Date();
  const seconds=now.getMinutes()*60+now.getSeconds();
  const left=900-(seconds%900);
  const mins=Math.floor(left/60);
  const secs=left%60;
  document.getElementById("countdown").textContent=
    String(mins).padStart(2,"0")+":"+String(secs).padStart(2,"0");
}

update();
setInterval(update,2000);
clock();
setInterval(clock,1000);
</script>
</body>
</html>`);
});

app.get("/api/markets", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json(market);
});

app.get("/api/health", (req, res) => {
  res.json({
    status: "online",
    assets: ASSETS,
    priceRefresh: "2 seconds",
    analysisRefresh: "15 seconds",
    paperMode: true,
    realTrading: false
  });
});

app.get("/api/paper", (req, res) => {
  res.json(paper);
});

app.post("/api/paper/reset", (req, res) => {
  paper = {
    enabled: true,
    balance: 1000,
    trades: [],
    wins: 0,
    losses: 0
  };
  res.json({ success: true, paper });
});

app.listen(PORT, () => {
  console.log("STRIKELINE online on port " + PORT);
});
