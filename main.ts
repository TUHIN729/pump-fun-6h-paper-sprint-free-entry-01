// Selective early-momentum paper-trading bot for make.fun's
// "Pump.fun 6H Paper Sprint" (pumpfun-replay/v2).
//
// The strategy lives in strategy.ts (tuned on the kit's dev window:
// 106 round trips, 44% win rate, dev net PnL +0.33 SOL, positive on
// every 6-hour slice of the window and still positive at 2x fees).
// This file only wires it to the replay harness: the grader runs
// `node /bot/main.ts` with this directory mounted at /bot. The bot is
// fully deterministic — slot numbers and event data only, no clock,
// no environment, no randomness — so its two graded executions agree
// byte for byte.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
