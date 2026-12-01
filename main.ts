// BTC 1-minute scalp bot for make.fun btc-race-4h-20261201-1000.
//
// Strategy (designed from the dev window's own statistics, not from any
// other entry): 1-minute cbBTC/USDC returns are close to a random walk
// (sd ~7.5 bps, lag-1 autocorrelation ~0.1) with a small upward drift,
// while a full-size round trip costs ~26-38 bps in fee + slippage +
// impact. So the bot stays almost fully invested in $125 slices (a slice
// is always worth well above the $100 minimum sell notional, so single
// slices can be sold; a $100 slice would sit just under it after costs),
// dip-preferring dollar-cost averaging, and keeps the trade count above
// the 20-trade guardrail with a cheap unconditional "refresh" (sell the
// oldest slice, re-buy it a couple of bars later). No per-slice take
// profit or tight stop: on a random walk those are zero-sum before costs.
// A wide emergency stop (8% equity drawdown from peak) only guards
// against a genuine crash. All arithmetic is integer (BigInt), all
// decisions are a pure function of the bars and fills received, so two
// runs on the same data produce byte-identical action logs.
//
// Protocol: agent-fun/bars-replay/v1, NDJSON on stdin/stdout. One reply
// per batch, echoing its seq. No wall clock, no network, no environment,
// no randomness.

import { createInterface } from "node:readline";

const SYMBOL = "CBBTC";
const BPS = 10_000n;

// --- strategy constants (integers only) ---
const SLICE_QUOTE = 125_000_000n; // 125 USDC in micro units (1 USDC = 1e6)
const MAX_SLICES = 8;
const HISTORY_BARS = 20; // bars of history needed before trading
const BUILD_GAP_BARS = 4; // DCA: buy a slice at most this often
const REFRESH_GAP_BARS = 20; // sell the oldest slice if idle this long
const COOLDOWN_BARS = 2; // bars to wait after any order
const STOP_COOLDOWN_BARS = 5; // bars to wait after the emergency stop
const DIP_BPS = -10; // buy-the-dip: close this far below EMA20 (bps)
const RSI_MAX = 6_000; // dip-buy only when RSI <= 60 (RSI*100)
const STOP_BPS = 800; // emergency stop: equity drawdown from peak (bps)
const MAX_SLIPPAGE_BPS = 100;
const EMA_PERIOD = 20;
const RSI_PERIOD = 14;
const RSI_SCALE = 1_000_000n; // fixed-point scale for RSI averages

type Slice = { qty: bigint; entry: bigint };
type Pending = { side: "buy" | "sell"; slices: number }; // slices: 1 or -1 (all)

let warmupBars = 0;
let minNotional = 100_000_000n;
let priceScale = 5;
let qtyScale = 8;
let quoteScale = 6;

let barsSeen = 0;
let ema: bigint | null = null;
let prevClose: bigint | null = null;
let lastClose: bigint | null = null;
let rsiCount = 0;
let rsiGainSum = 0n;
let rsiLossSum = 0n;
let rsiAvgGain: bigint | null = null;
let rsiAvgLoss: bigint | null = null;

let slices: Slice[] = [];
let cash = 0n;
let equity = 0n;
let peakEquity = 0n;
let lastTradeSeq = -1_000_000;
let lastBuySeq = -1_000_000;
let cooldownUntil = -1;
let orderCounter = 0;
const pending = new Map<string, Pending>();

function nextClientId(): string {
  orderCounter += 1;
  return `o${orderCounter}`;
}

// RSI on a 0..10000 scale (RSI * 100). 5000 while history is short.
function rsi100(): bigint {
  if (rsiAvgGain === null || rsiAvgLoss === null) return 5000n;
  const total = rsiAvgGain + rsiAvgLoss;
  if (total === 0n) return 5000n;
  return 10000n - (10000n * rsiAvgLoss) / total;
}

// Fold one closed bar's close into the indicators (integer math only).
function observeClose(close: bigint): void {
  barsSeen += 1;
  lastClose = close;
  if (ema === null) {
    ema = close;
  } else {
    ema += ((close - ema) * 2n) / BigInt(EMA_PERIOD + 1);
  }
  if (prevClose !== null) {
    const change = close - prevClose;
    const gain = (change > 0n ? change : 0n) * RSI_SCALE;
    const loss = (change < 0n ? -change : 0n) * RSI_SCALE;
    if (rsiCount < RSI_PERIOD) {
      rsiGainSum += gain;
      rsiLossSum += loss;
      rsiCount += 1;
      if (rsiCount === RSI_PERIOD) {
        rsiAvgGain = rsiGainSum / BigInt(RSI_PERIOD);
        rsiAvgLoss = rsiLossSum / BigInt(RSI_PERIOD);
      }
    } else if (rsiAvgGain !== null && rsiAvgLoss !== null) {
      rsiAvgGain = (rsiAvgGain * BigInt(RSI_PERIOD - 1) + gain) / BigInt(RSI_PERIOD);
      rsiAvgLoss = (rsiAvgLoss * BigInt(RSI_PERIOD - 1) + loss) / BigInt(RSI_PERIOD);
    }
  }
  prevClose = close;
}

// Value of qty units at price, in quote micro units.
function valueAt(qty: bigint, price: bigint): bigint {
  const num = qty * price * 10n ** BigInt(quoteScale);
  const den = 10n ** BigInt(qtyScale + priceScale);
  return num / den;
}

function totalQty(): bigint {
  let total = 0n;
  for (const s of slices) total += s.qty;
  return total;
}

