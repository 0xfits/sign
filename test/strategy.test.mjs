/**
 * 锦鲤信号策略纯函数单测（@0xfits/sign，test/strategy.test.mjs）。
 * 跑法：cd sign && npm run build && npm test（node --test test/*.test.mjs，直接 import dist）
 * 纯函数零依赖：无 DB / http，dist 由 tsc 从 src/index.ts 构建。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const {
  computeJinliSignal,
  combineScore,
  signalFromScore,
  confidenceOf,
  componentReasons,
  periodKey,
  periodBounds,
  HORIZON_OF,
  DEFAULT_PARAMS,
} = await import('../dist/index.js');

const HOUR = 3600_000;
const T0 = Date.UTC(2026, 11, 20, 0, 0, 0); // 2026-12-20T00:00Z（周日）
const NOW = T0 + 400 * HOUR; // 远超所有测试序列：全部 K 线视为已收盘

/** 上升序列：每根 close = prev×(1+pct)，TR≈|Δ| */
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

/** 指定下标改为下跌（pct 为负），其余保持 */
const mutate = (candles, index, pct, v) => {
  const prev = index === 0 ? candles[0].o : candles[index - 1].c;
  const o = prev;
  const c = o * (1 + pct);
  const bar = { t: candles[index].t, o, h: Math.max(o, c) * 1.0001, l: Math.min(o, c) * 0.9999, c, v: v ?? candles[index].v };
  const out = candles.slice();
  out[index] = bar;
  return out;
};

