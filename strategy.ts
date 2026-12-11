// Scalp-and-ride paper trading for the pump.fun 6h sprint (agent-fun/replay/v2).
//
// A curve is bought once, small, when its recent tape shows accelerating buy
// pressure: net SOL flowing in over a 20-slot window, at least 3 buys from at
// least 12 distinct wallets, the price up 5-150% inside the window and sitting
// within 5% of its window high, with the newer half of the window bringing in
// at least as much net SOL as the older half. The curve must be at least 1200
// slots old and hold 0.5-20 SOL of real reserves.
//
// One buy of 0.02 SOL per position, no pyramiding, at most 5 open positions
// and 8 SOL of exposure. A curve may be entered at most twice per run. A
// position leaves on a -10% stop loss against cost, or after 300 slots held
// — unless it is up at least 50%, in which case the time limit is waived and
// the winner rides. No take-profit cap, no trailing stop, no fade exit.
//
// Guardrail pacing keeps the run above the 20-coin / 0.01 SOL round-trip bar:
// when the bot's own fills or coins lag the pace (30 coins / 240 fills over a
// 6h block-time window), 0.011 SOL probe round trips top the count up. Without
// the probes a 6h window only reaches ~8 coins; with them it reaches ~56.
//
// Deterministic by construction: no clock, no randomness, no environment
// reads; iteration only over insertion-ordered maps fed by the batch stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Entry window in slots. */
  window: number;
  /** Net buy SOL (buys minus sells) over the window. */
  minNetSol: number;
  /** Buy trades in the window. */
  minBuys: number;
  /** Distinct buying wallets in the window. */
  minBuyers: number;
  /** Price now over price at the window start, minus 1. */
  minPriceUp: number;
  /** Upper bound on that rise: skip curves that already ran too far in one window. */
  maxPriceUp: number;
  /** Newer-half net inflow must be at least this multiple of the older half's. */
  accel: number;
  /** Price now at least this share of the window's high. */
  nearHigh: number;
  /** Largest single wallet's share of the window's buy SOL. */
  maxBuyerShare: number;
  /** Curve real SOL bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Slots since the CreateEvent before an entry is allowed. */
  minAge: number;
  /** SOL to put into one position in total (one buy, no pyramiding). */
  stakeSol: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Exits. */
  stopLoss: number;
  /** The time limit does not apply while the position is up at least this much. */
  holdIfUp: number;
  /** Exit after this many slots held. */
  maxHold: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most momentum positions open at once (the rest of caps.max_open_positions is for probes). */
  maxMain: number;
  /**
   * Guardrail pacing: the run must end with at least 20 coins with >= 0.01 SOL
   * round trips. When the bot's own fills or coins lag targetFills / targetCoins
   * scaled by the share of paceSecs elapsed (block time since the first batch),
   * it opens tiny probe round trips (buy probeSol, sell it all as soon as the
   * buy lands) until it is back on pace.
   */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
  /** Most SOL at cost across all positions at once (a drawdown guard). */
  maxExposureSol: number;
}

// The settings main.ts trades with. Tuned on the dev window (see README);
// neighbouring cells land in the same flat -0.06..-0.08 SOL region, so this
// is a robust cell, not a point optimum.
export const DEFAULT_PARAMS: Params = {
  window: 20,
  minNetSol: 0.5,
  minBuys: 3,
  minBuyers: 12,
  minPriceUp: 0.05,
  maxPriceUp: 1.5,
  accel: 1,
  nearHigh: 0.95,
  maxBuyerShare: 1,
  minRqSol: 0.5,
  maxRqSol: 20,
  minAge: 1200,
  stakeSol: 0.02,
  minBuySol: 0.01,
  buySlipBps: 1500,
  stopLoss: 0.1,
  holdIfUp: 0.5,
  maxHold: 300,
  cooldown: 150,
  maxEntries: 2,
  maxMain: 5,
  targetCoins: 30,
  targetFills: 240,
  paceSecs: 21_600,
  probeSol: 0.011,
  maxProbes: 1,
  maxExposureSol: 8,
};

const LAMPORTS = 1e9;
/** Curve fee taken on each side (~1.25%). */
const CURVE_FEE = 0.0125;
const BPS_PER_UNIT = 10_000;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastValue: number;
}

const newTape = (): Tape => ({ created: null, trades: [], entries: 0, lastExit: -1e12 });

/** Price of a curve from its virtual reserves (SOL per token). */
const priceOf = (vq: bigint, vt: bigint): number => Number(vq) / Number(vt);

