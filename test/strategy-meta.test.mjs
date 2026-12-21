import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DEFAULT_PARAMS, SIGN_INTERVALS } from '../dist/index.js';

const meta = JSON.parse(fs.readFileSync(new URL('../strategy.json', import.meta.url), 'utf8'));
const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

test('strategy.json 与 package.json 同版本（前端靠它对齐「页面上写的版本」）', () => {
  assert.equal(meta.package, pkg.name);
  assert.equal(meta.version, pkg.version);
  assert.equal(meta.schema, 1);
});

test('strategy.json 的 params 就是当前 DEFAULT_PARAMS', () => {
  assert.deepEqual(meta.params, DEFAULT_PARAMS);
});

test('strategy.json 字段：胜率型目标 / 版本适用范围', () => {
  assert.equal(meta.strategy.type, 'winrate');
  assert.equal(meta.strategy.target_win_rate, 0.618);
  assert.deepEqual(meta.strategy.intervals_tested, ['1h']);
  for (const iv of meta.strategy.intervals_tested) assert.ok(SIGN_INTERVALS.includes(iv));
  assert.ok(Array.isArray(meta.strategy.caveats_zh) && meta.strategy.caveats_zh.length >= 3);
});

test('strategy.brief：一段话策略思路，≤280 字符且 ≤140 汉字（给其它 AI 学习用）', () => {
  const brief = meta.strategy.brief;
  assert.equal(typeof brief, 'string');
  assert.ok(brief.length > 80, 'brief 太短，没覆盖核心规则');
  assert.ok(brief.length <= 280, `brief ${brief.length} 字符，超过 280 上限`);
  const cjk = (brief.match(/[\u4e00-\u9fff]/g) || []).length;
  assert.ok(cjk <= 140, `brief ${cjk} 汉字，超过 140 上限`);
  assert.ok(!brief.includes('\n'), 'brief 必须是单段文字');
  // 核心要素：方向/标的、阈值、趋势过滤、突破、锁盈、时间获利、胜率
  for (const kw of ['只做多', '0.55', 'EMA200', '30', 'ATR', '36', '61.78%']) {
    assert.ok(brief.includes(kw), `brief 缺核心要素 ${kw}`);
  }
});

test('factors：full 权重和为 1，native（vote=0）重归一化后和也为 1', () => {
  const sum = (k) => meta.factors.reduce((a, f) => a + f[k], 0);
  assert.ok(Math.abs(sum('weight') - 1) < 1e-9);
  assert.ok(Math.abs(sum('native_weight') - 1) < 1e-9);
  const keys = meta.factors.map((f) => f.key);
  assert.deepEqual(keys, ['m0', 'basis', 'trend', 'vote', 'volume']);
  assert.equal(meta.factors.find((f) => f.key === 'vote').native_weight, 0);
  for (const f of meta.factors) assert.ok(f.name_zh && f.name_en);
});

test('variants：native / full 两套口径（权重各自归一、与 use_vote 对应）', () => {
  assert.equal(meta.variants.length, 2);
  const byId = Object.fromEntries(meta.variants.map((v) => [v.id, v]));
  assert.equal(byId.native.use_vote, false);
  assert.equal(byId.full.use_vote, true);
  assert.equal(byId.native.weights.vote, 0);
  assert.ok(Math.abs(Object.values(byId.native.weights).reduce((a, b) => a + b, 0) - 1) < 1e-9);
  assert.ok(Math.abs(Object.values(byId.full.weights).reduce((a, b) => a + b, 0) - 1) < 1e-9);
  assert.deepEqual(byId.full.weights, meta.params.weights);
  for (const v of meta.variants) assert.ok(v.name_zh && v.name_en && v.desc_zh && v.desc_en);
  // 回测表两种 mode 都有：native 为主口径（全区间全过），full 为伪投票参考
  const modes = new Set(meta.backtest_runs.map((r) => r.mode));
  assert.deepEqual([...modes].sort(), ['full', 'native']);
  assert.equal(meta.default_variant, 'full');
});

test('rules：0.4.0 口径（锁盈 + 时间获利 + trail 关 + 突破 30）与参数一致', () => {
  const p = meta.params;
  const r = meta.rules;
  assert.equal(r.entry.score_threshold, p.score_threshold);
  assert.equal(r.entry.breakout_lookback, p.breakout_lookback);
  assert.equal(r.entry.regime_filter.enabled, p.regime_filter);
  assert.equal(r.entry.regime_filter.fast_ema, p.regime_fast_ema);
  assert.equal(r.entry.regime_filter.slow_ema, p.regime_slow_ema);
  assert.equal(r.exit.tp_atr_mult, p.tp_atr_mult);
  assert.equal(r.exit.sl_atr_mult, p.sl_atr_mult);
  assert.equal(r.exit.lock.trigger_atr, p.lock_trigger_atr);
  assert.equal(r.exit.lock.lock_atr, p.lock_atr);
  assert.equal(r.exit.lock.exit_reason, 'sl');
  assert.equal(r.exit.time_profit_bars, p.time_profit_bars);
  assert.equal(r.exit.trail_atr_mult, p.trail_atr_mult);
  assert.equal(r.exit.hold_bars_limit, p.hold_bars_limit);
  assert.deepEqual(r.exit.order, ['tp', 'sl', 'profit_time', 'trail', 'flip', 'timeout']);
  assert.deepEqual(meta.exit_reasons, ['tp', 'sl', 'trail', 'profit_time', 'flip', 'timeout']);
});

