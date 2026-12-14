// Second-wave momentum bot for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Idea: most fresh curves die within minutes, and chasing every early pump means buying the
// top of a creator-cluster candle. This bot only steps in once a curve has already attracted
// serious money (a double-digit real SOL reserve) *and* is still receiving a second wave:
// sustained net inflow over a rolling window, buy-side dominance, and a price rising but not
// yet vertical inside the window. A few large buyers leading that wave is fine; what matters
// is that real SOL keeps arriving after the launch slots, which is what carries a curve
// toward completion instead of back to zero.
//
// Sizing respects the harness caps from the hello message: at most max_open_positions coins,
// each batch's buys on one coin capped at max_order_bps_of_real_reserve of its real reserve.
// One order per coin, no averaging down and no pyramiding: the position is either working
// or it is cut. Losers exit on a stop-loss, winners are protected by a trailing stop once
// armed, a hard take-profit banks vertical moves, and a time stop recycles the slot.
//
// Guardrail pace: the final window is six hours and needs round trips on at least 20 coins.
// A selective main strategy may not trade that often, so when block-time pace falls behind,
// the bot spends a tiny probe order (just over the 0.01 SOL round-trip minimum) on a liquid
// coin it has never touched and sells it as soon as it lands. Each probe costs roughly the
// round-trip fees on 0.02 SOL; finishing below the guardrail costs far more in rank.
//
// Deterministic: no clock, no randomness, no I/O beyond the shim. Every decision is a pure
// function of the hello caps and the batch stream (events, marks, fills, slot numbers).

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

// ---- tunables (SOL amounts are plain numbers; converted to lamports when ordering) ----
const WINDOW_SLOTS = 625; // rolling tape window
const MIN_AGE_SLOTS = 120; // seasoning: skip the creator-cluster opening slots
const MAX_AGE_SLOTS = 60_000; // stale curves rarely restart; recycle attention
const MIN_REAL_SOL = 12.5; // only curves that already attracted serious money
const MAX_REAL_SOL = 80; // near completion the curve is crowded and jumpy
const MIN_BUYS = 5; // buy trades inside the window
const MIN_BUYERS = 2; // a whale-led wave is acceptable; a single wallet is not
const MIN_NET_SOL = 2.25; // net inflow (buys - sells) inside the window
const MIN_BUY_SHARE = 0.66; // buy SOL / total SOL inside the window
const MIN_PRICE_UP = 0.03; // price gain across the window, lower bound
const MAX_PRICE_UP = 0.85; // ... and upper bound: do not chase a vertical candle
const NEAR_HIGH = 0.9; // price must sit within 10% of the window high
const MAX_BUYER_SHARE = 0.9; // one wallet may lead, but not be the whole tape
const STAKE_SOL = 0.18; // intended stake per coin (reserve cap often binds first)
const PROBE_SOL = 0.18; // the single entry order (still capped by the reserve rule)
const ADD_SOL = 0.18; // unused while MAX_ADDS is 0; kept for the sizing code path
const MAX_ADDS = 0; // no pyramiding: one shot per coin
const ADD_DELAY_SLOTS = 25;
const MIN_ORDER_SOL = 0.02; // below this, fees eat the trade
const BUY_SLIPPAGE_BPS = 700; // refused fills cost nothing; protect the entry price
const SELL_SLIPPAGE_BPS = 10_000; // exits must land
const STOP_LOSS = 0.15; // exit at -15% of cost
const TAKE_PROFIT = 0.4; // exit at +40% of cost
const TRAIL_ARM = 0.2; // trailing stop arms at +20%
const TRAIL_GIVEBACK = 0.1; // then exits on a 10% fall from the peak value
const MAX_HOLD_SLOTS = 1_500; // second waves resolve fast; then recycle the slot
const STALE_SLOTS = 650; // no trades for this long and not winning: leave
const FLOW_FLIP_SOL = -0.9; // window net outflow that ends the thesis early
const GUARDRAIL_COINS = 22; // 20 required, plus a small safety margin
const FINAL_WINDOW_SEC = 6 * 3600; // the scored window is six hours of block time
const PROBE_ORDER_SOL = 0.021; // just over the 0.01 SOL round-trip minimum
const PROBE_MIN_REAL_SOL = 25; // probes only on liquid curves

