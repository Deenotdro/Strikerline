const crypto = require("crypto");

const PROD_TRADE_BASE = "https://external-api.kalshi.com/trade-api/v2";
const DEMO_TRADE_BASE = "https://external-api.demo.kalshi.co/trade-api/v2";
const PROD_READ_BASE = "https://external-api-read.kalshi.com/trade-api/v2";
const DEMO_READ_BASE = "https://external-api-read.demo.kalshi.co/trade-api/v2";

function getConfig() {
  const keyId = process.env.KALSHI_API_KEY_ID;
  const privateKeyPem = (process.env.KALSHI_PRIVATE_KEY || "").replace(/\\n/g, "\n").trim();
  const useDemo = String(process.env.KALSHI_ENV || "production").toLowerCase() === "demo";
  const legacyBase = process.env.KALSHI_BASE_URL;
  const tradeBase = process.env.KALSHI_TRADE_BASE_URL || legacyBase || (useDemo ? DEMO_TRADE_BASE : PROD_TRADE_BASE);
  const readBase = process.env.KALSHI_READ_BASE_URL || (legacyBase ? legacyBase : (useDemo ? DEMO_READ_BASE : PROD_READ_BASE));
  return {
    keyId,
    privateKeyPem,
    baseUrl: tradeBase.replace(/\/$/, ""),
    readBaseUrl: readBase.replace(/\/$/, ""),
    environment: useDemo ? "demo" : "production"
  };
}

