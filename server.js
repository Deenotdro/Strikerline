
const express = require("express");
const app = express();

app.use(express.json());

const PORT = process.env.PORT || 10000;
const ASSETS = ["BTC", "ETH", "XRP"];

const paper = {
  enabled: false,
  balance: 1000,
  startingBalance: 1000,
  dailyStart: 1000,
  dailyLossLimit: 30,
  maxTrade: 25,
  trades: [],
  lastDay: new Date().toISOString().slice(0, 10)
};

function ema(values, period) {
  if (values.length < period) return null;
  const k = 2 / (period + 1);
  let result = values.slice(0, period).reduce((a,b)=>a+b,0)/period;
  for (let i=period;i<values.length;i++)
    result = values[i]*k + result*(1-k);
  return result;
}

function rsi(values, period=14) {
  if (values.length <= period) return null;
  let gains=0, losses=0;
  for(let i=values.length-period;i<values.length;i++){
    const d=values[i]-values[i-1];
    if(d>0) gains+=d; else losses-=d;
  }
  if(losses===0) return 100;
  return 100-(100/(1+gains/losses));
}

function analyze(candles) {
  const closes=candles.map(c=>c.close);
  const last=closes.at(-1);
  const fast=ema(closes,9);
  const slow=ema(closes,21);
  const oldFast=ema(closes.slice(0,-3),9);
  const oldSlow=ema(closes.slice(0,-3),21);
  const momentum=rsi(closes);
  const macd=(ema(closes,12)||last)-(ema(closes,26)||last);
  const oldMacd=(ema(closes.slice(0,-3),12)||last)-
                (ema(closes.slice(0,-3),26)||last);

  const trend=fast>slow?"UP":fast<slow?"DOWN":"FLAT";
  const macdDirection=macd>oldMacd?"RISING":"FALLING";
  const crossUp=oldFast<=oldSlow && fast>slow;
  const crossDown=oldFast>=oldSlow && fast<slow;
  const change=closes.length>4 ?
    ((last-closes.at(-5))/closes.at(-5))*100 : 0;

  let direction="WAIT";
  let setup="NO SETUP";
  let score=0;
  let reasons=[];

  if(trend==="UP" && macdDirection==="RISING" &&
     momentum!==null && momentum>52 && momentum<75){
    direction="BUY";
    setup="RIDE";
    score=65;
    reasons.push("Uptrend confirmed","Momentum rising");
  }

  if(trend==="DOWN" && macdDirection==="FALLING" &&
     momentum!==null && momentum<48 && momentum>25){
    direction="SELL";
    setup="RIDE";
    score=65;
    reasons.push("Downtrend confirmed","Momentum falling");
  }

  if(trend==="UP" && momentum!==null && momentum>70 &&
     macdDirection==="FALLING"){
    direction="SELL";
    setup="FLIP WATCH";
    score=55;
    reasons.push("Overbought momentum","Bullish momentum weakening");
  }

  if(trend==="DOWN" && momentum!==null && momentum<30 &&
     macdDirection==="RISING"){
    direction="BUY";
    setup="FLIP WATCH";
    score=55;
    reasons.push("Oversold momentum","Bearish momentum weakening");
  }

  if(crossUp){
    direction="BUY"; setup="FLIP CONFIRMATION";
    score=75; reasons.push("EMA bullish crossover");
  }

  if(crossDown){
    direction="SELL"; setup="FLIP CONFIRMATION";
    score=75; reasons.push("EMA bearish crossover");
  }

  if(momentum===null || fast===null || slow===null){
    direction="WAIT"; setup="INSUFFICIENT DATA"; score=0;
  }

  return {
    price:last, trend, direction, setup, score,
    rsi:momentum, ema9:fast, ema21:slow,
    macd, change, reasons,
    time:new Date().toISOString()
  };
}

async function getMarket(asset) {
  const product=asset+"-USD";
  const response=await fetch(
    `https://api.exchange.coinbase.com/products/${product}/candles?granularity=60`,
    {headers:{"User-Agent":"STRIKELINE/2.0"}}
  );
  if(!response.ok) throw new Error("Market data unavailable: "+asset);
  const raw=await response.json();

  const candles=raw.map(c=>({
    time:c[0], low:c[1], high:c[2],
    open:c[3], close:c[4], volume:c[5]
  })).sort((a,b)=>a.time-b.time);

  if(candles.length<30) throw new Error("Not enough candles: "+asset);

  return {asset,candles,analysis:analyze(candles)};
}

