// Pump.fun 6H paper sprint — breadth-and-velocity bot.
//
// Protocol rhythm: the harness sends hello once, then one batch per slot; the orders
// returned for a batch fill two slots later, so every decision here uses only what
// earlier slots already proved. No clock, no randomness, no network: the same batch
// stream always produces the same orders.
//
// Draft notes (strategy reasoning, written before tuning):
// - A fresh pump.fun coin is mostly noise: one wallet can fake volume, and the curve
//   price alone says nothing about whether strangers care. Breadth is harder to fake,
//   so entry requires many distinct buyers and few distinct sellers.
// - Reserve level is a liquidity statement, not a momentum statement. A coin sitting
//   at 20 SOL for an hour is stalled; a coin that climbed from 4 to 9 SOL in a few
//   hundred slots has live demand. So I track reserve samples and demand a positive
//   short-window slope on top of a minimum reserve floor.
// - The 1%-of-reserve order cap means ticket size is set by the coin, not by me:
//   small-reserve coins only allow dust. Core entries therefore wait for enough
//   reserve that the capped ticket is still worth two fee legs.
// - Creator selling is treated as a hard veto, never averaged into a score. On this
//   venue it is the single most reliable rug tell available in the event stream.
// - The guardrail needs round trips of at least 0.01 SOL on at least 20 coins while
//   only five positions may be open. A separate filler book of near-minimum tickets
//   on merely-decent coins carries that count so the core book can stay picky.
// - Filler tickets stay barely above 0.01 SOL and exit fast; their expected value is
//   roughly the fee bleed, which is the price of qualifying at all.
// - Exits are mechanical and decided before entry: take-profit, stop-loss, a trailing
//   stop once a trade has run, a time stop, a staleness stop, and an immediate exit
//   if the creator sells or decayed sell flow suddenly dominates buy flow.
// - Buy slippage limits are tight because latency is two slots: if the price already
//   jumped past the limit, someone else took the move and chasing only buys their exit.
//   Sell limits are wider; getting out matters more than the last tick.
// - One entry per coin, ever. Re-buying a coin we exited mostly means paying fees to
//   re-enter a story that already ended, and distinct-coin counting rewards breadth.
// - Position value is marked off the bonding curve itself (constant product on the
//   virtual reserves, less the protocol-plus-creator fee share), so no oracle needed.
// - Cash reserve is kept back deliberately: with five slots and slow filler turnover,
//   being fully committed when a real core candidate appears is the expensive mistake.
// - Old, dead coins are pruned from memory but remembered in a tombstone set, so a
//   late trade on a forgotten coin cannot resurrect it as a "new" candidate.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// Core book: broad demand, rising reserve, meaningful capped ticket.
const CORE_RESERVE_MIN = 4;
const CORE_RESERVE_MAX = 45;
const CORE_BUYERS_MIN = 20;
const CORE_SELL_SHARE_MAX = 0.1;
const CORE_AGE_MIN = 80;
const CORE_AGE_MAX = 2800;
const CORE_SLOPE_MIN = 1.8; // SOL of reserve gained over the slope window
const CORE_TICKET_MAX = 0.25;
const CORE_TICKET_MIN = 0.025;
const CORE_TAKE_PROFIT = 0.4;
const CORE_STOP_LOSS = -0.08;
const CORE_TIME_STOP = 3000;

// Filler book: near-minimum tickets that exist to satisfy the 20-coin guardrail.
const FILLER_RESERVE_MIN = 1.5;
const FILLER_BUYERS_MIN = 8;
const FILLER_SELL_SHARE_MAX = 0.18;
const FILLER_AGE_MAX = 6000;
const FILLER_TICKET = 0.0125;
const FILLER_TAKE_PROFIT = 0.08;
const FILLER_STOP_LOSS = -0.06;
const FILLER_TIME_STOP = 450;
const ROUND_TRIP_TARGET = 22;
// Every extra coin pays two fee legs; past the guardrail count plus a buffer
// for rejected buys, more coins mostly means more fee bleed.
const MAX_COINS_EVER = 30;

