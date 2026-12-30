const crypto = require('crypto');

const API_PREFIX = '/trade-api/v2';
function config() {
  const mode = String(process.env.KALSHI_ENV || 'demo').toLowerCase();
  const demo = mode !== 'production';
  return {
    mode: demo ? 'demo' : 'production',
    keyId: process.env.KALSHI_API_KEY_ID || '',
    privateKey: (process.env.KALSHI_PRIVATE_KEY || '').replace(/\\n/g, '\n'),
    readBase: demo
      ? 'https://external-api-read.demo.kalshi.co' + API_PREFIX
      : 'https://external-api-read.kalshi.com' + API_PREFIX
  };
}

function credentialsReady() {
  const c = config();
  return Boolean(c.keyId && c.privateKey);
}

function signedHeaders(method, path) {
  const c = config();
  if (!c.keyId || !c.privateKey) throw new Error('Kalshi API credentials are not configured');
  const timestamp = String(Date.now());
  const message = timestamp + method.toUpperCase() + path;
  const key = crypto.createPrivateKey(c.privateKey);
  let signature;
  if (key.asymmetricKeyType === 'ed25519') {
    signature = crypto.sign(null, Buffer.from(message), key);
  } else if (key.asymmetricKeyType === 'rsa' || key.asymmetricKeyType === 'rsa-pss') {
    signature = crypto.sign('sha256', Buffer.from(message), {
      key,
      padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
      saltLength: 32
    });
  } else {
    throw new Error('Unsupported Kalshi private key type');
  }
  return {
    'KALSHI-ACCESS-KEY': c.keyId,
    'KALSHI-ACCESS-TIMESTAMP': timestamp,
    'KALSHI-ACCESS-SIGNATURE': signature.toString('base64'),
    'Accept': 'application/json'
  };
}

async function request(path, options = {}) {
  const c = config();
  const method = String(options.method || 'GET').toUpperCase();
  if (method !== 'GET') throw new Error('Live write operations are disabled in this integration');
  const url = c.readBase + path;
  const headers = credentialsReady()
    ? signedHeaders(method, API_PREFIX + path.split('?')[0])
    : { Accept: 'application/json' };
  const response = await fetch(url, {
    method,
    headers,
    signal: AbortSignal.timeout(10000)
  });
  const text = await response.text();
  let data;
  try { data = text ? JSON.parse(text) : {}; } catch (_) { data = { message: 'Non-JSON response from Kalshi' }; }
  if (!response.ok) {
    const rawMessage = data.message || data.error;
    const message = typeof rawMessage === 'string'
      ? rawMessage
      : rawMessage && typeof rawMessage === 'object'
        ? (rawMessage.message || rawMessage.error || JSON.stringify(rawMessage))
        : ('Kalshi returned HTTP ' + response.status);
    const error = new Error(message);
    error.status = response.status;
    error.code = data.code || 'KALSHI_API_ERROR';
    throw error;
  }
  return data;
}

async function getAccountSnapshot() {
  if (!credentialsReady()) throw new Error('Add KALSHI_API_KEY_ID and KALSHI_PRIVATE_KEY in Render environment variables');
  const [balance, positions, orders] = await Promise.all([
    request('/portfolio/balance'),
    request('/portfolio/positions?count_filter=position&limit=100'),
    request('/portfolio/events/orders?limit=100')
  ]);
  return { balance, positions, orders };
}

module.exports = {
  config,
  credentialsReady,
  request,
  getAccountSnapshot
}
