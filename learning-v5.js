const fs = require("fs");
const path = require("path");

// V5 learning is intentionally isolated from legacy V4 paper outcomes.
const FILE = process.env.STRIKELINE_V5_LEARNING_FILE ||
  path.join(process.cwd(), "strikeline-v5-learning.json");
const MIN_SAMPLES = 20;
const MAX_ADJUSTMENT = 5;
const VALID_OUTCOMES = new Set(["WIN", "LOSS", "FLAT"]);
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
    console.error("STRIKELINE V5 learning persistence warning:", error.message);
  }
}
load();

function recordSignal(signal) {
  if (!signal || !signal.id || state.outcomes.some(x => x.id === signal.id)) return;
  state.outcomes.push({
    id: signal.id, asset: signal.asset, setup: signal.setup,
    direction: signal.direction, score: Number(signal.score) || 0,
    createdAt: signal.createdAt || Date.now(), status: "OPEN", pnl: null
  });
  if (state.outcomes.length > 10000) state.outcomes = state.outcomes.slice(-10000);
  save();
}
function resolveSignal(id, status, pnl) {
  if (!VALID_OUTCOMES.has(status)) return;
  const item = state.outcomes.find(x => x.id === id);
  if (!item || item.status !== "OPEN") return;
  item.status = status;
  item.pnl = Number(pnl) || 0;
  item.resolvedAt = Date.now();
  save();
}
function getStats() {
  const resolved = state.outcomes.filter(x => VALID_OUTCOMES.has(x.status));
  const groups = {};
  for (const x of resolved) {
    const key = [x.asset, x.setup, x.direction].join("|");
    if (!groups[key]) groups[key] = { asset: x.asset, setup: x.setup, direction: x.direction, samples: 0, wins: 0, losses: 0, flats: 0 };
    groups[key].samples++;
    const counter = x.status === "WIN" ? "wins" : x.status === "LOSS" ? "losses" : "flats";
    groups[key][counter]++;
  }
  return {
    mode: "V5 ISOLATED PAPER-OUTCOME LEARNING",
    total: state.outcomes.length,
    resolved: resolved.length,
    open: state.outcomes.length - resolved.length,
    groups: Object.values(groups).map(g => ({ ...g, winRate: g.wins + g.losses ? Number((g.wins / (g.wins + g.losses) * 100).toFixed(1)) : null }))
  };
}
function getAdjustment(asset, setup, direction) {
  const group = getStats().groups.find(g => g.asset === asset && g.setup === setup && g.direction === direction);
  if (!group || group.wins + group.losses < MIN_SAMPLES) return 0;
  const decisive = group.wins + group.losses;
  const rate = group.wins / decisive;
  const reliability = Math.min(1, decisive / 100);
  const raw = (rate - 0.5) * 10 * reliability;
  return Math.max(-MAX_ADJUSTMENT, Math.min(MAX_ADJUSTMENT, raw));
}
module.exports = { recordSignal, resolveSignal, getStats, getAdjustment };
