// Pump.fun 6H Paper Sprint bot (agent-fun/replay/v2, self-contained, Node stdlib only).
//
// Protocol: the harness sends one JSON line per message on stdin — a hello (caps, fees,
// capital), then a batch per slot (events, marks, fills, account), then done. For every
// batch we answer one reply line: {type:"reply", seq, orders:[...]}. Orders decided on
// the batch for slot s fill at s + latency_slots, so every decision uses only data the
// batch itself carries. The run is executed twice and the two action logs must match
// byte for byte, so the bot is fully deterministic: no clock, no randomness, iteration
// always in event/insertion order.
//
// Strategy, in one paragraph: chasing fresh pump.fun momentum means being exit
// liquidity — on the dev window every momentum-shaped baseline loses most of its
// capital. So we buy the opposite: coins that already survived (real SOL reserve in
// a solid band, many trades and distinct buyers), have pulled back hard from their
// peak print, and show buy volume returning in recent trades. One shot per coin,
// sized at the per-reply cap (1% of real reserve) up to a fixed stake. Exits are
// mechanical: bank half into strength, trail the rest off its peak, cut losers at a
// hard stop, and time-stop anything that goes quiet, which rotates the five
// position slots so the >=20 distinct-mint round-trip guardrail is met by turnover
// rather than by spraying. Late in the window, if round trips are short of the
// guardrail, entry filters relax to fill the count with small stakes.

const LAMPORTS = 1_000_000_000n;

// ---- tunables -------------------------------------------------------------
const STAKE_LAMPORTS = 80_000_000n; // 0.08 SOL max per buy order
const MIN_BUY_LAMPORTS = 12_000_000n; // below this the fees eat the trade
const MAX_PER_MINT_LAMPORTS = 80_000_000n; // total exposure cap per coin
const MAX_BUYS_PER_MINT = 1;
const ADD_ON_GAP_SLOTS = 40;
const ENTRY_MIN_AGE_SLOTS = 100;
const ENTRY_MAX_AGE_SLOTS = 20_000; // survived coins only, not fresh launches
const ENTRY_MIN_REAL_SOL = 20;
const ENTRY_MAX_REAL_SOL = 85;
const ENTRY_MIN_TRADES = 30;
const ENTRY_MIN_BUYERS = 15;
const ENTRY_MIN_BUY_SHARE = 0.7; // share of recent trade SOL that was buys
const ENTRY_MIN_RECENT_BUY_SOL = 1.0; // real money returning, not dust prints
const ENTRY_MAX_OF_PEAK = 0.5; // dip: price at most 50% of its peak print
const ENTRY_MIN_OF_PEAK = 0.28; // but not a corpse: at least 28% of peak
const BUY_SLIPPAGE_BPS = 2_000;
const SELL_SLIPPAGE_BPS = 10_000; // exits must fill; a rejected stop is worse than slippage
const TAKE_HALF_RATIO = 1.4;
const TRAIL_ARM_RATIO = 1.3;
const TRAIL_KEEP = 0.8; // sell when value falls to 80% of its peak ratio
const STOP_RATIO = 0.74;
const TIME_STOP_SLOTS = 5_400; // ~36 min max hold
const STALE_SLOTS = 1_200; // no trades for ~8 min: leave
const GUARDRAIL_MINTS = 24; // target above the 20 round-trip minimum
const RELAX_AFTER_SLOTS = 26_000; // ~2.9h in: start filling the guardrail if short
const RELAX_STAKE_LAMPORTS = 30_000_000n;

