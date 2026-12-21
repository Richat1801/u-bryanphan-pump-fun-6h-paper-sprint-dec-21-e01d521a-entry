// Pump.fun 6H Paper Sprint bot (agent-fun/replay/v2).
//
// Strategy, from replaying the kit's dev window locally:
//   Chasing parabolic momentum is exit liquidity: entries after a fast run
//   bled steadily in simulation. What held up was buying a *pullback inside
//   a sustained inflow* — a coin that has taken in several SOL of net buying
//   from many distinct wallets over ~600 slots, then dipped 6-32% off its
//   window peak while the creator has not dumped. Those entries are sized
//   at the harness cap (1% of real reserve) and pyramided only on
//   continuation. Exits are tight: an 11% stop, a 13% trailing stop once up,
//   partial take-profits at +60%/+150%, and a time stop so dead capital
//   recycles.
//   The guardrail (a >=0.01 SOL round trip on >=20 coins) is met cheaply:
//   a pace tracker compares completed+open distinct coins against elapsed
//   slots and, only when behind pace, takes 0.02 SOL "filler" trades on the
//   best loose candidate with a fast take-profit/stop/time exit. Fillers
//   never occupy the last two position slots, so strong signals always
//   have room.
// Deterministic: no clock, no randomness, no environment reads.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// ---- tier A (strong signal) parameters ----
const A_WINDOW = 600; // slots of flow history judged (~4 minutes)
const A_REAL_MIN = 10; // SOL of real reserve: proven demand
const A_REAL_MAX = 45; // still enough curve left above
const A_NET_MIN = 2.0; // net SOL inflow over the window
const A_BUY_SELL = 2.6; // buy volume vs sell volume
const A_BUYERS_MIN = 9; // distinct buyers in window
const A_PULLBACK_MIN = 0.06; // dip off window peak, at least this
const A_PULLBACK_MAX = 0.32; // ...but not a collapse
const A_MAX_AGE = 9000; // slots since creation
const A_SIZE_MAX = 0.45; // SOL, further capped by the harness 1% rule
const ADD_GAIN = 1.18; // pyramid only when up this much
const ADD_GAP = 200; // slots between adds
const ADD_MAX = 3;
const COST_MAX = 1.1; // SOL total cost per coin

// ---- exits ----
const STOP = 0.89; // sell all below 89% of average entry
const TRAIL = 0.87; // sell all below 87% of peak once peak >= +12%
const TP1 = 1.6; // sell 40% here
const TP2 = 2.5; // sell 40% of the rest here
const TIME_STOP = 1800; // slots held with < +10% -> recycle
const FLOW_EXIT = -1.4; // net SOL outflow over 120 slots + off peak -> out

// ---- tier B (guardrail filler) parameters ----
const B_SIZE = 0.02; // SOL; just above the 0.01 round-trip minimum
const B_TP = 1.14;
const B_STOP = 0.9;
const B_TIME = 700;
const PACE_TARGET = 24; // distinct round trips wanted...
const PACE_SLOTS = 45000; // ...by this many elapsed slots (~5h of the 6h)

interface FlowTick { slot: number; amt: number; user: string; buy: boolean }
interface MintTrack {
  flow: FlowTick[];
  hist: { slot: number; price: number }[];
  creator: string | null;
  creatorSold: number;
  createdSlot: number | null;
}
interface PosMeta {
  tier: 'A' | 'B';
  entrySlot: number;
  peak: number;
  adds: number;
  lastBuySlot: number;
  tpStage: number;
}

const tracks = new Map<string, MintTrack>();
const meta = new Map<string, PosMeta>();
const boughtSol = new Map<string, number>();
const roundTripped = new Set<string>();
const lastExitSlot = new Map<string, number>();
const entryCount = new Map<string, number>();
let firstSlot = -1;

function track(mint: string): MintTrack {
  let t = tracks.get(mint);
  if (!t) {
    t = { flow: [], hist: [], creator: null, creatorSold: 0, createdSlot: null };
    tracks.set(mint, t);
  }
  return t;
}

function priceOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function realSol(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  return c ? Number(c.real_quote_reserves) / SOL : 0;
}

interface FlowStats {
  net: number; buyVol: number; sellVol: number; buyers: number; trades: number;
}

function flowStats(t: MintTrack, slot: number, window: number): FlowStats {
  let net = 0, buyVol = 0, sellVol = 0, trades = 0;
  const buyers = new Set<string>();
  for (const f of t.flow) {
    if (f.slot <= slot - window) continue;
    trades++;
    net += f.amt;
    if (f.buy) { buyVol += f.amt; buyers.add(f.user); }
    else sellVol -= f.amt;
  }
  return { net, buyVol, sellVol, buyers: buyers.size, trades };
}