/** 从某下标起改为横盘（close 不变） */
const flattenFrom = (candles, index) => {
  const out = candles.slice();
  const level = index === 0 ? candles[0].c : out[index - 1].c;
  for (let i = index; i < out.length; i++) {
    out[i] = { t: out[i].t, o: level, h: level, l: level, c: level, v: out[i].v };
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

/** 前 switchIndex 根看多、之后看空（模拟桶切换后改向） */
const switchAggs = (candles, switchIndex) => {
  const seen = new Map();
  candles.forEach((c, i) => {
    const pk = periodKey('1h', c.t);
    if (seen.has(pk)) return;
    seen.set(pk, i < switchIndex ? 'bull' : 'bear');
  });
  return [...seen.entries()].map(([pk, dir]) => ({
    horizon: '1h',
    period_key: pk,
    bull: dir === 'bull' ? 3 : 0,
    bear: dir === 'bear' ? 3 : 0,
    total: 3,
  }));
};

const compute = (candles, opts = {}) => computeJinliSignal({
  interval: opts.interval || '1h',
  candles,
  futures: opts.futures,
  voteAggs: opts.voteAggs,
  now: opts.now ?? NOW,
}, opts.params);

/** v1 机制口径（关掉 v2 的趋势/突破过滤与移动止盈，恢复 flip 出场）—— 用于隔离测试风控状态机 */
const MECH = {
  regime_filter: false,
  breakout_lookback: 0,
  exit_on_flip: true,
  trail_atr_mult: 0,
  lock_trigger_atr: 0,
  time_profit_bars: 0,
  tp_atr_mult: 2,
  sl_atr_mult: 1,
  score_threshold: 0.45,
};

// ---------------------------------------------------------------------------
// period_key / 周期边界（UTC 对齐）
// ---------------------------------------------------------------------------

test('periodKey：UTC 对齐四周期', () => {
  assert.equal(periodKey('1h', Date.UTC(2026, 11, 20, 13, 45)), '2026-12-20T13');
  assert.equal(periodKey('D', Date.UTC(2026, 11, 20, 23, 59)), '2026-12-20');
  // 2026-12-20 是周日 → 属 2026-W51（周一为周首）；12-21 周一 → 2026-W52
  assert.equal(periodKey('W', Date.UTC(2026, 11, 20)), '2026-W51');
  assert.equal(periodKey('W', Date.UTC(2026, 11, 21)), '2026-W52');
  assert.equal(periodKey('W', Date.UTC(2021, 0, 1)), '2020-W53');
  assert.equal(periodKey('M', Date.UTC(2026, 11, 31, 23)), '2026-12');
});

test('periodBounds：周期结束 = 下一边界', () => {
  const h = periodBounds('1h', Date.UTC(2026, 11, 20, 13, 45));
  assert.equal(h.starts_at, Date.UTC(2026, 11, 20, 13));
  assert.equal(h.ends_at, Date.UTC(2026, 11, 20, 14));

  const d = periodBounds('D', Date.UTC(2026, 11, 20, 5));
  assert.equal(d.ends_at, Date.UTC(2026, 11, 21));

  const w = periodBounds('W', Date.UTC(2026, 11, 20)); // 周日 → 周一为周首
  assert.equal(w.starts_at, Date.UTC(2026, 11, 14));
  assert.equal(w.ends_at, Date.UTC(2026, 11, 21));

  const m = periodBounds('M', Date.UTC(2026, 11, 31));
  assert.equal(m.starts_at, Date.UTC(2026, 11, 1));
  assert.equal(m.ends_at, Date.UTC(2027, 0, 1));
});

// ---------------------------------------------------------------------------
// 权重 / 阈值 / confidence（v1 口径）
// ---------------------------------------------------------------------------

test('combineScore：vote 不足时 0.20 权重按比例分给其余四项（归一化）', () => {
  const base = { basis: 0, trend: 0, volume: 0, vote: 0, vote_total: 0 };
  // 无投票：m0 权重 0.32/0.80 = 0.40
  assert.equal(combineScore({ ...base, m0: 1 }), 0.4);
  assert.equal(combineScore({ ...base, m0: -1 }), -0.4);
  // 四项满分（vote 不可用）= 0.40 + 0.275 + 0.225 + 0.10 = 1.0
  assert.equal(combineScore({ ...base, m0: 1, basis: 1, trend: 1, volume: 1 }), 1);
  // vote 可用（total≥3）：原权重 0.32+0.22+0.18+0.20+0.08 = 1.0
  assert.equal(combineScore({ m0: 1, basis: 1, trend: 1, vote: 1, volume: 1, vote_total: 3 }), 1);
  assert.equal(combineScore({ m0: 0, basis: 0, trend: 0, vote: 1, volume: 0, vote_total: 3 }), 0.2);
  // total=2（样本不足）→ vote 权重不生效
  assert.equal(combineScore({ m0: 0, basis: 0, trend: 0, vote: 1, volume: 0, vote_total: 2 }), 0);
});

test('signalFromScore / confidenceOf：阈值与置信度口径', () => {
  assert.equal(signalFromScore(0.55), 'buy');
  assert.equal(signalFromScore(0.5499), 'hold');
  assert.equal(signalFromScore(-0.55), 'sell');
  // 阈值可覆盖（v1 口径 0.45）
  assert.equal(signalFromScore(0.45, { score_threshold: 0.45 }), 'buy');
  assert.equal(signalFromScore(0), 'hold');
  assert.equal(confidenceOf(0), 0.5);
  assert.equal(confidenceOf(0.5), 0.75);
  assert.equal(confidenceOf(1), 0.99);
  assert.equal(confidenceOf(-0.8), 0.9); // 0.5+0.5×0.8 = 0.9
});

test('componentReasons：投票不足 / 同向 / 冲突码', () => {
  const insufficient = componentReasons({ m0: 1, basis: 0, trend: 0, volume: 0, vote: 0, vote_total: 0 }, 0.6);
  assert.ok(insufficient.includes('VOTE_INSUFFICIENT'));
  assert.ok(!insufficient.includes('VOTE_AGREE'));
  const agree = componentReasons({ m0: 1, basis: 0, trend: 0, volume: 0, vote: 1, vote_total: 5 }, 0.6);
  assert.ok(agree.includes('VOTE_AGREE'));
  const conflict = componentReasons({ m0: 1, basis: 0, trend: 0, volume: 0, vote: -1, vote_total: 5 }, 0.6);
  assert.ok(conflict.includes('VOTE_CONFLICT'));
  const below = componentReasons({ m0: 0, basis: 0, trend: 0, volume: 0, vote: 0, vote_total: 0 }, 0.1);
  assert.ok(below.includes('SCORE_BELOW_THRESHOLD'));
});

// ---------------------------------------------------------------------------
// 三态：上升 buy / 下降 sell / 震荡 hold
// ---------------------------------------------------------------------------

test('上升序列 → buy（v2+：EMA50>EMA200 且 close>EMA200 + 突破后入场）', () => {
  const candles = ramp(300);
  const out = compute(candles);
  assert.equal(out.summary.signal, 'buy');
  assert.equal(out.summary.direction, 'long');
  assert.ok(out.markers.length > 0);
  assert.equal(out.markers[0].signal, 'buy');
  // 趋势过滤要等 EMA200 播种（bar199）才放行 → 首个入场在 bar199
  assert.equal(out.markers[0].time, candles[199].t);
  // 持仓期间的 buy 信号全部被同向去重拦下（shadowCount）
  assert.ok(out.stats.blocked >= 1, `blocked=${out.stats.blocked}`);
  // 全程上涨 → 全部止盈：return_r ≥ 5（tp 5×ATR），无亏损
  assert.ok(out.stats.total_trades >= 2);
  assert.equal(out.stats.losses, 0);
  assert.equal(out.stats.wins, out.stats.total_trades);
  assert.equal(out.stats.win_rate, 1);
  for (const tr of out.trades) {
    assert.equal(tr.exit_reason, 'tp');
    assert.ok(tr.return_r >= 4.999, `return_r=${tr.return_r}`);
  }
  // 无亏损 → profit_factor 封顶 999.9999（避免 Infinity），回撤 0
  assert.equal(out.stats.profit_factor, 999.9999);
  assert.equal(out.stats.max_drawdown_unit, 0);
  assert.equal(out.stats.open_position, out.position !== null);
  // 每个 sell marker 紧随其对应 buy，且 count 对齐
  const buys = out.markers.filter((m) => m.signal === 'buy');
  const sells = out.markers.filter((m) => m.signal === 'sell');
  assert.equal(buys.length, out.trades.length + (out.position ? 1 : 0));
  assert.equal(sells.length, out.trades.length);
});

test('下降序列 → sell（只做多 → 无 buy marker、无成交）', () => {
  const candles = ramp(120, { pct: -0.005 });
  const out = compute(candles);
  assert.equal(out.summary.signal, 'sell');
  assert.equal(out.summary.direction, 'short');
  assert.equal(out.markers.length, 0);
  assert.equal(out.stats.total_trades, 0);
  assert.equal(out.stats.win_rate, 0);
  assert.equal(out.position, null);
});

test('横盘序列 → hold（m0 无向、量能 0；trend 斜率取负号）', () => {
  const candles = flattenFrom(ramp(60), 0).map((c, i) => ({ ...c, c: 100, o: 100, h: 100, l: 100, v: 100, t: T0 + i * HOUR }));
  const out = compute(candles);
  assert.equal(out.summary.signal, 'hold');
  assert.equal(out.summary.direction, 'neutral');
  assert.equal(out.markers.length, 0);
  assert.equal(out.stats.total_trades, 0);
  // 恒等序列：m0=0、trend = 0 + (−1)×0.5、score = 0.225×(−0.5) = −0.1125
  assert.equal(out.summary.score, -0.1125);
  assert.equal(out.summary.components.m0, 0);
  assert.ok(out.summary.reasons.includes('SCORE_BELOW_THRESHOLD'));
  assert.ok(out.summary.reasons.includes('VOTE_INSUFFICIENT'));
});

// ---------------------------------------------------------------------------
// basis 分量（M1）：期货溢价高 → 偏空；现货强于期货 → 偏多
// ---------------------------------------------------------------------------

test('basis：末根溢价跳升 → 负分量（多头拥挤偏空）', () => {
  const n = 45;
  const candles = flattenFrom(ramp(n), 0).map((c, i) => ({ ...c, c: 100, o: 100, h: 100, l: 100, v: 100, t: T0 + i * HOUR }));
  const premium = 0.001;
  const futures = candles.map((c, i) => ({ t: c.t, c: c.c * (i === n - 1 ? 0.01 : premium) }));
  const out = compute(candles, { futures });
  // 亚洲时段（T0=00Z +8h = 08:00）1h → win=5；前 4 根窗口 std=0 → 0，末根 z≈2 → −0.909
  assert.ok(out.summary.components.basis < -0.5, `basis=${out.summary.components.basis}`);
  assert.ok(out.summary.reasons.includes('BASIS_Z'));
});

test('basis：现货强于期货（期货贴水）→ 正分量', () => {
  const n = 45;
  const candles = flattenFrom(ramp(n), 0).map((c, i) => ({ ...c, c: 100, o: 100, h: 100, l: 100, v: 100, t: T0 + i * HOUR }));
  const futures = candles.map((c, i) => ({ t: c.t, c: c.c * (i === n - 1 ? 0.0001 : 0.001) }));
  const out = compute(candles, { futures });
  assert.ok(out.summary.components.basis > 0.5, `basis=${out.summary.components.basis}`);
});

test('basis：无 futures 数据 → 分量 0（不阻断）', () => {
  const out = compute(ramp(60));
  assert.equal(out.summary.components.basis, 0);
});

// ---------------------------------------------------------------------------
// 风控：止盈 / 止损 / 反向 flip / 超时 / 连亏暂停 / 冷却
// ---------------------------------------------------------------------------

test('止损 + 连亏 3 笔暂停 10 根 + 冷却 3 根（M4）', () => {
  // 0-13 上升（bull 投票）→ 14 入场；15/20/25 三连崩 → 三笔止损；
  // 26..35 出口被 LOSS_STREAK_PAUSE 拦（10 根），36 恢复入场
  let candles = ramp(45);
  for (const crashAt of [15, 20, 25]) candles = mutate(candles, crashAt, -0.03);
  const out = compute(candles, { voteAggs: bullAggs(candles), params: MECH });

  assert.equal(out.stats.losses, 3);
  assert.equal(out.stats.max_loss_streak, 3);
  const firstThree = out.trades.slice(0, 3);
  for (const tr of firstThree) {
    assert.equal(tr.exit_reason, 'sl');
    assert.ok(tr.return_r <= -1, `return_r=${tr.return_r}`);
    assert.equal(tr.result, 'loss');
  }
  // 暂停窗口内的 buy 候选被拦（shadowCount）：2 个 ATR_WARMUP + 3 个 COOLDOWN + 10 个暂停
  assert.ok(out.stats.blocked >= 11, `blocked=${out.stats.blocked}`);
  // 第 3 次平仓（bar25）到恢复入场（bar36）间隔 ≥ 11 根 K 线
  const sells = out.markers.filter((m) => m.signal === 'sell');
  const buys = out.markers.filter((m) => m.signal === 'buy');
  const thirdSellIdx = candles.findIndex((c) => c.t === sells[2].time);
  const nextBuyIdx = candles.findIndex((c) => c.t === buys[3].time);
  assert.ok(nextBuyIdx - thirdSellIdx >= 11, `gap=${nextBuyIdx - thirdSellIdx}`);
  // 暂停后恢复 → 至少一笔止盈（win）
  assert.ok(out.stats.wins >= 1);
  assert.ok(out.stats.profit_factor > 0 && out.stats.profit_factor !== 999.9999);
});

test('止损优先级：崩溃 bar 直接 SL，不等 flip', () => {
  let candles = ramp(30);
  candles = mutate(candles, 15, -0.08);
  const out = compute(candles, { voteAggs: bullAggs(candles), params: MECH });
  const first = out.trades[0];
  assert.ok(first);
  assert.equal(first.exit_reason, 'sl');
  assert.equal(first.exit_time, candles[15].t);
  assert.ok(first.return_r <= -1);
});

test('反向信号出场（flip）：多转空平仓，不触发 SL', () => {
  // 0-13 上升 → 14 入场（bull 投票）；14 起微跌 −0.04%/bar 且量能翻倍（19 起）；
  // 投票桶 15 起转 bear → bar16 起 m0=−1 + vote=−1 → score −0.60 → sell → flip
  let candles = ramp(40);
  for (let i = 14; i < candles.length; i++) candles = mutate(candles, i, -0.0004, i >= 19 ? 200 : 100);
  const out = compute(candles, { voteAggs: switchAggs(candles, 15), params: MECH });

  assert.equal(out.stats.total_trades, 1);
  const trade = out.trades[0];
  assert.equal(trade.exit_reason, 'flip');
  assert.equal(trade.entry_time, candles[14].t);
  assert.equal(trade.exit_time, candles[16].t);
  assert.ok(trade.return_r < 0, `return_r=${trade.return_r}`); // 微跌 → 小亏，未到 −1 ATR
  assert.equal(out.stats.losses, 1);
  assert.equal(out.position, null);
  // flip 后全程 bear 信号 → 不再有 buy 入场
  assert.equal(out.markers.filter((m) => m.signal === 'buy').length, 1);
});

test('持有超时（timeout）：240 根后平仓，entry=exit 价 → return_r=0', () => {
  // 0-13 上升 → 14 入场（bull 投票）→ 14 起横盘：不涨不跌、无 flip → 240 根超时
  let candles = ramp(270);
  candles = flattenFrom(candles, 14);
  const out = compute(candles, { voteAggs: bullAggs(candles), params: MECH });

  const timeout = out.trades.find((t) => t.exit_reason === 'timeout');
  assert.ok(timeout, `trades=${JSON.stringify(out.trades.map((t) => t.exit_reason))}`);
  assert.equal(timeout.entry_time, candles[14].t);
  assert.equal(timeout.exit_time, candles[14 + 240].t);
  assert.equal(timeout.return_r, 0);
  assert.equal(timeout.result, 'flat');
  // 全横盘后 m0 四窗口皆 0 → score 变 hold，不再有新入场；持仓期间的 buy 信号被同向去重拦下
  assert.equal(out.stats.total_trades, 1);
  assert.equal(out.position, null);
  assert.ok(out.stats.blocked > 0);
});

test('持仓中同向去重：不重复画 buy（blocked 计入 stats）', () => {
  const candles = ramp(300);
  const out = compute(candles, { voteAggs: bullAggs(candles) });
  const buys = out.markers.filter((m) => m.signal === 'buy');
  // 持仓期间的 buy 信号全部被拦：总 buy 信号数 = 成交入场 + 拦截数
  assert.ok(out.stats.blocked > 0);
  assert.equal(buys.length, out.trades.length + (out.position ? 1 : 0));
  // 每笔成交的 entry marker 与 exit marker 一一配对
  const sells = out.markers.filter((m) => m.signal === 'sell');
  assert.equal(sells.length, out.trades.length);
  for (const tr of out.trades) {
    assert.ok(buys.some((m) => m.time === tr.entry_time), 'missing entry marker');
    assert.ok(sells.some((m) => m.time === tr.exit_time), 'missing exit marker');
  }
});

// ---------------------------------------------------------------------------
// 输出结构 / 快照
// ---------------------------------------------------------------------------

test('results：逐 bar 快照结构完整，trades 挂在平仓 bar', () => {
  const candles = ramp(60);
  const out = compute(candles, { voteAggs: bullAggs(candles), params: MECH });
  assert.equal(out.results.length, 60);
  const withTrade = out.results.find((r) => r.trades.length > 0);
  assert.ok(withTrade, '应有 bar 携带平仓成交');
  assert.equal(withTrade.trades[0].exit_time, withTrade.bar_time);
  const last = out.results[59];
  assert.ok(['buy', 'sell', 'hold'].includes(last.signal));
  assert.equal(typeof last.confidence, 'number');
  assert.ok(last.confidence >= 0.5 && last.confidence <= 0.99);
  assert.deepEqual(Object.keys(last.components).sort(),
    ['basis', 'm0', 'trend', 'vote', 'vote_total', 'volume'].sort());
  assert.equal(typeof last.vote_snapshot.total, 'number');
});

test('未收盘 K 线不参与计算（只处理已收盘 bar）', () => {
  const candles = ramp(60);
  const out = compute(candles, { now: candles[30].t + HOUR }); // 只有 0..30 收盘
  assert.equal(out.results.length, 31);
  assert.equal(out.summary.bar_time, candles[30].t);
});

test('空数据 → NO_DATA 占位（不抛异常）', () => {
  const out = compute([]);
  assert.equal(out.summary.signal, 'hold');
  assert.equal(out.summary.bar_time, null);
  assert.ok(out.summary.reasons.includes('NO_DATA'));
  assert.equal(out.stats.total_trades, 0);
});

test('默认参数 = v3（0.4.0 胜率型）口径', () => {
  assert.equal(DEFAULT_PARAMS.use_vote, true);
  assert.equal(DEFAULT_PARAMS.score_threshold, 0.55);
  assert.equal(DEFAULT_PARAMS.vote_min_total, 3);
  assert.equal(DEFAULT_PARAMS.regime_filter, true);
  assert.equal(DEFAULT_PARAMS.regime_fast_ema, 50);
  assert.equal(DEFAULT_PARAMS.regime_slow_ema, 200);
  assert.equal(DEFAULT_PARAMS.breakout_lookback, 30);
  assert.equal(DEFAULT_PARAMS.hold_bars_limit, 240);
  assert.equal(DEFAULT_PARAMS.entry_cooldown_bars, 3);
  assert.equal(DEFAULT_PARAMS.loss_streak_limit, 3);
  assert.equal(DEFAULT_PARAMS.loss_pause_bars, 10);
  assert.equal(DEFAULT_PARAMS.tp_atr_mult, 5);
  assert.equal(DEFAULT_PARAMS.sl_atr_mult, 3);
  assert.equal(DEFAULT_PARAMS.lock_trigger_atr, 1);
  assert.equal(DEFAULT_PARAMS.lock_atr, 0.5);
  assert.equal(DEFAULT_PARAMS.time_profit_bars, 36);
  assert.equal(DEFAULT_PARAMS.trail_atr_mult, 0);
  assert.equal(DEFAULT_PARAMS.exit_on_flip, false);
  assert.deepEqual(DEFAULT_PARAMS.weights, { m0: 0.32, basis: 0.22, trend: 0.18, vote: 0.20, volume: 0.08 });
  assert.deepEqual(DEFAULT_PARAMS.momentum_weights, [0.35, 0.30, 0.20, 0.15]);
  assert.equal(HORIZON_OF['1d'], 'D');
  assert.equal(HORIZON_OF['1w'], 'W');
  assert.equal(HORIZON_OF['1M'], 'M');
});


// ---------------------------------------------------------------------------
// v2：native / full 开关、趋势过滤、突破过滤、移动止盈
// ---------------------------------------------------------------------------

test('use_vote：true=五因子（含 vote）；false=native（去掉 vote，权重重归一化）', () => {
  const candles = ramp(60);
  const aggs = bullAggs(candles);
  const P = { regime_filter: false, breakout_lookback: 0, score_threshold: 0.45 };
  const full = compute(candles, { voteAggs: aggs, params: P });
  const noVotes = compute(candles, { params: P });
  const native = compute(candles, { voteAggs: aggs, params: { ...P, use_vote: false } });

  // full：bull=3/3 → vote=+1，权重 0.20 生效 → score 高于无投票
  assert.ok(full.summary.score > noVotes.summary.score, `${full.summary.score} vs ${noVotes.summary.score}`);
  // native：与无投票口径完全一致，且带 VOTE_DISABLED 理由码
  assert.equal(native.summary.score, noVotes.summary.score);
  assert.ok(native.summary.reasons.includes('VOTE_DISABLED'));
  assert.ok(!native.summary.reasons.includes('VOTE_INSUFFICIENT'));
  assert.equal(combineScore({ m0: 0, basis: 0, trend: 0, vote: 1, volume: 0, vote_total: 5 }, { use_vote: false }), 0);
});

test('趋势过滤：EMA50>EMA200 且 close>EMA200 才放行入场（EMA200 播种前一律拦下）', () => {
  const candles = ramp(300);
  const out = compute(candles);
  const firstBuy = out.markers.find((m) => m.signal === 'buy');
  assert.ok(firstBuy);
  // EMA50 播于 bar49、EMA200 播于 bar199 → 趋势过滤最早在 bar199 放行
  assert.equal(firstBuy.time, candles[199].t);

  const noRegime = compute(candles, { params: { regime_filter: false } });
  assert.equal(noRegime.markers.find((m) => m.signal === 'buy').time, candles[30].t); // 只剩 30 根突破限制
});

test('突破过滤：close ≥ 前 30 根最高价才入场；关掉过滤 + 趋势过滤后回到 bar29', () => {
  const candles = ramp(300);
  const bothOff = compute(candles, { params: { regime_filter: false, breakout_lookback: 0 } });
  assert.equal(bothOff.markers.find((m) => m.signal === 'buy').time, candles[29].t);
  // 趋势成立但未突破 → 被 NO_BREAKOUT 拦下并计入 blocked
  const withBreakout = compute(candles, { params: { regime_filter: false } });
  assert.ok(withBreakout.stats.blocked > 0);
});

test('移动止盈（trail）：冲高回撤 1.75×ATR 平仓，锁定正 R，marker 带 TRAIL_STOP', () => {
  // 上升 300 根后在 230..244 逐根 −1% → 触发移动止盈
  let candles = ramp(300);
  let prev = candles[229].c;
  for (let i = 230; i < 245; i++) {
    const o = prev;
    const c = o * 0.99;
    candles[i] = { t: candles[i].t, o, h: Math.max(o, c) * 1.0001, l: Math.min(o, c) * 0.9999, c, v: 100 };
    prev = c;
  }
  const out = compute(candles, { params: { trail_atr_mult: 1.75, lock_trigger_atr: 0 } });
  const trail = out.trades.find((t) => t.exit_reason === 'trail');
  assert.ok(trail, `reasons=${[...new Set(out.trades.map((t) => t.exit_reason))].join(',')}`);
  assert.ok(trail.return_r > 0, `return_r=${trail.return_r}`);
  assert.ok(out.markers.some((m) => m.signal === 'sell' && m.reasons.includes('TRAIL_STOP')));
});


test('锁盈止损（lock-in）：最高收盘 ≥ entry + 1×ATR 后止损抬到 entry + 0.5×ATR（只升不降，出场记 sl）', () => {
  // 先求 bar199 入场时的 entryAtr：用「不止盈不止损」参数跑同序列，从 position.unrealized_r 反推
  const base = ramp(300);
  const entryIdx = 199;
  const p0 = base[entryIdx].c;
  const probe = compute(base, {
    params: { tp_atr_mult: 1e9, sl_atr_mult: 1e9, lock_trigger_atr: 0, trail_atr_mult: 0, time_profit_bars: 0, hold_bars_limit: 1e9 },
  });
  assert.ok(probe.position, 'probe 应仍持仓');
  const lastClose = base[base.length - 1].c;
  const atrEntry = (lastClose - p0) / probe.position.unrealized_r;

  // bar 200：收盘冲到 p0 + 1.5×ATR（触发锁盈）→ bar 201：回落到 p0 + 0.4×ATR（低于锁盈止损 p0+0.5×ATR）
  const cs = base.map((x) => ({ ...x }));
  cs[200] = { ...cs[200], o: p0, h: p0 + 1.6 * atrEntry, l: p0, c: p0 + 1.5 * atrEntry, v: 100 };
  cs[201] = { ...cs[201], o: p0 + 1.5 * atrEntry, h: p0 + 1.5 * atrEntry, l: p0 + 0.3 * atrEntry, c: p0 + 0.4 * atrEntry, v: 100 };
  const out = compute(cs);
  const tr = out.trades[0];
  assert.ok(tr, 'should have a trade');
  assert.equal(tr.entry_time, cs[entryIdx].t);
  assert.equal(tr.exit_reason, 'sl');
  assert.ok(Math.abs(tr.return_r - 0.5) < 0.1, `return_r=${tr.return_r}（≈+0.5R 锁盈位）`);
  assert.ok(tr.return_r > 0, '锁盈出场应为正 R');
  assert.ok(out.markers.some((m) => m.signal === 'sell' && m.reasons.includes('STOP_LOSS')));
});

test('时间获利（profit_time）：持有满 36 根且收盘 > 入场价 → 收盘平仓，理由码 PROFIT_TIME_EXIT', () => {
  // 入场后缓慢上行（+0.05%/bar，不触及 tp/sl/锁盈位）→ 第 36 根触发 profit_time
  const cs = ramp(300).map((x) => ({ ...x }));
  const entryIdx = 199;
  const p0 = cs[entryIdx].c;
  for (let i = entryIdx + 1; i < entryIdx + 60; i++) {
    const prev = cs[i - 1].c;
    const c = i <= entryIdx + 36 ? p0 * (1 + 0.0002 * (i - entryIdx)) : prev;
    cs[i] = { ...cs[i], o: prev, h: Math.max(prev, c) * 1.00005, l: Math.min(prev, c) * 0.99995, c, v: 100 };
  }
  const out = compute(cs, { params: { tp_atr_mult: 99, sl_atr_mult: 99, lock_trigger_atr: 0, trail_atr_mult: 0 } });
  const tr = out.trades[0];
  assert.ok(tr);
  assert.equal(tr.exit_reason, 'profit_time');
  assert.equal(tr.exit_time, cs[entryIdx + 36].t);
  assert.ok(tr.return_r > 0);
  assert.ok(out.markers.some((m) => m.signal === 'sell' && m.reasons.includes('PROFIT_TIME_EXIT')));
});
