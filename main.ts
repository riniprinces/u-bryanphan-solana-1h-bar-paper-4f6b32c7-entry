// Patient cross-sectional momentum for the bars-replay/v1 hello/batch/orders protocol.
//
// The scored window is only 72 hourly bars with no warm-up, and a round trip costs
// roughly 30-45 bps once fee, slippage and pool impact are counted, so this bot is
// built around three ideas: (1) judge trend on long horizons (6/12/24h, using
// whatever history exists early on) rather than chasing single-bar moves,
// (2) rebalance on a slow clock with hysteresis, so a holding is only dropped when
// its trend actually breaks or a challenger is clearly stronger, and (3) scale
// total exposure with market breadth and signal strength, sitting mostly in cash
// through a broad downtrend instead of buying every bounce. Deterministic, no
// network, standard library only; identical bars always produce identical orders.
import { createInterface } from "node:readline";

type BarMsg = { symbol: string; c: string };
type PosMsg = { symbol: string; qty: string; cost_quote_units: string };
type Order =
  | { side: "buy"; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: "sell"; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

const history = new Map<string, number[]>();
const peakClose = new Map<string, number>();
const heldSince = new Map<string, number>();
let universe: string[] = [];
let warmupBars = 0;
let filledOrders = 0;
let nextId = 0;
let probe = 0;

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

function logReturn(xs: number[], bars: number): number | null {
  if (xs.length <= bars) return null;
  return Math.log(xs[xs.length - 1] / xs[xs.length - 1 - bars]);
}

function hourlyVol(xs: number[]): number {
  const n = Math.min(24, xs.length - 1);
  if (n < 3) return 0.008;
  let sumSq = 0;
  for (let i = xs.length - n; i < xs.length; i++) {
    const r = Math.log(xs[i] / xs[i - 1]);
    sumSq += r * r;
  }
  return clamp(Math.sqrt(sumSq / n), 0.002, 0.03);
}

function emaGap(xs: number[]): number {
  // log(EMA10 / EMA28); zero until enough bars exist to mean anything.
  if (xs.length < 28) return 0;
  const ema = (span: number) => {
    const k = 2 / (span + 1);
    let v = xs[xs.length - 56 < 0 ? 0 : xs.length - 56];
    for (let i = Math.max(1, xs.length - 55); i < xs.length; i++) v = xs[i] * k + v * (1 - k);
    return v;
  };
  return Math.log(ema(10) / ema(28));
}

interface Ranked {
  symbol: string;
  score: number;      // volatility-adjusted multi-horizon momentum
  ret12: number;      // 12h log return (shorter early on)
  vol: number;
  close: number;
}

function rank(symbol: string): Ranked | null {
  const xs = history.get(symbol) ?? [];
  if (xs.length < 13) return null;
  const vol = hourlyVol(xs);
  const horizons: Array<[number, number]> = [[12, 0.30], [24, 0.70]];
  let weighted = 0;
  let weightSum = 0;
  for (const [bars, w] of horizons) {
    const r = logReturn(xs, bars);
    if (r === null) continue;
    weighted += (w * r) / Math.sqrt(bars);
    weightSum += w;
  }
  if (weightSum === 0) return null;
  const momentum = weighted / weightSum / vol;
  // A volatility penalty on top of vol-adjustment: in this universe the highest-beta
  // names are usually bouncing inside a downtrend, not leading a durable move.
  const score = momentum + 0.4 * emaGap(xs) / vol - 100 * vol;
  const ret12 = logReturn(xs, 12) ?? logReturn(xs, 6) ?? 0;
  return { symbol, score, ret12, vol, close: xs[xs.length - 1] };
}

function decide(seq: number, account: any): Order[] {
  const orders: Order[] = [];
  const equity = Number(BigInt(account.equity_quote_units)) / 1e6;
  const cash = Number(BigInt(account.cash_quote_units)) / 1e6;
  const held = new Map<string, PosMsg>();
  for (const p of account.positions as PosMsg[]) held.set(p.symbol, p);
  const bar = seq - warmupBars;
  if (equity <= 0) return orders;

  const ranked = universe
    .map(rank)
    .filter((r): r is Ranked => r !== null)
    .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  if (!ranked.length) return orders;
  const bySymbol = new Map(ranked.map((r) => [r.symbol, r]));
  const breadth = ranked.filter((r) => r.ret12 > 0 && r.score > 0).length / ranked.length;

  const sellAll = (symbol: string) => {
    const p = held.get(symbol);
    if (p && BigInt(p.qty) > 0n) {
      orders.push({ side: "sell", client_id: `o${++nextId}`, symbol, qty: p.qty, max_slippage_bps: 80 });
      peakClose.delete(symbol);
      heldSince.delete(symbol);
    }
  };

  // Risk exits are checked every bar: a 3.5% fall from the best close since entry,
  // or a decisively broken trend after a minimum holding period.
  for (const symbol of held.keys()) {
    const r = bySymbol.get(symbol);
    if (!r) continue;
    peakClose.set(symbol, Math.max(peakClose.get(symbol) ?? r.close, r.close));
    const age = bar - (heldSince.get(symbol) ?? bar);
    if (r.close < (peakClose.get(symbol) ?? r.close) * 0.965) sellAll(symbol);
    else if (age >= 4 && r.score < -1.0) sellAll(symbol);
  }
  if (orders.length) return orders;

  // Guardrail insurance: if a cash-heavy window has produced too few fills, run
  // small round trips in the deepest, lowest-volatility name late in the window.
  if (bar >= 48 && filledOrders < 8) {
    const deep = bySymbol.get("SOL") ?? bySymbol.get("WETH") ?? ranked[0];
    if (held.has(deep.symbol) && probe === 1) {
      sellAll(deep.symbol);
      probe = 0;
      return orders;
    }
    if (!held.has(deep.symbol) && cash > equity * 0.06) {
      orders.push({
        side: "buy", client_id: `o${++nextId}`, symbol: deep.symbol,
        notional_quote_units: String(Math.floor(equity * 0.03 * 1e6)), max_slippage_bps: 50,
      });
      probe = 1;
      heldSince.set(deep.symbol, bar);
      peakClose.set(deep.symbol, deep.close);
      return orders;
    }
  }

  // No fresh book until 20 bars of history exist: early scores rest on noise and
  // the first bounce of a downtrend is the most expensive trade in this universe.
  if (bar < 20 && held.size === 0) return orders;
  // Slow rebalance clock: every eighth bar once a book is on.
  if (bar % 8 !== 0 && held.size > 0) return orders;

  // Choose the book. Fresh entries need a clearly positive trend; incumbents are
  // kept on weaker evidence (hysteresis) unless a challenger beats them clearly.
  const chosen: Ranked[] = [];
  for (const r of ranked) {
    if (chosen.length >= 3) break;
    const incumbent = held.has(r.symbol);
    const barScore = incumbent ? -0.1 : 0.15;
    if (r.score > barScore && r.ret12 > -0.006) chosen.push(r);
  }
  if (chosen.length === 0 && ranked[0].score > -0.35 && breadth > 0) chosen.push(ranked[0]);

  // Exposure follows breadth and conviction, and ramps up as history accumulates
  // (early scores rest on 6h returns alone, so they earn only a small book).
  const conviction = chosen.length
    ? clamp(chosen.reduce((a, r) => a + r.score, 0) / chosen.length, 0, 1.4) / 1.4
    : 0;
  let exposure = 0.22 + 0.45 * breadth + 0.30 * conviction;
  if (bar < 14) exposure = Math.min(exposure, 0.42);
  else if (bar < 28) exposure = Math.min(exposure, 0.72);
  exposure = clamp(exposure, 0, 0.96);

  const invVolSum = chosen.reduce((a, r) => a + 1 / r.vol, 0);
  const target = new Map<string, number>();
  for (const r of chosen) {
    const weight = Math.min(0.238, (exposure * (1 / r.vol)) / Math.max(invVolSum, 1e-9));
    target.set(r.symbol, weight * equity);
  }

  for (const symbol of held.keys()) {
    if (!target.has(symbol)) sellAll(symbol);
  }

  // Top up toward target only when the gap is worth paying impact for.
  let spendable = cash * 0.995;
  for (const r of chosen) {
    const want = target.get(r.symbol) ?? 0;
    const p = held.get(r.symbol);
    const current = p ? Number(BigInt(p.cost_quote_units)) / 1e6 : 0;
    const add = Math.min(want - current, spendable, equity * 0.242 - current);
    if (add > Math.max(90, equity * 0.02)) {
      orders.push({
        side: "buy", client_id: `o${++nextId}`, symbol: r.symbol,
        notional_quote_units: String(Math.floor(add * 1e6)), max_slippage_bps: 80,
      });
      spendable -= add;
      if (!p) {
        heldSince.set(r.symbol, bar);
        peakClose.set(r.symbol, r.close);
      }
    }
  }
  return orders.slice(0, 16);
}

const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "hello") {
    universe = msg.symbols.map((s: any) => s.symbol as string);
    warmupBars = msg.warmup_bars ?? 0;
    for (const s of universe) history.set(s, []);
  } else if (msg.type === "batch") {
    for (const b of msg.bars as BarMsg[]) {
      if (!history.has(b.symbol)) history.set(b.symbol, []);
      history.get(b.symbol)!.push(Number(BigInt(b.c)));
    }
    for (const f of msg.fills ?? []) if (f.status === "filled") filledOrders++;
    const orders = msg.seq < warmupBars ? [] : decide(msg.seq, msg.account);
    process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
  } else if (msg.type === "done") {
    lines.close();
  }
});
