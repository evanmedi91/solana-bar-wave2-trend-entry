// Wave Two Trend Rider — Solana 1h paper-trading bot (plain JS, no deps).
// Reads one JSON object from stdin, writes {"orders":[...]} to stdout.
// Tolerant input: candles | bars | prices (objects, arrays, or numbers),
// position (number, object, or array), cash (number or nested fields),
// plus optional cooldown state (see inCooldown below).
// Strategy ("wave"): ride the second wave of a trend — enter only on a
// Donchian-20 breakout confirmed by an EMA uptrend and rising volume,
// size at 15% of cash, then exit on EMA cross-down, -5% stop, +12% take
// profit, or a 6% trailing stop from the peak. After an exit, a 3-bar
// cooldown blocks re-entry so the bot does not chase its own tail in chop.
// Empty orders when the data is insufficient or no setup is present.
// Paper trading only.
"use strict";

const SYMBOL = "SOL/USDC";
const DONCHIAN = 20;        // breakout lookback (1h bars)
const EMA_FAST = 9;
const EMA_SLOW = 21;
const RISK_FRACTION = 0.15; // risk 15% of cash per entry
const STOP_LOSS = -0.05;    // exit at -5% from entry
const TAKE_PROFIT = 0.12;   // exit at +12% from entry
const TRAILING_STOP = 0.06; // exit 6% below the peak once in profit
const COOLDOWN_BARS = 3;    // no re-entry for 3 bars (3h) after an exit
const MIN_BARS = DONCHIAN + 1;