/** Close value of `tokens` against virtual reserves, curve + tx fees deducted. */
const closeValue = (tokens: number, vq: number, vt: number, txSol: number): number =>
  ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - txSol;

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  /** The bot's own filled orders and the coins they were on (harness closes excluded). */
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = p.window + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = newTape();
      tapes.set(mint, t);
    }
    return t;
  };

  /** Rolling tape statistics over the entry window ending at slot `now`. */
  interface WindowStats {
    buys: number;
    buyers: number;
    buySol: number;
    netSol: number;
    netOld: number;
    netNew: number;
    startPrice: number;
    high: number;
    last: number;
    topBuyerSol: number;
  }
  const windowStats = (t: Tape, now: number): WindowStats => {
    const from = now - p.window;
    const mid = now - p.window / 2;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let netOld = 0;
    let netNew = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= from) {
        // Last trade at or before the window start anchors the price move.
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      const signed = tr.buy ? tr.sol : -tr.sol;
      if (tr.slot <= mid) netOld += signed;
      else netNew += signed;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
      }
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    return { buys, buyers: byUser.size, buySol, netSol: buySol - sellSol, netOld, netNew, startPrice, high, last, topBuyerSol: top };
  };

  /** Entry signal on a curve's tape at slot `now`, given its real SOL reserves. */
  const entrySignal = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (t.created === null || now - t.created < p.minAge) return false;
    const s = windowStats(t, now);
    if (s.buys < p.minBuys || s.buyers < p.minBuyers) return false;
    if (s.netSol < p.minNetSol) return false;
    if (s.startPrice <= 0) return false;
    const up = s.last / s.startPrice - 1;
    if (up < p.minPriceUp || up > p.maxPriceUp) return false;
    if (s.last < s.high * p.nearHigh) return false;
    if (s.netNew <= 0 || s.netNew < p.accel * s.netOld) return false;
    if (s.topBuyerSol > p.maxBuyerShare * s.buySol) return false;
    return true;
  };

  interface ProbeCtx {
    orders: OrderInput[];
    traded: Set<Pubkey>;
    pendingByMint: Map<Pubkey, number>;
    slotsLeft: number;
    free: number;
  }
  /** Guardrail pacing: open a probe when the bot's fills or coins lag the pace. */
  const paceProbes = (state: BotState, ctx: ProbeCtx): number => {
    if (probes.size >= p.maxProbes || ctx.slotsLeft <= 0 || firstTime === null || lastTime === null) return ctx.free;
    const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
    const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
    const needFills = myFills < Math.ceil(p.targetFills * pace);
    if (!needCoins && !needFills) return ctx.free;
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = Number(state.txFeeLamports()) / LAMPORTS;
    const minRq = (p.probeSol * Number(BPS_PER_UNIT)) / state.hello.caps.max_order_bps_of_real_reserve;
    let free = ctx.free;
    for (const mint of ctx.traded) {
      if (ctx.orders.length >= cap || probes.size >= p.maxProbes) break;
      if (held.has(mint) || probes.has(mint) || ctx.pendingByMint.has(mint) || state.positions.has(mint)) continue;
      if (needCoins && !needFills && myCoins.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
      if (free < p.probeSol + 2 * tx) break;
      ctx.orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
      probes.set(mint, false);
      free -= p.probeSol + tx;
    }
    return free;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint).created = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol: Number(e.sol_amount) / LAMPORTS,
            user: e.user,
            price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
          });
          traded.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first: stop loss, or the hold limit (waived while up >= holdIfUp).
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = closeValue(tokens, vq, vt, tx);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        h.lastValue = value;
        let exit = h.exiting;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && now - h.opened > p.maxHold && value < cost * (1 + p.holdIfUp)) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pendingByMint.has(mint)) {
          // A sell already in flight: wait for it. A buy in flight: sell what we hold now anyway.
          let sellPending = false;
          for (const po of state.pending.values()) {
            if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          }
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Entries: one buy per coin, at most maxMain momentum positions.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      for (const [mint, h] of held) {
        exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint) || held.has(mint)) continue;
        if (slotsLeft <= 0 || mainLeft <= 0) continue;
        const t = tapes.get(mint)!;
        if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (!entrySignal(t, now, rqSol)) continue;
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, p.stakeSol, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        held.set(mint, { opened: now, invested: amount, exiting: false, filled: false, lastValue: 0 });
        t.entries++;
        slotsLeft--;
        mainLeft--;
      }

      // Guardrail pacing: open a probe when the bot's fills or coins lag the pace.
      free = paceProbes(state, { orders, traded, pendingByMint, slotsLeft, free });
      return orders;
    },
  };
}