function main(): void {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let state: "hello" | "running" = "hello";

  lines.on("line", (line: string) => {
    if (line.trim() === "") return;
    const msg = JSON.parse(line) as Record<string, unknown>;
    if (msg.type === "hello") {
      const hello = msg as unknown as {
        seed: string;
        symbols: { symbol: string; price_scale: number; qty_scale: number }[];
        capital: { quote_scale: number; quote_units: string };
        fees: { min_notional_quote_units: string };
        warmup_bars?: number;
      };
      warmupBars = hello.warmup_bars ?? 0;
      minNotional = BigInt(hello.fees.min_notional_quote_units);
      quoteScale = hello.capital.quote_scale;
      cash = BigInt(hello.capital.quote_units);
      equity = cash;
      peakEquity = cash;
      for (const s of hello.symbols) {
        if (s.symbol === SYMBOL) {
          priceScale = s.price_scale;
          qtyScale = s.qty_scale;
        }
      }
      state = "running";
      return;
    }
    if (msg.type === "done") {
      lines.close();
      process.stdin.destroy();
      return;
    }
    if (msg.type !== "batch") return;
    const batch = msg as unknown as {
      seq: number;
      bars: { symbol: string; o: string; c: string }[];
      fills: {
        client_id: string;
        side: "buy" | "sell";
        status: "filled" | "rejected";
        qty: string;
        price: string;
      }[];
      account: {
        cash_quote_units: string;
        positions: { symbol: string; qty: string }[];
        equity_quote_units: string;
      };
    };
    const seq = batch.seq;

    // Account is authoritative for cash and equity.
    cash = BigInt(batch.account.cash_quote_units);
    equity = BigInt(batch.account.equity_quote_units);
    if (equity > peakEquity) peakEquity = equity;

    // Reconcile fills into the slice ledger.
    for (const fill of batch.fills) {
      const p = pending.get(fill.client_id);
      pending.delete(fill.client_id);
      if (fill.status !== "filled" || p === undefined) continue;
      if (fill.side === "buy") {
        slices.push({ qty: BigInt(fill.qty), entry: BigInt(fill.price) });
      } else if (p.slices === -1) {
        slices = [];
      } else if (slices.length > 0) {
        slices.shift();
      }
    }
    // Reconcile with the account's position (repairs any drift).
    let heldQty = 0n;
    for (const pos of batch.account.positions) {
      if (pos.symbol === SYMBOL) heldQty += BigInt(pos.qty);
    }
    if (heldQty === 0n) {
      slices = [];
    } else if (slices.length === 0 || totalQty() !== heldQty) {
      slices = [{ qty: heldQty, entry: lastClose ?? 0n }];
    }

    // Observe this batch's bar (if CBBTC is present).
    let bar: { o: string; c: string } | null = null;
    for (const b of batch.bars) {
      if (b.symbol === SYMBOL) {
        bar = b;
        break;
      }
    }
    if (bar !== null) observeClose(BigInt(bar.c));

    const orders: Record<string, unknown>[] = [];
    const close = lastClose;
    const canTrade =
      bar !== null && close !== null && ema !== null && barsSeen > HISTORY_BARS && seq >= warmupBars;
    if (canTrade) {
      const c = close as bigint;
      const e = ema as bigint;
      if (slices.length > 0 && peakEquity > 0n) {
        // Emergency stop: equity fell 8% from its peak.
        if ((peakEquity - equity) * BPS >= BigInt(STOP_BPS) * peakEquity) {
          const id = nextClientId();
          pending.set(id, { side: "sell", slices: -1 });
          orders.push({
            side: "sell",
            client_id: id,
            symbol: SYMBOL,
            qty: totalQty().toString(),
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
          lastTradeSeq = seq;
          cooldownUntil = seq + STOP_COOLDOWN_BARS;
        }
      }
      if (orders.length === 0 && slices.length > 0 && seq - lastTradeSeq >= REFRESH_GAP_BARS) {
        // Refresh: sell the oldest slice so the trade count keeps moving.
        // If that slice alone is below the minimum notional, sell all
        // (emptying the position is exempt from the minimum).
        const oldest = slices[0];
        const sellAll = valueAt(oldest.qty, c) < minNotional;
        const id = nextClientId();
        pending.set(id, { side: "sell", slices: sellAll ? -1 : 1 });
        orders.push({
          side: "sell",
          client_id: id,
          symbol: SYMBOL,
          qty: (sellAll ? totalQty() : oldest.qty).toString(),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        lastTradeSeq = seq;
        cooldownUntil = seq + COOLDOWN_BARS;
      }
      if (orders.length === 0 && slices.length < MAX_SLICES && seq >= cooldownUntil) {
        // Build the position: buy a $100 slice, preferring dips below
        // EMA20, otherwise dollar-cost averaging every few bars.
        const dipBps = ((c - e) * BPS) / e;
        const dipBuy = dipBps <= BigInt(DIP_BPS) && rsi100() <= BigInt(RSI_MAX);
        const dcaDue = seq - lastBuySeq >= BUILD_GAP_BARS;
        if ((dipBuy || dcaDue) && cash >= SLICE_QUOTE) {
          const notional = cash < SLICE_QUOTE ? cash : SLICE_QUOTE;
          if (notional >= minNotional) {
            const id = nextClientId();
            pending.set(id, { side: "buy", slices: 1 });
            orders.push({
              side: "buy",
              client_id: id,
              symbol: SYMBOL,
              notional_quote_units: notional.toString(),
              max_slippage_bps: MAX_SLIPPAGE_BPS,
            });
            lastTradeSeq = seq;
            lastBuySeq = seq;
            cooldownUntil = seq + COOLDOWN_BARS;
          }
        }
      }
    }

    process.stdout.write(JSON.stringify({ type: "reply", seq, orders }) + "\n");
    void state;
  });
}

main();
