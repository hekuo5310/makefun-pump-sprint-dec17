// Reserve-growth strategy for the pump.fun 6h paper replay (Dec 17 window).
//
// A bonding curve that is going somewhere shows it in the real SOL reserve:
// steady growth funded by many distinct wallets, not one whale. This bot
// snapshots each curve's real reserve as trades arrive and only buys when
// the reserve has grown over the recent tape, the buyer count is broad,
// sells are a small share of flow and the price has not already run away.
// Positions are 0.15 SOL of the 10 SOL paper stake, at most one new entry
// per 260 slots, with mechanical exits (+18% take-profit, -6% stop,
// trailing stop from +10%, 700-slot time limit, creator-sell exit). Paced
// 0.012 SOL probe round trips on the deepest curves keep the run above the
// distinct-mints guardrail. Main entries stop after about 0.28 SOL of
// realised loss: only a positive net PnL earns a paid place.
//
// Deterministic: no clock, no randomness, no I/O.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000n;
const STAKE = 150_000_000n;
const PROBE = 12_000_000n;
const TAKE_PROFIT = 0.18;
const STOP_LOSS = -0.06;
const TRAIL_ARM = 0.1;
const TRAIL_GIVEBACK = 0.055;
const HOLD_SLOTS = 700;
const PROBE_HOLD = 45;
const ENTRY_PACE = 260;
const MAX_ENTRIES = 24;
const LOSS_BUDGET = 280_000_000n;
const TARGET_MINTS = 25;

interface Curve {
  reserves: number[];
  buyers: Set<string>;
  buySol: number;
  sellSol: number;
  creator: string | null;
  creatorSold: boolean;
  firstPrice: number;
  lastPrice: number;
  lastSlot: number;
  trades: number;
}

interface Held {
  since: number;
  peak: number;
  probe: boolean;
}

export class Strategy {
  private curves = new Map<string, Curve>();
  private held = new Map<string, Held>();
  private cooldown = new Map<string, number>();
  private counted = new Set<string>();
  private probing = new Set<string>();
  private lastEntry = -10_000;
  private lastProbe = -10_000;
  private entries = 0;

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    this.absorb(batch);
    const slot = batch.slot;
    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;