// Shared risk rules.
const TRAIL_ARM = 0.18;
const TRAIL_GIVEBACK = 0.07;
const STALE_SLOTS = 700;
const SLOPE_WINDOW = 600;
const FLOW_HALF_LIFE = 200; // slots for decayed buy/sell flow
const BUY_SLIPPAGE_BPS = 250;
const SELL_SLIPPAGE_BPS = 700;
const CASH_RESERVE_SOL = 2;
const FEE_SHARE = 0.0125;
// Portfolio brake: if marked equity falls this far from its peak, stop opening
// core positions entirely. The drawdown guardrail is 50%, but a bot that keeps
// averaging into a bad window reaches it one "cheap" coin at a time; filler
// tickets may continue because the round-trip count still has to be met.
const BRAKE_DRAWDOWN = 0.22;

interface Sample {
  slot: number;
  reserve: number;
}

interface Coin {
  born: number;
  creator: string;
  buyers: Set<string>;
  sellers: Set<string>;
  buySol: number;
  sellSol: number;
  creatorSold: boolean;
  lastSlot: number;
  flowBuy: number;
  flowSell: number;
  flowSlot: number;
  samples: Sample[];
}

interface Held {
  kind: 'core' | 'filler';
  since: number;
  peak: number;
  exiting: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const entered = new Set<string>();
const finished = new Set<string>();
const buyCost = new Map<string, number>();
const tombstones = new Set<string>();
let firstSlot = -1;
let lastPrune = -1;
let peakEquitySol = 0;

function coinFor(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = {
      born: slot,
      creator: '',
      buyers: new Set<string>(),
      sellers: new Set<string>(),
      buySol: 0,
      sellSol: 0,
      creatorSold: false,
      lastSlot: slot,
      flowBuy: 0,
      flowSell: 0,
      flowSlot: slot,
      samples: [],
    };
    coins.set(mint, c);
  }
  return c;
}

function decayFlow(c: Coin, slot: number): void {
  const dt = slot - c.flowSlot;
  if (dt <= 0) return;
  const f = Math.pow(0.5, dt / FLOW_HALF_LIFE);
  c.flowBuy *= f;
  c.flowSell *= f;
  c.flowSlot = slot;
}

// Reserve gained over roughly the last SLOPE_WINDOW slots, from thinned samples.
function reserveSlope(c: Coin, slot: number, reserveNow: number): number {
  let base: Sample | undefined;
  for (const s of c.samples) {
    if (s.slot <= slot - SLOPE_WINDOW) base = s;
    else break;
  }
  if (base === undefined) {
    // Coin younger than the window: slope since birth, scaled to the window.
    const first = c.samples[0];
    if (first === undefined || slot <= first.slot) return 0;
    return ((reserveNow - first.reserve) * SLOPE_WINDOW) / (slot - first.slot);
  }
  return reserveNow - base.reserve;
}

function sellShare(c: Coin): number {
  const total = c.buySol + c.sellSol;
  return total <= 0 ? 1 : c.sellSol / total;
}

