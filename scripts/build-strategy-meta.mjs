#!/usr/bin/env node
/**
 * 生成对外发布的策略元数据 strategy.json（仓库根目录，入库，公网经 jsDelivr 读取）：
 *
 *   https://cdn.jsdelivr.net/gh/0xfits/sign@main/strategy.json
 *
 * 用法：npm run build（先出 dist）→ node scripts/build-strategy-meta.mjs [--data ./data] [--out ./strategy.json]
 *
 * 数据：data/{btc,eth}_{spot,futures}.json（Binance data.binance.vision 月度 1h klines 合并，
 *       2022-01-01 → 2026-11-30；用 scripts/fetch-data.mjs 下载）。data/ 不进 git。
 *
 * 内容：版本 / 目标 / 默认参数 / 因子与权重（full 与 native 两套） / 规则摘要 /
 *       官方回测（BTC+ETH × native/full × 全区间·IS·OOS，含五门槛判定）。
 * 口径与 scripts/backtest.mjs 完全一致。改默认参数或策略后必须重跑本脚本并提交 strategy.json。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeJinliSignal, DEFAULT_PARAMS } from '../dist/index.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : fallback;
};

const DATA_DIR = path.resolve(ROOT, arg('data', 'data'));
const OUT = path.resolve(ROOT, arg('out', 'strategy.json'));
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

const SYMBOLS = ['BTCUSDT', 'ETHUSDT'];
const MODES = ['native', 'full'];
const SEGMENTS = [
  { id: 'full', from: null, to: null },
  { id: 'is', from: '2022-01', to: '2024-12' },
  { id: 'oos', from: '2025-01', to: '2026-11' },
];

const load = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const toCandles = (rows) => rows.map(([t, o, h, l, c, v]) => ({ t, o, h, l, c, v }));
const toFutures = (rows) => rows.map(([t, , , , c]) => ({ t, c }));

const slice = (candles, futures, from, to) => {
  const fromTs = from ? Date.parse(`${from}-01T00:00:00Z`) : -Infinity;
  let toExcl = Infinity;
  if (to) {
    const [y, m] = to.split('-').map(Number);
    toExcl = Date.UTC(m === 12 ? y + 1 : y, m === 12 ? 0 : m, 1);
  }
  const cs = candles.filter((c) => c.t >= fromTs && c.t < toExcl);
  const tset = new Set(cs.map((c) => c.t));
  return { cs, fs: futures.filter((f) => tset.has(f.t)) };
};

const hourKey = (t) => {
  const d = new Date(t);
  const p2 = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())}T${p2(d.getUTCHours())}`;
};

/** 确定性伪投票流（与 scripts/backtest.mjs 同一实现，full 口径用；不代表真实投票历史） */
const mulberry32 = (seed) => () => {
  seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const synthesizeVotes = (candles) => {
  const rnd = mulberry32(0x51a7);
  const out = [];
  for (let i = 6; i < candles.length; i++) {
    const mom = candles[i].c / candles[i - 6].c - 1;
    const lean = Math.tanh(mom * 80);
    const n = 3 + Math.floor(rnd() * 10);
    let bull = 0;
    for (let k = 0; k < n; k++) if (rnd() < 0.5 + 0.35 * lean) bull += 1;
    out.push({ horizon: '1h', period_key: hourKey(candles[i].t), bull, bear: n - bull, total: n });
  }
  return out;
};

const r4 = (x) => +Number(x).toFixed(4);
const r2 = (x) => +Number(x).toFixed(2);

const DAY = 86400_000;
const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
const sd = (a) => {
  if (a.length < 2) return 0;
  const m = mean(a);
  return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1));
};
const quantile = (a, q) => {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
};

/**
 * 风险/效率指标（在 metricsOf 的收益类指标之外）：
 *   sharpe / sortino：按**日已实现 R 收益**序列（平仓日归集，无交易日 = 0，365 天/年）年化
 *   calmar = net_r / max_dd_r（同 recovery）；trade_sharpe = 逐笔 mean/std（未年化）
 *   exposure_pct = 持仓 K 线根数 / 总根数；trades_per_year 按数据年数
 *   payoff_ratio = avg_win_r / |avg_loss_r|；kelly_pct = wr − (1−wr)/payoff
 *   max_dd_duration_days = 成交级权益曲线「前高 → 收复」最长天数
 */
