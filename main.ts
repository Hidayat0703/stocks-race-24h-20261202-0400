import { pathToFileURL } from 'node:url';
import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, Bot, OrderInput } from './vendor/makefun-bars.ts';

export interface Parameters {
  lookback: number;
  dipBps: number;
  targetBps: number;
  stopBps: number;
  maxHold: number;
  cooldown: number;
  bounceBps: number;
  weightBps: number;
  impactBps: number;
  bounceLookback: number;
  trendLookback: number;
  trendFloorBps: number;
  trailStartBps: number;
  trailBps: number;
}

export const PARAMETERS: Parameters = {
  lookback: 60, dipBps: 30, targetBps: 120, stopBps: 150,
  maxHold: 180, cooldown: 10, bounceBps: 15, weightBps: 2200, impactBps: 5,
  bounceLookback: 10, trendLookback: 60, trendFloorBps: -50,
  trailStartBps: 60, trailBps: 0,
};

const BPS = 10_000n;
const min = (...values: bigint[]) => values.reduce((a, b) => a < b ? a : b);

// A symbol has one inventory lot. Its exit always sends the account's entire quantity.
export function createStrategy(parameters: Parameters = PARAMETERS): Bot {
  const histories = new Map<string, bigint[]>();
  const opened = new Map<string, number>();
  const lastExit = new Map<string, number>();
  const peakMarks = new Map<string, bigint>();
  let peak = 0n;
  let halted = false;

  return {
    onBatch(state: BarsState, batch: Batch): OrderInput[] {
      for (const fill of batch.fills) {
        if (fill.status !== 'filled') continue;
        if (fill.side === 'buy') opened.set(fill.symbol, batch.seq);
        else {
          opened.delete(fill.symbol);
          peakMarks.delete(fill.symbol);
          lastExit.set(fill.symbol, batch.seq);
        }
      }
      if (state.equity > peak) peak = state.equity;
      if (state.equity * BPS < peak * 8800n) halted = true;

      const orders: OrderInput[] = [];
      let cash = state.cash;
      const bars = [...batch.bars].sort((a, b) => a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0);
      for (const bar of bars) {
        const close = BigInt(bar.c);
        const history = histories.get(bar.symbol) ?? [];
        history.push(close);
        const historyLimit = Math.max(parameters.lookback, parameters.trendLookback + 1, parameters.bounceLookback);
        if (history.length > historyLimit) history.shift();
        histories.set(bar.symbol, history);
        const position = state.positions.get(bar.symbol);
        if (position && position.qty > 0n) {
          const mark = state.value(bar.symbol, position.qty);
          const age = batch.seq - (opened.get(bar.symbol) ?? batch.seq);
          const peakMark = (peakMarks.get(bar.symbol) ?? 0n) > mark ? peakMarks.get(bar.symbol)! : mark;
          peakMarks.set(bar.symbol, peakMark);
          const profit = mark * BPS >= position.cost * BigInt(10_000 + parameters.targetBps);
          const stop = mark * BPS <= position.cost * BigInt(10_000 - parameters.stopBps);
          const trailing = parameters.trailBps > 0 && peakMark * BPS >= position.cost * BigInt(10_000 + parameters.trailStartBps)
            && mark * BPS <= peakMark * BigInt(10_000 - parameters.trailBps);
          if (!state.warmingUp && (profit || stop || trailing || age >= parameters.maxHold || halted)) {
            orders.push({ side: 'sell', symbol: bar.symbol, qty: position.qty, max_slippage_bps: 200 });
          }
          continue;
        }
        if (state.warmingUp || halted || history.length < parameters.lookback) continue;
        if (parameters.trendLookback > 0) {
          if (history.length <= parameters.trendLookback) continue;
          const earlier = history[history.length - 1 - parameters.trendLookback];
          if (close * BPS < earlier * BigInt(10_000 + parameters.trendFloorBps)) continue;
        }
        if (batch.seq - (lastExit.get(bar.symbol) ?? -parameters.cooldown) < parameters.cooldown) continue;
        const high = history.slice(-parameters.lookback).reduce((a, b) => a > b ? a : b);
        if (close * BPS > high * BigInt(10_000 - parameters.dipBps)) continue;
        const recentLow = history.slice(-parameters.bounceLookback).reduce((a, b) => a < b ? a : b);
        if (close * BPS < recentLow * BigInt(10_000 + parameters.bounceBps)) continue;
        const depths = state.depthAt(bar.symbol);
        if (!depths || depths.length === 0 || depths.some(d => d <= 0n)) continue;
        // Limit combined hop impact by sharing the budget evenly across hops.
        const depthBudget = min(...depths) * BigInt(parameters.impactBps) / (BPS * BigInt(depths.length));
        const amount = min(cash, state.equity * BigInt(parameters.weightBps) / BPS,
          state.weightRoom(bar.symbol), depthBudget);
        if (amount < BigInt(state.hello.fees.min_notional_quote_units)) continue;
        orders.push({ side: 'buy', symbol: bar.symbol, notional_quote_units: amount, max_slippage_bps: 200 });
        cash -= amount;
      }
      return orders;
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runBars(createStrategy());
}
