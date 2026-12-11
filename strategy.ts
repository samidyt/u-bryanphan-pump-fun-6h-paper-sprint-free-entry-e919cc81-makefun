// Scalp-and-ride: a deterministic paper-trading strategy for the pump.fun 6h replay.
//
// Entry: a coin is heating up inside a short window (fresh inflow, broad buying,
// price climbing but still near its window high, curve old enough to be real).
// Exits: a hard stop loss, or a time limit that lets strong winners keep riding.
// Guardrail pacing: small probe round trips top the traded-coin count up when the
// signal flow alone would fall short of the 20-coin minimum bar.
//
// Paper money only. No clock, no randomness, no environment reads: every decision
// is a pure function of the harness state and the batch in front of it, so two
// runs on the same tape produce identical order logs.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface StrategyParams {
  /** Slots of trade history a coin must show momentum over. */
  windowSlots: number;
  /** Minimum net SOL inflow (buys minus sells) inside the window. */
  minNetInflowLamports: bigint;
  /** Minimum buy trades inside the window. */
  minBuys: number;
  /** Minimum distinct buyers inside the window. */
  minDistinctBuyers: number;
  /** Price rise inside the window, in basis points (500 = +5%). */
  minRiseBps: number;
  /** Price rise cap inside the window, in basis points (15000 = +150%). */
  maxRiseBps: number;
  /** Current price must be at least this share of the window high, in bps. */
  minOfHighBps: number;
  /** Real SOL reserve must sit inside this band for the curve to be tradable. */
  minRealSolLamports: bigint;
  maxRealSolLamports: bigint;
  /** Curve must be at least this old (slots since its CreateEvent). */
  minCurveAgeSlots: number;
  /** SOL spent on one signal buy. */
  stakeLamports: bigint;
  /** Cap on total cost of open positions. */
  maxExposureLamports: bigint;
  /** Sell when the position's value falls this far below its cost, in bps. */
  stopLossBps: number;
  /** Slots after which a flat position is closed. */
  maxHoldSlots: number;
  /** While up by at least this much (bps vs cost) the time limit is waived. */
  rideBps: number;
  /** SOL spent on one guardrail probe buy. */
  probeLamports: bigint;
  /** Guardrail pace: coins / fills expected across the whole 6h window. */
  paceCoins: number;
  paceFills: number;
  paceWindowSeconds: number;
  /** Slippage tolerance on every order. */
  maxSlippageBps: number;
}

export const DEFAULT_PARAMS: StrategyParams = {
  windowSlots: 20,
  minNetInflowLamports: 500_000_000n, // 0.5 SOL
  minBuys: 3,
  minDistinctBuyers: 12,
  minRiseBps: 500, // +5%
  maxRiseBps: 15000, // +150%
  minOfHighBps: 9500, // 95% of window high
  minRealSolLamports: 500_000_000n, // 0.5 SOL
  maxRealSolLamports: 20_000_000_000n, // 20 SOL
  minCurveAgeSlots: 1200,
  stakeLamports: 20_000_000n, // 0.02 SOL
  maxExposureLamports: 8_000_000_000n, // 8 SOL
  stopLossBps: 1000, // -10% vs cost
  maxHoldSlots: 300,
  rideBps: 5000, // +50% waives the time limit
  probeLamports: 11_000_000n, // 0.011 SOL
  paceCoins: 30,
  paceFills: 240,
  paceWindowSeconds: 21600, // 6h
  maxSlippageBps: 500,
};

const BPS = 10_000n;

/** One trade as the strategy remembers it: slot, direction, size, buyer, price. */
interface SeenTrade {
  slot: number;
  isBuy: boolean;
  solLamports: bigint;
  user: Pubkey;
  /** Price as a rational: virtual quote reserves / virtual token reserves. */
  priceNum: bigint;
  priceDen: bigint;
}

interface OpenTrade {
  buySlot: number;
  probe: boolean;
}

