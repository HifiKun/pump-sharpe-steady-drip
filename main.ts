// Steady Drip v2 — an early-launch sniper for the pump.fun replay.
//
// The ranking is hourly Sharpe ratio, not raw PnL, so this bot optimises for
// many small, steady, low-variance wins instead of one lucky moonshot. The
// lesson of the first version is that buying AFTER a rise means buying the
// top: on pump.fun a burst of buying is usually followed by a dump. So this
// version buys young coins, in their first slots after the CreateEvent, before
// the crowd arrives — and only when the opening tape looks honest: the creator
// has not sold, sells are a small share of the early flow, and the buyer set
// is neither a single wallet nor an instant bundle of dozens. Each position
// risks a fixed 0.10 SOL (capped at 1% of the curve's real reserve) and exits
// fast on a +10% take-profit, a −4.5% stop, a 3% trailing stop, or a 400-slot
// time stop.
// How one batch is answered: the hello message fixes the caps (max 5 open
// positions, at most 16 orders per reply, 1% of real reserve per buy), each batch
// carries that slot's events plus the fills of earlier orders, and the bot sends
// back at most one reply of orders for that slot. Everything is deterministic:
// no clock, no randomness, iteration only over insertion-ordered maps.
//
// Price of a mint is virtual quote reserves over virtual token reserves, read
// from the curve the harness keeps current. A buy is sized in SOL; a sell moves
// the whole holding. Fees run about 1.25% a side plus a flat tx fee, so a round
// trip needs roughly +3% just to break even — the take-profit sits above that,
// the stop is tight, and no position is held past its time stop.

import { runBot, type Batch, type BotState, type BuyInput, type OrderInput, type Pubkey, type SellInput } from './vendor/makefun-bot.ts';

// --- tunables (SOL unless noted) -------------------------------------------
const STAKE_SOL = 0.10; // SOL risked per fresh position
const MIN_BUY_SOL = 0.02; // smallest buy worth sending (cap must clear this)
const MIN_REAL_SOL = 0.2; // curve needs this much real SOL to be tradable
const MAX_REAL_SOL = 30; // above this the launch is no longer early
const MIN_AGE_SLOTS = 2; // youngest age (slots since CreateEvent) for a buy
const MAX_AGE_SLOTS = 300; // oldest age at which a first buy may still be decided
const MIN_RUNUP = 0.0; // price must not be below its create price
const MAX_RUNUP = 0.25; // ... and not more than 25% above it: never chase
const MAX_SELL_RATIO = 0.45; // early sold SOL over early bought SOL, at most
const MIN_BUYERS = 2; // distinct non-creator buyers before entry, at least
const MAX_BUYERS = 50; // ... at most: an instant bundle is a dump in waiting
const MIN_TRADES = 2; // trades seen on the curve before an entry
const MIN_NET_BUY_SOL = 0.05; // net SOL flowing in since creation
const TAKE_PROFIT = 0.10; // sell when value >= cost * 1.10
const STOP_LOSS = 0.045; // sell when value <= cost * 0.955
const TRAIL_ARM = 0.05; // trailing stop arms once value >= cost * 1.05
const TRAIL_DROP = 0.03; // ... then sell when value falls 3% from its peak
const MAX_HOLD_SLOTS = 400; // time stop: sell whatever is left after this
const COOLDOWN_SLOTS = 500; // slots to wait after an exit before re-entering
const BUY_SLIPPAGE_BPS = 5000; // buys tolerate 50% slippage (fills matter more)
const SELL_SLIPPAGE_BPS = 10_000; // sells always go out: exits must land
const CATCHUP_BATCH = 4000; // after this many batches, loosen up if behind pace
const CATCHUP_COINS = 15; // ... when fewer distinct coins are round-tripped
const CATCHUP_STAKE_SOL = 0.06; // smaller stake for catch-up entries
const CATCHUP_MAX_AGE = 600; // catch-up entries may take older coins

interface PricePoint {
  slot: number;
  price: number;
}

