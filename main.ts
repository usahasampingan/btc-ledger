// BTC Ledger bot — multi-horizon trend + breakout with a drawdown circuit breaker.
//
// Strategy (V5): enter on a Donchian breakout confirmed by EMA trend, a
// 32-step return, a volatility z-score and an efficiency ratio; exit on an
// EMA-spread reversal or a volatility-scaled trailing stop; a drawdown
// breaker liquidates and cools off for 12 steps; a compliance fallback
// guarantees at least one filled trade. See STRATEGY.md for the full rules.
//
// Protocol (agent-fun/btc-ledger/v1): one JSON candle per stdin line, exactly
// one decision line back before the next line is read. Prices are integer
// pBTC strings; money is tracked in integer pBTC (BigInt), indicators in
// floats. No imports, no network, no randomness — two runs give the same
// decisions on the same candles.

const STEP_MS = 15 * 60_000;
const START_PBTC = 1_000_000_000_000n;
const QTY_PER_UNIT = 1_000_000_000_000n;
const FEE_NUM = 9_970n;
const FEE_DEN = 10_000n;
const HOLD = { action: 'hold' } as const;

// V5 parameters (center of the flat, robust zone — see STRATEGY.md).
const FAST_N = 8;
const SLOW_N = 28;
const LONG_N = 64;
const DONCHIAN_N = 40;
const LOOKBACK_MAX = 32;
const MIN_HISTORY = 16;
const MIN_RET_BPS = 110;
const MIN_Z = 1.25;
const MIN_ER = 0.22;
const EMA_ENTRY_BPS = 12;
const LONG_FLOOR_BPS = 0;
const EXIT_EMA_BPS = 15;
const TRAIL_MULT = 5.5;
const TRAIL_MIN_BPS = 180;
const TRAIL_MAX_BPS = 320;
const SOFT_DD_BPS = 150;
const HARD_DD_BPS = 250;
const COOLDOWN_STEPS = 12;
const BASE_PCT = 33;
const MAX_TOTAL_PCT = 99;
const LAST_ENTRY_STEP = 279;
const COMPLIANCE_STEP = 283;
const REENTRY_WAIT = 4;
const MIN_PCT = 20;
const SIGMA_FLOOR = 0.002;
const VAR_SEED = 0.0035 * 0.0035;

/** An order decided on an asset's last line, waiting to fill at its next open. */
interface PendingOrder {
  side: 'buy' | 'sell';
  /** The line's t the order was decided on. */
  t: number;
  /** A buy's spend in pBTC (decided from equity at decision time). */
  spend: bigint;
  /** A sell's quantity in 10^-12 units (decided from equity at decision time). */
  qty: bigint;
}

/** One asset's running state. */
interface AssetState {
  /** Float closes, oldest first, the current line's close last. */
  closes: number[];
  emaFast: number;
  emaSlow: number;
  emaLong: number;
  /** EW variance of log returns (alpha from the 64-period, seeded 0.0035^2). */
  variance: number;
  prevClose: number;
  /** Latest close in pBTC, for marking the position. */
  latestClose: bigint;
  /** Units held, in 10^-12 units. */
  qty: bigint;
  /** Highest close since the position opened (0 while flat). */
  peakClose: number;
  pending: PendingOrder | null;
  /** Step at which the last sell filled (-1000: never exited). */
  lastExitStep: number;
}

const value = (qty: bigint, price: bigint): bigint => (qty * price) / QTY_PER_UNIT;
const afterFee = (x: bigint): bigint => (x * FEE_NUM) / FEE_DEN;
const emaAlpha = (n: number): number => 2 / (n + 1);

const assets = new Map<string, AssetState>();
let btc = START_PBTC;
let t0: number | null = null;
let filledTrades = 0;
let peakEquity = START_PBTC;
let activePeak = START_PBTC;
let cooldownUntil = -1;

/** Total holdings: BTC balance plus every position at its latest close. */
function equity(): bigint {
  let e = btc;
  for (const a of assets.values()) {
    if (a.qty > 0n) e += value(a.qty, a.latestClose);
  }
  return e;
}

/** Total pBTC currently invested in positions (at latest closes). */
function invested(): bigint {
  let s = 0n;
  for (const a of assets.values()) {
    if (a.qty > 0n) s += value(a.qty, a.latestClose);
  }
  return s;
}

/** Spend of buys still waiting to fill, across all assets (reserved BTC). */
function reservedBuys(): bigint {
  let s = 0n;
  for (const a of assets.values()) {
    if (a.pending !== null && a.pending.side === 'buy') s += a.pending.spend;
  }
  return s;
}

/** True while any asset has an order waiting to fill. */
function anyPending(): boolean {
  for (const a of assets.values()) {
    if (a.pending !== null) return true;
  }
  return false;
}