const perfOf = (out, { barsTotal, firstT, lastT, barMs }) => {
  const trades = out.trades;
  const rets = trades.map((t) => t.return_r);
  const s = out.stats;
  if (!trades.length) {
    return {
      sharpe: 0, sortino: 0, calmar: 0, trade_sharpe: 0, trade_return_sd: 0,
      exposure_pct: 0, trades_per_year: 0, avg_hold_bars: 0, median_hold_bars: 0, max_hold_bars: 0,
      payoff_ratio: 0, kelly_pct: 0, best_trade_r: 0, worst_trade_r: 0, max_dd_duration_days: 0,
    };
  }
  // 日已实现 R 序列
  const byDay = new Map();
  for (const t of trades) {
    const d = Math.floor(t.exit_time / DAY);
    byDay.set(d, (byDay.get(d) || 0) + t.return_r);
  }
  const d0 = Math.floor(firstT / DAY);
  const d1 = Math.floor(lastT / DAY);
  const daily = [];
  for (let d = d0; d <= d1; d++) daily.push(byDay.get(d) || 0);
  const dm = mean(daily);
  const ds = sd(daily);
  const downsideDev = Math.sqrt(daily.reduce((acc, x) => acc + (x < 0 ? x * x : 0), 0) / daily.length);
  const sharpe = ds > 0 ? dm / ds * Math.sqrt(365) : 0;
  const sortino = downsideDev > 0 ? dm / downsideDev * Math.sqrt(365) : 0;

  const holdBars = trades.map((t) => Math.round((t.exit_time - t.entry_time) / barMs) + 1);
  const avgWin = Math.abs(s.avg_win_unit);
  const avgLoss = Math.abs(s.avg_loss_unit);
  const payoff = avgLoss > 0 ? avgWin / avgLoss : 0;
  const kelly = payoff > 0 ? Math.max(0, s.win_rate - (1 - s.win_rate) / payoff) : 0;
  const years = lastT > firstT ? (lastT - firstT) / (365 * DAY) : 0;

  // 最大回撤持续（成交级权益曲线：前高 → 收复前高）
  let eq = 0; let pk = 0; let ddStart = null; let maxDDDur = 0;
  for (const t of trades) {
    eq += t.return_r;
    if (eq >= pk) {
      pk = eq;
      if (ddStart !== null) { maxDDDur = Math.max(maxDDDur, t.exit_time - ddStart); ddStart = null; }
    } else if (ddStart === null) {
      ddStart = t.exit_time;
    }
  }
  if (ddStart !== null) maxDDDur = Math.max(maxDDDur, trades[trades.length - 1].exit_time - ddStart);

  return {
    sharpe: r2(sharpe),
    sortino: r2(sortino),
    calmar: s.max_drawdown_unit > 0 ? r2(s.net_return_unit / s.max_drawdown_unit) : 0,
    trade_sharpe: r2(sd(rets) > 0 ? mean(rets) / sd(rets) : 0),
    trade_return_sd: r2(sd(rets)),
    exposure_pct: r2(holdBars.reduce((a, b) => a + b, 0) / barsTotal * 100),
    trades_per_year: r2(years > 0 ? trades.length / years : 0),
    avg_hold_bars: r2(mean(holdBars)),
    median_hold_bars: r2(quantile(holdBars, 0.5)),
    max_hold_bars: Math.max(...holdBars),
    payoff_ratio: r2(payoff),
    kelly_pct: r4(kelly),
    best_trade_r: r2(Math.max(...rets)),
    worst_trade_r: r2(Math.min(...rets)),
    max_dd_duration_days: Math.round(maxDDDur / DAY),
  };
};