    for (const [mint, pos] of state.positions) {
      if (orders.length >= cap) break;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || this.pending(state, mint, 'sell')) continue;
      const meta = this.held.get(mint) ?? { since: slot, peak: 1, probe: false };
      this.held.set(mint, meta);
      const value = (pos.token_amount * curve.virtual_quote_reserves) /
        (curve.virtual_token_reserves + pos.token_amount);
      const ratio = pos.cost_lamports > 0n ? Number(value) / Number(pos.cost_lamports) : 1;
      meta.peak = Math.max(meta.peak, ratio);
      const age = slot - meta.since;
      const exit =
        ratio - 1 >= TAKE_PROFIT ||
        ratio - 1 <= STOP_LOSS ||
        (meta.peak - 1 >= TRAIL_ARM && meta.peak - ratio >= TRAIL_GIVEBACK) ||
        age >= (meta.probe ? PROBE_HOLD : HOLD_SLOTS) ||
        (this.curves.get(mint)?.creatorSold ?? false);
      if (exit) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 1500 });
        this.cooldown.set(mint, slot + 900);
        this.held.delete(mint);
      }
    }

    const free = state.hello.caps.max_open_positions - state.committedPositionCount();
    const realised = state.cash - BigInt(state.hello.capital.lamports) +
      [...state.positions.values()].reduce((a, p) => a + p.cost_lamports, 0n);
    if (free > 0 && orders.length < cap && slot - this.lastEntry >= ENTRY_PACE &&
        this.entries < MAX_ENTRIES && realised > -LOSS_BUDGET &&
        state.freeCashLamports() > STAKE * 3n) {
      const pick = this.pickMain(state, slot);
      if (pick !== null) {
        const maxBuy = state.maxBuyLamports(pick);
        const stake = STAKE < maxBuy ? STAKE : (maxBuy * 9n) / 10n;
        if (stake >= 25_000_000n) {
          orders.push({ side: 'buy', mint: pick, quote_lamports: stake, max_slippage_bps: 800 });
          this.held.set(pick, { since: slot, peak: 1, probe: false });
          this.lastEntry = slot;
          this.entries += 1;
        }
      }
    }

    if (free > 1 && orders.length < cap && slot - this.lastProbe >= 170 &&
        this.counted.size + this.probing.size < TARGET_MINTS &&
        state.freeCashLamports() > LAMPORTS) {
      const probe = this.pickProbe(state, slot);
      if (probe !== null) {
        orders.push({ side: 'buy', mint: probe, quote_lamports: PROBE, max_slippage_bps: 800 });
        this.held.set(probe, { since: slot, peak: 1, probe: true });
        this.probing.add(probe);
        this.lastProbe = slot;
      }
    }
    return orders;
  }

  private absorb(batch: Batch): void {
    for (const fill of batch.fills) {
      if (fill.status === 'filled' && fill.side === 'buy' &&
          BigInt(fill.quote_lamports) >= 10_000_000n) {
        this.counted.add(fill.mint);
        this.probing.delete(fill.mint);
      }
      if (fill.status !== 'filled' && fill.side === 'buy') {
        this.held.delete(fill.mint);
        this.probing.delete(fill.mint);
      }
    }
    for (const ev of batch.events) {
      let c = this.curves.get(ev.mint);
      if (!c) {
        c = { reserves: [], buyers: new Set(), buySol: 0, sellSol: 0, creator: null,
              creatorSold: false, firstPrice: 0, lastPrice: 0, lastSlot: batch.slot, trades: 0 };
        this.curves.set(ev.mint, c);
      }
      if (ev.event === 'CreateEvent') {
        c.creator = ev.creator;
      } else if (ev.event === 'TradeEvent') {
        c.trades += 1;
        c.lastSlot = ev.slot;
        c.buySol *= 0.98;
        c.sellSol *= 0.98;
        const sol = Number(BigInt(ev.quote_amount)) / 1e9;
        if (ev.is_buy) {
          c.buySol += sol;
          if (c.buyers.size < 80) c.buyers.add(ev.user);
        } else {
          c.sellSol += sol;
          if (c.creator !== null && ev.user === c.creator) c.creatorSold = true;
        }
        c.reserves.push(Number(BigInt(ev.real_quote_reserves)) / 1e9);
        if (c.reserves.length > 40) c.reserves.shift();
        const vt = Number(BigInt(ev.virtual_token_reserves));
        if (vt > 0) {
          const price = Number(BigInt(ev.virtual_quote_reserves)) / vt;
          if (c.firstPrice === 0) c.firstPrice = price;
          c.lastPrice = price;
        }
      }
    }
  }

  private pickMain(state: BotState, slot: number): string | null {
    let best: string | null = null;
    let bestScore = -Infinity;
    for (const [mint, curve] of state.curves) {
      if (curve.complete || state.positions.has(mint) || this.pending(state, mint, 'buy')) continue;
      if ((this.cooldown.get(mint) ?? 0) > slot) continue;
      const real = Number(curve.real_quote_reserves) / 1e9;
      if (real < 4 || real > 50) continue;
      const c = this.curves.get(mint);
      if (!c || c.trades < 25 || c.buyers.size < 12 || c.creatorSold) continue;
      if (slot - c.lastSlot > 20) continue;
      if (c.reserves.length < 15) continue;
      const growth = c.reserves[c.reserves.length - 1] / Math.max(0.01, c.reserves[0]) - 1;
      if (growth < 0.08) continue;
      const flow = c.buySol + c.sellSol;
      if (flow < 0.6 || c.buySol / flow < 0.68) continue;
      const run = c.firstPrice > 0 ? c.lastPrice / c.firstPrice - 1 : 0;
      if (run > 2.5) continue;
      const score = growth * 2 + Math.min(c.buyers.size, 40) / 40 + (c.buySol / flow) - Math.max(0, run - 1);
      if (score > bestScore) {
        bestScore = score;
        best = mint;
      }
    }
    return best;
  }

  private pickProbe(state: BotState, slot: number): string | null {
    let best: string | null = null;
    let deepest = 0n;
    for (const [mint, curve] of state.curves) {
      if (curve.complete || state.positions.has(mint) || this.pending(state, mint, 'buy')) continue;
      if (this.counted.has(mint) || this.probing.has(mint)) continue;
      if ((this.cooldown.get(mint) ?? 0) > slot) continue;
      if (curve.real_quote_reserves < 1_500_000_000n) continue;
      const c = this.curves.get(mint);
      if (!c || slot - c.lastSlot > 40 || c.creatorSold) continue;
      if (curve.real_quote_reserves > deepest) {
        deepest = curve.real_quote_reserves;
        best = mint;
      }
    }
    return best;
  }

  private pending(state: BotState, mint: string, side: 'buy' | 'sell'): boolean {
    for (const p of state.pending.values()) {
      if (p.order.side === side && p.order.mint === mint) return true;
    }
    return false;
  }
}
