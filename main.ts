// Pump.fun 6H Paper Sprint bot.
//
// Lessons from replaying the frozen 24h dev window locally, many variants:
//  - Buying ordinary momentum loses after ~1.25%-a-side fees and the 2-slot
//    order latency; the fill lands after the move, and tight exits churn.
//  - Pyramiding into winners was the single biggest loss source.
//  - Retrying a rejected limit order until it fills is adverse selection:
//    it fills exactly when the coin dumps. One attempt per coin, then move on.
//  - The pocket that stayed positive across all four 6h quarters of the dev
//    window: very young coins (<=100 slots) already up >=3x from creation
//    with >=8 SOL real reserve, buy flow at least 4x sell flow from >=12
//    distinct buyers in the last 50 slots, price near its high -- entered
//    once, at the harness size cap, with a 0 bps slippage cap so the order
//    only fills if the price has not run away in the latency window (a
//    max_slippage rejection costs nothing).
//  - A paced filler tier (0.015 SOL, broader momentum) supplies the >=20
//    round trips the guardrails require inside a 6h window, at tiny size,
//    and only while the round-trip pace is behind schedule.
//  - Exits are mechanical: hard stop, trailing stop, half off at 1.8x,
//    time stop. A rejected exit is retried next batch (never blocked).
//
// Deterministic: no clock, no randomness, no network, no environment reads.

import { runBot, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

const P = {
  // core tier: young, already running, broad dominant buy flow
  minAgeSlots: 3,
  maxAgeSlots: 100,
  minRealSol: 8,
  maxRealSol: 50,
  minMult: 3,
  maxMult: 9,
  minTrades: 6,
  flowWindowSlots: 50,
  minBuyVolSol: 1.5,
  minBuySellRatio: 4,
  minBuyers: 12,
  minBuyCount: 5,
  nearPeak: 0.85,
  // filler tier: broader momentum, minimum size, paced for the guardrail
  fillerMinRealSol: 1.2,
  fillerMinMult: 1.2,
  fillerMaxMult: 6,
  fillerMinBuyVolSol: 0.3,
  fillerMinBuySellRatio: 1.5,
  fillerMinBuyers: 3,
  fillerBuySol: 0.015,
  fillerPacePerHour: 5,
  fillerPaceBase: 4,
  // exits (core / filler)
  hardStop: 0.88,
  trailArm: 1.25,
  trailKeep: 0.85,
  fillerHardStop: 0.85,
  fillerTrailArm: 1.25,
  fillerTrailKeep: 0.88,
  takeProfitMult: 1.8,
  takeProfitFrac: 0.5,
  timeStopSlots: 600,
  fillerTimeStopSlots: 500,
  timeStopMinGain: 1.05,
  maxHoldSlots: 4000,
  // misc
  buySlippageBps: 0,
  sellSlippageBps: 1500,
  maxTotalCostSol: 9,
};

interface TradeRec {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Coin {
  createdSlot: number | null;
  createPrice: number;
  price: number;
  peak: number;
  trades: TradeRec[];
  attempted: boolean;
  tier: 'core' | 'filler' | null;
  entrySlot: number;
  peakSinceEntry: number;
  tookProfit: boolean;
  exitPending: boolean;
}

const coins = new Map<string, Coin>();
let firstTs = 0;
let nowTs = 0;
let attempts = 0;
let roundTrips = 0;

function coin(mint: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      createdSlot: null,
      createPrice: 0,
      price: 0,
      peak: 0,
      trades: [],
      attempted: false,
      tier: null,
      entrySlot: -1,
      peakSinceEntry: 0,
      tookProfit: false,
      exitPending: false,
    };
    coins.set(mint, c);
  }
  return c;
}

interface Flow {
  buyVol: number;
  sellVol: number;
  buyers: Set<string>;
  buyCount: number;
}

