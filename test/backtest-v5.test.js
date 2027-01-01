"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { takerFee, analyseAt, summarize } = require("../scripts/backtest-v5");

test("uses standard one-contract taker fee with centicent rounding", () => {
  assert.equal(takerFee(0.5), 0.0175);
  assert.equal(takerFee(0.1), 0.0063);
  assert.equal(takerFee(0.9), 0.0063);
});

test("does not create a signal without sufficient native timeframe history", () => {
  const frames = { "1m": [], "5m": [], "15m": [] };
  assert.equal(analyseAt(frames, 100000).lockCandidate, false);
});

test("historical analysis excludes candles that had not closed at entry", () => {
  const make = (interval, count, start) => Array.from({ length: count }, (_, i) => {
    const close = 100 + i;
    return { time: start + i * interval, open: close - 0.5, close, high: close + 0.2, low: close - 0.7, volume: 1 };
  });
  const frames = {
    "1m": make(60, 100, 84000).concat([{ time: 90000, open: 200, close: 201, high: 201.2, low: 199.8, volume: 1 }]),
    "5m": make(300, 100, 60000),
    "15m": make(900, 100, 0)
  };
  const analysis = analyseAt(frames, 90000);
  assert.equal(analysis.lockCandidate, true);
  assert.equal(analysis.direction, "BUY");
});

test("summarizes contract P&L net of fees and reports break-even", () => {
  const stats = summarize([
    { entry: 0.4, fee: 0.0168, win: true, net: 0.5832 },
    { entry: 0.6, fee: 0.0168, win: false, net: -0.6168 }
  ]);
  assert.equal(stats.trades, 2);
  assert.equal(stats.wins, 1);
  assert.equal(stats.losses, 1);
  assert.equal(stats.netPnlPerOneContract, -0.0336);
  assert.equal(stats.breakEvenWinRatePct, 51.68);
});