/** 指标口径说明（中/英），避免下游对 sharpe 等的计算方式各说各话 */
const METRIC_DEFS = [
  { key: 'sharpe', zh: '年化夏普：日已实现 R 收益序列（平仓日归集、无交易日=0、365 天/年）均值÷标准差×√365', en: 'Annualized Sharpe of daily realized-R returns (by exit day, zero on flat days, 365 d/y)' },
  { key: 'sortino', zh: '年化索提诺：同上，分母换成下行偏差 √mean(min(r,0)²)', en: 'Annualized Sortino, same series, downside deviation √mean(min(r,0)^2)' },
  { key: 'calmar', zh: '净收益 R ÷ 最大回撤 R（= recovery）', en: 'net_r / max_dd_r (same as recovery)' },
  { key: 'trade_sharpe', zh: '逐笔 R 收益的 mean÷std（未年化）', en: 'Per-trade mean/std of return_r (not annualized)' },
  { key: 'trade_return_sd', zh: '逐笔 R 收益标准差', en: 'Std-dev of per-trade return_r' },
  { key: 'exposure_pct', zh: '持仓时间占比：持仓 K 线根数 ÷ 总根数', en: 'Share of bars spent in a position' },
  { key: 'trades_per_year', zh: '年均成交笔数（按数据跨度年数）', en: 'Trades per year (over data span)' },
  { key: 'avg/median/max_hold_bars', zh: '持仓 K 线根数：均值 / 中位 / 最长', en: 'Holding time in bars: mean / median / max' },
  { key: 'payoff_ratio', zh: 'avg_win_r ÷ |avg_loss_r|', en: 'avg_win_r / |avg_loss_r|' },
  { key: 'kelly_pct', zh: '凯利比例 = win_rate − (1−win_rate)/payoff_ratio（下限 0，未计费用）', en: 'Kelly fraction = wr - (1-wr)/payoff (floored at 0, no fees)' },
  { key: 'best_trade_r', zh: '单笔最大盈利（R）', en: 'Best single trade (R)' },
  { key: 'worst_trade_r', zh: '单笔最大亏损（R）', en: 'Worst single trade (R)' },
  { key: 'max_dd_duration_days', zh: '最长回撤持续：成交级权益曲线「前高→收复」的天数', en: 'Longest drawdown duration (peak to recovery, days, trade-close equity)' },
];

const metricsOf = (out) => {
  const s = out.stats;
  const trades = s.total_trades;
  const expectancy = trades > 0 ? s.net_return_unit / trades : 0;
  const avgWin = Math.abs(s.avg_win_unit);
  const avgLoss = Math.abs(s.avg_loss_unit);
  const breakeven = avgWin + avgLoss > 0 ? avgLoss / (avgWin + avgLoss) : 0;
  const wrMargin = s.win_rate - breakeven;
  const recov = s.max_drawdown_unit > 0 ? s.net_return_unit / s.max_drawdown_unit : 0;
  const m = {
    trades,
    wins: s.wins,
    losses: s.losses,
    win_rate: r4(s.win_rate),
    avg_win_r: r4(avgWin),
    avg_loss_r: r4(avgLoss),
    breakeven_wr: r4(breakeven),
    wr_margin_pp: r2(wrMargin * 100),
    expectancy_r: r4(expectancy),
    profit_factor: r4(s.profit_factor),
    net_r: r4(s.net_return_unit),
    max_dd_r: r4(s.max_drawdown_unit),
    recovery: r2(recov),
    max_loss_streak: s.max_loss_streak,
    blocked: s.blocked,
  };
  m.gates = {
    trades: trades >= 100,
    expectancy: expectancy > 0.1,
    win_rate: wrMargin > 0.05,
    profit_factor: s.profit_factor > 1.5,
    recovery: recov > 2,
  };
  m.all_gates = Object.values(m.gates).every(Boolean);
  return m;
};

/* -------------------------------------------------------------------------- */

/**
 * 策略思路一段话（给其它 AI 学习的 brief）：言简意赅、只留核心规则与关键数字。
 * 硬约束：≤ 280 字符且 ≤ 140 汉字（test/strategy-meta.test.mjs 断言）。
 */
const BRIEF = "只做多，1h BTC/ETH。逐根收盘K线五因子加权打分（动量.32/基差.22/趋势.18/投票.20/量能.08；无投票归一到.40/.275/.225/0，阈值±0.55）。仅当收盘>EMA200、EMA50>EMA200且创30根新高才入场。1R=入场ATR14。出场按序：+5ATR止盈；-3ATR止损（最高收盘≥入场+1ATR后抬止损至入场+0.5ATR）；持≥36根且收盘>入场即时间获利；超时240根。trail默认关、反向信号不平。平仓冷却3根、连亏3笔停10根。全区间胜率61.78%（259笔，PF1.74，0费，OOS约55%）。";

const P = DEFAULT_PARAMS;

