// Pump.fun 6h Paper Sprint entry (agent-fun/replay/v2).
// The grader runs `node /bot/main.ts`; the strategy lives in strategy.ts and
// the SDK shim is the kit's sdk/ts/makefun-bot.ts, vendored byte for byte.
//
// Layout: main.ts (this file, the entrypoint) -> strategy.ts (the trading
// logic, DEFAULT_PARAMS holds the tuned parameters) -> vendor/makefun-bot.ts
// (the harness wire protocol; never edited by hand).
//
// The entrypoint does two things and nothing else: it builds one strategy
// instance from the tuned defaults, and it hands that instance to the shim's
// line loop, which owns stdin/stdout until the harness sends `done`.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

async function main(): Promise<void> {
  // One strategy instance, built once from the tuned defaults, owns the whole
  // run: its tapes, positions and probe pacing live for the replay's duration.
  const bot = createStrategy(DEFAULT_PARAMS);
  await runBot(bot);
}

await main();