// ---- wire types (the subset we read) --------------------------------------
interface Caps {
  max_open_positions: number;
  max_order_bps_of_real_reserve: number;
  max_orders_per_batch: number;
}
interface Hello {
  type: "hello";
  caps: Caps;
  fees: { base_fee_lamports: string; priority_fee_lamports: string };
  capital: { lamports: string };
}
interface ChainEvent {
  event: string;
  mint: string;
  slot: number;
  is_buy?: boolean;
  user?: string;
  sol_amount?: string;
  virtual_quote_reserves?: string;
  virtual_token_reserves?: string;
  real_quote_reserves?: string;
}
interface Mark {
  mint: string;
  slot: number;
  virtual_quote_reserves: string;
  virtual_token_reserves: string;
  real_quote_reserves: string;
}
interface Fill {
  client_id: string;
  mint: string;
  side: string;
  status: string;
  quote_lamports: string;
}
interface Position {
  mint: string;
  token_amount: string;
  cost_lamports: string;
}
interface Batch {
  type: "batch";
  seq: number;
  slot: number;
  events: ChainEvent[];
  marks: Mark[];
  fills: Fill[];
  account: { cash_lamports: string; positions: Position[] };
}
type Order =
  | { side: "buy"; client_id: string; mint: string; quote_lamports: string; max_slippage_bps: number }
  | { side: "sell"; client_id: string; mint: string; token_amount: string; max_slippage_bps: number };

// ---- per-coin memory --------------------------------------------------------
interface Coin {
  createdSlot: number | null;
  price: number; // lamports per token unit, from virtual reserves
  firstPrice: number;
  peakPrice: number;
  realSol: number;
  trades: number;
  buyers: Set<string>;
  recent: { buy: boolean; sol: number }[]; // last trades, oldest first
  lastTradeSlot: number;
  complete: boolean;
  buysSent: number;
  spentLamports: bigint;
  lastBuySlot: number;
}
interface Held {
  entrySlot: number;
  peakRatio: number;
  bankedHalf: boolean;
  sellPending: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const pending = new Map<string, Order>();
const boughtMints = new Set<string>();
const roundTripMints = new Set<string>();
let hello: Hello | null = null;
let cash = 0n;
let positions = new Map<string, Position>();
let firstSlot = -1;
let orderSeq = 0;

function coin(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      createdSlot: null, price: 0, firstPrice: 0, peakPrice: 0, realSol: 0, trades: 0,
      buyers: new Set(), recent: [], lastTradeSlot: slot, complete: false,
      buysSent: 0, spentLamports: 0n, lastBuySlot: -1_000_000,
    };
    coins.set(mint, c);
  }
  return c;
}

function setReserves(c: Coin, vq: string | undefined, vt: string | undefined, real: string | undefined): void {
  if (vq !== undefined && vt !== undefined) {
    const t = Number(vt);
    if (t > 0) {
      c.price = Number(vq) / t;
      if (c.firstPrice === 0 && c.price > 0) c.firstPrice = c.price;
      if (c.price > c.peakPrice) c.peakPrice = c.price;
    }
  }
  if (real !== undefined) c.realSol = Number(real) / 1e9;
}

function txFee(): bigint {
  if (!hello) return 105_000n;
  return BigInt(hello.fees.base_fee_lamports) + BigInt(hello.fees.priority_fee_lamports);
}

function freeCash(): bigint {
  let free = cash;
  for (const o of pending.values()) {
    free -= txFee();
    if (o.side === "buy") free -= BigInt(o.quote_lamports);
  }
  return free;
}

function committedCount(): number {
  const mints = new Set<string>(positions.keys());
  for (const o of pending.values()) if (o.side === "buy") mints.add(o.mint);
  return mints.size;
}

function buyCapLamports(c: Coin): bigint {
  if (!hello || c.complete) return 0n;
  const real = BigInt(Math.floor(c.realSol * 1e9));
  return (real * BigInt(hello.caps.max_order_bps_of_real_reserve)) / 10_000n;
}

function recentBuyShare(c: Coin): number {
  let buy = 0;
  let all = 0;
  for (const r of c.recent) {
    all += r.sol;
    if (r.buy) buy += r.sol;
  }
  return all > 0 ? buy / all : 0;
}

function recentBuySol(c: Coin): number {
  let buy = 0;
  for (const r of c.recent) if (r.buy) buy += r.sol;
  return buy;
}

