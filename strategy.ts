// Dawn Runner: a launch sniper that lets winners run, for agent-fun/replay/v2.
//
// Every coin is watched from its CreateEvent. In its first slots the bot reads the opening
// tape: how big the creator's own buy was, how many other wallets piled in with it, whether
// the creator has already sold, and how much real SOL the curve holds. It buys only launches
// that pass the filter, then holds with a trailing stop instead of a fixed take-profit: once
// the position is up trailArmBps the stop trails trailBps below the best value, so a runner
// can pay for many small losers. Losers are cut at a hard stop, and every position has a
// maximum hold; a creator sale while held exits at once.
//
// Why this shape: on the dev window the fixed take-profit pilots cap their upside (a +15%
// ceiling throws away the runners) while paying the full downside plus curve fees on every
// round trip, so they bleed slowly. A trailing stop keeps the upside open and the downside
// bounded, which is what a skewed launch distribution rewards. Stakes are small and many
// coins are traded, so no single rug can hurt the book and the 20-mint guardrail is met
// many times over.
//
// A pure function of the batches the harness sends: no clock, no randomness, no I/O, so the
// two graded executions produce byte-identical action logs.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Youngest age (slots since create) at which a coin may be bought. */
  minAge: number;
  /** Oldest age at which a first buy may still be decided. */
  maxAge: number;
  /** Lamports to aim for per coin in total (each reply is still capped at 1% of real SOL). */
  stakeLamports: bigint;
  /** Smallest single buy worth paying the tx fee for. */
  minBuyLamports: bigint;
  /** Real SOL reserve window at decision time (lamports). */
  minRealSol: bigint;
  maxRealSol: bigint;
  /** Creator's own buys in the create slot: at most this (lamports). */
  maxDevBuy: bigint;
  /** Creator's own buys in the create slot: at least this (lamports) — skin in the game. */
  minDevBuy: bigint;
  /** Distinct non-creator buyers seen before entry, at least. */
  minBuyers: number;
  /** Distinct non-creator buyers seen before entry, at most. */
  maxBuyers: number;
  /** Trades seen before entry, at least. */
  minTrades: number;
  /** Price now over the create price, as bps: at least this. */
  minRunupBps: number;
  /** Price now over the create price, as bps: at most this. */
  maxRunupBps: number;
  /** The recent-flow window (slots) and what it must show (lamports, may be negative). */
  flowWindow: number;
  minFlowLamports: bigint;
  /** Creator sold before entry: skip the coin. */
  skipDevSold: boolean;
  /** Slippage allowed on buys and sells (bps). */
  buySlippageBps: number;
  sellSlippageBps: number;
  /** Exit when the position is worth this much under its cost (bps). */
  stopBps: number;
  /** Trailing stop: once up at least trailArmBps, exit on a fall of trailBps from the best value. */
  trailArmBps: number;
  trailBps: number;
  /** Exit when the position is worth this much over its cost (bps): a high ceiling. */
  takeProfitBps: number;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Most new entries per reply. */
  maxEntriesPerBatch: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 0,
  maxAge: 3,
  stakeLamports: 100_000_000n,
  minBuyLamports: 5_000_000n,
  minRealSol: 2_000_000_000n,
  maxRealSol: 30_000_000_000n,
  maxDevBuy: 2_500_000_000n,
  minDevBuy: 0n,
  minBuyers: 1,
  maxBuyers: 2,
  minTrades: 2,
  minRunupBps: 0,
  maxRunupBps: 20_000,
  flowWindow: 10,
  minFlowLamports: -1_000_000_000_000n,
  skipDevSold: true,
  buySlippageBps: 10_000,
  sellSlippageBps: 10_000,
  stopBps: 600,
  trailArmBps: 500,
  trailBps: 700,
  takeProfitBps: 10_000,
  maxHold: 50,
  exitOnDevSell: true,
  staleSlots: 600,
  maxEntriesPerBatch: 4,
};

const BPS = 10_000n;
const CURVE_FEE_BPS = 125n;

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: string;
}

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  /** Create-time reserves: the price run-up is measured against them. */
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  devSold: boolean;
  trades: number;
  buyers: Set<Pubkey>;
  buySol: bigint;
  sellSol: bigint;
  lastTradeSlot: number;
  ticks: Tick[];
}

