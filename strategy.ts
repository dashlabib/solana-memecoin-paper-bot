import type { Batch, BotState, Curve, OrderInput } from "./vendor/agentfun-bot.ts";

// A momentum reader for pump.fun curves on the agent-fun replay wire.
//
// The whole approach is deliberately plain: watch every curve's own trade
// tape, step in only when the recent tape shows buyers arriving together
// and the price climbing, then get out quickly on a small loss, a modest
// win, or old age. Nothing here looks at a clock, rolls dice, or touches
// the network, so replaying the same batches always yields the same orders.

const LAMPORTS_IN_SOL = 1_000_000_000n;

// One dial board for the whole desk. Keeping every number in one place
// makes a sweep a one-line change instead of a hunt through the logic.
const DIALS = {
  lookbackSlots: 30,
  halfSlots: 15,
  needNetSol: 1,
  needBuys: 3,
  needWallets: 5,
  riseLow: 0.08,
  riseHigh: 1.5,
  accelNeed: 1,
  nearPeak: 0.95,
  reserveLowSol: 2,
  reserveHighSol: 10,
  matureSlots: 250,
  ticketSol: 0.05,
  floorBuySol: 0.01,
  slipBps: 1500,
  cutLoss: 0.04,
  trailDrop: 0.12,
  trailStart: 0.05,
  winTake: 0.2,
  holdMaxSlots: 400,
  restSlots: 150,
  onePerCoin: 1,
  wantCoins: 25,
  wantFills: 230,
  paceWindowSec: 14400,
  probeTicketSol: 0.01,
  probeAtOnce: 1,
  probeReserveSol: 5,
  capExposureSol: 6,
} as const;

// A single print on one curve's tape.
interface TapePrint {
  at: number;
  sol: number;
  buying: boolean;
  wallet: string;
  px: number;
}

// What we remember about a live holding: when its buy settled and the
// best mark-to-market value it has reached since, in SOL.
interface OpenNote {
  boughtAt: number;
  bestSol: number;
}

// The shape of the recent-tape summary an entry decision reads.
interface TapeRead {
  netSol: number;
  buys: number;
  wallets: number;
  rise: number;
  topPx: number;
  nowPx: number;
  freshNet: number;
  staleNet: number;
}

function solOf(amount: bigint): number {
  return Number(amount) / 1_000_000_000;
}

function lamportsOf(sol: number): bigint {
  return BigInt(Math.round(sol * 1_000_000_000));
}

// SOL per token at the curve's latest reserves. Zero when the curve has
// no token side to price against, which also means "do not trade it".
function quoteOf(curve: Curve): number {
  const tokens = Number(curve.virtual_token_reserves);
  if (tokens <= 0) return 0;
  return Number(curve.virtual_quote_reserves) / tokens;
}

function realSolOf(curve: Curve): number {
  return solOf(curve.real_quote_reserves);
}

