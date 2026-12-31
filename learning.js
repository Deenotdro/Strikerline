const fs = require("fs");
const path = require("path");

// Lightweight online learner. It learns from resolved paper outcomes only.
// It never changes BUY/SELL direction and never treats a small sample as proof.
const FILE = process.env.STRIKELINE_LEARNING_FILE ||
  path.join(process.cwd(), "strikeline-learning.json");
const MIN_SAMPLES = 20;
const MAX_ADJUSTMENT = 8;

let state = { version: 1, outcomes: [] };

function load() {
  try {
    const parsed = JSON.parse(fs.readFileSync(FILE, "utf8"));
    if (parsed && Array.isArray(parsed.outcomes)) state = parsed;
  } catch {}
}
function save() {
  try {
    const dir = path.dirname(FILE);
    fs.mkdirSync(dir, { recursive: true });
    const temp = FILE + ".tmp";
    fs.writeFileSync(temp, JSON.stringify(state), "utf8");
    fs.renameSync(temp, FILE);
  } catch (error) {
    console.error("STRIKELINE learning persistence warning:", error.message);
  }
}
load();

function keyOf(x) {
  return [x.asset, x.setup, x.direction].join("|");
}
function recordSignal(signal) {
  if (!signal || !signal.id || state.outcomes.some(x => x.id === signal.id)) return;
  state.outcomes.push({
    id: signal.id,
    asset: signal.asset,
    setup: signal.setup,
    direction: signal.direction,
    score: Number(signal.score) || 0,
    flipRisk: Number(signal.flipRisk) || 50,
    createdAt: signal.createdAt || Date.now(),
    status: "OPEN",
    pnl: null
  });
  if (state.outcomes.length > 10000) state.outcomes = state.outcomes.slice(-10000);
  save();
}
function resolveSignal(id, status, pnl) {
  const item = state.outcomes.find(x => x.id === id);
  if (!item || item.status !== "OPEN") return;
  item.status = status;
  item.pnl = Number(pnl) || 0;
  item.resolvedAt = Date.now();
  save();
}
function groupStats(asset, setup, direction) {
  const rows = state.outcomes.filter(x =>
    x.asset === asset && x.setup === setup && x.direction === direction &&
    ["WIN", "LOSS", "FLAT"].includes(x.status));
  const wins = rows.filter(x => x.status === "WIN").length;
  const losses = rows.filter(x => x.status === "LOSS").length;
  const decisive = wins + losses;
  return { samples: rows.length, wins, losses, flats: rows.length - decisive,
    winRate: decisive ? wins / decisive : null };
}
function getAdjustment(asset, setup, direction) {
  const s = groupStats(asset, setup, direction);
  if (s.samples < MIN_SAMPLES || s.winRate === null) return 0;
  // Shrink observed performance toward 50%; cap impact to avoid overfitting.
  const reliability = Math.min(1, s.samples / 100);
  const raw = (s.winRate - 0.5) * 20 * reliability;
  return Math.max(-MAX_ADJUSTMENT, Math.min(MAX_ADJUSTMENT, raw));
}
function getStats() {
  const resolved = state.outcomes.filter(x => ["WIN", "LOSS", "FLAT"].includes(x.status));
  const wins = resolved.filter(x => x.status === "WIN").length;
  const losses = resolved.filter(x => x.status === "LOSS").length;
  const groups = {};
  for (const x of resolved) {
    const k = keyOf(x);
    if (!groups[k]) groups[k] = { asset: x.asset, setup: x.setup, direction: x.direction, samples: 0, wins: 0, losses: 0, flats: 0 };
    groups[k].samples++;
    groups[k][x.status.toLowerCase()]++;
  }
  return {
    mode: "ONLINE PAPER-OUTCOME LEARNING",
    persistenceFile: path.basename(FILE),
    total: state.outcomes.length,
    resolved: resolved.length,
    open: state.outcomes.length - resolved.length,
    minimumSamplesPerGroup: MIN_SAMPLES,
    maxScoreAdjustment: MAX_ADJUSTMENT,
    groups: Object.values(groups).map(g => ({ ...g, winRate: g.wins + g.losses ? Number((g.wins / (g.wins + g.losses) * 100).toFixed(1)) : null }))
  };
}
module.exports = { recordSignal, resolveSignal, getAdjustment, getStats };