app.get("/api/markets", async (req,res)=>{
  try{
    const results=await Promise.all(
      ASSETS.map(async asset=>{
        try{return await getMarket(asset);}
        catch(e){return {asset,error:e.message};}
      })
    );
    res.json({updated:new Date().toISOString(),markets:results});
  }catch(e){
    res.status(500).json({error:e.message});
  }
});

app.get("/api/status",(req,res)=>{
  res.json({
    service:"STRIKELINE",
    status:"online",
    paperTrading:paper.enabled,
    balance:paper.balance,
    dailyLossLimit:paper.dailyLossLimit,
    maxTrade:paper.maxTrade,
    trades:paper.trades.slice(-30).reverse()
  });
});

app.post("/api/paper/toggle",(req,res)=>{
  paper.enabled=!!req.body.enabled;
  res.json({enabled:paper.enabled});
});

app.post("/api/paper/settings",(req,res)=>{
  const maxTrade=Number(req.body.maxTrade);
  const lossLimit=Number(req.body.dailyLossLimit);
  if(maxTrade>0 && maxTrade<=100) paper.maxTrade=maxTrade;
  if(lossLimit>0 && lossLimit<=500) paper.dailyLossLimit=lossLimit;
  res.json({maxTrade:paper.maxTrade,dailyLossLimit:paper.dailyLossLimit});
});

app.post("/api/paper/reset",(req,res)=>{
  paper.enabled=false;
  paper.balance=paper.startingBalance;
  paper.dailyStart=paper.startingBalance;
  paper.trades=[];
  res.json({reset:true,balance:paper.balance});
});