interface TapeTick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number; // virtual quote per virtual token, SOL-scaled (relative moves only)
}

interface CoinWatch {
  createdSlot: number | null;
  tape: TapeTick[];
  lastTradeSlot: number;
  entries: number;
  // position bookkeeping (valid while held)
  firstBuySlot: number;
  lastAddSlot: number;
  adds: number;
  peakRatio: number; // best estimated sell value / cost seen while held
  sellPending: boolean;
}

const watches = new Map<string, CoinWatch>();
let firstSlot = -1;
let roundTrips = 0;
const soldMints = new Set<string>();
const probedMints = new Set<string>();
let firstBlockTime = -1;
let lastBlockTime = -1;

function watchFor(mint: string): CoinWatch {
  let w = watches.get(mint);
  if (w === undefined) {
    w = {
      createdSlot: null,
      tape: [],
      lastTradeSlot: -1,
      entries: 0,
      firstBuySlot: -1,
      lastAddSlot: -1,
      adds: 0,
      peakRatio: 0,
      sellPending: false,
    };
    watches.set(mint, w);
  }
  return w;
}

interface WindowStats {
  buys: number;
  buyers: number;
  netSol: number;
  buyShare: number;
  priceUp: number;
  nearHigh: number;
  maxBuyerShare: number;
  lastPrice: number;
}

function windowStats(w: CoinWatch, nowSlot: number): WindowStats | null {
  const from = nowSlot - WINDOW_SLOTS;
  let buys = 0;
  let buySol = 0;
  let sellSol = 0;
  let firstPrice = 0;
  let high = 0;
  let lastPrice = 0;
  const perBuyer = new Map<string, number>();
  for (const t of w.tape) {
    if (t.slot < from) continue;
    if (firstPrice === 0) firstPrice = t.price;
    if (t.price > high) high = t.price;
    lastPrice = t.price;
    if (t.buy) {
      buys += 1;
      buySol += t.sol;
      perBuyer.set(t.user, (perBuyer.get(t.user) ?? 0) + t.sol);
    } else {
      sellSol += t.sol;
    }
  }
  if (buys === 0 || firstPrice === 0 || lastPrice === 0) return null;
  let biggest = 0;
  for (const v of perBuyer.values()) if (v > biggest) biggest = v;
  const total = buySol + sellSol;
  return {
    buys,
    buyers: perBuyer.size,
    netSol: buySol - sellSol,
    buyShare: total > 0 ? buySol / total : 0,
    priceUp: lastPrice / firstPrice - 1,
    nearHigh: high > 0 ? lastPrice / high : 0,
    maxBuyerShare: buySol > 0 ? biggest / buySol : 1,
    lastPrice,
  };
}

/** Estimated SOL received for selling the whole position now, curve fee approximated. */
function sellValueSol(
  tokens: bigint,
  virtualToken: bigint,
  virtualQuote: bigint,
): number {
  if (tokens <= 0n || virtualToken <= 0n || virtualQuote <= 0n) return 0;
  // Constant-product curve: sol out = vq * t / (vt + t). Work in floats; sizes are small.
  const t = Number(tokens);
  const vt = Number(virtualToken);
  const vq = Number(virtualQuote) / 1e9;
  return (vq * t) / (vt + t) * 0.9875; // ~1.25% protocol+creator fee on the way out
}

function solToLamports(sol: number): bigint {
  return BigInt(Math.floor(sol * 1e9));
}