// SOL returned by selling the whole position into the curve now, fees as a share.
function exitValue(virtualQuote: bigint, virtualToken: bigint, tokens: bigint): number {
  if (tokens <= 0n || virtualToken <= 0n) return 0;
  const vq = Number(virtualQuote) / SOL;
  const vt = Number(virtualToken);
  const t = Number(tokens);
  return ((vq * t) / (vt + t)) * (1 - FEE_SHARE);
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot < 0) {
      firstSlot = batch.slot;
      lastPrune = batch.slot;
    }
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const txSol = Number(state.txFeeLamports()) / SOL;

    // Fold events into per-coin statistics.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const c = coinFor(e.mint, e.slot);
        c.born = e.slot;
        c.creator = e.creator;
      } else if (e.event === 'TradeEvent') {
        const c = coinFor(e.mint, e.slot);
        if (c.creator === '') c.creator = e.creator;
        const sol = Number(BigInt(e.quote_amount)) / SOL;
        decayFlow(c, e.slot);
        if (e.is_buy) {
          c.buyers.add(e.user);
          c.buySol += sol;
          c.flowBuy += sol;
        } else {
          c.sellers.add(e.user);
          c.sellSol += sol;
          c.flowSell += sol;
          if (e.user === c.creator) c.creatorSold = true;
        }
        c.lastSlot = e.slot;
        const reserve = Number(BigInt(e.real_quote_reserves)) / SOL;
        const last = c.samples[c.samples.length - 1];
        if (last === undefined || e.slot - last.slot >= 25 || Math.abs(reserve - last.reserve) >= 0.5) {
          c.samples.push({ slot: e.slot, reserve });
          while (c.samples.length > 2 && c.samples[1].slot < e.slot - SLOPE_WINDOW - 300) {
            c.samples.shift();
          }
        }
      }
    }

    // Fills: count completed round trips, drop closed positions.
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        buyCost.set(f.mint, Number(BigInt(f.quote_lamports)) / SOL);
      } else {
        if ((buyCost.get(f.mint) ?? 0) >= 0.01) finished.add(f.mint);
        held.delete(f.mint);
      }
    }
    for (const mint of [...held.keys()]) {
      const pending = [...state.pending.values()].some((p) => p.order.mint === mint);
      if (!state.positions.has(mint) && !pending) held.delete(mint);
    }

    // Exits before entries: a freed position slot is worth more than a new idea.
    for (const [mint, pos] of state.positions) {
      const h = held.get(mint);
      if (h === undefined || h.exiting) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const cost = Number(pos.cost_lamports) / SOL;
      if (cost <= 0) continue;
      const pnl = exitValue(curve.virtual_quote_reserves, curve.virtual_token_reserves, pos.token_amount) / cost - 1;
      if (pnl > h.peak) h.peak = pnl;
      const c = coins.get(mint);
      if (c !== undefined) decayFlow(c, batch.slot);
      const core = h.kind === 'core';
      const age = batch.slot - h.since;
      let exit = false;
      if (pnl >= (core ? CORE_TAKE_PROFIT : FILLER_TAKE_PROFIT)) exit = true;
      else if (pnl <= (core ? CORE_STOP_LOSS : FILLER_STOP_LOSS)) exit = true;
      else if (h.peak >= TRAIL_ARM && pnl <= h.peak - TRAIL_GIVEBACK) exit = true;
      else if (age >= (core ? CORE_TIME_STOP : FILLER_TIME_STOP)) exit = true;
      else if (c !== undefined && batch.slot - c.lastSlot >= STALE_SLOTS) exit = true;
      else if (c !== undefined && c.creatorSold) exit = true;
      else if (c !== undefined && c.flowSell > 0.4 && c.flowSell > 2.5 * c.flowBuy && pnl < 0.08) exit = true;
      if (exit && orders.length < maxOrders) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        h.exiting = true;
      }
    }

    // Marked equity for the portfolio brake: cash plus curve value of holdings.
    let equitySol = Number(state.cash) / SOL;
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve !== undefined && !curve.complete) {
        equitySol += exitValue(curve.virtual_quote_reserves, curve.virtual_token_reserves, pos.token_amount);
      }
    }
    if (equitySol > peakEquitySol) peakEquitySol = equitySol;
    const braked = peakEquitySol > 0 && equitySol < peakEquitySol * (1 - BRAKE_DRAWDOWN);

    // Entries: core candidates ranked by breadth plus slope, then filler.
    let freeSol = Number(state.freeCashLamports()) / SOL;
    let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
    const elapsed = batch.slot - firstSlot;
    const needFiller = finished.size + held.size < ROUND_TRIP_TARGET;
    // Late in the window the filler bar drops: an unfilled guardrail ranks below
    // every qualifier, which costs more than slightly worse filler coins.
    const fillerReserve = elapsed > 18000 ? FILLER_RESERVE_MIN * 0.6 : FILLER_RESERVE_MIN;
    const fillerBuyers = elapsed > 18000 ? 5 : FILLER_BUYERS_MIN;

    const candidates: { mint: string; kind: 'core' | 'filler'; score: number }[] = [];
    for (const [mint, c] of coins) {
      if (entered.has(mint) || held.has(mint) || tombstones.has(mint)) continue;
      if (c.creatorSold) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const reserve = Number(curve.real_quote_reserves) / SOL;
      const age = batch.slot - c.born;
      if (batch.slot - c.lastSlot > 120) continue;
      decayFlow(c, batch.slot);
      const slope = reserveSlope(c, batch.slot, reserve);
      const coreOk =
        reserve >= CORE_RESERVE_MIN &&
        reserve <= CORE_RESERVE_MAX &&
        c.buyers.size >= CORE_BUYERS_MIN &&
        c.sellers.size <= Math.max(3, c.buyers.size * 0.35) &&
        sellShare(c) <= CORE_SELL_SHARE_MAX &&
        age >= CORE_AGE_MIN &&
        age <= CORE_AGE_MAX &&
        (slope >= CORE_SLOPE_MIN || (reserve >= 12 && slope >= 0.5)) &&
        c.flowBuy > 3 * c.flowSell + 0.3;
      if (coreOk && !braked) {
        candidates.push({ mint, kind: 'core', score: c.buyers.size + 4 * slope + reserve * 0.5 });
        continue;
      }
      const fillerOk =
        needFiller &&
        reserve >= fillerReserve &&
        c.buyers.size >= fillerBuyers &&
        sellShare(c) <= FILLER_SELL_SHARE_MAX &&
        age <= FILLER_AGE_MAX &&
        slope >= 0 &&
        c.flowBuy > c.flowSell;
      if (fillerOk) candidates.push({ mint, kind: 'filler', score: c.buyers.size + slope });
    }
    candidates.sort((a, b) => (a.kind === b.kind ? b.score - a.score : a.kind === 'core' ? -1 : 1));

    for (const cand of candidates) {
      if (slots <= 0 || orders.length >= maxOrders) break;
      if (entered.size >= MAX_COINS_EVER) break;
      const capSol = Number(state.maxBuyLamports(cand.mint)) / SOL;
      // Core size scales with signal strength (breadth + slope + reserve):
      // a barely-qualifying coin gets a probe, a broad fast climber gets the
      // full ticket, always under the 1%-of-reserve cap applied below.
      const wanted =
        cand.kind === 'core'
          ? Math.min(CORE_TICKET_MAX, 0.1 + cand.score * 0.002)
          : FILLER_TICKET;
      const amount = Math.min(wanted, capSol * 0.95);
      if (amount < (cand.kind === 'core' ? CORE_TICKET_MIN : 0.011)) continue;
      if (freeSol - amount - txSol < CASH_RESERVE_SOL) continue;
      orders.push({
        side: 'buy',
        mint: cand.mint,
        quote_lamports: BigInt(Math.floor(amount * SOL)),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      entered.add(cand.mint);
      held.set(cand.mint, { kind: cand.kind, since: batch.slot, peak: 0, exiting: false });
      freeSol -= amount + txSol;
      slots -= 1;
    }

    // Prune dead coins occasionally; tombstones stop them re-entering as "new".
    if (batch.slot - lastPrune >= 5000) {
      lastPrune = batch.slot;
      for (const [mint, c] of coins) {
        if (held.has(mint) || entered.has(mint)) continue;
        if (batch.slot - c.born > 9000 && batch.slot - c.lastSlot > 2000) {
          coins.delete(mint);
          tombstones.add(mint);
        }
      }
    }

    return orders;
  },
});