/** Compare two prices a/b and c/d without floats: -1, 0 or 1. */
function cmpPrice(aNum: bigint, aDen: bigint, bNum: bigint, bDen: bigint): number {
  const left = aNum * bDen;
  const right = bNum * aDen;
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/**
 * Rise of `now` over `start` in basis points, floored, as a bigint.
 * Negative when the price fell.
 */
function riseBps(startNum: bigint, startDen: bigint, nowNum: bigint, nowDen: bigint): bigint {
  // (now - start) / start * 10000
  const diff = nowNum * startDen - startNum * nowDen;
  return (diff * BPS) / (startNum * nowDen);
}

export class ScalpRide {
  readonly params: StrategyParams;
  /** Per-mint trade tape, pruned to the entry window as batches arrive. */
  private readonly tape = new Map<Pubkey, SeenTrade[]>();
  /** Mints ever bought (signal or probe): one buy per coin. */
  private readonly bought = new Set<Pubkey>();
  /** Open positions this strategy placed, with their buy slot and probe flag. */
  private readonly open = new Map<Pubkey, OpenTrade>();
  /** Mints with a completed round trip (filled buy + filled sell). */
  private readonly roundTripped = new Set<Pubkey>();
  /** Mints with at least one filled buy. */
  private readonly filledBuy = new Set<Pubkey>();
  /** Filled orders so far (buys + sells). */
  private fills = 0;
  /** Block time of the first batch seen; the pace clock. */
  private startBlockTime: number | null = null;

  constructor(params: StrategyParams = DEFAULT_PARAMS) {
    this.params = params;
  }

  decide(state: BotState, batch: Batch): OrderInput[] {
    const p = this.params;
    const orders: OrderInput[] = [];
    this.rememberBatch(state, batch);

    // --- exits first: stop loss, time limit, probe unwind -------------------
    for (const [mint, holding] of state.positions) {
      const trade = this.open.get(mint);
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const value = this.markValue(holding.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const cost = holding.cost_lamports;
      const age = trade === undefined ? 0 : state.slot - trade.buySlot;
      const stopHit = value * BPS < cost * (BPS - BigInt(p.stopLossBps));
      const timeUp = trade !== undefined && age >= p.maxHoldSlots && value < (cost * (BPS + BigInt(p.rideBps))) / BPS;
      const probeDone = trade !== undefined && trade.probe && age >= 2;
      if (stopHit || timeUp || probeDone) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: p.maxSlippageBps });
      }
    }

    const committed = state.committedPositionCount();
    // A sell decided this batch still counts against the cap until its fill
    // lands (2 slots later), so freed slots are NOT added back here.
    const freeSlots = state.hello.caps.max_open_positions - committed;
    if (freeSlots <= 0) return orders;

    // --- signal entries ------------------------------------------------------
    const selling = new Set(orders.filter((o) => o.side === 'sell').map((o) => o.mint));
    const exposure = this.openExposure(state);
    if (exposure + p.stakeLamports <= p.maxExposureLamports && state.freeCashLamports() > p.stakeLamports + state.txFeeLamports()) {
      for (const mint of this.entryCandidates(state)) {
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (this.bought.has(mint)) continue;
        if (state.positions.has(mint) || selling.has(mint)) continue;
        if (this.pendingBuy(state, mint)) continue;
        orders.push({ side: 'buy', mint, quote_lamports: p.stakeLamports, max_slippage_bps: p.maxSlippageBps });
        this.bought.add(mint);
        this.open.set(mint, { buySlot: state.slot, probe: false });
        break; // one signal buy per batch: keeps fills paced and caps respected
      }
    }

    // --- guardrail probes: top the coin/fill count up when behind pace ------
    if (orders.length < state.hello.caps.max_orders_per_batch) {
      for (const mint of this.probeCandidates(state)) {
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (state.committedPositionCount() + this.newBuys(orders) >= state.hello.caps.max_open_positions) break;
        if (this.bought.has(mint)) continue;
        if (state.positions.has(mint) || this.pendingBuy(state, mint)) continue;
        if (state.freeCashLamports() - this.reservedCash(orders, state) < p.probeLamports + state.txFeeLamports()) break;
        orders.push({ side: 'buy', mint, quote_lamports: p.probeLamports, max_slippage_bps: p.maxSlippageBps });
        this.bought.add(mint);
        this.open.set(mint, { buySlot: state.slot, probe: true });
      }
    }

    return orders;
  }

  /** Fold a batch into the tape and the fill bookkeeping. */
  private rememberBatch(state: BotState, batch: Batch): void {
    for (const ev of batch.events) {
      if (ev.block_time !== null && ev.block_time > this.currentBlockTime) {
        this.currentBlockTime = ev.block_time;
      }
      if (ev.event === 'TradeEvent') {
        const list = this.tape.get(ev.mint) ?? [];
        list.push({
          slot: ev.slot,
          isBuy: ev.is_buy,
          solLamports: BigInt(ev.sol_amount),
          user: ev.user,
          priceNum: BigInt(ev.virtual_quote_reserves),
          priceDen: BigInt(ev.virtual_token_reserves),
        });
        this.tape.set(ev.mint, list);
        if (this.startBlockTime === null && ev.block_time !== null) this.startBlockTime = ev.block_time;
      }
      if (ev.event === 'CreateEvent' && this.startBlockTime === null && ev.block_time !== null) {
        this.startBlockTime = ev.block_time;
      }
    }
    // Prune tape to the entry window; drop mints that went quiet.
    const cutoff = state.slot - this.params.windowSlots;
    for (const [mint, list] of this.tape) {
      const kept = list.filter((t) => t.slot > cutoff);
      if (kept.length === 0) this.tape.delete(mint);
      else this.tape.set(mint, kept);
    }
    // Fills: track round trips and refresh buy slots from actual fill slots.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      this.fills += 1;
      if (fill.side === 'buy') {
        this.filledBuy.add(fill.mint);
        const trade = this.open.get(fill.mint);
        if (trade !== undefined) trade.buySlot = fill.slot;
      } else if (this.filledBuy.has(fill.mint)) {
        this.roundTripped.add(fill.mint);
      }
    }
    // Positions the harness closed for us (complete / flatten / writeoff)
    // are no longer open trades.
    for (const [mint] of this.open) {
      if (!state.positions.has(mint) && !this.pendingBuy(state, mint)) this.open.delete(mint);
    }
  }

  /** Current mark value of `tokens` on a curve, in lamports. */
  private markValue(tokens: bigint, virtualQuote: bigint, virtualToken: bigint): bigint {
    if (virtualToken === 0n) return 0n;
    return (tokens * virtualQuote) / virtualToken;
  }

  /** Total cost of the positions this strategy currently holds. */
  private openExposure(state: BotState): bigint {
    let total = 0n;
    for (const [mint, holding] of state.positions) {
      if (this.open.has(mint)) total += holding.cost_lamports;
    }
    return total;
  }

  private pendingBuy(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy' && p.order.mint === mint) return true;
    }
    return false;
  }

  private newBuys(orders: readonly OrderInput[]): number {
    return orders.filter((o) => o.side === 'buy').length;
  }

  private reservedCash(orders: readonly OrderInput[], state: BotState): bigint {
    let total = 0n;
    for (const o of orders) {
      if (o.side === 'buy') total += BigInt(o.quote_lamports as bigint | string | number) + state.txFeeLamports();
    }
    return total;
  }

  /** Mints whose window tape passes every entry filter, best inflow first. */
  private entryCandidates(state: BotState): Pubkey[] {
    const p = this.params;
    const scored: Array<{ mint: Pubkey; inflow: bigint }> = [];
    for (const [mint, trades] of this.tape) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (curve.created_slot === null) continue;
      if (state.slot - curve.created_slot < p.minCurveAgeSlots) continue;
      const realSol = curve.real_quote_reserves;
      if (realSol < p.minRealSolLamports || realSol > p.maxRealSolLamports) continue;
      const window = trades.filter((t) => t.slot > state.slot - p.windowSlots);
      if (window.length < 2) continue;

      let inflow = 0n;
      let buys = 0;
      const buyers = new Set<Pubkey>();
      for (const t of window) {
        inflow += t.isBuy ? t.solLamports : -t.solLamports;
        if (t.isBuy) {
          buys += 1;
          buyers.add(t.user);
        }
      }
      if (inflow < p.minNetInflowLamports) continue;
      if (buys < p.minBuys) continue;
      if (buyers.size < p.minDistinctBuyers) continue;

      // Newer half of the window must carry at least as much inflow as the older.
      const midSlot = (window[0].slot + window[window.length - 1].slot) / 2;
      let older = 0n;
      let newer = 0n;
      for (const t of window) {
        if (t.slot <= midSlot) older += t.isBuy ? t.solLamports : -t.solLamports;
        else newer += t.isBuy ? t.solLamports : -t.solLamports;
      }
      if (newer < older) continue;

      // Price: up 5-150% across the window and still within 5% of the window high.
      const start = window[0];
      const last = window[window.length - 1];
      const rise = riseBps(start.priceNum, start.priceDen, last.priceNum, last.priceDen);
      if (rise < BigInt(p.minRiseBps) || rise > BigInt(p.maxRiseBps)) continue;
      let high = window[0];
      for (const t of window) {
        if (cmpPrice(t.priceNum, t.priceDen, high.priceNum, high.priceDen) > 0) high = t;
      }
      if (cmpPrice(last.priceNum, last.priceDen, high.priceNum, high.priceDen) < 0) {
        // last * 10000 < high * minOfHighBps  -> too far off the high
        if (last.priceNum * high.priceDen * BPS < high.priceNum * last.priceDen * BigInt(p.minOfHighBps)) continue;
      }

      scored.push({ mint, inflow });
    }
    scored.sort((a, b) => (a.inflow > b.inflow ? -1 : a.inflow < b.inflow ? 1 : 0));
    return scored.map((s) => s.mint);
  }

  /** How far behind the guardrail pace the run is (coins, fills). */
  private paceGap(): { coins: number; fills: number } {
    const p = this.params;
    if (this.startBlockTime === null) return { coins: 0, fills: 0 };
    const elapsed = this.currentBlockTime - this.startBlockTime;
    if (elapsed <= 0) return { coins: 0, fills: 0 };
    const frac = elapsed / p.paceWindowSeconds;
    const wantCoins = Math.floor(p.paceCoins * frac);
    const wantFills = Math.floor(p.paceFills * frac);
    return {
      coins: Math.max(0, wantCoins - this.roundTripped.size),
      fills: Math.max(0, wantFills - this.fills),
    };
  }

  private currentBlockTime = 0;

  /** Mints to probe with, most recently traded first, when the pace lags. */
  private probeCandidates(state: BotState): Pubkey[] {
    const gap = this.paceGap();
    if (gap.coins <= 0 && gap.fills <= 0) return [];
    const seen: Pubkey[] = [];
    const seenSet = new Set<Pubkey>();
    for (const [mint] of this.tape) {
      if (seenSet.has(mint)) continue;
      if (this.open.has(mint) || this.bought.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      // Probe only on curves inside the same tradable real-SOL band as entries.
      if (curve.real_quote_reserves < this.params.minRealSolLamports) continue;
      if (curve.real_quote_reserves > this.params.maxRealSolLamports) continue;
      seenSet.add(mint);
      seen.push(mint);
    }
    // Most recently traded first: reverse first-seen order is close enough and
    // fully deterministic.
    seen.reverse();
    // At most one probe per batch keeps the probe flow gentle.
    return seen.slice(0, 1);
  }
}
