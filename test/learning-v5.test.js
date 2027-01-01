"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "strikeline-v5-test-"));
process.env.STRIKELINE_V5_LEARNING_FILE = path.join(dir, "learning.json");
const learner = require("../learning-v5");

test("records a unique signal and resolves it once", () => {
  const signal = { id: "signal-1", asset: "BTC", setup: "RIDE UP", direction: "BUY", score: 84, createdAt: 1000 };
  learner.recordSignal(signal);
  learner.recordSignal(signal);
  assert.equal(learner.getStats().total, 1);
  learner.resolveSignal("signal-1", "WIN", 1.25);
  learner.resolveSignal("signal-1", "LOSS", -1);
  const stats = learner.getStats();
  assert.equal(stats.resolved, 1);
  assert.equal(stats.groups[0].wins, 1);
  assert.equal(stats.groups[0].losses, 0);
  assert.equal(stats.groups[0].winRate, 100);
});

test("does not apply learning adjustment before minimum sample size", () => {
  assert.equal(learner.getAdjustment("ETH", "RIDE UP", "BUY"), 0);
});

test("persists resolved outcomes and reloads them", () => {
  const file = process.env.STRIKELINE_V5_LEARNING_FILE;
  const before = fs.readFileSync(file, "utf8");
  assert.match(before, /signal-1/);
  delete require.cache[require.resolve("../learning-v5")];
  const reloaded = require("../learning-v5");
  assert.equal(reloaded.getStats().resolved, 1);
  assert.equal(reloaded.getStats().groups[0].winRate, 100);
});

test("rejects invalid and duplicate outcome transitions", () => {
  learner.recordSignal({ id: "signal-2", asset: "SOL", setup: "FLIP UP", direction: "BUY", score: 90 });
  learner.resolveSignal("signal-2", "OPEN", 0);
  assert.equal(learner.getStats().open, 1);
  learner.resolveSignal("signal-2", "WIN", 1);
  learner.resolveSignal("signal-2", "LOSS", -1);
  const stats = learner.getStats();
  assert.equal(stats.open, 0);
  assert.equal(stats.resolved, 2);
  assert.equal(stats.groups.find(g => g.asset === "SOL").wins, 1);
  assert.equal(stats.groups.find(g => g.asset === "SOL").losses, 0);
});

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