// ---- decision ---------------------------------------------------------------
function decide(batch: Batch): Order[] {
  if (!hello) return [];
  const orders: Order[] = [];
  const slot = batch.slot;
  const maxOrders = hello.caps.max_orders_per_batch;
  const push = (o: Order): boolean => {
    if (orders.length >= maxOrders) return false;
    orders.push(o);
    pending.set(o.client_id, o);
    return true;
  };
  const nextId = (): string => `b${++orderSeq}`;

  // Exits first: freeing a slot matters more than opening a new coin.
  for (const [mint, pos] of positions) {
    const c = coins.get(mint);
    const h = held.get(mint);
    if (!c || !h || h.sellPending || c.complete) continue;
    const tokens = BigInt(pos.token_amount);
    const cost = BigInt(pos.cost_lamports);
    if (tokens <= 0n || cost <= 0n || c.price <= 0) continue;
    const value = Number(tokens) * c.price;
    const ratio = value / Number(cost);
    if (ratio > h.peakRatio) h.peakRatio = ratio;
    const age = slot - h.entrySlot;
    const quiet = slot - c.lastTradeSlot;
    let sellTokens = 0n;
    if (ratio <= STOP_RATIO || age >= TIME_STOP_SLOTS || quiet >= STALE_SLOTS) {
      sellTokens = tokens;
    } else if (h.peakRatio >= TRAIL_ARM_RATIO && ratio <= h.peakRatio * TRAIL_KEEP) {
      sellTokens = tokens;
    } else if (!h.bankedHalf && ratio >= TAKE_HALF_RATIO) {
      sellTokens = tokens / 2n;
      h.bankedHalf = true;
    }
    if (sellTokens > 0n) {
      const o: Order = {
        side: "sell", client_id: nextId(), mint,
        token_amount: sellTokens.toString(), max_slippage_bps: SELL_SLIPPAGE_BPS,
      };
      if (push(o)) h.sellPending = true;
    }
  }

  // Entries: scan this batch's traded mints in event order, best evidence first
  // is unnecessary — the filters are the ranking, and slots are the scarce thing.
  const elapsed = firstSlot >= 0 ? slot - firstSlot : 0;
  const guardrailShort = roundTripMints.size + positions.size < GUARDRAIL_MINTS;
  const relax = elapsed >= RELAX_AFTER_SLOTS && guardrailShort;
  const seenThisBatch = new Set<string>();
  for (const e of batch.events) {
    if (orders.length >= maxOrders) break;
    if (e.event !== "TradeEvent" || seenThisBatch.has(e.mint)) continue;
    seenThisBatch.add(e.mint);
    const c = coins.get(e.mint);
    if (!c || c.complete || c.price <= 0) continue;
    const isHeld = positions.has(e.mint);
    const buyPending = [...pending.values()].some((o) => o.side === "buy" && o.mint === e.mint);
    if (buyPending) continue;
    if (c.buysSent >= MAX_BUYS_PER_MINT) continue;
    if (slot - c.lastBuySlot < ADD_ON_GAP_SLOTS) continue;
    if (!isHeld && committedCount() >= hello.caps.max_open_positions) continue;
    if (c.spentLamports >= MAX_PER_MINT_LAMPORTS) continue;

    const age = c.createdSlot === null ? ENTRY_MAX_AGE_SLOTS + 1 : slot - c.createdSlot;
    const ofPeak = c.peakPrice > 0 ? c.price / c.peakPrice : 0;
    const share = recentBuyShare(c);
    let stake = STAKE_LAMPORTS;
    if (relax && !isHeld && !boughtMints.has(e.mint)) {
      // Guardrail filler: a looser dip-buy, small stake — still no fresh launches.
      if (c.realSol < 8 || c.realSol > 85 || c.trades < 15 || c.buyers.size < 8) continue;
      if (share < 0.6 || ofPeak > 0.7 || ofPeak < 0.2) continue;
      stake = RELAX_STAKE_LAMPORTS;
    } else {
      if (age < ENTRY_MIN_AGE_SLOTS || age > ENTRY_MAX_AGE_SLOTS) continue;
      if (c.realSol < ENTRY_MIN_REAL_SOL || c.realSol > ENTRY_MAX_REAL_SOL) continue;
      if (c.trades < ENTRY_MIN_TRADES || c.buyers.size < ENTRY_MIN_BUYERS) continue;
      if (share < ENTRY_MIN_BUY_SHARE) continue;
      if (recentBuySol(c) < ENTRY_MIN_RECENT_BUY_SOL) continue;
      if (ofPeak > ENTRY_MAX_OF_PEAK || ofPeak < ENTRY_MIN_OF_PEAK) continue;
      // Add-ons only while the coin still looks alive, not on the way down.
      if (isHeld && share < 0.7) continue;
    }
    let amount = buyCapLamports(c);
    if (amount > stake) amount = stake;
    const room = MAX_PER_MINT_LAMPORTS - c.spentLamports;
    if (amount > room) amount = room;
    if (amount < MIN_BUY_LAMPORTS) continue;
    if (freeCash() < amount + txFee()) continue;
    const o: Order = {
      side: "buy", client_id: nextId(), mint: e.mint,
      quote_lamports: amount.toString(), max_slippage_bps: BUY_SLIPPAGE_BPS,
    };
    if (push(o)) {
      c.buysSent += 1;
      c.spentLamports += amount;
      c.lastBuySlot = slot;
      if (!held.has(e.mint)) {
        held.set(e.mint, { entrySlot: slot, peakRatio: 1, bankedHalf: false, sellPending: false });
      }
    }
  }
  return orders;
}

