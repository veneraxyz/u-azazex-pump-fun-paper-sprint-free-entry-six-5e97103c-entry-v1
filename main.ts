// Pump.fun Paper Sprint bot: deterministic, fee-aware momentum with hard exits.
//
// Idea, in one paragraph: most pump.fun curves die and every round trip pays
// curve plus transaction fees, so activity itself is a cost. This bot is
// deliberately selective: it waits for real SOL depth, heavy recent buy flow
// from many distinct buyers, and strong-but-not-vertical momentum close to
// the recent peak, then takes one small, roughly flat-sized position (never
// a second buy in the same coin, never averaging down). A total-buy budget
// and a minimum gap between entries keep the window to a few dozen trades
// rather than hundreds of correlated bets on the same pump wave. Every
// position carries a tight stop-loss, a partial profit-take, a trailing stop,
// a take-profit, time exits, and an inactivity exit, so winners are banked
// in pieces and losers are cut before they can ride a curve to zero. The
// 20-coin bar is protected by late, bounded filter relaxation that never
// drops below a hard quality floor.
//
// Determinism: decisions depend only on batch contents (slots, reserves,
// fills). No clock, no randomness, no network, no environment reads.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

// ---- sizing (lamports): small and nearly flat ------------------------------
// Conviction is hard to prove on a fresh curve, so size barely moves with
// signal strength: a narrow 0.03-0.07 SOL band instead of a wide range.
const MIN_BUY = (LAMPORTS_PER_SOL * 3n) / 100n; // 0.03 SOL, 3x the 0.01 bar
const BASE_BUY = (LAMPORTS_PER_SOL * 4n) / 100n; // 0.04 SOL typical
const MAX_BUY = (LAMPORTS_PER_SOL * 7n) / 100n; // 0.07 SOL hard ceiling
const MAX_EXPOSURE = (LAMPORTS_PER_SOL * 42n) / 100n; // 0.42 SOL total at cost
const CAP_USE_BPS = 8500n; // use at most 85% of the per-reply size cap
const MAX_TOTAL_BUYS = 55; // selectivity budget for the whole window
const MIN_ENTRY_GAP_SLOTS = 90; // no clustered buys into one pump wave

// ---- entry filters: a hard quality floor -----------------------------------
const MIN_REAL_SOL = 4; // real reserve depth before we touch a curve
const MAX_REAL_SOL = 45; // stay well clear of graduation (~85 SOL) dumps
const MIN_TRADES = 25;
const FLOW_WINDOW_SLOTS = 250;
const MIN_BUY_FLOW_SOL = 1.4;
const MIN_FLOW_RATIO = 2.6; // recent buy SOL / recent sell SOL
const MIN_DISTINCT_BUYERS = 10;
const MOMENTUM_LOOKBACK = 250; // slots
const MIN_MOMENTUM = 0.18; // +18% over the lookback, far over the fee hurdle
const MAX_MOMENTUM = 0.9; // +90%: more than that is chasing a vertical move
const MAX_PEAK_DRAWDOWN = 0.08; // price no more than 8% under its recent peak
const MAX_COIN_AGE_SLOTS = 8000; // ~33 min: momentum entries are young coins

// ---- exits (ratios of estimated sell proceeds to cost) ---------------------
// Asymmetry is deliberate: cut at -12%, bank half at +20%, let the rest run
// to +40% under a trailing stop. A winner need not be huge to pay for
// several stopped losers, and the partial take converts paper gains that
// pump.fun curves so often hand back.
const STOP_LOSS = 0.88;
const PARTIAL_TAKE = 1.2; // sell half here, once
const TAKE_PROFIT = 1.4;
const TRAIL_ARM = 1.18; // trailing stop arms once up 18%
const TRAIL_GIVEBACK = 0.9; // ...and exits 10% under the peak ratio
const SOFT_TIME_SLOTS = 1500; // ~10 min: leave unless clearly working
const HARD_TIME_SLOTS = 3600; // ~24 min: leave regardless
const INACTIVE_SLOTS = 600; // no trade on the curve for ~4 min: leave

const BUY_SLIPPAGE_BPS = 1500;
const EXIT_SLIPPAGE_BPS = 2500; // exits must fill, even into a dump
const PROFIT_SLIPPAGE_BPS = 1200;

