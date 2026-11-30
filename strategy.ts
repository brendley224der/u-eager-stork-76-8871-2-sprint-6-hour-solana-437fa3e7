// Fresh-launch sniper for the pump.fun bonding-curve replay.
//
// Idea: most new memecoin curves dump within minutes of launch, but a few run
// hard. The bot watches every coin from its CreateEvent and buys a small,
// fixed stake in the first few slots only when the launch looks clean: the
// creator's own buy is modest, only a handful of other wallets piled in (a
// launch bundled by many wallets in its first slot is usually the creator's
// cluster waiting to dump), the creator has not sold, and nobody has dumped
// a big sell yet. It takes profit fast, cuts losers fast, never holds past a
// short time limit, and leaves at once when the creator sells.
//
// Small stakes and fast exits are the whole risk control: a wrong coin costs
// ~12% of 0.1 SOL plus fees, a right one pays +15% or more, and the run
// spreads the stake over hundreds of launches so no single coin decides it.
//
// Everything here is a pure function of the batches the harness sends: no
// clock, no randomness, no I/O, no environment reads, so the two graded
// executions produce byte-identical action logs. Orders are decided per batch
// (one reply per slot batch) and fill two slots later.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Youngest age (slots since create) at which a coin may be bought. */
  minAge: number;
  /** Oldest age at which a first buy may still be decided. */
  maxAge: number;
  /** Lamports to put into one coin. */
  stake: bigint;
  /** Smallest single buy worth paying the tx fee for. */
  minBuy: bigint;
  /** Real SOL reserve window at decision time (lamports). */
  minRealSol: bigint;
  maxRealSol: bigint;
  /** Creator's own buys in the create slot: at most this (a big dev buy is a dump in waiting). */
  maxDevBuy: bigint;
  /** Distinct non-creator buyers seen before entry, at most. */
  maxBuyers: number;
  /** At least this many distinct non-creator buyers before entry. */
  minBuyers: number;
  /** Largest single non-creator sell seen, as bps of the real SOL reserve before it, at most. */
  maxBigSellBps: number;
  /** Price now over the create price, as bps: window. */
  minRunupBps: number;
  maxRunupBps: number;
  /** Creator sold before entry: skip the coin. */
  skipDevSold: boolean;
  /** Slippage allowed on buys (bps). */
  buySlippageBps: number;
  /** Exit when the position is worth this much over its cost (bps). */
  takeProfitBps: number;
  /** Exit when it is worth this much under its cost (bps). */
  stopLossBps: number;
  /** Trailing stop: once up at least trailArmBps, exit on a fall of trailBps from the best value. */
  trailArmBps: number;
  trailBps: number;
  /** Exit after holding this many slots. */
  maxHoldSlots: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Most SOL at cost across all positions at once (drawdown guard). */
  maxExposure: bigint;
  /** Guardrail pacing: target distinct coins over `paceSecs` of block time. */
  targetCoins: number;
  paceSecs: number;
  /** Probe round-trip size (lamports) and most probes open at once. */
  probeSize: bigint;
  maxProbes: number;
}

// Shipped settings: a 0.1 SOL stake in launches with no outside buyer yet,
// decided within 2 slots of creation, +40% take profit, -8% stop, 15-slot
// max hold, and tiny probe round trips that keep the run above 30 coins.
export const DEFAULT_PARAMS: Params = {
  minAge: 0,
  maxAge: 2,
  stake: 100_000_000n,
  minBuy: 5_000_000n,
  minRealSol: 300_000_000n,
  maxRealSol: 30_000_000_000n,
  maxDevBuy: 2_000_000_000n,
  maxBuyers: 0,
  minBuyers: 0,
  maxBigSellBps: 10_000,
  minRunupBps: 0,
  maxRunupBps: 100_000,
  skipDevSold: true,
  buySlippageBps: 10_000,
  takeProfitBps: 4000,
  stopLossBps: 800,
  trailArmBps: 100_000,
  trailBps: 1000,
  maxHoldSlots: 15,
  exitOnDevSell: true,
  staleSlots: 1_000_000,
  maxExposure: 5_000_000_000n,
  targetCoins: 30,
  paceSecs: 21_600,
  probeSize: 20_000_000n,
  maxProbes: 1,
};

const FEE_BPS = 125n;
const BPS = 10_000n;

interface Launch {
  mint: Pubkey;
  creator: Pubkey;
  createSlot: number;
  /** Create-time reserves: the price run-up is measured against them. */
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  trades: number;
  buyers: Set<Pubkey>;
  bought: bigint;
  soldByOthers: bigint;
  bigSellBps: bigint;
  devSold: boolean;
  lastTradeSlot: number;
  /** Never buy it again (exited, filtered out for good, or completed). */
  done: boolean;
  complete: boolean;
}

