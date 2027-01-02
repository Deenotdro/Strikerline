"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { takerFee, analyseAt, parseEntryQuote, fairValueAt, normalCdf, summarize, chronologicalSplit } = require("../scripts/backtest-v5");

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
    "1m": [{ time: 83940, open: 1e9, close: 1e9, high: 1e9 + 1, low: 1e9 - 1, volume: 1 }, ...make(60, 100, 84000), { time: 90000, open: 200, close: 201, high: 201.2, low: 199.8, volume: 1 }],
    "5m": make(300, 100, 60000),
    "15m": make(900, 100, 0)
  };
  const analysis = analyseAt(frames, 90000);
  assert.equal(analysis.lockCandidate, true);
  assert.equal(analysis.direction, "BUY");
});


test("uses the minute-three quote and does not select an earlier candle", () => {
  const market = { openTs: 1000 };
  const quote = parseEntryQuote([
    { end_period_ts: 1180, yes_ask: { open_dollars: "0.40" }, yes_bid: { open_dollars: "0.38" } },
    { end_period_ts: 1240, yes_ask: { open_dollars: "0.56" }, yes_bid: { open_dollars: "0.54" } }
  ], market);
  assert.equal(quote.yesAsk, 0.56);
  assert.equal(quote.yesBid, 0.54);
  const minute4 = parseEntryQuote([{ end_period_ts: 1300, yes_ask: { open_dollars: "0.61" }, yes_bid: { open_dollars: "0.59" } }], market, 240);
  assert.equal(minute4.yesAsk, 0.61);
  assert.ok(Math.abs(quote.spread - 0.02) < 1e-12);
  assert.equal(parseEntryQuote([], market), null);
});


test("splits historical trades chronologically into older training and newer validation samples", () => {
  const trades = Array.from({ length: 10 }, (_, i) => ({
    openedAt: new Date(1000 * (10 - i)).toISOString(),
    entry: 0.4, fee: 0.01, win: i % 2 === 0, net: i % 2 === 0 ? 0.59 : -0.41
  }));
  const split = chronologicalSplit(trades);
  assert.equal(split.older70.trades, 7);
  assert.equal(split.newer30.trades, 3);
});


test("normal CDF is centered and symmetric", () => {
  assert.ok(Math.abs(normalCdf(0) - 0.5) < 1e-7);
  assert.ok(Math.abs(normalCdf(-2) - 0.02275) < 0.00002);
  assert.ok(Math.abs(normalCdf(2) - 0.97725) < 0.00002);
});

test("strike-aware fair value uses only completed trailing candles", () => {
  const candles = Array.from({ length: 100 }, (_, i) => {
    const close = 100 + i * 0.1 + (i % 2 ? 0.03 : -0.03);
    return { time: i * 60, open: close - 0.01, high: close + 0.02, low: close - 0.02, close, volume: 1 };
  });
  candles.push({ time: 6000, open: 1e9, high: 1e9, low: 1e9, close: 1e9, volume: 1 });
  const current = candles[99].close;
  const fair = fairValueAt({ "1m": candles }, 6000, 180, current);
  assert.ok(fair);
  assert.ok(Math.abs(fair.probabilityYes - 0.5) < 1e-7);
  assert.equal(fair.remainingMinutes, 12);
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