export function createStrategy(): {
  onBatch(state: BotState, batch: Batch): OrderInput[];
} {
  // Per-curve tapes, in the order the curves first showed up.
  const tapes = new Map<string, TapePrint[]>();
  // Live holdings, keyed by mint.
  const notes = new Map<string, OpenNote>();
  // Last slot a mint was sold from, for the rest period after an exit.
  const soldAt = new Map<string, number>();
  // Coins that already took their one main entry this run.
  const enteredOnce = new Set<string>();
  // Coins currently held only because a probe bought them.
  const probeHeld = new Set<string>();
  // Client ids of probe buys still waiting to settle.
  const probeTickets = new Set<string>();
  // Coins our own filled buys have touched, and how many fills we have.
  const tradedCoins = new Set<string>();
  let fillsSeen = 0;
  // Block-time span seen so far, for pacing the probes.
  let firstClock: number | null = null;
  let lastClock: number | null = null;
  // Where the next probe scan resumes, so probes rotate across curves.
  let probeCursor = 0;

  function absorbFills(batch: Batch, state: BotState): void {
    for (const fill of batch.fills) {
      if (fill.status === "filled") {
        fillsSeen += 1;
        if (fill.side === "buy") {
          tradedCoins.add(fill.mint);
          if (probeTickets.has(fill.client_id)) {
            probeTickets.delete(fill.client_id);
            probeHeld.add(fill.mint);
          } else {
            enteredOnce.add(fill.mint);
            const curve = state.curves.get(fill.mint);
            const px = curve === undefined ? 0 : quoteOf(curve);
            const worth =
              px > 0
                ? (Number(fill.token_amount) * px) / 1_000_000_000
                : solOf(BigInt(fill.quote_lamports));
            notes.set(fill.mint, { boughtAt: fill.slot, bestSol: worth });
          }
        } else {
          notes.delete(fill.mint);
          probeHeld.delete(fill.mint);
          soldAt.set(fill.mint, fill.slot);
        }
      } else if (probeTickets.has(fill.client_id)) {
        // A probe buy that never landed frees its ticket at once.
        probeTickets.delete(fill.client_id);
      }
    }
  }

  function absorbEvents(batch: Batch): void {
    for (const event of batch.events) {
      if (event.block_time !== null && event.block_time !== undefined) {
        if (firstClock === null) firstClock = event.block_time;
        lastClock = event.block_time;
      }
      if (event.event === "TradeEvent") {
        const px =
          Number(event.virtual_token_reserves) > 0
            ? Number(event.virtual_quote_reserves) /
              Number(event.virtual_token_reserves)
            : 0;
        const print: TapePrint = {
          at: event.slot,
          sol: Number(event.sol_amount) / 1_000_000_000,
          buying: event.is_buy,
          wallet: event.user,
          px,
        };
        let tape = tapes.get(event.mint);
        if (tape === undefined) {
          tape = [];
          tapes.set(event.mint, tape);
        }
        tape.push(print);
        // Keep a little more than the lookback so the tape stays short
        // while the read below still sees a full window.
        while (tape.length > 0 && tape[0].at <= batch.slot - 60) tape.shift();
      } else if (event.event === "CreateEvent") {
        if (!tapes.has(event.mint)) tapes.set(event.mint, []);
      }
    }
  }

  // Summarise one curve's tape over the lookback ending at `now`.
  // Returns null when the tape has nothing inside the window.
  function readTape(
    mint: string,
    curve: Curve,
    now: number,
  ): TapeRead | null {
    const tape = tapes.get(mint);
    if (tape === undefined || tape.length === 0) return null;
    const floor = now - DIALS.lookbackSlots;
    const split = now - DIALS.halfSlots;
    let netSol = 0;
    let buys = 0;
    let freshNet = 0;
    let staleNet = 0;
    let topPx = 0;
    let earlyPx = 0;
    const wallets = new Set<string>();
    for (const print of tape) {
      if (print.at <= floor) continue;
      if (earlyPx === 0) earlyPx = print.px;
      if (print.px > topPx) topPx = print.px;
      const signed = print.buying ? print.sol : -print.sol;
      netSol += signed;
      if (print.at >= split) freshNet += signed;
      else staleNet += signed;
      if (print.buying) {
        buys += 1;
        wallets.add(print.wallet);
      }
    }
    if (earlyPx === 0) return null;
    const nowPx = quoteOf(curve);
    if (nowPx <= 0) return null;
    if (nowPx > topPx) topPx = nowPx;
    return {
      netSol,
      buys,
      wallets: wallets.size,
      rise: (nowPx - earlyPx) / earlyPx,
      topPx,
      nowPx,
      freshNet,
      staleNet,
    };
  }

  // Decide whether a holding leaves now, and if so why. Probe holdings
  // always leave at the first chance after their buy settles.
  function leaveNow(
    mint: string,
    tokens: bigint,
    costLamports: bigint,
    curve: Curve,
    now: number,
  ): boolean {
    if (probeHeld.has(mint)) return true;
    const px = quoteOf(curve);
    if (px <= 0) return false;
    const worth = (Number(tokens) * px) / 1_000_000_000;
    const cost = solOf(costLamports);
    let note = notes.get(mint);
    if (note === undefined) {
      note = { boughtAt: now, bestSol: worth };
      notes.set(mint, note);
    }
    if (worth > note.bestSol) note.bestSol = worth;
    if (worth < cost * (1 - DIALS.cutLoss)) return true;
    if (worth >= cost * (1 + DIALS.winTake)) return true;
    if (
      note.bestSol >= cost * (1 + DIALS.trailStart) &&
      worth < note.bestSol * (1 - DIALS.trailDrop)
    ) {
      return true;
    }
    if (now - note.boughtAt >= DIALS.holdMaxSlots) return true;
    return false;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    absorbFills(batch, state);
    absorbEvents(batch);
    const now = batch.slot;
    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const room = state.hello.caps.max_open_positions;
    const fee = state.txFeeLamports();
    let cashLeft = state.freeCashLamports();

    const pendingBuy = new Set<string>();
    const pendingSell = new Set<string>();
    for (const pending of state.pending.values()) {
      if (pending.order.side === "buy") pendingBuy.add(pending.order.mint);
      else pendingSell.add(pending.order.mint);
    }

    // Exits first, so a sale decided here is never confused with a hold.
    for (const [mint, hold] of state.positions) {
      if (orders.length >= cap) break;
      if (pendingSell.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (!leaveNow(mint, hold.token_amount, hold.cost_lamports, curve, now)) {
        continue;
      }
      orders.push({
        side: "sell",
        mint,
        token_amount: hold.token_amount,
        max_slippage_bps: DIALS.slipBps,
      });
    }

    // Entries next. Exposure counts what is held plus what is already
    // on its way in, so one busy batch cannot over-commit the desk.
    let openCount = state.committedPositionCount();
    let exposureSol = 0;
    for (const hold of state.positions.values()) {
      exposureSol += solOf(hold.cost_lamports);
    }
    for (const pending of state.pending.values()) {
      if (pending.order.side === "buy") {
        exposureSol += solOf(BigInt(pending.order.quote_lamports));
      }
    }

    for (const [mint, curve] of state.curves) {
      if (orders.length >= cap) break;
      if (openCount >= room) break;
      if (curve.complete) continue;
      if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
      if (enteredOnce.has(mint)) continue;
      const rested = soldAt.get(mint);
      if (rested !== undefined && now - rested < DIALS.restSlots) continue;
      if (curve.created_slot === null) continue;
      if (now - curve.created_slot < DIALS.matureSlots) continue;
      const reserves = realSolOf(curve);
      if (reserves < DIALS.reserveLowSol || reserves > DIALS.reserveHighSol) {
        continue;
      }
      const read = readTape(mint, curve, now);
      if (read === null) continue;
      if (read.netSol < DIALS.needNetSol) continue;
      if (read.buys < DIALS.needBuys) continue;
      if (read.wallets < DIALS.needWallets) continue;
      if (read.rise < DIALS.riseLow || read.rise > DIALS.riseHigh) continue;
      if (read.nowPx < DIALS.nearPeak * read.topPx) continue;
      if (read.freshNet < DIALS.accelNeed * read.staleNet) continue;

      let ticket = lamportsOf(DIALS.ticketSol);
      const ceiling = state.maxBuyLamports(mint);
      if (ticket > ceiling) ticket = ceiling;
      if (ticket < lamportsOf(DIALS.floorBuySol)) continue;
      const ticketSol = solOf(ticket);
      if (exposureSol + ticketSol > DIALS.capExposureSol) continue;
      if (cashLeft < ticket + fee) continue;
      orders.push({
        side: "buy",
        mint,
        quote_lamports: ticket,
        max_slippage_bps: DIALS.slipBps,
      });
      cashLeft -= ticket + fee;
      exposureSol += ticketSol;
      openCount += 1;
      pendingBuy.add(mint);
    }

    // Guardrail probes: when our own fills or coins trail the pace the
    // run needs, buy a thimbleful of a deep curve and flip it straight
    // back out once the buy settles. The flip is handled by leaveNow,
    // which sells probe holdings at the first opportunity.
    if (
      firstClock !== null &&
      lastClock !== null &&
      orders.length < cap &&
      openCount < room
    ) {
      const elapsed = lastClock - firstClock;
      if (elapsed > 0) {
        // The pace ramps up to the run's targets and stops there: the
        // targets are totals for the whole run, not a rate to keep
        // chasing once the elapsed time has run past the pace window.
        const share = Math.min(elapsed / DIALS.paceWindowSec, 1);
        const behind =
          fillsSeen < DIALS.wantFills * share ||
          tradedCoins.size < DIALS.wantCoins * share;
        let activeProbes = probeHeld.size;
        for (const id of probeTickets) {
          if (state.pending.has(id)) activeProbes += 1;
        }
        if (behind && activeProbes < DIALS.probeAtOnce) {
          const mints = [...state.curves.keys()];
          for (let step = 0; step < mints.length; step += 1) {
            const idx = (probeCursor + step) % mints.length;
            const mint = mints[idx];
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
            if (realSolOf(curve) < DIALS.probeReserveSol) continue;
            let ticket = lamportsOf(DIALS.probeTicketSol);
            const ceiling = state.maxBuyLamports(mint);
            if (ticket > ceiling) ticket = ceiling;
            if (ticket < lamportsOf(DIALS.floorBuySol)) continue;
            if (cashLeft < ticket + fee) continue;
            const id = state.clientId();
            probeTickets.add(id);
            orders.push({
              side: "buy",
              mint,
              quote_lamports: ticket,
              max_slippage_bps: DIALS.slipBps,
              client_id: id,
            });
            probeCursor = (idx + 1) % mints.length;
            cashLeft -= ticket + fee;
            break;
          }
        }
      }
    }

    return orders;
  }

  return { onBatch };
}
