import test from 'node:test';
import assert from 'node:assert/strict';

// smoke：只测 dist 导出的存在性与基本形状（行为口径由 strategy.test.mjs 覆盖）。
const mod = await import('../dist/index.js');

test('dist exports: computeJinliSignal / 纯函数 / 常量 是函数或对象', () => {
  assert.equal(typeof mod.computeJinliSignal, 'function');
  for (const name of [
    'combineScore', 'signalFromScore', 'confidenceOf', 'componentReasons',
    'periodKey', 'periodBounds', 'round4', 'round6',
  ]) {
    assert.equal(typeof mod[name], 'function', `${name} 应为函数`);
  }
  assert.ok(mod.DEFAULT_PARAMS && typeof mod.DEFAULT_PARAMS === 'object');
  assert.deepEqual(mod.SIGN_INTERVALS, ['1h', '1d', '1w', '1M']);
  assert.deepEqual(mod.VOTE_HORIZONS, ['1h', 'D', 'W', 'M']);
});

test('dist exports: DEFAULT_PARAMS 形状与 v1 默认值', () => {
  const p = mod.DEFAULT_PARAMS;
  assert.equal(p.score_threshold, 0.45);
  assert.equal(p.vote_min_total, 3);
  assert.equal(p.hold_bars_limit, 240);
  assert.equal(p.entry_cooldown_bars, 3);
  assert.equal(p.loss_streak_limit, 3);
  assert.equal(p.loss_pause_bars, 10);
  assert.equal(p.tp_atr_mult, 2);
  assert.equal(p.sl_atr_mult, 1);
  assert.equal(p.atr_period, 14);
  assert.equal(p.momentum_min_bar, 12);
  assert.equal(p.trend_min_bars, 30);
  assert.equal(p.volume_min_bars, 20);
  assert.deepEqual(p.weights, { m0: 0.32, basis: 0.22, trend: 0.18, vote: 0.2, volume: 0.08 });
  assert.deepEqual(p.momentum_weights, [0.35, 0.3, 0.2, 0.15]);
  assert.equal(p.momentum_epsilon, 0.0003);
  assert.equal(p.momentum_min_abs, 0.25);
  assert.equal(p.trend_slope_weight, 0.5);
  assert.equal(p.basis_z_divisor, 2.2);
});

test('computeJinliSignal 空数据：NO_DATA 占位不抛异常', () => {
  const out = mod.computeJinliSignal({ interval: '1h', candles: [] });
  assert.equal(out.summary.signal, 'hold');
  assert.ok(out.summary.reasons.includes('NO_DATA'));
  assert.deepEqual(out.markers, []);
  assert.equal(out.stats.total_trades, 0);
  assert.equal(out.position, null);
  assert.deepEqual(out.results, []);
});