interface TradeTick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}
interface PriceTick {
  slot: number;
  price: number;
}
interface CoinMemory {
  trades: TradeTick[];
  prices: PriceTick[];
  lastTradeSlot: number;
  cooldownUntil: number;
}
interface PositionMemory {
  entrySlot: number;
  peakRatio: number;
  partialDone: boolean;
}

const memory = new Map<string, CoinMemory>();
const held = new Map<string, PositionMemory>();
const boughtCoins = new Set<string>(); // distinct coins bought >= bar size
const sellRetryAt = new Map<string, number>();
let firstSlot = -1;
let peakEquity = 0;
let totalBuysSent = 0;
let lastBuySlot = -1000000;

function coinMemory(mint: string): CoinMemory {
  let m = memory.get(mint);
  if (m === undefined) {
    m = { trades: [], prices: [], lastTradeSlot: -1, cooldownUntil: -1 };
    memory.set(mint, m);
  }
  return m;
}

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

/** Estimated SOL proceeds (lamports, float) of selling all tokens now, fees in. */
function sellProceeds(
  tokens: bigint,
  virtualQuote: bigint,
  virtualToken: bigint,
  feeBps: number,
): number {
  if (tokens === 0n || virtualToken === 0n) return 0;
  const gross =
    (Number(tokens) * Number(virtualQuote)) / (Number(virtualToken) + Number(tokens));
  return gross * (1 - feeBps / 10000);
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const elapsed = slot - firstSlot;
    const feeBps =
      state.hello.fees.protocol_bps_fallback + state.hello.fees.creator_bps_fallback;
    const tx = state.txFeeLamports();
    const orders: OrderInput[] = [];

    // ---- learn from this batch's fills ------------------------------------
    for (const f of batch.fills) {
      if (f.status === 'filled' && f.side === 'buy') {
        if (BigInt(f.quote_lamports) >= LAMPORTS_PER_SOL / 100n) boughtCoins.add(f.mint);
        if (!held.has(f.mint))
          held.set(f.mint, { entrySlot: f.slot, peakRatio: 1, partialDone: false });
      } else if (f.status === 'filled' && f.side === 'sell') {
        if (!state.positions.has(f.mint)) held.delete(f.mint);
      } else if (f.side === 'buy') {
        // Rejected/failed buy: cool the coin down, it may qualify again later.
        coinMemory(f.mint).cooldownUntil = slot + 300;
      } else {
        // Rejected/failed sell: retry soon, exits are not optional.
        sellRetryAt.set(f.mint, slot + 8);
      }
    }

    // ---- record trade flow and prices --------------------------------------
    const tradedNow = new Set<string>();
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      tradedNow.add(e.mint);
      const m = coinMemory(e.mint);
      m.lastTradeSlot = e.slot;
      m.trades.push({
        slot: e.slot,
        buy: e.is_buy,
        sol: Number(BigInt(e.quote_amount)) / 1e9,
        user: e.user,
      });
      if (m.trades.length > 80) m.trades.splice(0, m.trades.length - 80);
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (p > 0) {
        m.prices.push({ slot: e.slot, price: p });
        if (m.prices.length > 160) m.prices.splice(0, m.prices.length - 160);
      }
    }
    // Bound memory on a long replay: forget stale coins we do not hold.
    if (memory.size > 5000) {
      for (const [mint, m] of memory) {
        if (!state.positions.has(mint) && slot - m.lastTradeSlot > 20000) memory.delete(mint);
      }
    }

    // ---- equity / drawdown guard -------------------------------------------
    let equity = Number(state.cash);
    let exposure = 0n;
    for (const [mint, pos] of state.positions) {
      exposure += pos.cost_lamports;
      const c = state.curves.get(mint);
      if (c !== undefined) {
        equity += sellProceeds(
          pos.token_amount,
          c.virtual_quote_reserves,
          c.virtual_token_reserves,
          feeBps,
        );
      } else {
        equity += Number(pos.cost_lamports);
      }
    }
    if (equity > peakEquity) peakEquity = equity;
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
    // Drawdown: shrink to minimum size past 8%; past 18% stop opening
    // unless the 20-coin bar is still unmet (then minimum size only).
    const sizeScale = drawdown > 0.08 ? 0.5 : 1;

    // ---- exits first ---------------------------------------------------------
    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    for (const [mint, pos] of state.positions) {
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (pendingMints.has(mint)) continue;
      if (slot < (sellRetryAt.get(mint) ?? -1)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      let meta = held.get(mint);
      if (meta === undefined) {
        meta = { entrySlot: slot, peakRatio: 1, partialDone: false };
        held.set(mint, meta);
      }
      const proceeds = sellProceeds(
        pos.token_amount,
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
        feeBps,
      );
      const ratio = pos.cost_lamports > 0n ? proceeds / Number(pos.cost_lamports) : 1;
      if (ratio > meta.peakRatio) meta.peakRatio = ratio;
      const age = slot - meta.entrySlot;
      const m = memory.get(mint);
      const inactiveFor = m === undefined ? 0 : slot - m.lastTradeSlot;

      // Partial profit-take: bank half at +20% once, let the rest run.
      // Checked before the full exits so a fast spike still leaves a runner;
      // a full take-profit spike sells everything instead.
      if (!meta.partialDone && ratio >= PARTIAL_TAKE && ratio < TAKE_PROFIT) {
        meta.partialDone = true;
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount / 2n,
          max_slippage_bps: PROFIT_SLIPPAGE_BPS,
        });
        pendingMints.add(mint);
        continue;
      }

      let reason: 'profit' | 'exit' | null = null;
      if (ratio >= TAKE_PROFIT) reason = 'profit';
      else if (meta.peakRatio >= TRAIL_ARM && ratio <= meta.peakRatio * TRAIL_GIVEBACK)
        reason = 'profit';
      else if (ratio <= STOP_LOSS) reason = 'exit';
      else if (age >= HARD_TIME_SLOTS) reason = ratio > 1 ? 'profit' : 'exit';
      else if (age >= SOFT_TIME_SLOTS && ratio < 1.08) reason = 'exit';
      else if (age >= 300 && inactiveFor >= INACTIVE_SLOTS) reason = 'exit';
      else if (age >= 100 && ratio < 1.05 && m !== undefined) {
        // Flow reversal: recent sells swamp buys while we are not green.
        let buyVol = 0;
        let sellVol = 0;
        for (const t of m.trades) {
          if (slot - t.slot > FLOW_WINDOW_SLOTS) continue;
          if (t.buy) buyVol += t.sol;
          else sellVol += t.sol;
        }
        if (sellVol > 0.3 && sellVol > 1.8 * buyVol) reason = 'exit';
      }
      if (reason !== null) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: reason === 'profit' ? PROFIT_SLIPPAGE_BPS : EXIT_SLIPPAGE_BPS,
        });
        pendingMints.add(mint);
      }
    }

    // ---- entries -------------------------------------------------------------
    // Pace check for the 20-coin bar. Six hours is roughly 54,000 slots.
    // Relaxation is late, stepped, and bounded by a hard floor: even in the
    // final stretch a coin still needs real depth, more buy than sell flow,
    // several distinct buyers, and non-negative momentum. Pace pressure
    // never buys a weak or falling signal; it only widens a strong one.
    const progress = boughtCoins.size;
    let minFlowRatio = MIN_FLOW_RATIO;
    let minMomentum = MIN_MOMENTUM;
    let minBuyFlow = MIN_BUY_FLOW_SOL;
    let minBuyers = MIN_DISTINCT_BUYERS;
    let minRealSol = MIN_REAL_SOL;
    let minTrades = MIN_TRADES;
    let entryGap = MIN_ENTRY_GAP_SLOTS;
    if (elapsed > 30000 && progress < 12) {
      minFlowRatio = 2.0;
      minMomentum = 0.1;
      minBuyFlow = 0.9;
      minBuyers = 8;
      minRealSol = 3;
      minTrades = 18;
    }
    if (elapsed > 42000 && progress < 20) {
      minFlowRatio = 1.6;
      minMomentum = 0.04;
      minBuyFlow = 0.6;
      minBuyers = 6;
      minRealSol = 2.4;
      minTrades = 14;
      entryGap = 45;
    }
    if (elapsed > 49000 && progress < 20) {
      // Final floor: still buy-dominated, still not falling, still depth.
      minFlowRatio = 1.3;
      minMomentum = 0;
      minBuyFlow = 0.4;
      minBuyers = 5;
      minRealSol = 2;
      minTrades = 10;
      entryGap = 25;
    }
    const barStillOpen = progress < 20;
    if (drawdown > 0.18 && !barStillOpen) return orders;
    // Selectivity budget and entry spacing (bar rescue keeps its attempts).
    if (totalBuysSent >= MAX_TOTAL_BUYS && !barStillOpen) return orders;
    if (slot - lastBuySlot < entryGap) return orders;

    let slotsFree =
      state.hello.caps.max_open_positions - state.committedPositionCount();
    // Sells sent this batch do not free a slot until they fill; stay honest.
    let free = state.freeCashLamports();
    for (const o of orders) free -= tx;
    if (slotsFree <= 0) return orders;

    interface Candidate {
      mint: string;
      score: number;
      amount: bigint;
    }
    const candidates: Candidate[] = [];

    for (const mint of tradedNow) {
      if (state.positions.has(mint) || pendingMints.has(mint)) continue;
      if (boughtCoins.has(mint)) continue; // one round trip per coin, ever
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete || curve.trades < minTrades) continue;
      if (curve.created_slot !== null && slot - curve.created_slot > MAX_COIN_AGE_SLOTS)
        continue;
      const realSol = Number(curve.real_quote_reserves) / 1e9;
      if (realSol < minRealSol || realSol > MAX_REAL_SOL) continue;
      const m = memory.get(mint);
      if (m === undefined || slot < m.cooldownUntil || m.prices.length < 4) continue;

      // Recent flow: buy dominance by several distinct buyers.
      let buyVol = 0;
      let sellVol = 0;
      const buyers = new Set<string>();
      for (const t of m.trades) {
        if (slot - t.slot > FLOW_WINDOW_SLOTS) continue;
        if (t.buy) {
          buyVol += t.sol;
          buyers.add(t.user);
        } else {
          sellVol += t.sol;
        }
      }
      if (buyVol < minBuyFlow) continue;
      if (buyers.size < minBuyers) continue;
      const flowRatio = buyVol / Math.max(sellVol, 0.05);
      if (flowRatio < minFlowRatio) continue;

      // Momentum versus a few hundred slots ago, and distance under the peak.
      const now = m.prices[m.prices.length - 1].price;
      let reference: PriceTick | null = null;
      let peak = 0;
      for (const p of m.prices) {
        if (slot - p.slot <= FLOW_WINDOW_SLOTS && p.price > peak) peak = p.price;
        if (p.slot <= slot - 80 && p.slot >= slot - 700) {
          if (
            reference === null ||
            Math.abs(p.slot - (slot - MOMENTUM_LOOKBACK)) <
              Math.abs(reference.slot - (slot - MOMENTUM_LOOKBACK))
          ) {
            reference = p;
          }
        }
      }
      if (reference === null || reference.price <= 0) continue;
      const momentum = now / reference.price - 1;
      if (momentum < minMomentum || momentum > MAX_MOMENTUM) continue;
      if (peak > 0 && now < peak * (1 - MAX_PEAK_DRAWDOWN)) continue;

      const score =
        Math.min(flowRatio, 6) +
        Math.min(momentum, 1) * 3 +
        Math.min(buyers.size, 20) / 10 +
        Math.min(realSol, 40) / 40;

      // Size: nearly flat. Only an exceptional score earns the top of the
      // narrow band; the per-reply cap can only shrink, never inflate.
      let amount = BASE_BUY;
      if (score >= 9) amount = (LAMPORTS_PER_SOL * 6n) / 100n; // 0.06
      else if (score >= 7) amount = (LAMPORTS_PER_SOL * 5n) / 100n; // 0.05
      if (amount > MAX_BUY) amount = MAX_BUY;
      const cap = (state.maxBuyLamports(mint) * CAP_USE_BPS) / 10000n;
      if (amount > cap) amount = cap;
      if (sizeScale < 1 || drawdown > 0.18) amount = MIN_BUY;
      if (amount < MIN_BUY) continue;
      if (exposure + amount > MAX_EXPOSURE) continue;
      if (free < amount + tx) continue;

      candidates.push({ mint, score, amount });
    }

    // Deterministic ranking: score desc, mint asc as the tie-break.
    candidates.sort((a, b) =>
      b.score !== a.score ? b.score - a.score : a.mint < b.mint ? -1 : 1,
    );
    // At most one new entry per batch: the best candidate only. Buying the
    // whole ranked list is how a bot ends up with hundreds of round trips.
    for (const c of candidates) {
      if (slotsFree <= 0) break;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (free < c.amount + tx) continue;
      if (exposure + c.amount > MAX_EXPOSURE) continue;
      orders.push({
        side: 'buy',
        mint: c.mint,
        quote_lamports: c.amount,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      free -= c.amount + tx;
      exposure += c.amount;
      slotsFree -= 1;
      totalBuysSent += 1;
      lastBuySlot = slot;
      break;
    }
    return orders;
  },
});
