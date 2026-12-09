// Selective early-momentum paper-trading bot for the make.fun
// Pump.fun 6H Paper Sprint (pumpfun-replay/v2).
//
// Idea, from first principles about pump.fun bonding curves:
//   - A new coin's price is a pure function of its virtual reserves, so
//     sustained buying in its first minutes is the only signal that
//     anyone cares about it. Most coins get a handful of trades and die.
//   - The coins that run do it in brief spikes: the price a coin reaches
//     in its first hour is usually far above where it settles. The money
//     is in buying a confirmed early push and selling INTO the spike,
//     not in holding and hoping.
//   - The previous sprint's lesson: 219 round trips at a 6.4% win rate
//     lost money. Overtrading kills. So this bot does the opposite:
//     one round trip per coin at most, a strict entry filter, a small
//     fixed stake, a tight stop, a quick take-profit and a hard time
//     exit. It holds cash whenever no setup meets the bar.
//
// Entry (all must hold, checked on every batch while the coin is young):
//   - age between MIN_AGE_SLOTS and MAX_AGE_SLOTS after its CreateEvent
//   - at least MIN_BUYS buy trades seen, with at least MIN_BUY_VOL_SOL
//     of buy quote volume, and buys dominating sells by BUY_DOMINANCE
//   - price up at least MOM_MIN_BPS over its creation price (momentum
//     confirmed) but no more than MOM_MAX_BPS (do not chase the top)
//   - real SOL reserves at least MIN_REAL_SOL, so the 1%-of-reserves
//     size cap still lets us buy at least MIN_STAKE_SOL
//   - a free position slot, enough free cash, and the total-buys cap
//     MAX_BUYS not yet reached
// Exit (checked on every batch for every open position):
//   - take profit at TAKE_PROFIT_BPS above the position's cost basis
//   - stop loss at STOP_LOSS_BPS below the cost basis
//   - time exit after MAX_HOLD_SLOTS slots with neither hit
// All decisions are deterministic: slot numbers and event data only.
// No clock, no environment, no randomness.

import {
  type Batch,
  type BotState,
  type BuyInput,
  type OrderInput,
  type SellInput,
} from './vendor/makefun-bot.ts';

export interface Params {
  /** Target stake per trade, SOL. */
  stakeSol: number;
  /** Smallest buy worth sending, SOL (guardrail needs >= 0.01). */
  minStakeSol: number;
  /** Earliest entry after a coin's CreateEvent, in slots (~2.5 slots/s). */
  minAgeSlots: number;
  /** Latest entry after a coin's CreateEvent, in slots. */
  maxAgeSlots: number;
  /** Minimum buy trades observed before entry. */
  minBuys: number;
  /** Minimum cumulative buy quote volume before entry, SOL. */
  minBuyVolSol: number;
  /** Buy quote volume must be at least this many times sell volume. */
  buyDominance: number;
  /** Minimum price rise over the creation price, bps. */
  momMinBps: number;
  /** Maximum price rise over the creation price, bps. */
  momMaxBps: number;
  /** Minimum real SOL reserves at entry. */
  minRealSol: number;
  /** Take profit over the position's cost basis, bps. */
  takeProfitBps: number;
  /** First take-profit level: sell this share of the position there,
      let the rest run to takeProfitBps / the trailing stop. 0 disables. */
  takeProfit1Bps: number;
  takeProfit1ShareBps: number;
  /** Stop loss under the position's cost basis, bps. */
  stopLossBps: number;
  /** Hard time exit, slots held. */
  maxHoldSlots: number;
  /** Cap on total buys over the whole run. */
  maxBuys: number;
  /** Slippage allowance on every order, bps. */
  maxSlippageBps: number;
  /** Slippage allowance on sells (exits must execute; 0 = same as buys). */
  sellSlippageBps: number;
  /** Trailing stop: once a position is up this far over cost, the stop
      trails its peak by trailBps instead of sitting at the fixed stop.
      0 disables the trailing stop. */
  trailArmBps: number;
  trailBps: number;
  /** Entry fade guard: price must be within this many bps of the coin's
      peak since creation (do not buy a spike that already faded).
      10000 disables the guard. */
  fadeMaxBps: number;
  /** Minimum distinct buyer wallets observed before entry. 0 disables. */
  minBuyers: number;
  /** Minimum buys in the last RECENT_SLOTS slots before entry. 0 disables. */
  minRecentBuys: number;
}

/** Window for the recent-buy flow check, in slots (~2 min). */
const RECENT_SLOTS = 300;