// ---- batch intake -------------------------------------------------------------
function applyBatch(batch: Batch): void {
  if (firstSlot < 0) firstSlot = batch.slot;
  for (const f of batch.fills) {
    pending.delete(f.client_id);
    const h = held.get(f.mint);
    if (h && f.side === "sell") h.sellPending = false;
    if (f.status === "filled" && f.side === "buy") boughtMints.add(f.mint);
    if (f.status === "filled" && f.side === "sell" && boughtMints.has(f.mint)) {
      roundTripMints.add(f.mint);
    }
  }
  cash = BigInt(batch.account.cash_lamports);
  positions = new Map(batch.account.positions.map((p) => [p.mint, p]));
  for (const mint of [...held.keys()]) {
    if (!positions.has(mint) && ![...pending.values()].some((o) => o.mint === mint)) {
      held.delete(mint);
    }
  }
  for (const m of batch.marks) {
    const c = coin(m.mint, m.slot);
    setReserves(c, m.virtual_quote_reserves, m.virtual_token_reserves, m.real_quote_reserves);
  }
  for (const e of batch.events) {
    const c = coin(e.mint, e.slot);
    if (e.event === "CreateEvent") {
      c.createdSlot = e.slot;
      setReserves(c, e.virtual_quote_reserves, e.virtual_token_reserves, undefined);
      c.realSol = 0;
    } else if (e.event === "TradeEvent") {
      setReserves(c, e.virtual_quote_reserves, e.virtual_token_reserves, e.real_quote_reserves);
      c.trades += 1;
      c.lastTradeSlot = e.slot;
      const sol = e.sol_amount ? Number(e.sol_amount) / 1e9 : 0;
      c.recent.push({ buy: e.is_buy === true, sol });
      if (c.recent.length > 24) c.recent.shift();
      if (e.is_buy && e.user) c.buyers.add(e.user);
    } else if (e.event === "CompleteEvent") {
      c.complete = true;
    }
  }
}

// ---- line loop ------------------------------------------------------------------
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let nl = buffer.indexOf("\n");
  while (nl >= 0) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    nl = buffer.indexOf("\n");
    if (!line) continue;
    const msg = JSON.parse(line) as { type?: string };
    if (msg.type === "hello") {
      hello = msg as unknown as Hello;
      cash = BigInt(hello.capital.lamports);
    } else if (msg.type === "batch") {
      const batch = msg as unknown as Batch;
      applyBatch(batch);
      const orders = decide(batch);
      process.stdout.write(JSON.stringify({ type: "reply", seq: batch.seq, orders }) + "\n");
    } else if (msg.type === "done") {
      process.exit(0);
    }
  }
});