/** Sell the whole position of one asset at the next open. */
function sellAll(a: AssetState, t: number): object {
  a.pending = { side: 'sell', t, spend: 0n, qty: a.qty };
  return { action: 'sell', pct: 100 };
}

/**
 * Size a buy as a whole percent of equity: target percent of equity, capped
 * by the total-invested cap and by available BTC. Returns the decision, or
 * null when the resulting percent would be under the 20% minimum.
 */
function buyFor(a: AssetState, eq: bigint, targetPct: number, capPct: number, t: number): object | null {
  if (eq <= 0n) return null;
  const targetSpend = (eq * BigInt(targetPct)) / 100n;
  const capSpend = (eq * BigInt(capPct)) / 100n - invested();
  let spend = targetSpend < capSpend ? targetSpend : capSpend;
  const avail = btc - reservedBuys();
  if (spend > avail) spend = avail;
  if (spend <= 0n) return null;
  let pct = Number((spend * 100n) / eq);
  if (pct < MIN_PCT) return null;
  if (pct > 100) pct = 100;
  const actualSpend = (eq * BigInt(pct)) / 100n;
  if (actualSpend <= 0n || actualSpend > avail) return null;
  a.pending = { side: 'buy', t, spend: actualSpend, qty: 0n };
  return { action: 'buy', pct };
}

/**
 * The decision for one candle line. Never throws: any surprise is answered
 * with a hold so the run stays in lockstep.
 */
function decide(line: string): object {
  try {
    return decideInner(line);
  } catch {
    return HOLD;
  }
}