/** 因子表：weight = full 五因子权重；native_weight = vote 不可用时按比例归一后的权重 */
const f = (key, weight, nativeWeight, zh, en) => ({ key, weight, native_weight: nativeWeight, name_zh: zh, name_en: en });
const FACTORS = [
  { ...f('m0', P.weights.m0, 0.40, '多窗口动量投票', 'Multi-horizon momentum'), window_weights: P.momentum_weights, windows: [1, 3, 6, 12] },
  f('basis', P.weights.basis, 0.275, '期货基差 z（反向）', 'Futures basis z (contrarian)'),
  f('trend', P.weights.trend, 0.225, 'EMA + ATR 趋势', 'EMA + ATR trend'),
  f('vote', P.weights.vote, 0, '社区投票净方向', 'Community vote net direction'),
  f('volume', P.weights.volume, 0.10, '量能偏离', 'Volume deviation'),
];

/** 两套口径（下游分屏切换）：native = 四因子无投票；full = 五因子含投票（样本不足自动回退） */
const VARIANTS = [
  {
    id: 'native',
    use_vote: false,
    name_zh: 'native · 无社区投票（四因子）',
    name_en: 'native · no community vote (4 factors)',
    weights: { m0: 0.40, basis: 0.275, trend: 0.225, vote: 0, volume: 0.10 },
    desc_zh: '去掉 vote 因子，其 0.20 权重按比例分给其余四项；回测主口径（五门槛按它验收）。',
    desc_en: 'Vote factor dropped; its 0.20 weight is redistributed to the other four. Primary backtest variant.',
  },
  {
    id: 'full',
    use_vote: true,
    name_zh: 'full · 含社区投票（五因子）',
    name_en: 'full · with community vote (5 factors)',
    weights: { ...P.weights },
    desc_zh: '五因子，vote 权重 0.20；投票样本不足（total < 3 或未传 voteAggs）时权重自动回退，结果等于 native。',
    desc_en: 'Five factors with vote weight 0.20; falls back to native weights when vote samples are insufficient.',
  },
];

const RULES = {
  side: 'long_only',
  entry: {
    score_threshold: P.score_threshold,
    regime_filter: { enabled: P.regime_filter, fast_ema: P.regime_fast_ema, slow_ema: P.regime_slow_ema, rule: 'close > EMA(slow) && EMA(fast) > EMA(slow)' },
    breakout_lookback: P.breakout_lookback,
    rule_breakout: 'close >= max(high[i-N .. i-1])',
    entry_cooldown_bars: P.entry_cooldown_bars,
    loss_streak_limit: P.loss_streak_limit,
    loss_pause_bars: P.loss_pause_bars,
  },
  exit: {
    /** 每根 K 线按此顺序判定，命中即平 */
    order: ['tp', 'sl', 'profit_time', 'trail', 'flip', 'timeout'],
    tp_atr_mult: P.tp_atr_mult,
    sl_atr_mult: P.sl_atr_mult,
    lock: {
      enabled: P.lock_trigger_atr > 0 && P.lock_atr > 0,
      trigger_atr: P.lock_trigger_atr,
      lock_atr: P.lock_atr,
      rule: 'max_close >= entry + trigger_atr*ATR -> stop = entry + lock_atr*ATR（只升不降，exit_reason 仍为 sl）',
      exit_reason: 'sl',
    },
    time_profit_bars: P.time_profit_bars,
    rule_time_profit: 'held >= N bars && close > entry -> close at bar close (exit_reason=profit_time)',
    trail_atr_mult: P.trail_atr_mult,
    exit_on_flip: P.exit_on_flip,
    hold_bars_limit: P.hold_bars_limit,
  },
  sizing: { unit: 'R', definition: '1R = entry-time 1xATR14', atr_period: P.atr_period },
};

const EXIT_REASONS = ['tp', 'sl', 'trail', 'profit_time', 'flip', 'timeout'];

const GATES = [
  { key: 'trades', label_zh: '交易笔数', label_en: 'Trades', rule: 'trades >= 100' },
  { key: 'expectancy', label_zh: '期望值', label_en: 'Expectancy', rule: 'expectancy_r > 0.1' },
  { key: 'win_rate', label_zh: '胜率余量', label_en: 'Win-rate margin', rule: 'win_rate >= breakeven + 5pp' },
  { key: 'profit_factor', label_zh: '盈利因子', label_en: 'Profit factor', rule: 'profit_factor > 1.5' },
  { key: 'recovery', label_zh: '回收比', label_en: 'Recovery', rule: 'net_r / max_dd_r > 2' },
];

