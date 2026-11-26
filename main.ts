// Steady Drip — a small-stake, quick-flip paper bot for the pump.fun replay.
//
// The ranking is hourly Sharpe ratio, not raw PnL, so this bot optimises for many
// small, steady, low-variance wins instead of one lucky moonshot: it buys a coin
// only after a short burst of genuine buy pressure, risks a small fixed stake,
// and exits fast on a modest take-profit, a tight stop, or a trailing stop once
// a position has shown a gain. Losers are cut before they can dent the equity
// curve; winners are banked instead of ridden into a dump.
//
// How one batch is answered: the hello message fixes the caps (max 5 open
// positions, at most 16 orders per reply, 1% of real reserve per buy), each batch
// carries that slot's events plus the fills of earlier orders, and the bot sends
// back at most one reply of orders for that slot. Everything is deterministic:
// no clock, no randomness, iteration only over insertion-ordered maps.
//
// Price of a mint is virtual quote reserves over virtual token reserves, read
// from the curve the harness keeps current. A buy is sized in SOL; a sell moves
// the whole holding. Fees run about 1.25% a side plus a flat tx fee, so a round
// trip needs roughly +3% just to break even — the take-profit sits well above
// that and the stop well inside the usual pump.fun noise.

import { runBot, type Batch, type BotState, type BuyInput, type OrderInput, type Pubkey, type SellInput } from './vendor/makefun-bot.ts';

// --- tunables (SOL unless noted) -------------------------------------------
const STAKE_SOL = 0.12; // SOL risked per fresh position
const MIN_BUY_SOL = 0.02; // smallest buy worth sending (cap must clear this)
const MIN_REAL_SOL = 0.3; // curve needs this much real SOL to be tradable
const MAX_REAL_SOL = 80; // above this the curve is near completion; skip
const MIN_AGE_SLOTS = 40; // slots after CreateEvent before an entry is allowed
const LOOKBACK_SLOTS = 240; // window for the entry signal (~100 s of slots)
const MIN_RISE = 0.03; // price must be up at least 3% over the lookback
const MAX_RISE = 0.45; // ... but not more than 45%: never chase a parabolic top
const MIN_NET_BUY_SOL = 0.2; // net SOL flowing in over the lookback
const MIN_BUYERS = 3; // distinct buying wallets over the lookback
const MIN_TRADES = 4; // trades seen on the curve before an entry
const TAKE_PROFIT = 0.10; // sell when value >= cost * 1.10
const STOP_LOSS = 0.06; // sell when value <= cost * 0.94
const TRAIL_ARM = 0.06; // trailing stop arms once value >= cost * 1.06
const TRAIL_DROP = 0.04; // ... then sell when value falls 4% from its peak
const MAX_HOLD_SLOTS = 2500; // time stop: sell whatever is left after this
const COOLDOWN_SLOTS = 500; // slots to wait after an exit before re-entering
const MAX_ENTRIES_PER_MINT = 2; // entries allowed on one mint over the run
const BUY_SLIPPAGE_BPS = 5000; // buys tolerate 50% slippage (fills matter more)
const SELL_SLIPPAGE_BPS = 10_000; // sells always go out: exits must land
const CATCHUP_BATCH = 4000; // after this many batches, loosen up if behind pace
const CATCHUP_COINS = 15; // ... when fewer distinct coins are round-tripped
const CATCHUP_STAKE_SOL = 0.06; // smaller stake for catch-up entries
const CATCHUP_MIN_RISE = 0.01; // lower bar for catch-up entries

interface PricePoint {
  slot: number;
  price: number;
}

interface FlowPoint {
  slot: number;
  /** +sol for a buy, -sol for a sell (SOL, float). */
  signedSol: number;
  user: string;
  isBuy: boolean;
}

interface MintTape {
  createdSlot: number | null;
  firstPrice: number | null;
  prices: PricePoint[];
  flow: FlowPoint[];
  trades: number;
  entries: number;
  lastExitSlot: number;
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
    t = { createdSlot: null, firstPrice: null, prices: [], flow: [], trades: 0, entries: 0, lastExitSlot: -1_000_000 };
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
        t.flow.push({ slot: e.slot, signedSol: Number(BigInt(e.sol_amount)) / 1e9 * (e.is_buy ? 1 : -1), user: e.user, isBuy: e.is_buy });
        if (t.flow.length > 200) t.flow.shift();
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

    // --- entries ------------------------------------------------------------
    const catchUp = state.seq >= CATCHUP_BATCH && roundTripped.size < CATCHUP_COINS;
    const stakeLamports = BigInt(Math.round((catchUp ? CATCHUP_STAKE_SOL : STAKE_SOL) * 1e9));
    const minRise = catchUp ? CATCHUP_MIN_RISE : MIN_RISE;
    const maxOrders = state.hello.caps.max_orders_per_batch;
    let free = state.freeCashLamports();
    let openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();

    // Candidate mints, in first-seen order: this batch's events first, then
    // anything already on the tape that is still undecided.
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
      if (t.entries >= MAX_ENTRIES_PER_MINT) continue;
      if (slot - t.lastExitSlot < COOLDOWN_SLOTS) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (t.createdSlot !== null && slot - t.createdSlot < MIN_AGE_SLOTS) continue;
      if (t.trades < MIN_TRADES) continue;
      const realSol = Number(curve.real_quote_reserves) / 1e9;
      if (realSol < MIN_REAL_SOL || realSol > (catchUp ? 150 : MAX_REAL_SOL)) continue;
      const price = priceNow(state, mint);
      if (price <= 0 || t.firstPrice === null || t.firstPrice <= 0) continue;

      // Entry signal over the lookback window: rising price, net buy flow,
      // several distinct buyers. The window is anchored at the oldest price
      // sample still inside it, so a flat coin never qualifies.
      const from = slot - LOOKBACK_SLOTS;
      let base: number | null = null;
      for (const p of t.prices) {
        if (p.slot >= from) {
          base = p.price;
          break;
        }
      }
      if (base === null || base <= 0) continue;
      const rise = price / base - 1;
      if (rise < minRise || rise > MAX_RISE) continue;
      let netSol = 0;
      const buyers = new Set<string>();
      let buys = 0;
      for (const f of t.flow) {
        if (f.slot < from) continue;
        netSol += f.signedSol;
        if (f.isBuy) {
          buys += 1;
          buyers.add(f.user);
        }
      }
      if (netSol < MIN_NET_BUY_SOL) continue;
      if (buys < MIN_BUYERS || buyers.size < MIN_BUYERS) continue;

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
