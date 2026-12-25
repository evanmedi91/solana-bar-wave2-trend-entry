// Wave Two Trend Rider — hourly bars paper bot, agent-fun/bars-replay/v1.
// Self-contained: node:readline only, deterministic, bounded work per bar
// (a fixed 16-slot ring of highs, so O(1)). Entry: close breaks the prior
// 16-bar Donchian high while EMA(8) > EMA(20) and close > EMA(20).
// Exit: EMA cross down, -5% stop, +12% take-profit, or 6% trailing stop
// from the peak close since entry; then a 3-bar cooldown before re-entry.
// At most 3 positions, 4 orders per bar, buys at most 15% of equity and
// 2% of the shallowest pool depth, slippage capped at 100 bps.
import { createInterface } from 'node:readline';

const FAST = 8, SLOW = 20, DON = 16, MAX_POS = 3, MAX_ORDERS = 4;
const WEIGHT = 0.15, SLIP = 100, COOLDOWN = 3; // 15% equity, 1% slippage cap
const kf = 2 / (FAST + 1), ks = 2 / (SLOW + 1);

let hello = null, seq = -1, counter = 0;
const sym = new Map();
const scale = new Map();

function stateOf(s) {
  let st = sym.get(s);
  if (!st) {
    st = { n: 0, ef: 0, es: 0, close: 0, depth: 0, highs: new Array(DON).fill(0), hi: 0, peak: 0, coolUntil: -1, wasHeld: false };
    sym.set(s, st);
  }
  return st;
}

function onBar(bar) {
  const sc = scale.get(bar.symbol);
  if (!sc) return;
  const close = Number(bar.c) / 10 ** sc.price;
  const high = Number(bar.h) / 10 ** sc.price;
  if (!(close > 0)) return;
  const st = stateOf(bar.symbol);
  if (st.n === 0) { st.ef = close; st.es = close; }
  else { st.ef += kf * (close - st.ef); st.es += ks * (close - st.es); }
  st.donHigh = st.n >= DON ? Math.max(...st.highs) : Infinity;
  st.highs[st.hi] = high > 0 ? high : close;
  st.hi = (st.hi + 1) % DON;
  st.n += 1; st.close = close;
  st.depth = Math.min(...bar.c_depth.map((x) => Number(x)));
}

function valueUnits(symbol, qtyRaw) {
  const sc = scale.get(symbol), st = sym.get(symbol);
  if (!sc || !st) return 0;
  return Number(BigInt(qtyRaw)) / 10 ** sc.qty * st.close * 10 ** hello.capital.quote_scale;
}

function decide(batch) {
  const orders = [];
  const cash = Number(batch.account.cash_quote_units);
  const equity = Number(batch.account.equity_quote_units);
  const held = new Map(batch.account.positions.map((p) => [p.symbol, p]));
  if ((hello.warmup_bars && seq < hello.warmup_bars) || !(equity > 0)) return orders;
  const minNotional = Number(hello.fees.min_notional_quote_units);
  const depthUnit = 10 ** (hello.capital.quote_scale - 6);

  for (const [symbol, st] of sym) {
    if (held.has(symbol)) { st.wasHeld = true; st.peak = Math.max(st.peak, st.close); }
    else if (st.wasHeld) { st.wasHeld = false; st.peak = 0; st.coolUntil = seq + COOLDOWN; }
  }
  for (const [symbol, pos] of held) {
    if (orders.length >= MAX_ORDERS) break;
    const st = sym.get(symbol);
    if (!st || st.n < 2) continue;
    const cost = Number(pos.cost_quote_units);
    const pnl = cost > 0 ? valueUnits(symbol, pos.qty) / cost - 1 : 0;
    const trail = st.peak > 0 && pnl > 0.03 && st.close <= st.peak * 0.94;
    if (st.ef < st.es || pnl <= -0.05 || pnl >= 0.12 || trail) {
      orders.push({ side: 'sell', client_id: 'o' + (++counter), symbol, qty: String(pos.qty), max_slippage_bps: SLIP });
    }
  }
  let open = held.size;
  for (const bar of batch.bars) {
    if (orders.length >= MAX_ORDERS || open >= MAX_POS) break;
    if (held.has(bar.symbol)) continue;
    const st = sym.get(bar.symbol);
    if (!st || st.n < SLOW || seq < st.coolUntil) continue;
    if (!(st.close > st.donHigh && st.ef > st.es && st.close > st.es)) continue;
    let spend = Math.floor(Math.min(cash * 0.3, equity * WEIGHT, st.depth * depthUnit * 0.02));
    if (spend < minNotional) continue;
    orders.push({ side: 'buy', client_id: 'o' + (++counter), symbol: bar.symbol, notional_quote_units: String(spend), max_slippage_bps: SLIP });
    open += 1;
  }
  return orders;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    hello = msg;
    for (const s of msg.symbols) scale.set(s.symbol, { price: s.price_scale, qty: s.qty_scale });
  } else if (msg.type === 'batch') {
    seq = msg.seq;
    for (const bar of msg.bars) onBar(bar);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders: decide(msg) }) + '\n');
  } else if (msg.type === 'done') {
    rl.close();
  }
});