app.get("/",(req,res)=>res.send(`<!doctype html>
<html>
<head>
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>STRIKELINE V2</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:#080d15;color:#eaf1fa;font-family:Arial;padding:18px}
h1{letter-spacing:4px;color:#58a9ff;margin-bottom:4px}
small,.muted{color:#91a0b4}
.card{background:#141e2b;border:1px solid #2a3b50;border-radius:14px;padding:16px;margin:13px 0}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(145px,1fr));gap:10px}
.price{font-size:25px;font-weight:bold;margin:12px 0}
.signal{font-size:21px;font-weight:bold}
.green{color:#43dda1}.red{color:#ff6877}.yellow{color:#ffc65a}
button{border:0;border-radius:9px;padding:12px;background:#236dce;color:white;font-weight:bold;margin:5px 3px}
button.stop{background:#a62f40}
input{width:85px;padding:9px;background:#0b1420;color:white;border:1px solid #34475e;border-radius:7px}
table{width:100%;font-size:12px;border-collapse:collapse}
td,th{padding:8px;border-bottom:1px solid #29384b;text-align:left}
</style>
</head>
<body>
<h1>STRIKELINE</h1>
<div class="muted">MULTI-ASSET MARKET INTELLIGENCE · V2</div>

<div class="card">
<b id="connection" class="yellow">CONNECTING...</b>
<p class="muted">Last update: <span id="updated">--</span></p>
<p>15-minute window: <b id="clock">--:--</b></p>
</div>

<h2>MARKETS</h2>
<div class="grid" id="markets"></div>

<div class="card">
<h2>FLIP HUNTER + RIDE HUNTER</h2>
<div id="signals">Loading market analysis...</div>
<p class="muted">Scores are technical setup scores, not win probabilities.</p>
</div>

<div class="card">
<h2>PAPER TRADING</h2>
<p>Mode: <b id="paperMode" class="yellow">DISABLED</b></p>
<p>Simulated balance: <b id="balance">$1,000.00</b></p>
<p>Daily loss limit: $<span id="lossLimit">30</span></p>
<p>Maximum simulated trade: $<span id="maxTrade">25</span></p>
<button onclick="togglePaper(true)">START PAPER MODE</button>
<button class="stop" onclick="togglePaper(false)">STOP</button>
<p class="muted">Simulation only. No Kalshi orders are placed.</p>
</div>

<div class="card">
<h2>RISK SETTINGS</h2>
<p>Max simulated trade: <input id="maxInput" type="number" value="25"></p>
<p>Daily loss limit: <input id="lossInput" type="number" value="30"></p>
<button onclick="saveSettings()">SAVE LIMITS</button>
<button class="stop" onclick="resetPaper()">RESET PAPER ACCOUNT</button>
</div>

<div class="card">
<h2>SIGNAL HISTORY</h2>
<div id="history" class="muted">No signals recorded yet.</div>
</div>

<div class="card">
<h2>EXECUTION STATUS</h2>
<p>Market analysis: <span class="green">ACTIVE</span></p>
<p>Paper trading: <span class="yellow">OPTIONAL</span></p>
<p>Kalshi API: <span class="red">NOT CONNECTED</span></p>
<p>Real-money execution: <span class="red">DISABLED</span></p>
</div>

<script>
let lastSignals={};
let history=[];
let statusData={};

const money=n=>"$"+Number(n).toLocaleString("en-US",{maximumFractionDigits:2});
const cls=s=>s==="BUY"?"green":s==="SELL"?"red":"yellow";

async function load(){
 try{
  const [marketRes,statusRes]=await Promise.all([
   fetch("/api/markets",{cache:"no-store"}),
   fetch("/api/status",{cache:"no-store"})
  ]);
  if(!marketRes.ok||!statusRes.ok)throw Error("Server response error");
  const data=await marketRes.json();
  statusData=await statusRes.json();

  document.getElementById("connection").textContent="● MARKET DATA CONNECTED";
  document.getElementById("connection").className="green";
  document.getElementById("updated").textContent=new Date(data.updated).toLocaleTimeString();

  let cards="",signals="";
  for(const m of data.markets){
   if(m.error){
    cards+=\`<div class="card"><b>\${m.asset}</b><p class="red">DATA UNAVAILABLE</p></div>\`;
    continue;
   }
   const a=m.analysis;
   cards+=\`<div class="card">
   <b>\${m.asset}</b>
   <div class="price">\${money(a.price)}</div>
   <span class="\${a.change>=0?"green":"red"}">\${a.change.toFixed(3)}% recent move</span>
   <p class="muted">Trend: \${a.trend}</p>
   </div>\`;

   signals+=\`<div class="card">
   <b>\${m.asset}</b>
   <div class="signal \${cls(a.direction)}">\${a.direction} · \${a.setup}</div>
   <p>Setup score: <b>\${a.score}/100</b></p>
   <p>RSI: \${a.rsi===null?"--":a.rsi.toFixed(1)}</p>
   <p>EMA 9: \${a.ema9.toFixed(5)}<br>EMA 21: \${a.ema21.toFixed(5)}</p>
   <p>MACD: \${a.macd.toFixed(5)}</p>
   <p class="muted">\${a.reasons.join(" · ")||"No confirmed setup"}</p>
   </div>\`;

   const key=a.direction+"-"+a.setup;
   if(a.direction!=="WAIT" && lastSignals[m.asset]!==key){
    history.unshift({asset:m.asset,direction:a.direction,setup:a.setup,time:new Date().toLocaleTimeString()});
    history=history.slice(0,20);
   }
   lastSignals[m.asset]=key;
  }
  document.getElementById("markets").innerHTML=cards;
  document.getElementById("signals").innerHTML=signals;
  document.getElementById("history").innerHTML=history.length?
   history.map(x=>\`<p><b>\${x.asset}</b> · \${x.direction} · \${x.setup} · \${x.time}</p>\`).join(""):"No signals recorded yet.";

  document.getElementById("paperMode").textContent=statusData.paperTrading?"RUNNING":"DISABLED";
  document.getElementById("paperMode").className=statusData.paperTrading?"green":"yellow";
  document.getElementById("balance").textContent=money(statusData.balance);
  document.getElementById("lossLimit").textContent=statusData.dailyLossLimit;
  document.getElementById("maxTrade").textContent=statusData.maxTrade;
 }catch(e){
  document.getElementById("connection").textContent="● DATA CONNECTION ERROR";
  document.getElementById("connection").className="red";
 }
}

async function togglePaper(enabled){
 await fetch("/api/paper/toggle",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({enabled})});
 load();
}
async function saveSettings(){
 await fetch("/api/paper/settings",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({
 maxTrade:Number(document.getElementById("maxInput").value),
 dailyLossLimit:Number(document.getElementById("lossInput").value)
 })});
 load();
}
async function resetPaper(){
 if(!confirm("Reset simulated account?"))return;
 await fetch("/api/paper/reset",{method:"POST"});
 load();
}
function clock(){
 const now=new Date();
 const elapsed=(now.getMinutes()%15)*60+now.getSeconds();
 const left=900-elapsed;
 document.getElementById("clock").textContent=
  String(Math.floor(left/60)).padStart(2,"0")+":"+
  String(left%60).padStart(2,"0");
}
load();
clock();
setInterval(load,15000);
setInterval(clock,1000);
</script>
</body>
</html>`));

app.listen(PORT,"0.0.0.0",()=>{
  console.log("STRIKELINE V2 online on "+PORT);
});