function decideInner(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const tNum = t as number;
  if (t0 === null) t0 = tNum - STEP_MS;
  const step = Math.round((tNum - t0) / STEP_MS) - 1;

  let a = assets.get(asset);
  if (a === undefined) {
    a = {
      closes: [],
      emaFast: 0,
      emaSlow: 0,
      emaLong: 0,
      variance: VAR_SEED,
      prevClose: 0,
      latestClose: 0n,
      qty: 0n,
      peakClose: 0,
      pending: null,
      lastExitStep: -1000,
    };
    assets.set(asset, a);
  }

  const openBig = BigInt(open);
  const closeBig = BigInt(close);
  const closeF = Number(closeBig);

  // 1. Resolve the order decided on this asset's previous line: it filled at
  // this candle's open only when this is the very next step; a later line
  // means it was rejected (no candle at the next step) and nothing changed.
  if (a.pending !== null) {
    const p = a.pending;
    a.pending = null;
    if (tNum === p.t + STEP_MS) {
      if (p.side === 'buy') {
        const q = (afterFee(p.spend) * QTY_PER_UNIT) / openBig;
        if (q > 0n) {
          btc -= p.spend;
          a.qty += q;
          filledTrades += 1;
          // Peak starts at the fill price (this candle's open), not its close:
          // the trailing stop measures the fall from what the position was
          // actually bought at. Section 2 still ratchets the peak up with
          // later closes, exactly as the V5 design specifies.
          a.peakClose = Number(openBig);
        }
        // q == 0: rejected at the fill, takes no BTC.
      } else {
        const gross = value(p.qty, openBig);
        btc += afterFee(gross);
        a.qty -= p.qty;
        filledTrades += 1;
        if (a.qty === 0n) {
          a.lastExitStep = step;
          a.peakClose = 0;
        }
      }
    }
  }

  // 2. Fold this close into the indicators.
  const prevCloseF = a.prevClose;
  a.closes.push(closeF);
  a.latestClose = closeBig;
  if (a.closes.length === 1) {
    a.emaFast = closeF;
    a.emaSlow = closeF;
    a.emaLong = closeF;
  } else {
    a.emaFast += emaAlpha(FAST_N) * (closeF - a.emaFast);
    a.emaSlow += emaAlpha(SLOW_N) * (closeF - a.emaSlow);
    a.emaLong += emaAlpha(LONG_N) * (closeF - a.emaLong);
    const r = Math.log(closeF / prevCloseF);
    const alpha = emaAlpha(LONG_N);
    a.variance = (1 - alpha) * a.variance + alpha * r * r;
  }
  a.prevClose = closeF;
  if (a.qty > 0n && closeF > a.peakClose) a.peakClose = closeF;

  // 3. Equity and drawdown, marked at this line's close.
  const eq = equity();
  if (eq > peakEquity) peakEquity = eq;
  if (eq > activePeak) activePeak = eq;
  const trueDdBps = (Number(peakEquity - eq) * 10000) / Number(peakEquity);
  let activeDdBps = (Number(activePeak - eq) * 10000) / Number(activePeak);

  // 4. Hard breaker: active drawdown at or past 250 bps trips a 12-step
  // cooldown and resets the active peak to current equity.
  if (activeDdBps >= HARD_DD_BPS && step >= cooldownUntil) {
    cooldownUntil = step + COOLDOWN_STEPS;
    activePeak = eq;
    activeDdBps = 0;
  }
  const inCooldown = step < cooldownUntil;

  const holding = a.qty > 0n;
  const sigma = Math.max(SIGMA_FLOOR, Math.sqrt(a.variance));

  // 5a. In cooldown: liquidate anything held, enter nothing.
  if (inCooldown) {
    if (holding) return sellAll(a, tNum);
    return HOLD;
  }

  // 5b. Holding: exit on EMA-spread reversal, on the trailing stop, or on
  // the compliance close-out (step 284+, at most one filled trade so far).
  if (holding) {
    const spreadBps = (a.emaFast / a.emaSlow - 1) * 10000;
    let trailBps = TRAIL_MULT * sigma * 10000;
    if (trailBps < TRAIL_MIN_BPS) trailBps = TRAIL_MIN_BPS;
    if (trailBps > TRAIL_MAX_BPS) trailBps = TRAIL_MAX_BPS;
    if (trueDdBps >= SOFT_DD_BPS) trailBps *= 0.8;
    const fallBps = ((a.peakClose - closeF) / a.peakClose) * 10000;
    const complianceSell = step >= COMPLIANCE_STEP + 1 && step <= COMPLIANCE_STEP + 3 && filledTrades <= 1;
    if (spreadBps < -EXIT_EMA_BPS || fallBps >= trailBps || complianceSell) {
      return sellAll(a, tNum);
    }
    return HOLD;
  }

  // 5c. Flat: compliance fallback — no filled trade by step 283 and no order
  // in flight anywhere, so buy 20% to guarantee prize eligibility.
  if (filledTrades === 0 && !anyPending() && step >= COMPLIANCE_STEP && step <= COMPLIANCE_STEP + 3) {
    const order = buyFor(a, eq, MIN_PCT, MAX_TOTAL_PCT, tNum);
    if (order !== null) return order;
    return HOLD;
  }

  // 5d. Normal entry: Donchian breakout + trend + return + z-score + efficiency.
  if (step > LAST_ENTRY_STEP) return HOLD;
  if (step - a.lastExitStep < REENTRY_WAIT) return HOLD;
  const lb = Math.min(LOOKBACK_MAX, a.closes.length - 1);
  if (lb < MIN_HISTORY) return HOLD;

  // Drawdown throttling: stricter entry bars, smaller size, tighter cap.
  let reqMult = 1;
  let capPct = MAX_TOTAL_PCT;
  let targetPct = BASE_PCT;
  if (trueDdBps >= HARD_DD_BPS) {
    reqMult = 1.25;
    capPct = 50;
    targetPct = 20;
  } else if (trueDdBps >= SOFT_DD_BPS) {
    reqMult = 1.1;
    capPct = 70;
    targetPct = 25;
  }

  const ref = a.closes[a.closes.length - 1 - lb]!;
  const retBps = (closeF / ref - 1) * 10000;
  const emaDiffBps = (a.emaFast / a.emaSlow - 1) * 10000;
  const longDiffBps = (closeF / a.emaLong - 1) * 10000;
  const z = Math.log(closeF / ref) / (sigma * Math.sqrt(lb));
  let moveSum = 0;
  for (let i = a.closes.length - lb; i < a.closes.length; i++) {
    moveSum += Math.abs(a.closes[i]! - a.closes[i - 1]!);
  }
  const er = moveSum > 0 ? Math.abs(closeF - ref) / moveSum : 0;
  let prevHigh = 0;
  const from = Math.max(0, a.closes.length - 1 - DONCHIAN_N);
  for (let i = from; i < a.closes.length - 1; i++) {
    if (a.closes[i]! > prevHigh) prevHigh = a.closes[i]!;
  }

  if (closeF < prevHigh * 0.999) return HOLD;
  if (emaDiffBps <= EMA_ENTRY_BPS * reqMult) return HOLD;
  if (longDiffBps <= LONG_FLOOR_BPS) return HOLD;
  if (retBps <= MIN_RET_BPS * reqMult) return HOLD;
  if (z <= MIN_Z * reqMult) return HOLD;
  if (er <= MIN_ER) return HOLD;

  const order = buyFor(a, eq, targetPct, capPct, tNum);
  return order ?? HOLD;
}

/**
 * Every line of stdin, split on "\n" alone and decoded as UTF-8: a "\r" stays
 * inside its line, an empty line is a line, and a last line with no newline
 * is yielded too. Each is answered before the next is read on.
 */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  // Wait for the pipe to take the answer before reading on: one line out per
  // line in, in lockstep.
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