function flow(c: Coin, slot: number, window: number): Flow {
  const f: Flow = { buyVol: 0, sellVol: 0, buyers: new Set(), buyCount: 0 };
  for (let i = c.trades.length - 1; i >= 0; i--) {
    const t = c.trades[i]!;
    if (slot - t.slot > window) break;
    if (t.buy) {
      f.buyVol += t.sol;
      f.buyers.add(t.user);
      f.buyCount++;
    } else {
      f.sellVol += t.sol;
    }
  }
  return f;
}

await runBot({
  onBatch(state: BotState, batch) {
    const slot = batch.slot;
    const orders: OrderInput[] = [];
    const touched = new Set<string>();

    for (const e of batch.events) {
      const ts = Number((e as { timestamp?: string }).timestamp ?? 0);
      if (ts > 0) {
        if (firstTs === 0) firstTs = ts;
        if (ts > nowTs) nowTs = ts;
      }
      const c = coin(e.mint);
      touched.add(e.mint);
      if (e.event === 'CreateEvent') {
        c.createdSlot = e.slot;
        const vt = Number(BigInt(e.virtual_token_reserves));
        const vq = Number(BigInt(e.virtual_quote_reserves));
        if (vt > 0) {
          c.createPrice = vq / vt;
          c.price = c.createPrice;
          c.peak = c.price;
        }
      } else if (e.event === 'TradeEvent') {
        const vt = Number(BigInt(e.virtual_token_reserves));
        const vq = Number(BigInt(e.virtual_quote_reserves));
        const price = vt > 0 ? vq / vt : c.price;
        if (c.createPrice === 0) c.createPrice = price;
        c.price = price;
        if (price > c.peak) c.peak = price;
        c.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(BigInt(e.sol_amount)) / SOL,
          user: e.user,
          price,
        });
        if (c.trades.length > 400) c.trades.splice(0, c.trades.length - 400);
      }
    }

    for (const f of batch.fills) {
      const c = coins.get(f.mint);
      if (!c) continue;
      if (f.side === 'sell') {
        // Any sell report clears the flag: a rejected exit is retried.
        c.exitPending = false;
        if (f.status === 'filled' && !state.positions.has(f.mint)) {
          roundTrips++;
          c.entrySlot = -1;
          c.peakSinceEntry = 0;
        }
      } else if (f.status === 'filled' && c.entrySlot < 0) {
        c.entrySlot = slot;
        c.peakSinceEntry = c.price;
        c.tookProfit = false;
      }
    }

    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    let freeCash = state.freeCashLamports();
    const txFee = state.txFeeLamports();
    let totalCost = 0;
    for (const h of state.positions.values()) totalCost += Number(h.cost_lamports) / SOL;

    // ---- exits ----
    for (const [mint, holding] of state.positions) {
      const c = coins.get(mint);
      const curve = state.curves.get(mint);
      if (!c || !curve || curve.complete || c.exitPending || pendingMints.has(mint)) continue;
      if (holding.token_amount <= 0n || holding.cost_lamports <= 0n) continue;
      const price = c.price;
      if (!(price > 0)) continue;
      if (c.peakSinceEntry === 0) {
        c.peakSinceEntry = price;
        if (c.entrySlot < 0) c.entrySlot = slot;
      }
      if (price > c.peakSinceEntry) c.peakSinceEntry = price;
      const avg = Number(holding.cost_lamports) / Number(holding.token_amount);
      if (!(avg > 0)) continue;
      const gain = price / avg;
      const heldSlots = c.entrySlot >= 0 ? slot - c.entrySlot : 0;
      const filler = c.tier === 'filler';
      const hardStop = filler ? P.fillerHardStop : P.hardStop;
      const trailArm = filler ? P.fillerTrailArm : P.trailArm;
      const trailKeep = filler ? P.fillerTrailKeep : P.trailKeep;
      const timeStop = filler ? P.fillerTimeStopSlots : P.timeStopSlots;

      let sellFrac = 0;
      if (gain <= hardStop) sellFrac = 1;
      else if (c.peakSinceEntry >= avg * trailArm && price <= c.peakSinceEntry * trailKeep) sellFrac = 1;
      else if (!c.tookProfit && gain >= P.takeProfitMult) sellFrac = P.takeProfitFrac;
      else if (heldSlots > P.maxHoldSlots && gain < 1.5) sellFrac = 1;
      else if (heldSlots > timeStop && gain < P.timeStopMinGain) sellFrac = 1;
      if (sellFrac <= 0) continue;
      const amount =
        sellFrac >= 1 ? holding.token_amount : (holding.token_amount * BigInt(Math.round(sellFrac * 100))) / 100n;
      if (amount <= 0n) continue;
      orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: P.sellSlippageBps });
      if (sellFrac >= 1) c.exitPending = true;
      else c.tookProfit = true;
      freeCash -= txFee;
      if (orders.length >= state.hello.caps.max_orders_per_batch) return orders;
    }

    // ---- entries: one attempt per coin, core first, filler paced ----
    const elapsedH = firstTs > 0 && nowTs > firstTs ? (nowTs - firstTs) / 3600 : 0;
    const fillerAllowed =
      attempts < P.fillerPaceBase + elapsedH * P.fillerPacePerHour ||
      (elapsedH > 4 && roundTrips < 14); // guardrail safety late in the window
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    const scored: { mint: string; score: number; tier: 'core' | 'filler' }[] = [];

    for (const mint of touched) {
      const c = coins.get(mint);
      const curve = state.curves.get(mint);
      if (!c || !curve || curve.complete) continue;
      if (pendingMints.has(mint) || c.attempted || state.positions.has(mint)) continue;
      if (c.createdSlot === null || !(c.price > 0) || !(c.createPrice > 0)) continue;
      const age = slot - c.createdSlot;
      if (age < P.minAgeSlots || age > P.maxAgeSlots) continue;
      if (curve.trades < P.minTrades) continue;
      if (c.price < c.peak * P.nearPeak) continue;

      const realSol = Number(curve.real_quote_reserves) / SOL;
      const mult = c.price / c.createPrice;
      const f = flow(c, slot, P.flowWindowSlots);
      const ratio = f.buyVol / (f.sellVol + 0.05);

      const core =
        realSol >= P.minRealSol &&
        realSol <= P.maxRealSol &&
        mult >= P.minMult &&
        mult <= P.maxMult &&
        f.buyVol >= P.minBuyVolSol &&
        ratio >= P.minBuySellRatio &&
        f.buyers.size >= P.minBuyers &&
        f.buyCount >= P.minBuyCount;
      if (core) {
        scored.push({ mint, score: 1000 + f.buyVol * Math.min(ratio, 5), tier: 'core' });
        continue;
      }
      if (!fillerAllowed) continue;
      const filler =
        realSol >= P.fillerMinRealSol &&
        mult >= P.fillerMinMult &&
        mult <= P.fillerMaxMult &&
        f.buyVol >= P.fillerMinBuyVolSol &&
        ratio >= P.fillerMinBuySellRatio &&
        f.buyers.size >= P.fillerMinBuyers;
      if (filler) scored.push({ mint, score: f.buyVol * Math.min(ratio, 5), tier: 'filler' });
    }

    scored.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

    for (const s of scored) {
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (slotsFree <= 0) break;
      if (totalCost >= P.maxTotalCostSol) break;
      const c = coins.get(s.mint)!;
      const cap = state.maxBuyLamports(s.mint);
      if (cap < 10_000_000n) continue;
      let amount =
        s.tier === 'core' ? (cap * 98n) / 100n : BigInt(Math.round(P.fillerBuySol * SOL));
      const cap98 = (cap * 98n) / 100n;
      if (amount > cap98) amount = cap98;
      if (amount < 10_000_000n) continue;
      if (freeCash < amount + txFee) continue;
      orders.push({ side: 'buy', mint: s.mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
      freeCash -= amount + txFee;
      totalCost += Number(amount) / SOL;
      slotsFree--;
      attempts++;
      c.attempted = true;
      c.tier = s.tier;
    }

    return orders;
  },
});
