const crypto = require("crypto");

const PROD_BASE = "https://external-api-read.kalshi.com/trade-api/v2";
const DEMO_BASE = "https://external-api-read.demo.kalshi.co/trade-api/v2";

function getConfig() {
  const keyId = process.env.KALSHI_API_KEY_ID;
  const privateKeyPem = (process.env.KALSHI_PRIVATE_KEY || "").replace(/\\n/g, "\n").trim();
  const useDemo = String(process.env.KALSHI_ENV || "production").toLowerCase() === "demo";
  return {
    keyId,
    privateKeyPem,
    baseUrl: (process.env.KALSHI_BASE_URL || (useDemo ? DEMO_BASE : PROD_BASE)).replace(/\/$/, "")
  };
}

function signedHeaders(method, path, keyId, privateKeyPem) {
  const timestamp = String(Date.now());
  const signingText = timestamp + method.toUpperCase() + path.split("?")[0];
  const key = crypto.createPrivateKey(privateKeyPem);
  let signature;

  if (key.asymmetricKeyType === "ed25519") {
    signature = crypto.sign(null, Buffer.from(signingText, "utf8"), key);
  } else if (key.asymmetricKeyType === "rsa" || key.asymmetricKeyType === "rsa-pss") {
    signature = crypto.sign("sha256", Buffer.from(signingText, "utf8"), {
      key,
      padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
      saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST
    });
  } else {
    throw new Error("Unsupported Kalshi private-key type");
  }

  return {
    "KALSHI-ACCESS-KEY": keyId,
    "KALSHI-ACCESS-TIMESTAMP": timestamp,
    "KALSHI-ACCESS-SIGNATURE": signature.toString("base64"),
    "Accept": "application/json"
  };
}

async function request(method, path) {
  const config = getConfig();
  if (!config.keyId || !config.privateKeyPem) {
    const error = new Error("Kalshi credentials are not configured");
    error.code = "KALSHI_NOT_CONFIGURED";
    throw error;
  }

  const headers = signedHeaders(method, path, config.keyId, config.privateKeyPem);
  const response = await fetch(config.baseUrl + path, {
    method,
    headers,
    signal: AbortSignal.timeout(10000)
  });

  const responseText = await response.text();
  let body;
  try { body = responseText ? JSON.parse(responseText) : {}; } catch { body = {}; }

  if (!response.ok) {
    const error = new Error(body.message || body.error || "Kalshi API request failed (" + response.status + ")");
    error.status = response.status;
    error.code = body.code || "KALSHI_API_ERROR";
    throw error;
  }
  return body;
}

