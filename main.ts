// Dip-and-recover paper-trading bot for the pump.fun bonding-curve replay.
// Run by the grader as `node /bot/main.ts`; the SDK shim is vendored byte
// for byte in vendor/.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

const onBatch = createStrategy(DEFAULT_PARAMS);

await runBot({ onBatch });