export const DEFAULT_PARAMS: Params = {
  stakeSol: 0.3,
  minStakeSol: 0.01,
  minAgeSlots: 75,
  maxAgeSlots: 5400,
  minBuys: 5,
  minBuyVolSol: 0.75,
  buyDominance: 2.5,
  momMinBps: 500,
  momMaxBps: 7000,
  minRealSol: 2.5,
  takeProfitBps: 2800,
  takeProfit1Bps: 0,
  takeProfit1ShareBps: 5000,
  stopLossBps: 1200,
  maxHoldSlots: 3600,
  maxBuys: 140,
  maxSlippageBps: 1000,
  sellSlippageBps: 3000,
  trailArmBps: 1200,
  trailBps: 1000,
  fadeMaxBps: 10000,
  minBuyers: 0,
  minRecentBuys: 0,
};

interface CoinWatch {
  mint: string;
  createdSlot: number;
  createPrice: number;
  buys: number;
  buyVol: bigint;
  sellVol: bigint;
  decided: boolean;
  complete: boolean;
  /** Highest price seen since creation. */
  peak: number;
  /** Distinct wallets that bought. */
  buyers: Set<string>;
  /** Slots of buy trades, for the recent-flow check. */
  buySlots: number[];
}

/** Price of a curve in SOL per token, from its virtual reserves. */
function priceOf(curve: { virtual_quote_reserves: bigint; virtual_token_reserves: bigint }): number {
  const vt = Number(curve.virtual_token_reserves);
  if (vt <= 0) return 0;
  return Number(curve.virtual_quote_reserves) / vt;
}