function num(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function pick(obj, keys) {
  if (!obj || typeof obj !== "object") return null;
  for (const k of keys) {
    if (obj[k] !== undefined && obj[k] !== null) return obj[k];
  }
  return null;
}

function containersOf(input) {
  const out = [];
  const seen = new Set();
  const queue = [input];
  while (queue.length) {
    const cur = queue.shift();
    if (!cur || typeof cur !== "object" || Array.isArray(cur) || seen.has(cur)) continue;
    seen.add(cur);
    out.push(cur);
    for (const k of ["data", "input", "market", "state", "portfolio", "account", "context"]) {
      if (cur[k] && typeof cur[k] === "object" && !Array.isArray(cur[k])) queue.push(cur[k]);
    }
  }
  return out;
}

function findField(containers, keys) {
  for (const c of containers) {
    const v = pick(c, keys);
    if (v !== null) return v;
  }
  return null;
}

function normalizeCandle(raw) {
  if (typeof raw === "number" || typeof raw === "string") {
    const close = num(raw);
    return close > 0 ? { open: close, high: close, low: close, close, volume: null, time: null } : null;
  }
  if (Array.isArray(raw)) {
    // [ts, open, high, low, close, volume?] or [open, high, low, close, volume?]
    let a = raw.slice();
    let time = null;
    if (a.length >= 5 && num(a[0]) > 1e9) { time = num(a[0]); a = a.slice(1); }
    const open = num(a[0]), high = num(a[1]), low = num(a[2]), close = num(a[3]);
    const volume = a.length > 4 ? num(a[4]) : null;
    if (!(close > 0)) return null;
    return {
      open: open > 0 ? open : close,
      high: high > 0 ? high : close,
      low: low > 0 ? low : close,
      close, volume, time,
    };
  }
  if (raw && typeof raw === "object") {
    const close = num(pick(raw, ["close", "c", "price", "last", "closePrice"]));
    if (!(close > 0)) return null;
    const open = num(pick(raw, ["open", "o", "openPrice"]));
    const high = num(pick(raw, ["high", "h", "highPrice"]));
    const low = num(pick(raw, ["low", "l", "lowPrice"]));
    const volume = num(pick(raw, ["volume", "v", "vol", "baseVolume", "quoteVolume"]));
    let time = num(pick(raw, ["timestamp", "time", "ts", "openTime", "date"]));
    if (time === null && typeof raw.date === "string") {
      const parsed = Date.parse(raw.date);
      time = Number.isFinite(parsed) ? parsed : null;
    }
    return {
      open: open > 0 ? open : close,
      high: high > 0 ? high : close,
      low: low > 0 ? low : close,
      close, volume, time,
    };
  }
  return null;
}

function getCandles(containers, input) {
  let raw = null;
  if (Array.isArray(input)) raw = input;
  if (!raw) {
    for (const c of containers) {
      const v = pick(c, ["candles", "bars", "prices", "ohlcv", "klines", "history", "data"]);
      if (Array.isArray(v) && v.length) { raw = v; break; }
    }
  }
  if (!Array.isArray(raw)) return [];
  const candles = raw.map(normalizeCandle).filter(Boolean);
  // Tolerate newest-first feeds: reverse when timestamps run backwards.
  const times = candles.map((c) => c.time).filter((t) => t !== null);
  if (times.length >= 2 && times[0] > times[times.length - 1]) candles.reverse();
  return candles;
}

function getCash(containers) {
  let cash = findField(containers, [
    "cash", "availableCash", "available", "buyingPower", "usdc",
    "quoteBalance", "balance", "funds", "freeCash",
  ]);
  if (cash && typeof cash === "object") {
    cash = pick(cash, ["amount", "available", "free", "value", "balance"]);
  }
  const n = num(cash);
  return n !== null && n > 0 ? n : 0;
}

function getPosition(containers) {
  let pos = findField(containers, ["position", "openPosition", "holding", "holdings", "positions"]);
  if (Array.isArray(pos)) {
    pos = pos.find((p) => p && typeof p === "object" &&
      String(p.symbol || p.pair || p.asset || "").toUpperCase().includes("SOL")) || pos[0] || null;
  }
  if (pos && typeof pos === "object" && !pick(pos, ["amount", "quantity", "qty", "size", "units"])) {
    // e.g. position: { "SOL/USDC": { amount: ... } } or { SOL: 1.5 }
    const inner = pick(pos, [SYMBOL, "SOL", "sol"]);
    if (inner !== null) pos = inner;
  }
  if (typeof pos === "number" || typeof pos === "string") {
    const amount = num(pos);
    return amount > 0 ? { amount, entryPrice: null, peakPrice: null, entryIndex: null } : null;
  }
  if (!pos || typeof pos !== "object") return null;
  const amount = num(pick(pos, ["amount", "quantity", "qty", "size", "units", "baseAmount", "sol", "holding"]));
  if (!(amount > 0)) return null;
  return {
    amount,
    entryPrice: num(pick(pos, ["entryPrice", "avgPrice", "averagePrice", "averageEntryPrice", "openPrice", "costPrice", "entry", "avgCost"])),
    peakPrice: num(pick(pos, ["highestPrice", "peakPrice", "highWaterMark", "trailingPeak", "maxPrice", "highest"])),
    entryIndex: num(pick(pos, ["entryIndex", "entryBarIndex", "openedAtIndex"])),
  };
}

// Cooldown: after an exit, wait COOLDOWN_BARS bars before re-entering.
// The harness may report this as bars remaining, bars since the exit, the
// exit bar index, or the exit time (1h bars, so 3 bars = 3 hours).
// Absent state means no cooldown — a fresh start may trade immediately.
// Exits are never blocked by the cooldown, only new entries.
function inCooldown(containers, candles) {
  const remaining = num(findField(containers, [
    "cooldownBarsRemaining", "cooldownRemaining", "cooldownBars", "cooldown",
  ]));
  if (remaining !== null && remaining > 0) return true;

  const barsSinceExit = num(findField(containers, [
    "barsSinceExit", "barsSinceLastExit", "barsSinceSell", "barsSinceLastSell",
  ]));
  if (barsSinceExit !== null && barsSinceExit >= 0 && barsSinceExit < COOLDOWN_BARS) return true;

  const lastExitIndex = num(findField(containers, [
    "lastExitIndex", "lastExitBarIndex", "lastSellIndex", "lastSellBarIndex",
  ]));
  if (lastExitIndex !== null) {
    const diff = candles.length - 1 - lastExitIndex;
    if (diff >= 0 && diff < COOLDOWN_BARS) return true;
  }

  const lastExitTime = num(findField(containers, [
    "lastExitTime", "lastExitTimestamp", "lastSellTime", "lastSellTimestamp",
  ]));
  const lastTime = candles.length ? candles[candles.length - 1].time : null;
  if (lastExitTime !== null && lastTime !== null) {
    const toMs = (t) => (t < 1e12 ? t * 1000 : t);
    const diffMs = toMs(lastTime) - toMs(lastExitTime);
    if (diffMs >= 0 && diffMs < COOLDOWN_BARS * 3600 * 1000) return true;
  }
  return false;
}

function emaSeries(values, period) {
  const out = new Array(values.length).fill(null);
  if (values.length < period) return out;
  const k = 2 / (period + 1);
  let ema = values.slice(0, period).reduce((s, v) => s + v, 0) / period;
  out[period - 1] = ema;
  for (let i = period; i < values.length; i++) {
    ema = values[i] * k + ema * (1 - k);
    out[i] = ema;
  }
  return out;
}

function round6(x) {
  return Math.round(x * 1e6) / 1e6;
}

function decide(input) {
  const containers = containersOf(input);
  const candles = getCandles(containers, input);
  if (candles.length < MIN_BARS) return { orders: [] }; // not enough data

  const n = candles.length;
  const last = candles[n - 1];
  const close = last.close;
  const closes = candles.map((c) => c.close);
  const fast = emaSeries(closes, EMA_FAST);
  const slow = emaSeries(closes, EMA_SLOW);
  const emaFast = fast[n - 1], emaSlow = slow[n - 1];
  const prevFast = fast[n - 2], prevSlow = slow[n - 2];
  if (emaFast === null || emaSlow === null) return { orders: [] };

  const position = getPosition(containers);
  const cash = getCash(containers);

  // ---- Exits first: protect an open position before considering entry.
  if (position) {
    const entry = position.entryPrice;
    const pnl = entry > 0 ? close / entry - 1 : null;
    let reason = null;
    if (pnl !== null && pnl <= STOP_LOSS) {
      reason = "Stop loss: close is -5% or more below entry";
    } else if (pnl !== null && pnl >= TAKE_PROFIT) {
      reason = "Take profit: close is +12% or more above entry";
    } else {
      // Trailing stop: peak from the position record, or the highest high
      // since entry (all supplied bars when the entry bar is unknown).
      let peak = Math.max(position.peakPrice || 0, entry || 0);
      const from = position.entryIndex !== null && position.entryIndex >= 0 && position.entryIndex < n
        ? Math.floor(position.entryIndex) : 0;
      for (let i = from; i < n; i++) peak = Math.max(peak, candles[i].high);
      const trailingArmed = entry > 0 ? peak >= entry * 1.03 : peak > close;
      if (trailingArmed && peak > 0 && close <= peak * (1 - TRAILING_STOP)) {
        reason = "Trailing stop: close fell 6% below the peak";
      } else if (prevFast !== null && prevSlow !== null && prevFast >= prevSlow && emaFast < emaSlow) {
        reason = "EMA cross down: EMA9 crossed below EMA21";
      }
    }
    if (reason) {
      return { orders: [{ side: "sell", symbol: SYMBOL, amount: round6(position.amount), reason }] };
    }
    return { orders: [] }; // holding, no exit trigger, never pyramid
  }

  // ---- Cooldown: no re-entry for 3 bars after an exit.
  if (inCooldown(containers, candles)) return { orders: [] };

  // ---- Entry: wave-two breakout with trend + volume confirmation.
  const prior = candles.slice(n - 1 - DONCHIAN, n - 1);
  const donchianHigh = Math.max.apply(null, prior.map((c) => c.high));
  const breakout = close > donchianHigh;
  const trendUp = emaFast > emaSlow && close > emaSlow &&
    (prevSlow === null || emaSlow >= prevSlow);

  // Volume must be rising when volume data exists; prices-only feeds pass.
  let volumeRising = true;
  if (last.volume !== null && candles[n - 2].volume !== null) {
    const priorVols = prior.map((c) => c.volume).filter((v) => v !== null);
    const avgVol = priorVols.length
      ? priorVols.reduce((s, v) => s + v, 0) / priorVols.length : 0;
    volumeRising = last.volume > candles[n - 2].volume && last.volume > avgVol;
  }

  if (breakout && trendUp && volumeRising && cash > 0) {
    const amount = round6((cash * RISK_FRACTION) / close);
    if (amount > 0) {
      return {
        orders: [{
          side: "buy",
          symbol: SYMBOL,
          amount,
          reason: "Wave Two breakout: Donchian-20 high broken, EMA9>EMA21 uptrend, volume rising; risk 15% of cash",
        }],
      };
    }
  }
  return { orders: [] };
}

let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { raw += chunk; });
process.stdin.on("end", () => {
  let input = null;
  try { input = raw.trim() ? JSON.parse(raw) : null; } catch (e) { input = null; }
  let result;
  try { result = input ? decide(input) : { orders: [] }; }
  catch (e) { result = { orders: [] }; }
  process.stdout.write(JSON.stringify(result) + "\n");
});