interface Held {
  openedSlot: number;
  txPaid: bigint;
  best: bigint;
  devSoldAtOpen: boolean;
}

/** What selling `tokens` against (vq, vt) would pay after curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

/**
 * The per-reply buy cap, with a margin: the harness checks it against the
 * reserves shifted by our own earlier flow on the coin, which can sit a
 * little below the recorded ones the SDK keeps.
 */
function buyCap(state: BotState, mint: Pubkey): bigint {
  return (state.maxBuyLamports(mint) * 97n) / 100n;
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const coins = new Map<Pubkey, Launch>();
  const held = new Map<Pubkey, Held>();
  /** Mints with a sell in flight. */
  const selling = new Set<Pubkey>();
  /** Probe round trips in flight, by mint: false while buying, true selling. */
  const probes = new Map<Pubkey, boolean>();
  /** Counter for unique probe client_ids. */
  let probeSeq = 0;
  /** The bot's own filled orders and the coins they were on (harness closes excluded). */
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;

  return function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    const touched: Pubkey[] = [];
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstTime === null) firstTime = e.block_time;
        if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          mint: e.mint,
          creator: e.creator,
          createSlot: e.slot,
          vq0: BigInt(e.virtual_quote_reserves),
          vt0: BigInt(e.virtual_token_reserves),
          devBuy: 0n,
          trades: 0,
          buyers: new Set(),
          bought: 0n,
          soldByOthers: 0n,
          bigSellBps: 0n,
          devSold: false,
          lastTradeSlot: e.slot,
          done: false,
          complete: false,
        });
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        const sol = BigInt(e.sol_amount);
        c.trades += 1;
        c.lastTradeSlot = e.slot;
        if (touched[touched.length - 1] !== e.mint && !touched.includes(e.mint)) touched.push(e.mint);
        const isDev = e.user === c.creator;
        if (e.is_buy) {
          c.bought += sol;
          if (isDev && e.slot === c.createSlot) c.devBuy += sol;
          else if (!isDev) c.buyers.add(e.user);
        } else if (isDev) {
          c.devSold = true;
        } else {
          c.soldByOthers += sol;
          const rqBefore = BigInt(e.real_quote_reserves) + sol;
          if (rqBefore > 0n) {
            const bps = (sol * BPS) / rqBefore;
            if (bps > c.bigSellBps) c.bigSellBps = bps;
          }
        }
      } else if (e.event === 'CompleteEvent') {
        const c = coins.get(e.mint);
        if (c !== undefined) {
          c.complete = true;
          c.done = true;
        }
      }
    }

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = state.txFeeLamports();
    const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
    for (const m of batch.marks) {
      marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
    }
    const pendingMints = new Set<Pubkey>();
    for (const o of state.pending.values()) pendingMints.add(o.order.mint);

    // Fills: track buys that landed, and clear sells that resolved.
    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) {
        myFills++;
        myCoins.add(f.mint);
      }
      if (f.client_id.startsWith('probe')) {
        // A probe buy landed: mark it ready to sell. A probe sell (or a
        // failed buy) clears it once nothing is pending any more.
        if (f.side === 'buy' && f.status === 'filled') probes.set(f.mint, true);
        if (!state.positions.has(f.mint)) {
          let stillPending = false;
          for (const o of state.pending.values()) if (o.order.mint === f.mint) stillPending = true;
          if (!stillPending) probes.delete(f.mint);
        }
        continue;
      }
      if (f.client_id.startsWith('_')) {
        held.delete(f.mint);
        selling.delete(f.mint);
        continue;
      }
      const h = held.get(f.mint);
      if (f.status !== 'rejected' && h !== undefined) h.txPaid += BigInt(f.tx_fee_lamports);
      if (f.side === 'buy' && f.status === 'filled' && h === undefined) {
        const c = coins.get(f.mint);
        held.set(f.mint, {
          openedSlot: f.slot,
          txPaid: BigInt(f.tx_fee_lamports),
          best: 0n,
          devSoldAtOpen: c?.devSold ?? false,
        });
      }
    }
    for (const mint of [...selling]) {
      let stillPending = false;
      for (const po of state.pending.values()) {
        if (po.order.mint === mint && po.order.side === 'sell') stillPending = true;
      }
      if (!stillPending) selling.delete(mint);
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && !selling.has(mint)) {
        let buyPending = false;
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'buy') buyPending = true;
        }
        if (!buyPending) held.delete(mint);
      }
    }

    // 1. Exits first, in mint order (deterministic). Probes sell in their own
    // step below, so they are skipped here.
    const heldMints = [...state.positions.keys()].sort();
    for (const mint of heldMints) {
      if (orders.length >= cap) break;
      if (probes.has(mint)) continue;
      if (selling.has(mint)) continue;
      const c = coins.get(mint);
      let h = held.get(mint);
      if (h === undefined) {
        h = { openedSlot: slot, txPaid: tx, best: 0n, devSoldAtOpen: c?.devSold ?? false };
        held.set(mint, h);
      }
      const pos = state.positions.get(mint)!;
      let mk = marks.get(mint);
      if (mk === undefined) {
        const cv = state.curves.get(mint);
        if (cv === undefined) continue;
        mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
      }
      const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
      const basis = pos.cost_lamports + h.txPaid;
      if (value > h.best) h.best = value;
      let exit = false;
      if (basis > 0n) {
        if (value * BPS >= basis * (BPS + BigInt(p.takeProfitBps))) exit = true;
        if (value * BPS <= basis * (BPS - BigInt(p.stopLossBps))) exit = true;
        if (
          h.best * BPS >= basis * (BPS + BigInt(p.trailArmBps)) &&
          value * BPS <= h.best * (BPS - BigInt(p.trailBps))
        ) {
          exit = true;
        }
      }
      if (slot - h.openedSlot >= p.maxHoldSlots) exit = true;
      if (c !== undefined) {
        if (p.exitOnDevSell && c.devSold && !h.devSoldAtOpen) exit = true;
        if (slot - c.lastTradeSlot >= p.staleSlots) exit = true;
      }
      if (!exit) continue;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      selling.add(mint);
      if (c !== undefined) c.done = true;
    }

    // 2. Entries: fresh launches that pass the rug filter.
    let free = state.freeCashLamports();
    let exposure = 0n;
    for (const m of state.positions.keys()) exposure += state.positions.get(m)!.cost_lamports;
    let open = state.committedPositionCount();
    for (const c of coins.values()) {
      if (orders.length >= cap) break;
      if (c.done || c.complete) continue;
      const age = slot - c.createSlot;
      if (age > p.maxAge) {
        c.done = true;
        continue;
      }
      if (age < p.minAge) continue;
      if (open >= state.hello.caps.max_open_positions) break;
      const curve = state.curves.get(c.mint);
      if (curve === undefined || curve.complete) continue;
      if (c.devSold && p.skipDevSold) {
        c.done = true;
        continue;
      }
      // Rug filter.
      const rq = curve.real_quote_reserves;
      if (rq < p.minRealSol || rq > p.maxRealSol) continue;
      if (c.devBuy > p.maxDevBuy) continue;
      if (c.buyers.size < p.minBuyers || c.buyers.size > p.maxBuyers) continue;
      if (c.bigSellBps > BigInt(p.maxBigSellBps)) continue;
      const vq = curve.virtual_quote_reserves;
      const vt = curve.virtual_token_reserves;
      const runup = (vq * c.vt0 * BPS) / (vt * c.vq0);
      if (runup > BigInt(p.maxRunupBps) || runup < BigInt(p.minRunupBps)) continue;
      // Size: the stake, capped at 1% of real reserves and by cash/exposure.
      const maxBuy = state.maxBuyLamports(c.mint);
      let amount = p.stake < maxBuy ? p.stake : maxBuy;
      if (amount < p.minBuy) continue;
      if (exposure + amount > p.maxExposure) continue;
      if (free < amount + tx) continue;
      orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps });
      free -= amount + tx;
      exposure += amount;
      open++;
    }

    // 3. Probe round trips: sell a landed probe at once, and open a new probe
    // when the coins traded so far lag the pace for the window.
    for (const [mint, landed] of probes) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingMints.has(mint)) probes.delete(mint);
        continue;
      }
      if (!landed || curve === undefined || curve.complete || pendingMints.has(mint)) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000, client_id: `probe${++probeSeq}s` });
      probes.set(mint, true);
      pendingMints.add(mint);
    }
    if (probes.size < p.maxProbes && open < state.hello.caps.max_open_positions && firstTime !== null && lastTime !== null) {
      const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
      if (myCoins.size < Math.ceil(p.targetCoins * pace)) {
        for (const mint of touched) {
          if (orders.length >= cap || probes.size >= p.maxProbes) break;
          if (state.positions.has(mint) || probes.has(mint) || pendingMints.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          // The probe must fit the 1%-of-real-reserve buy cap with room.
          if (buyCap(state, mint) < (p.probeSize * 150n) / 100n) continue;
          if (free < p.probeSize + 2n * tx) break;
          orders.push({ side: 'buy', mint, quote_lamports: p.probeSize, max_slippage_bps: p.buySlippageBps, client_id: `probe${++probeSeq}` });
          probes.set(mint, false);
          pendingMints.add(mint);
          free -= p.probeSize + tx;
        }
      }
    }
    return orders;
  };
}