export function createStrategy(p: Params) {
  const stakeLamports = BigInt(Math.round(p.stakeSol * 1_000_000_000));
  const minStakeLamports = BigInt(Math.round(p.minStakeSol * 1_000_000_000));
  const minBuyVolLamports = BigInt(Math.round(p.minBuyVolSol * 1_000_000_000));
  const minRealLamports = BigInt(Math.round(p.minRealSol * 1_000_000_000));
  const dominanceNum = Math.round(p.buyDominance * 100);
  const txFee = 105_000n; // base + priority, from hello.fees at runtime

  const watching = new Map<string, CoinWatch>();
  const entrySlot = new Map<string, number>();
  /** Peak price since entry, per open position, for the trailing stop. */
  const peakSinceEntry = new Map<string, number>();
  /** Positions that already took the first partial profit. */
  const partialTaken = new Set<string>();
  let buysSent = 0;

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const orders: OrderInput[] = [];
      const now = state.slot;

      // --- fold this batch's events into the watch list ---
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const curve = state.curves.get(e.mint);
          const createPrice = curve !== undefined ? priceOf(curve) : 0;
          watching.set(e.mint, {
            mint: e.mint,
            createdSlot: e.slot,
            createPrice,
            buys: 0,
            buyVol: 0n,
            sellVol: 0n,
            decided: false,
            complete: false,
            peak: createPrice,
            buyers: new Set<string>(),
            buySlots: [],
          });
        } else if (e.event === 'TradeEvent') {
          const w = watching.get(e.mint);
          if (w !== undefined && !w.complete) {
            if (e.is_buy) {
              w.buys += 1;
              w.buyVol += BigInt(e.quote_amount);
              w.buyers.add(e.user);
              w.buySlots.push(e.slot);
            } else {
              w.sellVol += BigInt(e.quote_amount);
            }
            const c = state.curves.get(e.mint);
            if (c !== undefined) {
              const pr = priceOf(c);
              if (pr > w.peak) w.peak = pr;
            }
          }
        } else if (e.event === 'CompleteEvent') {
          const w = watching.get(e.mint);
          if (w !== undefined) w.complete = true;
        }
      }

      // --- exits first: free slots and lock in results before buying more ---
      const sellSlippage = p.sellSlippageBps > 0 ? p.sellSlippageBps : p.maxSlippageBps;
      const pendingSell = new Set<string>();
      for (const po of state.pending.values()) {
        if (po.order.side === 'sell') pendingSell.add(po.order.mint);
      }
      for (const [mint, pos] of state.positions) {
        if (pendingSell.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const tokens = pos.token_amount;
        if (tokens <= 0n) continue;
        const costBasis = Number(pos.cost_lamports) / Number(tokens);
        if (!(costBasis > 0)) continue;
        const price = priceOf(curve);
        if (price <= 0) continue;
        const held = entrySlot.get(mint);
        const age = held === undefined ? 0 : now - held;
        const tp = price >= costBasis * (1 + p.takeProfitBps / 10_000);
        let sl = price <= costBasis * (1 - p.stopLossBps / 10_000);
        // Trailing stop: once the position is up past the arm, the stop
        // follows the peak down by trailBps instead of sitting fixed.
        if (p.trailArmBps > 0 && p.trailBps > 0) {
          const prevPeak = peakSinceEntry.get(mint) ?? costBasis;
          const peak = price > prevPeak ? price : prevPeak;
          peakSinceEntry.set(mint, peak);
          if (peak >= costBasis * (1 + p.trailArmBps / 10_000)) {
            if (price <= peak * (1 - p.trailBps / 10_000)) sl = true;
          }
        }
        const timedOut = held !== undefined && age >= p.maxHoldSlots;
        if (tp || sl || timedOut) {
          const sell: SellInput = {
            side: 'sell',
            mint,
            token_amount: tokens,
            max_slippage_bps: sellSlippage,
          };
          orders.push(sell);
          pendingSell.add(mint);
          continue;
        }
        // First partial profit: bank half at takeProfit1Bps, let the rest run.
        if (
          p.takeProfit1Bps > 0 &&
          p.takeProfit1ShareBps > 0 &&
          !partialTaken.has(mint) &&
          price >= costBasis * (1 + p.takeProfit1Bps / 10_000)
        ) {
          const half = (tokens * BigInt(p.takeProfit1ShareBps)) / 10_000n;
          if (half > 0n && half < tokens) {
            const sell: SellInput = {
              side: 'sell',
              mint,
              token_amount: half,
              max_slippage_bps: sellSlippage,
            };
            orders.push(sell);
            pendingSell.add(mint);
            partialTaken.add(mint);
          }
        }
      }

      // --- remember when each open position first appeared ---
      for (const mint of state.positions.keys()) {
        if (!entrySlot.has(mint)) entrySlot.set(mint, now);
      }
      // Drop bookkeeping for positions that are gone.
      for (const mint of [...entrySlot.keys()]) {
        if (!state.positions.has(mint)) {
          entrySlot.delete(mint);
          peakSinceEntry.delete(mint);
          partialTaken.delete(mint);
        }
      }
      // A buy that filled this batch shows up as a position; its entry
      // slot is this batch's slot, which is when we first see it.

      // --- entries: only young, confirmed, liquid coins ---
      if (buysSent < p.maxBuys) {
        let free = state.freeCashLamports();
        let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
        const maxOrders = state.hello.caps.max_orders_per_batch;
        for (const w of watching.values()) {
          if (orders.length >= maxOrders || slots <= 0) break;
          if (w.decided || w.complete) continue;
          const age = now - w.createdSlot;
          if (age < p.minAgeSlots) continue;
          if (age > p.maxAgeSlots) {
            w.decided = true;
            continue;
          }
          if (state.positions.has(w.mint)) {
            w.decided = true;
            continue;
          }
          if (w.buys < p.minBuys) continue;
          if (w.buyVol < minBuyVolLamports) continue;
          if (w.buyVol * 100n < w.sellVol * BigInt(dominanceNum)) continue;
          if (p.minBuyers > 0 && w.buyers.size < p.minBuyers) continue;
          if (p.minRecentBuys > 0) {
            let recent = 0;
            for (const s of w.buySlots) if (s > now - RECENT_SLOTS) recent += 1;
            if (recent < p.minRecentBuys) continue;
          }
          const curve = state.curves.get(w.mint);
          if (curve === undefined || curve.complete) {
            w.decided = true;
            continue;
          }
          if (curve.real_quote_reserves < minRealLamports) continue;
          const price = priceOf(curve);
          if (w.createPrice <= 0 || price <= 0) continue;
          if (p.fadeMaxBps < 10_000 && w.peak > 0 && price < w.peak * (1 - p.fadeMaxBps / 10_000)) continue;
          const riseBps = ((price - w.createPrice) / w.createPrice) * 10_000;
          if (riseBps < p.momMinBps || riseBps > p.momMaxBps) continue;
          const cap = state.maxBuyLamports(w.mint);
          const amount = cap < stakeLamports ? cap : stakeLamports;
          if (amount < minStakeLamports) continue;
          if (free < amount + txFee) continue;
          const buy: BuyInput = {
            side: 'buy',
            mint: w.mint,
            quote_lamports: amount,
            max_slippage_bps: p.maxSlippageBps,
          };
          orders.push(buy);
          w.decided = true;
          buysSent += 1;
          free -= amount + txFee;
          slots -= 1;
        }
      }

      // --- prune coins too old to ever enter ---
      for (const [mint, w] of watching) {
        if (now - w.createdSlot > p.maxAgeSlots && !state.positions.has(mint)) {
          watching.delete(mint);
        }
      }
      return orders;
    },
  };
}