function signedHeaders(method, path, keyId, privateKeyPem) {
  const timestamp = String(Date.now());
  // Kalshi signatures require the complete API path, including /trade-api/v2.
  const apiPath = path.startsWith("/trade-api/v2/") ? path : "/trade-api/v2" + path;
  const signingText = timestamp + method.toUpperCase() + apiPath.split("?")[0];
  const key = crypto.createPrivateKey(privateKeyPem);
  let signature;
  if (key.asymmetricKeyType === "ed25519") {
    signature = crypto.sign(null, Buffer.from(signingText, "utf8"), key);
  } else if (key.asymmetricKeyType === "rsa" || key.asymmetricKeyType === "rsa-pss") {
    signature = crypto.sign("sha256", Buffer.from(signingText, "utf8"), {
      key, padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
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

async function readResponse(response) {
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

// Authenticated GETs use the dedicated read host; writes remain unimplemented.
async function request(method, path) {
  const config = getConfig();
  if (!config.keyId || !config.privateKeyPem) {
    const error = new Error("Kalshi credentials are not configured");
    error.code = "KALSHI_NOT_CONFIGURED";
    throw error;
  }
  const headers = signedHeaders(method, path, config.keyId, config.privateKeyPem);
  const response = await fetch(config.readBaseUrl + path, {
    method, headers, signal: AbortSignal.timeout(10000)
  });
  return readResponse(response);
}

async function publicRequest(path) {
  const config = getConfig();
  const response = await fetch(config.readBaseUrl + path, {
    method: "GET",
    headers: { Accept: "application/json", "User-Agent": "STRIKELINE/3.0" },
    signal: AbortSignal.timeout(10000)
  });
  return readResponse(response);
}

const ASSET_TERMS = {
  BTC: /\b(bitcoin|btc)\b/i,
  ETH: /\b(ethereum|ether|eth)\b/i,
  XRP: /\b(xrp|ripple)\b/i
};
const FIFTEEN_MINUTE = /15\s*[- ]?min(?:ute)?s?\b|quarter[- ]hour|15m\b/i;

function marketText(m) {
  return [m.ticker, m.title, m.subtitle, m.yes_sub_title, m.no_sub_title,
    m.rules_primary, m.rules_secondary].filter(Boolean).join(" ");
}
function classifyAsset(m) {
  const text = marketText(m);
  for (const [asset, pattern] of Object.entries(ASSET_TERMS)) {
    if (pattern.test(text)) return asset;
  }
  return null;
}

async function discoverCryptoMarkets() {
  const all = [];
  let cursor = "";
  for (let page = 0; page < 5; page++) {
    const params = new URLSearchParams({ status: "open", limit: "1000" });
    if (cursor) params.set("cursor", cursor);
    const body = await publicRequest("/markets?" + params.toString());
    const pageMarkets = Array.isArray(body.markets) ? body.markets : [];
    all.push(...pageMarkets);
    cursor = body.cursor || "";
    if (!cursor || pageMarkets.length === 0) break;
  }

  const shaped = all.map(m => {
    const asset = classifyAsset(m);
    if (!asset) return null;
    const text = marketText(m);
    return {
      asset,
      ticker: m.ticker || null,
      eventTicker: m.event_ticker || null,
      seriesTicker: m.series_ticker || null,
      title: m.title || null,
      subtitle: m.subtitle || m.yes_sub_title || null,
      status: m.status || null,
      closeTime: m.close_time || m.close_ts || null,
      expirationTime: m.expiration_time || m.expiration_ts || null,
      is15MinuteMatch: FIFTEEN_MINUTE.test(text),
      rules: m.rules_primary || m.rules_secondary || null,
      yesBid: m.yes_bid_dollars ?? m.yes_bid ?? null,
      yesAsk: m.yes_ask_dollars ?? m.yes_ask ?? null,
      noBid: m.no_bid_dollars ?? m.no_bid ?? null,
      noAsk: m.no_ask_dollars ?? m.no_ask ?? null
    };
  }).filter(Boolean);

  const likely15m = shaped.filter(m => m.is15MinuteMatch);
  const targets = (likely15m.length ? likely15m : shaped).slice(0, 20);
  const books = await Promise.all(targets.map(async m => {
    try {
      const body = await publicRequest("/markets/" + encodeURIComponent(m.ticker) + "/orderbook?depth=5");
      return { ticker: m.ticker, orderbook: body.orderbook_fp || body.orderbook || null };
    } catch (error) {
      return { ticker: m.ticker, error: error.message };
    }
  }));
  const bookMap = new Map(books.map(b => [b.ticker, b]));
  return {
    environment: getConfig().environment,
    scannedOpenMarkets: all.length,
    cryptoMarketsFound: shaped.length,
    fifteenMinuteMatches: likely15m.length,
    orderbooksChecked: books.length,
    markets: shaped.map(m => ({
      ...m,
      orderbook: bookMap.get(m.ticker)?.orderbook || null,
      orderbookError: bookMap.get(m.ticker)?.error || null
    })),
    note: "Read-only discovery. No orders are created. Market title matches must be checked against full contract rules and settlement timing before any trade."
  };
}

function attachKalshiRoutes(app) {
  let cached = { checkedAt: 0, result: null };
  let inFlight = null;
  let discoveryCache = { checkedAt: 0, result: null };
  let discoveryInFlight = null;

  app.get("/api/kalshi/crypto-markets", async (req, res) => {
    res.set("Cache-Control", "no-store");
    if (discoveryCache.result && Date.now() - discoveryCache.checkedAt < 15000) {
      return res.json(discoveryCache.result);
    }
    if (!discoveryInFlight) {
      discoveryInFlight = discoverCryptoMarkets().then(result => {
        discoveryCache = { checkedAt: Date.now(), result };
        discoveryInFlight = null;
        return result;
      }).catch(error => {
        discoveryInFlight = null;
        throw error;
      });
    }
    try {
      return res.json(await discoveryInFlight);
    } catch (error) {
      return res.status(error.status || 502).json({
        error: "KALSHI_MARKET_DISCOVERY_FAILED",
        message: error.message,
        httpStatus: error.status || null
      });
    }
  });

  app.get("/api/kalshi/status", async (req, res) => {
    res.set("Cache-Control", "no-store");
    const config = getConfig();
    if (!config.keyId || !config.privateKeyPem) {
      return res.json({
        configured: false, authenticated: false,
        environment: config.environment, liveOrdersEnabled: false,
        message: "Add KALSHI_API_KEY_ID and KALSHI_PRIVATE_KEY in Render."
      });
    }
    if (cached.result && Date.now() - cached.checkedAt < 60000) {
      return res.json(cached.result);
    }
    if (!inFlight) {
      inFlight = request("GET", "/portfolio/balance")
        .then(() => ({
          configured: true, authenticated: true,
          environment: config.environment, liveOrdersEnabled: false,
          message: "Kalshi authentication passed. Order execution remains locked."
        }))
        .catch(error => ({
          configured: true, authenticated: false,
          environment: config.environment, liveOrdersEnabled: false,
          message: "Kalshi authentication failed. Check the key ID, private key, key permissions, and environment.",
          errorCode: error.code || "AUTH_FAILED", httpStatus: error.status || null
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
