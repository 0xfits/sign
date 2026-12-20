import test from 'node:test';
import assert from 'node:assert/strict';

// smoke：只测 dist 导出的存在性与基本形状；策略主体未搬运时跳过行为断言。
const mod = await import('../dist/index.js');

test('dist exports: computeJinliSignal 是函数', () => {
  assert.equal(typeof mod.computeJinliSignal, 'function');
});

test('dist exports: DEFAULT_JINLI_PARAMS 形状与 v1 默认值', () => {
  const p = mod.DEFAULT_JINLI_PARAMS;
  assert.ok(p && typeof p === 'object');
  assert.deepEqual(p.weights, { m0: 0.32, basis: 0.22, trend: 0.18, vote: 0.2, volume: 0.08 });
  assert.deepEqual(p.m0.windows, [1, 3, 6, 12]);
  assert.deepEqual(p.m0.weights, [0.35, 0.3, 0.2, 0.15]);
  assert.equal(p.m0.threshold, 0.0003);
  assert.equal(p.basis.z_threshold, 2.2);
  assert.deepEqual(p.basis.session_windows_min, { asia: 45, europe: 40, americas: 40 });
  assert.equal(p.ema_fast, 12);
  assert.equal(p.ema_slow, 26);
  assert.equal(p.atr_period, 14);
  assert.equal(p.vol_sma_period, 20);
  assert.equal(p.signal_threshold, 0.45);
  assert.equal(p.tp_atr_mult, 2);
  assert.equal(p.sl_atr_mult, 1);
  assert.equal(p.max_hold_bars, 240);
  assert.equal(p.cooldown_bars, 3);
  assert.equal(p.loss_streak_limit, 3);
  assert.equal(p.loss_pause_bars, 10);
  assert.equal(p.min_vote_total, 3);
});

test('computeJinliSignal 骨架：未搬运实现时抛 not implemented', () => {
  assert.throws(
    () => mod.computeJinliSignal({ candles: [] }),
    (err) => err instanceof Error && /not implemented/.test(err.message),
  );
});