function attachKalshiRoutes(app) {
  let cached = { checkedAt: 0, result: null };
  let inFlight = null;


  // Public Kalshi market data: this is separate from Coinbase spot pricing.
  let marketCache = { checkedAt: 0, markets: null };
  let marketFetch = null;

  async function loadKalshiCryptoMarkets() {
    if (marketCache.markets && Date.now() - marketCache.checkedAt < 1500) {
      return marketCache.markets;
    }
    if (!marketFetch) {
      marketFetch = (async () => {
        const all = [];
        let cursor = "";
        for (let page = 0; page < 3; page++) {
          const query = new URLSearchParams({ status: "open", limit: "1000" });
          if (cursor) query.set("cursor", cursor);
          const response = await fetch(PROD_BASE + "/markets?" + query.toString(), {
            headers: { Accept: "application/json", "User-Agent": "STRIKELINE/4.0" },
            signal: AbortSignal.timeout(10000)
          });
          if (!response.ok) throw new Error("Kalshi market feed returned HTTP " + response.status);
          const body = await response.json();
          all.push(...(body.markets || []));
          cursor = body.cursor || "";
          if (!cursor) break;
        }

        const assets = [
          { symbol: "BTC", names: ["bitcoin", "btc", "xbt"] },
          { symbol: "ETH", names: ["ethereum", "ether", "eth"] },
          { symbol: "XRP", names: ["xrp", "ripple"] },
          { symbol: "GOLD", names: ["gold", "gc"] },
          { symbol: "SILVER", names: ["silver", "si"] },
          { symbol: "WTI", names: ["wti", "crude oil", "cl"] },
          { symbol: "COPPER", names: ["copper", "hg"] }
        ];
        const candidates = all.map(m => {
          const text = [m.ticker, m.event_ticker, m.title, m.subtitle].filter(Boolean).join(" ").toLowerCase();
          const tickerText = [m.ticker, m.event_ticker].filter(Boolean).join(" ").toLowerCase();
          const asset = assets.find(a => a.names.some(n =>
            n.length <= 3 ? (tickerText.includes(n) || new RegExp("(^|[^a-z])" + n + "([^a-z]|$)", "i").test(text)) : text.includes(n)
          ));
          if (!asset) return null;
          const start = Date.parse(m.open_time || m.created_time || "");
          const end = Date.parse(m.close_time || "");
          const durationMinutes = Number.isFinite(start) && Number.isFinite(end) ? (end - start) / 60000 : null;
          const explicit15m = /15[-\s]*(m|min|minute)|15m/i.test(text);
          const is15m = explicit15m || (durationMinutes !== null && durationMinutes >= 12 && durationMinutes <= 18);
          if (!is15m || m.status !== "active") return null;

          const num = value => value === undefined || value === null || value === "" ? null : Number(value);
          const yesBid = num(m.yes_bid_dollars);
          const yesAsk = num(m.yes_ask_dollars);
          const noBid = num(m.no_bid_dollars);
          const noAsk = num(m.no_ask_dollars);
          return {
            asset: asset.symbol,
            ticker: m.ticker,
            eventTicker: m.event_ticker || null,
            title: m.title || m.subtitle || m.ticker,
            status: m.status,
            yesBid,
            yesAsk: yesAsk !== null ? yesAsk : (noBid !== null ? 1 - noBid : null),
            noBid,
            noAsk: noAsk !== null ? noAsk : (yesBid !== null ? 1 - yesBid : null),
            last: num(m.last_price_dollars),
            closeTime: m.close_time || null,
            updatedTime: m.updated_time || null,
            volume24h: num(m.volume_24h_fp),
            yesBidSize: num(m.yes_bid_size_fp),
            yesAskSize: num(m.yes_ask_size_fp),
            noBidSize: num(m.no_bid_size_fp),
            noAskSize: num(m.no_ask_size_fp),
            fetchedAt: Date.now()
          };
        }).filter(Boolean).sort((a, b) => {
          const aClose = Date.parse(a.closeTime || "") || Infinity;
          const bClose = Date.parse(b.closeTime || "") || Infinity;
          return aClose - bClose;
        }).slice(0, 100);

        marketCache = { checkedAt: Date.now(), markets: candidates };
        return candidates;
      })().finally(() => { marketFetch = null; });
    }
    return marketFetch;
  }

  app.get("/api/kalshi/markets", async (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      const markets = await loadKalshiCryptoMarkets();
      const asset = String(req.query.asset || "").toUpperCase();
      res.json({
        provider: "Kalshi",
        environment: "production",
        source: "Kalshi Trade API public market data",
        refreshedAt: new Date().toISOString(),
        count: asset ? markets.filter(m => m.asset === asset).length : markets.length,
        markets: asset ? markets.filter(m => m.asset === asset) : markets
      });
    } catch (error) {
      res.status(502).json({
        provider: "Kalshi",
        error: error.message || "Kalshi market data unavailable",
        markets: [],
        refreshedAt: new Date().toISOString()
      });
    }
  });

  app.get("/kalshi", (req, res) => {
    res.set("Cache-Control", "no-store");
    res.type("html").send(String.raw`<!doctype html>
<html lang="en"><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>STRIKELINE | Kalshi Prices</title>
<style>
*{box-sizing:border-box}body{margin:0;padding:20px;background:#101318;color:#edf0f4;font-family:Inter,Arial,sans-serif}
header{border-bottom:1px solid #29313b;padding:8px 0 18px;margin-bottom:20px}.brand{font-size:29px;font-weight:750;letter-spacing:3px;color:#f4f6f8}
.sub{font-size:10px;letter-spacing:1.5px;color:#9aa6b2;margin-top:7px}.status{font-size:11px;color:#b8c2cc;margin-top:14px}
h2{font-size:14px;font-weight:750;color:#d9e0e7;letter-spacing:1.5px;margin:24px 0 12px}
.filters{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:14px}button{background:#1a212a;border:1px solid #35414e;color:#d8e0e8;padding:10px 14px;border-radius:8px}button.active{background:#e5ebf0;color:#14191f;border-color:#e5ebf0}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:12px}.card{background:#191f27;border:1px solid #303a46;border-radius:12px;padding:15px;min-width:0}
.asset{font-size:10px;letter-spacing:1.5px;color:#aeb9c5}.title{font-size:14px;line-height:1.45;margin:10px 0;color:#f1f4f7}
.ticker{font-size:10px;color:#8f9ba7;overflow-wrap:anywhere}.prices{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:14px}
.quote{background:#11161c;border:1px solid #2b3540;padding:10px;border-radius:8px}.label{font-size:10px;color:#9eabb7}.value{font-size:20px;font-weight:700;margin-top:5px;color:#edf2f6}
.last{margin-top:12px;font-size:12px;color:#c2ccd5}.meta{font-size:10px;color:#8e9aa6;line-height:1.6;margin-top:8px}
.empty{padding:20px;border:1px solid #303a46;border-radius:10px;color:#c2ccd5;line-height:1.6;background:#191f27}.foot{font-size:10px;color:#8995a1;line-height:1.7;margin-top:22px}
</style></head><body>
<header><div class="brand">STRIKELINE</div><div class="sub">KALSHI CONTRACT TERMINAL · PRODUCTION MARKET DATA</div><div class="status" id="status">CONNECTING TO KALSHI…</div></header>
<h2>OPEN CRYPTO + COMMODITY CONTRACTS</h2>
<div class="filters" id="filters"></div><div id="markets" class="grid"><div class="empty">Loading current Kalshi contracts…</div></div>
<div class="foot">Quotes are Kalshi contract prices in dollars per contract. YES ask / NO ask are the approximate buy-side prices; verify the order ticket in Kalshi before submitting. Market-list data may lag by several seconds. STRIKELINE does not place orders.</div>
<script>
let selected="ALL", latest=[];
const assets=["ALL","BTC","ETH","XRP","GOLD","SILVER","WTI","COPPER"];
function fmt(v){return v===null||v===undefined||!Number.isFinite(Number(v))?"—":"$"+Number(v).toFixed(2)}
function renderFilters(){document.getElementById("filters").innerHTML=assets.map(a=>'<button class="'+(selected===a?'active':'')+'" data-a="'+a+'">'+a+'</button>').join("");document.querySelectorAll("[data-a]").forEach(b=>b.addEventListener("click",()=>{selected=b.dataset.a;renderFilters();render()}))}
function render(){
 const list=selected==="ALL"?latest:latest.filter(m=>m.asset===selected);
 const root=document.getElementById("markets");
 if(!list.length){root.innerHTML='<div class="empty">No matching open 15-minute crypto or commodity contracts were returned by Kalshi right now. This is not a spot-price fallback. Check again on the next refresh.</div>';return}
 root.innerHTML=list.map(m=>'<article class="card"><div class="asset">'+m.asset+' · KALSHI · OPEN</div><div class="title">'+esc(m.title)+'</div><div class="ticker">'+esc(m.ticker)+'</div><div class="prices"><div class="quote"><div class="label">YES BID</div><div class="value">'+fmt(m.yesBid)+'</div></div><div class="quote"><div class="label">YES ASK · BUY YES</div><div class="value">'+fmt(m.yesAsk)+'</div></div><div class="quote"><div class="label">NO BID</div><div class="value">'+fmt(m.noBid)+'</div></div><div class="quote"><div class="label">NO ASK · BUY NO</div><div class="value">'+fmt(m.noAsk)+'</div></div></div><div class="last">LAST TRADE: '+fmt(m.last)+'</div><div class="meta">Closes: '+(m.closeTime?new Date(m.closeTime).toLocaleString():'—')+'<br>Quote refresh: '+new Date(m.fetchedAt).toLocaleTimeString()+'</div></article>').join("");
}
function esc(s){return String(s||"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]))}
async function refresh(){
 try{
  const r=await fetch("/api/kalshi/markets",{cache:"no-store"});const d=await r.json();
  if(!r.ok)throw new Error(d.error||"Kalshi feed error");
  latest=d.markets||[];
  document.getElementById("status").textContent="KALSHI CONNECTED · "+latest.length+" MATCHING OPEN CONTRACTS · UPDATED "+new Date(d.refreshedAt).toLocaleTimeString();
  render();
 }catch(e){document.getElementById("status").textContent="KALSHI MARKET FEED ERROR · "+e.message}
}
renderFilters();refresh();setInterval(refresh,2000);
</script></body></html>`);
  });

  app.get("/api/kalshi/status", async (req, res) => {
    res.set("Cache-Control", "no-store");
    const config = getConfig();
    if (!config.keyId || !config.privateKeyPem) {
      return res.json({
        configured: false,
        authenticated: false,
        environment: config.baseUrl === DEMO_BASE ? "demo" : "production",
        liveOrdersEnabled: false,
        message: "Add KALSHI_API_KEY_ID and KALSHI_PRIVATE_KEY in Render."
      });
    }

    if (cached.result && Date.now() - cached.checkedAt < 60000) {
      return res.json(cached.result);
    }

    if (!inFlight) {
      inFlight = request("GET", "/portfolio/balance")
        .then(() => ({
          configured: true,
          authenticated: true,
          environment: config.baseUrl === DEMO_BASE ? "demo" : "production",
          liveOrdersEnabled: false,
          message: "Kalshi authentication passed. Order execution remains locked."
        }))
        .catch(error => ({
          configured: true,
          authenticated: false,
          environment: config.baseUrl === DEMO_BASE ? "demo" : "production",
          liveOrdersEnabled: false,
          message: error.code === "KALSHI_NOT_CONFIGURED" ? error.message :
            "Kalshi authentication failed. Check the key ID, private key, key permissions, and environment.",
          errorCode: error.code || "AUTH_FAILED",
          httpStatus: error.status || null
        }))
        .then(result => {
          cached = { checkedAt: Date.now(), result };
          inFlight = null;
          return result;
        });
    }

    return res.json(await inFlight);
  });
}

module.exports = { attachKalshiRoutes };