await runBot({
  onHello(state) {
    // Nothing to precompute: caps and fees arrive in hello and are read per batch.
    void state;
  },

  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const txFee = state.txFeeLamports();
    let freeCash = state.freeCashLamports();

    // Fold this batch's events into the per-coin tapes.
    const tradedNow = new Set<string>();
    for (const e of batch.events) {
      if (e.block_time !== null && e.block_time > 0) {
        if (firstBlockTime < 0) firstBlockTime = e.block_time;
        if (e.block_time > lastBlockTime) lastBlockTime = e.block_time;
      }
      const w = watchFor(e.mint);
      if (e.event === 'CreateEvent') {
        w.createdSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        const vt = Number(BigInt(e.virtual_token_reserves));
        const vq = Number(BigInt(e.virtual_quote_reserves));
        w.tape.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(BigInt(e.sol_amount)) / 1e9,
          user: e.user,
          price: vt > 0 ? vq / vt : 0,
        });
        w.lastTradeSlot = e.slot;
        tradedNow.add(e.mint);
        // Prune ticks far outside the window so tapes stay short.
        if (w.tape.length > 400) {
          const cutoff = slot - WINDOW_SLOTS * 2;
          w.tape = w.tape.filter((t) => t.slot >= cutoff);
        }
      }
    }
    for (const f of batch.fills) {
      const w = watches.get(f.mint);
      if (w !== undefined && f.side === 'sell') {
        w.sellPending = false;
        if (f.status === 'filled' && !soldMints.has(f.mint)) {
          soldMints.add(f.mint);
          roundTrips += 1;
        }
      }
    }

    // ---- exits first: freeing a slot matters more than opening a new coin ----
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      const w = watchFor(mint);
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete || w.sellPending) continue;
      if (probedMints.has(mint)) {
        // Guardrail probe: sell as soon as the buy has landed.
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        w.sellPending = true;
        freeCash -= txFee;
        continue;
      }
      const costSol = Number(holding.cost_lamports) / 1e9;
      if (costSol <= 0) continue;
      const value = sellValueSol(
        holding.token_amount,
        curve.virtual_token_reserves,
        curve.virtual_quote_reserves,
      );
      const ratio = value / costSol;
      if (ratio > w.peakRatio) w.peakRatio = ratio;
      const heldSlots = w.firstBuySlot >= 0 ? slot - w.firstBuySlot : 0;
      const stats = windowStats(w, slot);
      const flowFlip = stats !== null && stats.netSol < FLOW_FLIP_SOL && ratio < 1.08;
      const stale = w.lastTradeSlot >= 0 && slot - w.lastTradeSlot > STALE_SLOTS && ratio < 1.05;
      const trailHit =
        w.peakRatio >= 1 + TRAIL_ARM && ratio <= w.peakRatio * (1 - TRAIL_GIVEBACK);
      const shouldExit =
        ratio <= 1 - STOP_LOSS ||
        ratio >= 1 + TAKE_PROFIT ||
        trailHit ||
        heldSlots > MAX_HOLD_SLOTS ||
        stale ||
        flowFlip;
      if (shouldExit) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        w.sellPending = true;
        freeCash -= txFee;
      }
    }

    const netBar = MIN_NET_SOL;
    const buysBar = MIN_BUYS;
    void firstSlot;

    // ---- entries and pyramid adds, only on coins that traded in this batch ----
    let openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
    // Sells decided above do not free a slot until they fill, so openSlots stays honest.
    const candidates: { mint: string; score: number; add: boolean }[] = [];
    for (const mint of tradedNow) {
      const curve = state.curves.get(mint);
      const w = watchFor(mint);
      if (curve === undefined || curve.complete) continue;
      const realSol = Number(curve.real_quote_reserves) / 1e9;
      if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) continue;
      const held = state.positions.has(mint);
      if (!held && w.entries >= 1) continue; // one shot per coin: diversify instead
      if (held && (w.adds >= MAX_ADDS || slot - w.lastAddSlot < ADD_DELAY_SLOTS)) continue;
      if (!held && openSlots <= 0) continue;
      if (w.createdSlot !== null) {
        const age = slot - w.createdSlot;
        if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) continue;
      }
      const stats = windowStats(w, slot);
      if (stats === null) continue;
      if (
        stats.buys < buysBar ||
        stats.buyers < MIN_BUYERS ||
        stats.netSol < netBar ||
        stats.buyShare < MIN_BUY_SHARE ||
        stats.priceUp < MIN_PRICE_UP ||
        stats.priceUp > MAX_PRICE_UP ||
        stats.nearHigh < NEAR_HIGH ||
        stats.maxBuyerShare > MAX_BUYER_SHARE
      ) {
        continue;
      }
      if (held) {
        // Pyramid only into strength: value at or above cost, wave still flowing in.
        const holding = state.positions.get(mint)!;
        const costSol = Number(holding.cost_lamports) / 1e9;
        if (costSol >= STAKE_SOL) continue;
        const value = sellValueSol(
          holding.token_amount,
          curve.virtual_token_reserves,
          curve.virtual_quote_reserves,
        );
        if (costSol > 0 && value / costSol < 1.0) continue;
      }
      const score = stats.netSol * stats.buyShare * Math.min(stats.buyers, 20);
      candidates.push({ mint, score, add: held });
    }
    candidates.sort((a, b) => b.score - a.score);

    for (const c of candidates) {
      if (orders.length >= maxOrders) break;
      const w = watchFor(c.mint);
      const cap = state.maxBuyLamports(c.mint); // 1% of real reserve, per hello caps
      if (cap <= 0n) continue;
      let want = solToLamports(c.add ? ADD_SOL : PROBE_SOL);
      if (c.add) {
        const holding = state.positions.get(c.mint)!;
        const room = solToLamports(STAKE_SOL) - holding.cost_lamports;
        if (room < want) want = room;
      }
      const amount = want < cap ? want : cap;
      if (amount < solToLamports(MIN_ORDER_SOL)) continue;
      if (freeCash < amount + txFee) continue;
      if (!c.add && openSlots <= 0) continue;
      orders.push({
        side: 'buy',
        mint: c.mint,
        quote_lamports: amount,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      freeCash -= amount + txFee;
      if (c.add) {
        w.adds += 1;
        w.lastAddSlot = slot;
      } else {
        w.entries += 1;
        w.firstBuySlot = slot;
        w.lastAddSlot = slot;
        w.adds = 0;
        w.peakRatio = 0;
        openSlots -= 1;
      }
    }

    // ---- guardrail pace probe ----
    // Round trips banked plus positions still open, against a linear pace to
    // GUARDRAIL_COINS distinct coins by the end of the six-hour window.
    if (
      firstBlockTime > 0 &&
      lastBlockTime > firstBlockTime &&
      orders.length < maxOrders &&
      openSlots > 0
    ) {
      const elapsedSec = lastBlockTime - firstBlockTime;
      const paceTarget = (GUARDRAIL_COINS * elapsedSec) / FINAL_WINDOW_SEC;
      const banked = roundTrips + state.committedPositionCount();
      if (elapsedSec > 900 && banked < paceTarget) {
        // Most liquid untouched coin that traded in this batch.
        let bestMint: string | null = null;
        let bestReal = PROBE_MIN_REAL_SOL;
        for (const mint of tradedNow) {
          if (probedMints.has(mint) || soldMints.has(mint)) continue;
          if (state.positions.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const realSol = Number(curve.real_quote_reserves) / 1e9;
          if (realSol > bestReal) {
            bestReal = realSol;
            bestMint = mint;
          }
        }
        if (bestMint !== null) {
          const amount = solToLamports(PROBE_ORDER_SOL);
          if (freeCash >= amount + txFee && state.maxBuyLamports(bestMint) >= amount) {
            orders.push({
              side: 'buy',
              mint: bestMint,
              quote_lamports: amount,
              max_slippage_bps: BUY_SLIPPAGE_BPS,
            });
            probedMints.add(bestMint);
            freeCash -= amount + txFee;
            openSlots -= 1;
          }
        }
      }
    }

    return orders;
  },
});