interface MintTape {
  createdSlot: number | null;
  creator: string | null;
  firstPrice: number | null;
  prices: PricePoint[];
  trades: number;
  entries: number;
  lastExitSlot: number;
  creatorSold: boolean;
  buyLamports: bigint;
  sellLamports: bigint;
  buyers: Set<string>;
}

interface Held {
  cost: bigint;
  peakValue: bigint;
  buySlot: number;
}

const tapes = new Map<Pubkey, MintTape>();
const held = new Map<Pubkey, Held>();
const roundTripped = new Set<Pubkey>();

function tapeFor(mint: Pubkey): MintTape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = {
      createdSlot: null, creator: null, firstPrice: null, prices: [],
      trades: 0, entries: 0, lastExitSlot: -1_000_000,
      creatorSold: false, buyLamports: 0n, sellLamports: 0n, buyers: new Set<string>(),
    };
    tapes.set(mint, t);
  }
  return t;
}

/** Price in SOL per token from a curve's virtual reserves. */
function curvePrice(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function priceNow(state: BotState, mint: Pubkey): number {
  const c = state.curves.get(mint);
  if (c === undefined) return 0;
  return curvePrice(c.virtual_quote_reserves, c.virtual_token_reserves);
}

/** Value of `tokens` at the curve's current price, in lamports (bigint). */
function valueLamports(state: BotState, mint: Pubkey, tokens: bigint): bigint {
  const c = state.curves.get(mint);
  if (c === undefined || c.virtual_token_reserves === 0n) return 0n;
  return (tokens * c.virtual_quote_reserves) / c.virtual_token_reserves;
}

await runBot({
  onBatch(state, batch: Batch): OrderInput[] {
    const slot = state.slot;
    const orders: OrderInput[] = [];
    const txFee = state.txFeeLamports();

    // --- fold this batch's fills into our own books -------------------------
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'sell' && !f.client_id.startsWith('_')) {
        roundTripped.add(f.mint);
        const t = tapes.get(f.mint);
        if (t !== undefined) t.lastExitSlot = slot;
        held.delete(f.mint);
      }
    }

    // --- fold this batch's events into the tapes ----------------------------
    for (const e of batch.events) {
      const t = tapeFor(e.mint);
      if (e.event === 'CreateEvent') {
        t.createdSlot = e.slot;
        t.creator = e.creator;
        const p = curvePrice(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (p > 0 && t.firstPrice === null) t.firstPrice = p;
      } else if (e.event === 'TradeEvent') {
        t.trades += 1;
        const p = curvePrice(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (p > 0) {
          if (t.firstPrice === null) t.firstPrice = p;
          t.prices.push({ slot: e.slot, price: p });
          if (t.prices.length > 120) t.prices.shift();
        }
        const sol = BigInt(e.sol_amount);
        if (e.is_buy) {
          t.buyLamports += sol;
          if (e.user !== t.creator) t.buyers.add(e.user);
        } else {
          t.sellLamports += sol;
          if (e.user === t.creator) t.creatorSold = true;
        }
      }
    }
    // Marks refresh the price of mints we hold or have orders on.
    for (const m of batch.marks) {
      const t = tapes.get(m.mint);
      if (t === undefined) continue;
      const p = curvePrice(BigInt(m.virtual_quote_reserves), BigInt(m.virtual_token_reserves));
      if (p > 0) {
        if (t.firstPrice === null) t.firstPrice = p;
        const last = t.prices[t.prices.length - 1];
        if (last === undefined || last.slot !== m.slot) {
          t.prices.push({ slot: m.slot, price: p });
          if (t.prices.length > 120) t.prices.shift();
        }
      }
    }

    // --- sync held positions with the account -------------------------------
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) held.delete(mint);
    }
    for (const [mint, pos] of state.positions) {
      const h = held.get(mint);
      if (h === undefined) {
        const v = valueLamports(state, mint, pos.token_amount);
        held.set(mint, { cost: pos.cost_lamports, peakValue: v, buySlot: slot });
      } else {
        h.cost = pos.cost_lamports;
        const v = valueLamports(state, mint, pos.token_amount);
        if (v > h.peakValue) h.peakValue = v;
      }
    }

    // --- exits first: a position leaves on TP, stop, trail, or time --------
    for (const [mint, pos] of state.positions) {
      const h = held.get(mint);
      if (h === undefined) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (pos.token_amount === 0n) continue;
      const value = valueLamports(state, mint, pos.token_amount);
      const cost = h.cost;
      if (cost === 0n) continue;
      const up = value * 100n >= cost * BigInt(Math.round((1 + TAKE_PROFIT) * 100));
      const down = value * 100n <= cost * BigInt(Math.round((1 - STOP_LOSS) * 100));
      const trailed = h.peakValue * 100n >= cost * BigInt(Math.round((1 + TRAIL_ARM) * 100)) &&
        value * 100n <= h.peakValue * BigInt(Math.round((1 - TRAIL_DROP) * 100));
      const stale = slot - h.buySlot >= MAX_HOLD_SLOTS;
      if (up || down || trailed || stale) {
        const sell: SellInput = { side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS };
        orders.push(sell);
      }
    }
    const pendingSell = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSell.add(p.order.mint);
    }
    // Never stack a second sell on a mint whose exit is already in flight.
    const exits = orders.filter((o) => o.side === 'sell' && !pendingSell.has(o.mint));
    orders.length = 0;
    orders.push(...exits);

    // --- entries: young coins with an honest opening tape -------------------
    const catchUp = state.seq >= CATCHUP_BATCH && roundTripped.size < CATCHUP_COINS;
    const stakeLamports = BigInt(Math.round((catchUp ? CATCHUP_STAKE_SOL : STAKE_SOL) * 1e9));
    const maxAge = catchUp ? CATCHUP_MAX_AGE : MAX_AGE_SLOTS;
    const maxOrders = state.hello.caps.max_orders_per_batch;
    let free = state.freeCashLamports();
    let openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();

    const candidates: Pubkey[] = [];
    const seenThisBatch = new Set<Pubkey>();
    for (const e of batch.events) {
      if (!seenThisBatch.has(e.mint)) {
        seenThisBatch.add(e.mint);
        candidates.push(e.mint);
      }
    }

    for (const mint of candidates) {
      if (orders.length >= maxOrders) break;
      if (openSlots <= 0) break;
      if (state.positions.has(mint)) continue;
      if (pendingSell.has(mint)) continue;
      const t = tapes.get(mint);
      if (t === undefined) continue;
      if (t.entries >= 1) continue;
      if (slot - t.lastExitSlot < COOLDOWN_SLOTS) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (t.createdSlot === null) continue;
      const age = slot - t.createdSlot;
      if (age < MIN_AGE_SLOTS || age > maxAge) continue;
      if (t.trades < MIN_TRADES) continue;
      if (t.creatorSold) continue;
      if (t.buyers.size < MIN_BUYERS || t.buyers.size > MAX_BUYERS) continue;
      const sellRatio = t.buyLamports === 0n ? 1 : Number(t.sellLamports) / Number(t.buyLamports);
      if (sellRatio > MAX_SELL_RATIO) continue;
      const netSol = Number(t.buyLamports - t.sellLamports) / 1e9;
      if (netSol < MIN_NET_BUY_SOL) continue;
      const realSol = Number(curve.real_quote_reserves) / 1e9;
      if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) continue;
      const price = priceNow(state, mint);
      if (price <= 0 || t.firstPrice === null || t.firstPrice <= 0) continue;
      const runup = price / t.firstPrice - 1;
      if (runup < MIN_RUNUP || runup > MAX_RUNUP) continue;

      const cap = state.maxBuyLamports(mint);
      if (cap < BigInt(Math.round(MIN_BUY_SOL * 1e9))) continue;
      const amount = cap < stakeLamports ? cap : stakeLamports;
      if (free < amount + txFee) continue;
      const buy: BuyInput = { side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS };
      orders.push(buy);
      t.entries += 1;
      free -= amount + txFee;
      openSlots -= 1;
    }

    return orders;
  },
});