function ingest(batch: Batch): Set<string> {
  const touched = new Set<string>();
  for (const e of batch.events) {
    const t = track(e.mint);
    if (e.event === 'CreateEvent') {
      t.createdSlot = e.slot;
      t.creator = e.creator;
    } else if (e.event === 'TradeEvent') {
      touched.add(e.mint);
      if (e.creator) t.creator = e.creator;
      const amt = Number(BigInt(e.quote_amount)) / SOL;
      t.flow.push({ slot: e.slot, amt: e.is_buy ? amt : -amt, user: e.user, buy: e.is_buy });
      if (!e.is_buy && t.creator && e.user === t.creator) t.creatorSold += amt;
      const vt = Number(BigInt(e.virtual_token_reserves));
      if (vt > 0) t.hist.push({ slot: e.slot, price: Number(BigInt(e.virtual_quote_reserves)) / vt });
      // prune old history so a 6h run stays light
      if (t.flow.length > 900) t.flow = t.flow.filter((f) => f.slot > e.slot - 2600);
      if (t.hist.length > 900) t.hist = t.hist.filter((h) => h.slot > e.slot - 2600);
    }
  }
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    if (f.side === 'buy') {
      boughtSol.set(f.mint, (boughtSol.get(f.mint) ?? 0) + Number(BigInt(f.quote_lamports)) / SOL);
      if (!meta.has(f.mint)) {
        meta.set(f.mint, { tier: 'A', entrySlot: f.slot, peak: 0, adds: 0, lastBuySlot: f.slot, tpStage: 0 });
      }
    } else if ((boughtSol.get(f.mint) ?? 0) >= 0.01) {
      roundTripped.add(f.mint);
    }
  }
  return touched;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot < 0) firstSlot = batch.slot;
    const slot = batch.slot;
    const touched = ingest(batch);
    const orders: OrderInput[] = [];
    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);
    const freeCash = Number(state.freeCashLamports()) / SOL;

    // drop metadata for positions that are gone
    for (const mint of [...meta.keys()]) {
      if (!state.positions.has(mint) && !pendingMints.has(mint)) {
        meta.delete(mint);
        if (!lastExitSlot.has(mint) || slot - (lastExitSlot.get(mint) ?? 0) > 0) {
          lastExitSlot.set(mint, slot);
        }
      }
    }

    // ---------- exits ----------
    for (const [mint, holding] of state.positions) {
      if (pendingMints.has(mint)) continue;
      const m = meta.get(mint) ?? { tier: 'A' as const, entrySlot: slot, peak: 0, adds: 0, lastBuySlot: slot, tpStage: 0 };
      meta.set(mint, m);
      const price = priceOf(state, mint);
      if (price <= 0) continue;
      if (price > m.peak) m.peak = price;
      const avgEntry = Number(holding.cost_lamports) / SOL / Number(holding.token_amount);
      const gain = avgEntry > 0 ? price / avgEntry : 1;
      const held = slot - m.entrySlot;
      let sellFrac = 0;
      if (m.tier === 'B') {
        if (gain >= B_TP || gain <= B_STOP || held > B_TIME) sellFrac = 1;
      } else {
        if (gain >= TP2 && m.tpStage < 2) { m.tpStage = 2; sellFrac = 0.4; }
        else if (gain >= TP1 && m.tpStage < 1) { m.tpStage = 1; sellFrac = 0.4; }
        // near graduation the curve tops out: trail much tighter
        const trailFrac = realSol(state, mint) > 72 && gain > 1.3 ? 0.92 : TRAIL;
        if (m.peak >= avgEntry * 1.12 && price < m.peak * trailFrac) sellFrac = 1;
        else if (gain <= STOP) sellFrac = 1;
        else if (held > TIME_STOP && gain < 1.1) sellFrac = 1;
        else {
          const recent = flowStats(track(mint), slot, 120);
          if (recent.net < FLOW_EXIT && price < m.peak * 0.92) sellFrac = 1;
        }
      }
      if (sellFrac > 0) {
        const tokens = (holding.token_amount * BigInt(Math.round(sellFrac * 1000))) / 1000n;
        if (tokens > 0n) {
          orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 2000 });
          pendingMints.add(mint);
          if (sellFrac >= 1) lastExitSlot.set(mint, slot);
        }
      }
    }

    // ---------- tier A entries and adds ----------
    interface Cand { mint: string; score: number }
    const cands: Cand[] = [];
    for (const mint of touched) {
      if (pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const t = track(mint);
      const real = realSol(state, mint);
      if (real < A_REAL_MIN || real > A_REAL_MAX) continue;
      if (t.createdSlot !== null && slot - t.createdSlot > A_MAX_AGE) continue;
      if (t.creatorSold > 0.5) continue; // creator has dumped: skip
      const fs = flowStats(t, slot, A_WINDOW);
      if (fs.net < A_NET_MIN || fs.buyers < A_BUYERS_MIN || fs.trades < 15) continue;
      if (fs.buyVol < A_BUY_SELL * Math.max(fs.sellVol, 0.01)) continue;
      const price = priceOf(state, mint);
      let peak = 0;
      for (const h of t.hist) if (h.slot > slot - A_WINDOW && h.price > peak) peak = h.price;
      if (peak <= 0 || price <= 0) continue;
      const pullback = 1 - price / peak;
      if (pullback < A_PULLBACK_MIN || pullback > A_PULLBACK_MAX) continue;
      // the dip must be stabilising, not a freefall: recent flow not collapsing
      const recent = flowStats(t, slot, 120);
      if (recent.net < -0.3) continue;
      // the window's net inflow must have actually moved the curve, but not
      // parabolically: price multiple implied by the inflow, 1.12x..1.9x
      const vsol = Number(curve.virtual_quote_reserves) / SOL;
      if (vsol - fs.net <= 5) continue;
      const mult = (vsol / (vsol - fs.net)) ** 2;
      if (mult < 1.12 || mult > 1.9) continue;
      cands.push({ mint, score: fs.net * fs.buyers * (1 + pullback) });
    }
    cands.sort((a, b) => b.score - a.score);

    let openCount = state.committedPositionCount();
    for (const { mint } of cands) {
      if (orders.length >= 12 || freeCash < 0.05) break;
      const capSol = Number(state.maxBuyLamports(mint)) / SOL;
      if (capSol < 0.02) continue;
      const holding = state.positions.get(mint);
      if (holding) {
        const m = meta.get(mint);
        if (!m || m.tier !== 'A' || m.adds >= ADD_MAX) continue;
        if (slot - m.lastBuySlot < ADD_GAP) continue;
        const cost = Number(holding.cost_lamports) / SOL;
        if (cost >= COST_MAX) continue;
        const avgEntry = cost / Number(holding.token_amount);
        const gain = avgEntry > 0 ? priceOf(state, mint) / avgEntry : 1;
        if (gain < ADD_GAIN) continue;
        const size = Math.min(capSol, A_SIZE_MAX, COST_MAX - cost, freeCash * 0.5);
        if (size < 0.02) continue;
        m.adds++;
        m.lastBuySlot = slot;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(size * SOL)), max_slippage_bps: 1200 });
        pendingMints.add(mint);
      } else {
        if (openCount >= 5) continue;
        if (slot - (lastExitSlot.get(mint) ?? -100000) < 1500) continue;
        if ((entryCount.get(mint) ?? 0) >= 2) continue;
        const size = Math.min(capSol, A_SIZE_MAX, freeCash * 0.5);
        if (size < 0.02) continue;
        entryCount.set(mint, (entryCount.get(mint) ?? 0) + 1);
        meta.set(mint, { tier: 'A', entrySlot: slot, peak: priceOf(state, mint), adds: 0, lastBuySlot: slot, tpStage: 0 });
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(size * SOL)), max_slippage_bps: 1200 });
        pendingMints.add(mint);
        openCount++;
      }
    }

    // ---------- tier B filler for the 20-coin guardrail ----------
    const elapsed = slot - firstSlot;
    const distinctDone = roundTripped.size;
    let distinctOpen = 0;
    for (const mint of state.positions.keys()) if (!roundTripped.has(mint)) distinctOpen++;
    const paceWanted = Math.min(PACE_TARGET, (elapsed / PACE_SLOTS) * PACE_TARGET);
    // endgame rescue: past the pace horizon and still short of 20, fillers
    // may use a fourth slot and looser candidates — missing the guardrail
    // ranks below every entry that meets it, whatever the PnL.
    const rescue = elapsed > PACE_SLOTS && distinctDone + distinctOpen < 20;
    if (
      elapsed > 2500 &&
      (distinctDone + distinctOpen < paceWanted || rescue) &&
      openCount <= (rescue ? 4 : 3) &&
      freeCash > 0.1 &&
      orders.length < 12
    ) {
      let best: { mint: string; score: number } | null = null;
      for (const mint of touched) {
        if (pendingMints.has(mint) || state.positions.has(mint) || roundTripped.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const real = realSol(state, mint);
        if (real < (rescue ? 2 : 3) || real > 60) continue;
        const t = track(mint);
        if (t.creatorSold > 0.5) continue;
        if (slot - (lastExitSlot.get(mint) ?? -100000) < 1000) continue;
        const fs = flowStats(t, slot, 300);
        if (fs.net < (rescue ? 0.1 : 0.3) || fs.buyers < 3) continue;
        if (fs.buyVol < 1.6 * Math.max(fs.sellVol, 0.01)) continue;
        const score = fs.net * fs.buyers;
        if (!best || score > best.score) best = { mint, score };
      }
      if (best) {
        const capSol = Number(state.maxBuyLamports(best.mint)) / SOL;
        const size = Math.min(B_SIZE, capSol);
        if (size >= 0.011) {
          meta.set(best.mint, { tier: 'B', entrySlot: slot, peak: priceOf(state, best.mint), adds: 0, lastBuySlot: slot, tpStage: 0 });
          orders.push({ side: 'buy', mint: best.mint, quote_lamports: BigInt(Math.floor(size * SOL)), max_slippage_bps: 800 });
        }
      }
    }

    return orders;
  },
});
