/**
 * 口径变体单测（native / full）——@0xfits/sign
 * 下游（jinli /sign）把两种口径分成两屏让用户切换：每份输出自带 `variant`，
 * 或用 computeJinliVariants 一次拿两套。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const { computeJinliSignal, computeJinliVariants, periodKey, DEFAULT_PARAMS } = await import('../dist/index.js');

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

/** 每个 1h 桶一份看多 agg（total=3 → vote 分量可用） */
const bullAggs = (candles) => {
  const seen = new Set();
  const out = [];
  for (const c of candles) {
    const pk = periodKey('1h', c.t);
    if (seen.has(pk)) continue;
    seen.add(pk);
    out.push({ horizon: '1h', period_key: pk, bull: 3, bear: 0, total: 3 });
  }
  return out;
};

const input = (candles, extra = {}) => ({ interval: '1h', candles, now: NOW, ...extra });

test('variant：use_vote=false → native；true/默认 → full；缺 voteAggs 时 full 也只是权重回退，variant 仍是 full', () => {
  const c = ramp(300);
  assert.equal(computeJinliSignal(input(c), { use_vote: false }).variant, 'native');
  assert.equal(computeJinliSignal(input(c), { use_vote: true }).variant, 'full');
  assert.equal(computeJinliSignal(input(c)).variant, 'full');
  assert.equal(DEFAULT_PARAMS.use_vote, true, '默认口径 = full');
  // 空数据早返回也带 variant
  assert.equal(computeJinliSignal({ interval: '1h', candles: [], now: NOW }, { use_vote: false }).variant, 'native');
});

test('缺 voteAggs 时：full 与 native 的统计完全一致（权重回退到 0.40/0.275/0.225/0.10）', () => {
  const c = ramp(300);
  const n = computeJinliSignal(input(c), { use_vote: false });
  const f = computeJinliSignal(input(c), { use_vote: true });
  assert.deepEqual(f.stats, n.stats);
  assert.deepEqual(f.actions, n.actions);
  assert.equal(f.variant, 'full');
  assert.equal(n.variant, 'native');
});

test('有投票样本时：full 与 native 给出不同结果（vote 因子真的参与打分）', () => {
  const c = ramp(300);
  const agg = bullAggs(c);
  const n = computeJinliSignal(input(c, { voteAggs: agg }), { use_vote: false });
  const f = computeJinliSignal(input(c, { voteAggs: agg }), { use_vote: true });
  assert.ok(f.summary.components.vote > 0, 'full 口径的 vote 分量应可用');
  assert.ok(f.summary.score !== n.summary.score || JSON.stringify(f.actions) !== JSON.stringify(n.actions), '两口径结果应有差异');
});

test('computeJinliVariants：等价于分别按 use_vote=false/true 调 computeJinliSignal，且其余 params 覆盖同时生效', () => {
  const c = ramp(300);
  const agg = bullAggs(c);
  const inp = input(c, { voteAggs: agg });
  const both = computeJinliVariants(inp);
  assert.deepEqual(both.native, computeJinliSignal(inp, { use_vote: false }));
  assert.deepEqual(both.full, computeJinliSignal(inp, { use_vote: true }));
  assert.equal(both.native.variant, 'native');
  assert.equal(both.full.variant, 'full');

  const thr = { score_threshold: 0.4 };
  const both2 = computeJinliVariants(inp, thr);
  assert.deepEqual(both2.native, computeJinliSignal(inp, { ...thr, use_vote: false }));
  assert.deepEqual(both2.full, computeJinliSignal(inp, { ...thr, use_vote: true }));
});