const cache = {};
const dataset = (sym) => {
  if (!cache[sym]) {
    const key = sym === 'BTCUSDT' ? 'btc' : 'eth';
    cache[sym] = {
      candles: toCandles(load(path.join(DATA_DIR, `${key}_spot.json`))),
      futures: toFutures(load(path.join(DATA_DIR, `${key}_futures.json`))),
    };
  }
  return cache[sym];
};

const runs = [];
let bars = 0;

for (const sym of SYMBOLS) {
  const { candles, futures } = dataset(sym);
  for (const seg of SEGMENTS) {
    const { cs, fs: fut } = slice(candles, futures, seg.from, seg.to);
    if (sym === 'BTCUSDT' && seg.id === 'full') bars = cs.length;
    const now = cs.length ? cs[cs.length - 1].t + 2 * 3600_000 : Date.now();
    for (const mode of MODES) {
      const params = { ...DEFAULT_PARAMS, use_vote: mode === 'full' };
      const input = { interval: '1h', candles: cs, futures: fut, now };
      if (mode === 'full') input.voteAggs = synthesizeVotes(cs);
      const out = computeJinliSignal(input, params);
      runs.push({
        symbol: sym, mode, segment: seg.id, bars: cs.length,
        ...metricsOf(out),
        ...perfOf(out, { barsTotal: cs.length, firstT: cs[0].t, lastT: cs[cs.length - 1].t, barMs: 3600_000 }),
      });
    }
  }
}

const meta = {
  schema: 1,
  package: PKG.name,
  version: PKG.version,
  strategy: {
    id: 'v3-winrate',
    name_zh: '策略 v3 · 胜率型（目标胜率 61.8%）',
    name_en: 'Strategy v3 · Win-rate (target 61.8%)',
    brief: BRIEF,
    type: 'winrate',
    target_win_rate: 0.618,
    intervals_tested: ['1h'],
    test_period: { from: '2022-01-01', to: '2026-11-30' },
    caveats_zh: [
      '仅在 1h + BTCUSDT/ETHUSDT 上回测与调参；其它周期/币种未验证。',
      '手续费、滑点、资金费率均为 0（未建模）。',
      'full 口径的社区投票为确定性伪投票流，仅用于验证权重机制，不代表真实投票历史。',
      'OOS（2025-01 起）胜率回落到 ~55%、PF ~1.3–1.5；61.8% 是全区间数字。',
    ],
    caveats_en: [
      'Backtested and tuned on 1h BTCUSDT/ETHUSDT only; other intervals/symbols are unverified.',
      'Zero fees, zero slippage, zero funding (not modelled).',
      'The full-mode community vote series is a deterministic synthetic stream (mechanism check only), not real vote history.',
      'Out-of-sample (from 2025-01) win rate drops to ~55% and PF to ~1.3-1.5; 61.8% is the full-period figure.',
    ],
  },
  params: P,
  factors: FACTORS,
  variants: VARIANTS,
  default_variant: P.use_vote ? 'full' : 'native',
  rules: RULES,
  exit_reasons: EXIT_REASONS,
  dataset: {
    symbols: SYMBOLS,
    interval: '1h',
    from: '2022-01-01',
    to: '2026-11-30',
    bars,
    source: 'Binance data.binance.vision monthly 1h klines (spot + USD-M futures)',
    fee: 'zero fees / zero slippage / zero funding (not modelled)',
  },
  gates: GATES,
  metric_defs: METRIC_DEFS,
  backtest_runs: runs,
  links: {
    repo: 'https://github.com/0xfits/sign',
    changelog: 'https://github.com/0xfits/sign/blob/main/CHANGELOG.md',
  },
  generated_at: new Date().toISOString(),
};

fs.writeFileSync(OUT, JSON.stringify(meta, null, 2) + '\n');
console.log(`wrote ${path.relative(ROOT, OUT)} (${(fs.statSync(OUT).size / 1024).toFixed(1)} KB) · v${PKG.version} · ${runs.length} runs`);
for (const r of runs) {
  console.log(`  ${r.symbol} ${r.mode.padEnd(6)} ${r.segment.padEnd(4)} T=${String(r.trades).padStart(4)} wr=${(r.win_rate * 100).toFixed(2)}% exp=${r.expectancy_r}R PF=${r.profit_factor} recov=${r.recovery} → ${r.all_gates ? 'PASS' : 'FAIL'}`);
}
