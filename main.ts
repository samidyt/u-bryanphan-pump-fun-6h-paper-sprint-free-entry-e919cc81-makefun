// Entrypoint: pump.fun 6h paper-trading bot ("scalp-and-ride").
//
// Run by the grader as `node main.ts` on Node 22.18+. The vendor shim owns the
// wire (agent-fun/replay/v2 over stdin/stdout); this file only wires the
// strategy into it. Paper money only — no real funds, no wallet, no network.
//
// Determinism: the strategy reads nothing but the harness state, so two runs
// on the same tape emit byte-identical order logs.

import { runBot } from './vendor/makefun-bot.ts';
import { DEFAULT_PARAMS, ScalpRide } from './strategy.ts';

const strategy = new ScalpRide(DEFAULT_PARAMS);

await runBot({
  onHello(state) {
    // Diagnostics go to stderr only: stdout carries replies to the harness.
    console.error(
      `hello: capital=${state.hello.capital.lamports} max_positions=${state.hello.caps.max_open_positions} ` +
        `max_order_bps=${state.hello.caps.max_order_bps_of_real_reserve} latency=${state.hello.latency_slots}`,
    );
  },
  onBatch(state, batch) {
    return strategy.decide(state, batch);
  },
  onDone(state, done) {
    const cashSol = Number(state.cash) / 1_000_000_000;
    console.error(
      `done: reason=${done.reason} batches=${state.seq} cash=${cashSol.toFixed(6)} SOL positions=${state.positions.size}`,
    );
  },
});