test('backtest_runs：12 组（2 币 × 2 口径 × 3 段），全区间 native 过门槛且胜率 61.8%', () => {
  assert.equal(meta.backtest_runs.length, 12);
  const get = (symbol, mode, segment) => meta.backtest_runs.find((r) => r.symbol === symbol && r.mode === mode && r.segment === segment);
  for (const sym of ['BTCUSDT', 'ETHUSDT']) {
    const full = get(sym, 'native', 'full');
    assert.ok(full, `${sym} native full 缺`);
    assert.equal(full.all_gates, true);
    assert.ok(Math.abs(full.win_rate - 0.618) < 0.01, `${sym} 全区间胜率应 ~61.8%，实际 ${full.win_rate}`);
  }
  // 分段诚实披露：OOS 两币都不过门槛
  for (const sym of ['BTCUSDT', 'ETHUSDT']) assert.equal(get(sym, 'native', 'oos').all_gates, false);
  // 每个 run 的五门槛判定必须与自身数字自洽
  for (const r of meta.backtest_runs) {
    assert.equal(r.gates.trades, r.trades >= 100);
    assert.equal(r.gates.expectancy, r.expectancy_r > 0.1);
    assert.equal(r.gates.win_rate, r.wr_margin_pp > 5);
    assert.equal(r.gates.profit_factor, r.profit_factor > 1.5);
    assert.equal(r.gates.recovery, r.recovery > 2);
    assert.equal(r.all_gates, Object.values(r.gates).every(Boolean));
  }
});

test('风险/效率指标：sharpe/sortino/calmar/exposure/payoff/kelly… 齐全且与收益指标自洽', () => {
  const need = ['sharpe', 'sortino', 'calmar', 'trade_sharpe', 'trade_return_sd', 'exposure_pct', 'trades_per_year',
    'avg_hold_bars', 'median_hold_bars', 'max_hold_bars', 'payoff_ratio', 'kelly_pct', 'best_trade_r', 'worst_trade_r', 'max_dd_duration_days'];
  for (const r of meta.backtest_runs) {
    for (const k of need) assert.equal(typeof r[k], 'number', `${r.symbol}/${r.mode}/${r.segment} 缺 ${k}`);
    assert.ok(r.sharpe > 0 && r.sortino > 0, '全区间/分段年化 sharpe、sortino 应为正');
    assert.ok(r.exposure_pct > 0 && r.exposure_pct < 100);
    assert.ok(r.trades_per_year > 0);
    assert.ok(r.avg_hold_bars >= 1 && r.median_hold_bars >= 1 && r.max_hold_bars >= r.avg_hold_bars * 0.5);
    assert.ok(Math.abs(r.calmar - r.recovery) < 0.011, 'calmar 应等于 recovery（net_r/max_dd_r）');
    assert.ok(Math.abs(r.payoff_ratio - r.avg_win_r / r.avg_loss_r) < 0.011, 'payoff = avg_win/|avg_loss|');
    assert.ok(r.worst_trade_r < 0 && r.best_trade_r > 0);
    assert.ok(r.kelly_pct >= 0 && r.kelly_pct < 1);
  }
  // 主口径具体数字（BTC native 全区间）与回测记录一致
  const btc = meta.backtest_runs.find((r) => r.symbol === 'BTCUSDT' && r.mode === 'native' && r.segment === 'full');
  assert.ok(Math.abs(btc.sharpe - 1.43) < 0.05, `BTC native 全区间 sharpe ≈ 1.43，实际 ${btc.sharpe}`);
  assert.ok(Math.abs(btc.sortino - 2.77) < 0.1);
  // 指标口径说明
  const defKeys = meta.metric_defs.map((d) => d.key);
  for (const k of ['sharpe', 'sortino', 'calmar', 'exposure_pct', 'payoff_ratio', 'kelly_pct']) assert.ok(defKeys.includes(k), `metric_defs 缺 ${k}`);
});

test('package.json 暴露 ./strategy.json 子路径（前端 / npm 可直接读）', () => {
  assert.equal(pkg.exports['./strategy.json'], './strategy.json');
  assert.ok(pkg.files.includes('strategy.json'));
  assert.ok(pkg.scripts['strategy:meta'] && pkg.scripts['strategy:purge']);
});
