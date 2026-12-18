// Entry point for the Pump.fun 6H Paper Sprint (Dec 17) bot.
// The vendored shim speaks agent-fun/replay/v2; decisions live in strategy.ts.
import { runBot } from './vendor/makefun-bot.ts';
import { Strategy } from './strategy.ts';

const strategy = new Strategy();
await runBot({
  onBatch(state, batch) {
    return strategy.onBatch(state, batch);
  },
});
