const crypto = require("crypto");

const PROD_BASE = "https://external-api.kalshi.com/trade-api/v2";
const DEMO_BASE = "https://external-api.demo.kalshi.co/trade-api/v2";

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
