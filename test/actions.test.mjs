/**
 * 买卖动作输出单测（actions / qty / trade_id）——@0xfits/sign
 * 下游（jinli /sign K 线标记）靠 actions 里每条 buy/sell 的 time/price/qty/exit_reason 打标；
 * 口径：qty = 1/ATR_entry（base 单位，1R = 1 个计价单位 → 盈亏 = return_r）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const { computeJinliSignal, DEFAULT_PARAMS } = await import('../dist/index.js');

const HOUR = 3600_000;
const T0 = Date.UTC(2026, 11, 20, 0, 0, 0);
const NOW = T0 + 400 * HOUR;

const ramp = (n, { start = 100, pct = 0.005, v = 100 } = {}) => {
  const out = [];
  let prev = start;
  for (let i = 0; i < n; i++) {
    const o = prev;
    const c = o * (1 + pct);
    out.push({ t: T0 + i * HOUR, o, h: Math.max(o, c) * 1.0001, l: Math.min(o, c) * 0.9999, c, v });
    prev = c;
  }
  return out;
};

const compute = (candles, params) => computeJinliSignal({ interval: '1h', candles, now: NOW }, params);

test('actions：buy/sell 成对、trade_id 配对、按时间升序，与 trades/markers 一一对应', () => {
  const out = compute(ramp(300));
  assert.ok(out.actions.length > 0, '需要至少一笔成交才能验证');
  // 末尾可能还持仓 → 多出一条未平仓的 buy 动作（trade_id = trades.length+1）
  const nOpen = out.position ? 1 : 0;
  assert.equal(out.actions.length, out.trades.length * 2 + nOpen);
  assert.equal(out.actions.length, out.markers.length);
  if (nOpen) {
    const last = out.actions[out.actions.length - 1];
    assert.equal(last.action, 'buy');
    assert.equal(last.trade_id, out.trades.length + 1);
    assert.equal(last.exit_reason, undefined);
  }
  for (let k = 0; k < out.trades.length; k++) {
    const tr = out.trades[k];
    const buy = out.actions[2 * k];
    const sell = out.actions[2 * k + 1];
    assert.equal(tr.trade_id, k + 1, 'trade_id 从 1 起、按开仓顺序');
    assert.equal(buy.action, 'buy');
    assert.equal(sell.action, 'sell');
    assert.equal(buy.trade_id, tr.trade_id);
    assert.equal(sell.trade_id, tr.trade_id);
    assert.equal(buy.time, tr.entry_time);
    assert.equal(buy.price, tr.entry_price);
    assert.equal(sell.time, tr.exit_time);
    assert.equal(sell.price, tr.exit_price);
    assert.equal(sell.exit_reason, tr.exit_reason);
    assert.equal(buy.exit_reason, undefined);
    assert.ok(buy.time <= sell.time);
  }
  for (let i = 1; i < out.actions.length; i++) {
    assert.ok(out.actions[i].time >= out.actions[i - 1].time, '按时间升序');
  }
  // 反过来：actions 里每条 buy 都能在 trades 的 entry_time 里找到（除末尾未平仓那条）
  const entryTimes = new Set(out.trades.map((t) => t.entry_time));
  for (const a of out.actions) {
    if (a.action === 'buy' && a.trade_id <= out.trades.length) assert.ok(entryTimes.has(a.time));
  }
});

test('qty = 1/ATR_entry（round6），买卖同量；按该数量成交时 盈亏 ≈ return_r', () => {
  const out = compute(ramp(300));
  for (const tr of out.trades) {
    assert.ok(tr.qty > 0);
    assert.ok(Math.abs(tr.qty * tr.entry_atr - 1) < 1e-4, `qty×entry_atr 应为 1（实际 ${tr.qty * tr.entry_atr}）`);
    const pnl = tr.qty * (tr.exit_price - tr.entry_price);
    assert.ok(Math.abs(pnl - tr.return_r) < 5e-3, `qty×价差 应 ≈ return_r（pnl ${pnl} vs ${tr.return_r}）`);
  }
  for (let k = 0; k < out.trades.length; k++) {
    const buy = out.actions[2 * k];
    const sell = out.actions[2 * k + 1];
    assert.equal(buy.qty, sell.qty, '平仓数量 = 开仓数量');
    assert.equal(buy.qty, out.trades[k].qty);
  }
});

test('markers 也带 trade_id / qty，sell marker 带 exit_reason（画图可直接用）', () => {
  const out = compute(ramp(300));
  const buys = out.markers.filter((m) => m.signal === 'buy');
  const sells = out.markers.filter((m) => m.signal === 'sell');
  const nOpen = out.position ? 1 : 0;
  assert.equal(buys.length, out.trades.length + nOpen);
  assert.equal(sells.length, out.trades.length);
  for (const b of buys) {
    assert.ok(b.trade_id >= 1 && b.qty > 0);
    assert.equal(b.exit_reason, undefined);
  }
  for (const s of sells) {
    assert.ok(s.trade_id >= 1 && s.qty > 0);
    assert.ok(['tp', 'sl', 'trail', 'profit_time', 'flip', 'timeout'].includes(s.exit_reason));
  }
});

test('actions 为独立数组（不与 markers 同引用）+ 无数据时返回空 actions', () => {
  const out = compute(ramp(300));
  assert.ok(Array.isArray(out.actions));
  assert.notEqual(out.actions, out.markers);
  const empty = computeJinliSignal({ interval: '1h', candles: [], now: NOW });
  assert.deepEqual(empty.actions, []);
  assert.equal(DEFAULT_PARAMS.qty, undefined, 'qty 不是策略参数，是输出字段');
});