interface Held {
  mint: Pubkey;
  opened: number;
  /** Best liquidation value seen (lamports). */
  peakValue: bigint;
  /** Cost of the tokens still held (lamports, fees included). */
  cost: bigint;
  /** A sell is in flight: do not send another. */
  exiting: boolean;
  lastTradeSlot: number;
}

/**
 * What selling `tokens` would pay, curve fees deducted, against the reserves the harness
 * marks for the mint. The bonding curve is a constant product: selling t tokens out of
 * (vq, vt) returns t * vq / (vt + t) quote, capped at the real reserve.
 */
function liquidationValue(vq: bigint, vt: bigint, rq: bigint, tokens: bigint): bigint {
  if (tokens <= 0n || vt + tokens === 0n) return 0n;
  let q = (tokens * vq) / (vt + tokens);
  if (q > rq) q = rq;
  const fee = (q * CURVE_FEE_BPS + BPS - 1n) / BPS;
  return q > fee ? q - fee : 0n;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  // Coerce lamport params to bigint: JSON overrides arrive as numbers, and mixing a
  // number into bigint arithmetic throws. BigInt() is a no-op on a bigint.
  const stakeLamports = BigInt(p.stakeLamports);
  const minBuyLamports = BigInt(p.minBuyLamports);
  const minRealSol = BigInt(p.minRealSol);
  const maxRealSol = BigInt(p.maxRealSol);
  const maxDevBuy = BigInt(p.maxDevBuy);
  const minDevBuy = BigInt(p.minDevBuy);
  const minFlowLamports = BigInt(p.minFlowLamports);
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Coins that have been exited and are cooling off, by mint: slot until which to ignore. */
  const cooled = new Map<Pubkey, number>();

  const coinOf = (mint: Pubkey): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = {
        mint,
        createSlot: -1,
        creator: '',
        vq0: 0n,
        vt0: 0n,
        devBuy: 0n,
        devSold: false,
        trades: 0,
        buyers: new Set(),
        buySol: 0n,
        sellSol: 0n,
        lastTradeSlot: -1,
        ticks: [],
      };
      coins.set(mint, c);
    }
    return c;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const tx = state.txFeeLamports();

      // Fold this batch's events into the per-coin tape.
      const touched: Pubkey[] = [];
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const c = coinOf(e.mint);
          c.createSlot = e.slot;
          c.creator = e.creator;
          c.vq0 = BigInt(e.virtual_quote_reserves);
          c.vt0 = BigInt(e.virtual_token_reserves);
        } else if (e.event === 'TradeEvent') {
          const c = coinOf(e.mint);
          const sol = BigInt(e.sol_amount);
          c.trades++;
          c.lastTradeSlot = e.slot;
          if (e.is_buy) {
            c.buySol += sol;
            if (e.user === c.creator) c.devBuy += sol;
            else c.buyers.add(e.user);
          } else {
            c.sellSol += sol;
            if (e.user === c.creator) c.devSold = true;
          }
          c.ticks.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
          if (c.ticks.length > 200) c.ticks.splice(0, c.ticks.length - 200);
          if (touched[touched.length - 1] !== e.mint) touched.push(e.mint);
        } else if (e.event === 'CompleteEvent') {
          const c = coins.get(e.mint);
          if (c !== undefined) c.lastTradeSlot = e.slot;
        }
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const pendingMints = new Set<Pubkey>();
      for (const o of state.pending.values()) pendingMints.add(o.order.mint);

      // Mark the latest reserves for held coins, from the batch marks (fall back to the curve).
      const markOf = (mint: Pubkey): { vq: bigint; vt: bigint; rq: bigint } | undefined => {
        for (const m of batch.marks) {
          if (m.mint === mint) {
            return { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves), rq: BigInt(m.real_quote_reserves) };
          }
        }
        const curve = state.curves.get(mint);
        if (curve === undefined) return undefined;
        return { vq: curve.virtual_quote_reserves, vt: curve.virtual_token_reserves, rq: curve.real_quote_reserves };
      };

      // 1. Exits on held positions, in mint order (deterministic).
      const heldMints = [...held.keys()].sort();
      for (const mint of heldMints) {
        if (orders.length >= cap) break;
        const h = held.get(mint)!;
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingMints.has(mint)) {
            held.delete(mint);
            cooled.set(mint, now + 300);
          }
          continue;
        }
        if (curve === undefined || curve.complete || h.exiting) continue;
        const mk = markOf(mint);
        if (mk === undefined) continue;
        const value = liquidationValue(mk.vq, mk.vt, mk.rq, pos.token_amount);
        if (value > h.peakValue) h.peakValue = value;
        const cost = pos.cost_lamports;
        h.cost = cost;
        const c = coins.get(mint);
        const devSold = c !== undefined && c.devSold;
        const stale = c !== undefined && c.lastTradeSlot >= 0 && now - c.lastTradeSlot > p.staleSlots;
        const gainBps = cost > 0n ? ((value - cost) * BPS) / cost : 0n;
        const trailArmed = gainBps >= BigInt(p.trailArmBps);
        const trailHit = trailArmed && h.peakValue > 0n && value < (h.peakValue * (BPS - BigInt(p.trailBps))) / BPS;
        const stopHit = gainBps <= -BigInt(p.stopBps);
        const tpHit = gainBps >= BigInt(p.takeProfitBps);
        const tooOld = now - h.opened > p.maxHold;
        const exit = stopHit || trailHit || tpHit || tooOld || (p.exitOnDevSell && devSold) || stale;
        if (!exit) continue;
        if (pendingMints.has(mint)) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: p.sellSlippageBps });
        h.exiting = true;
      }

      // A sell that resolved (or failed) clears the exiting flag; a closed position drops out.
      for (const f of batch.fills) {
        const h = held.get(f.mint);
        if (h === undefined) continue;
        if (f.side === 'sell') {
          h.exiting = false;
          if (!state.positions.has(f.mint)) {
            held.delete(f.mint);
            cooled.set(f.mint, now + 300);
          }
        }
      }

      // 2. New entries on coins that traded this batch, in event order (deterministic).
      let entries = 0;
      let open = state.committedPositionCount();
      for (const mint of touched) {
        if (orders.length >= cap || entries >= p.maxEntriesPerBatch) break;
        if (open >= state.hello.caps.max_open_positions) break;
        if (state.positions.has(mint) || held.has(mint) || pendingMints.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const c = coins.get(mint)!;
        if (c.createSlot < 0) continue;
        const age = now - c.createSlot;
        if (age < p.minAge || age > p.maxAge) continue;
        const cool = cooled.get(mint);
        if (cool !== undefined && now < cool) continue;
        if (p.skipDevSold && c.devSold) continue;
        if (c.devBuy > maxDevBuy || c.devBuy < minDevBuy) continue;
        if (c.buyers.size > p.maxBuyers || c.buyers.size < p.minBuyers) continue;
        if (c.trades < p.minTrades) continue;
        const rq = curve.real_quote_reserves;
        if (rq < minRealSol || rq > maxRealSol) continue;
        // Price run-up since creation.
        if (c.vt0 > 0n && curve.virtual_token_reserves > 0n) {
          const priceNow = (curve.virtual_quote_reserves * 1_000_000n) / curve.virtual_token_reserves;
          const price0 = (c.vq0 * 1_000_000n) / c.vt0;
          if (price0 > 0n) {
            const runupBps = ((priceNow - price0) * BPS) / price0;
            if (runupBps > BigInt(p.maxRunupBps) || runupBps < BigInt(p.minRunupBps)) continue;
          }
        }
        // Recent net flow over the flow window.
        let net = 0n;
        for (let i = c.ticks.length - 1; i >= 0; i--) {
          const t = c.ticks[i]!;
          if (t.slot <= now - p.flowWindow) break;
          net += t.isBuy ? t.sol : -t.sol;
        }
        if (net < minFlowLamports) continue;
        // Size: the stake, capped by the 1%-of-real-reserve per-reply cap (with a margin).
        const sizeCap = (state.maxBuyLamports(mint) * 97n) / 100n;
        let amount = stakeLamports;
        if (amount > sizeCap) amount = sizeCap;
        if (amount < minBuyLamports) continue;
        if (state.freeCashLamports() - amount - tx < 0n) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps });
        held.set(mint, { mint, opened: now, peakValue: 0n, cost: 0n, exiting: false, lastTradeSlot: now });
        entries++;
        open++;
      }
      return orders;
    },
  };
}
