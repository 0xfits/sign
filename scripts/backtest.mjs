#!/usr/bin/env node
/**
 * 锦鲤信号离线回测器（@0xfits/sign）
 *
 * 用法：
 *   node scripts/backtest.mjs --spot btc_spot.json --futures btc_futures.json \
 *        [--mode both|native|full] [--params '<json>'] [--from 2022-01] [--to 2026-11] [--json]
 *
 * 两版口径（同一策略代码，仅 vote 因子开关不同）：
 *   · native：不加社区投票因子 —— voteAggs 不传，vote 权重按比例分给其余四项。
 *   · full  ：五因子（含 vote）—— 传入投票聚合；历史无真实投票，这里用确定性
 *             伪投票流（见 synthesizeVotes：模拟一群追涨杀跌 + 噪声的社区成员），
 *             仅用于验证 vote 权重与 VOTE_AGREE/CONFLICT 机制，不代表真实投票历史。
 *
 * 数据：Binance data.binance.vision 月度 1h klines（spot + USDⓈ-M futures，unzip 合并成 JSON）。
 * 门槛（native 必须全过）：
 *   1 trades ≥ 100
 *   2 expectancy > 0.1R（net_return_unit / trades）
 *   3 win_rate ≥ 盈亏平衡线 + 5pp（BE = |avg_loss| / (avg_win + |avg_loss|)）
 *   4 profit_factor > 1.5
 *   5 net_return_unit / max_drawdown_unit > 2
 */
import fs from 'node:fs';
import { computeJinliSignal, DEFAULT_PARAMS } from '../dist/index.js';

const arg = (name, fallback = null) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : fallback;
};
const hasFlag = (name) => process.argv.includes(`--${name}`);

const MODE = arg('mode', 'both');
const FROM = arg('from', null);
const TO = arg('to', null);
const PARAMS = arg('params', null) ? JSON.parse(arg('params')) : {};
const AS_JSON = hasFlag('json');

const SPOT_PATH = arg('spot', process.env.BT_SPOT || 'btc_spot.json');
const FUT_PATH = arg('futures', process.env.BT_FUTURES || 'btc_futures.json');

const load = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));

/** [t,o,h,l,c,v] → Candle */
const toCandles = (rows) => rows.map(([t, o, h, l, c, v]) => ({ t, o, h, l, c, v }));
/** futures 行 → FuturesPoint */
const toFutures = (rows) => rows.map(([t, , , , c]) => ({ t, c }));

const hourKey = (t) => {
  const d = new Date(t);
  const p2 = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())}T${p2(d.getUTCHours())}`;
};

/**
 * 确定性伪投票流（full 版用）：每个 1h 桶 3–12 名模拟成员，
 * 多数跟随最近 6h 动量（追涨杀跌），少数反向，带固定种子噪声。
 */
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
    const lean = Math.tanh(mom * 80); // -1..1，动量越强越多人看多
    const n = 3 + Math.floor(rnd() * 10);
    let bull = 0;
    for (let k = 0; k < n; k++) {
      const p = 0.5 + 0.35 * lean;
      if (rnd() < p) bull += 1;
    }
    out.push({ horizon: '1h', period_key: hourKey(candles[i].t), bull, bear: n - bull, total: n });
  }
  return out;
};

const sliceByMonth = (candles, futures) => {
  const fromTs = FROM ? Date.parse(`${FROM}-01T00:00:00Z`) : -Infinity;
  // --to 含整月 → 区间右端 = 下月 1 日 00:00Z（不含）
  let toExcl = Infinity;
  if (TO) {
    const [y, m] = TO.split('-').map(Number);
    toExcl = Date.UTC(m === 12 ? y + 1 : y, m === 12 ? 0 : m, 1);
  }
  const cs = candles.filter((c) => c.t >= fromTs && c.t < toExcl);
  const tset = new Set(cs.map((c) => c.t));
  const fs2 = futures.filter((f) => tset.has(f.t));
  return { cs, fs: fs2 };
};

const evaluate = (out, label) => {
  const s = out.stats;
  const trades = s.total_trades;
  const expectancy = trades > 0 ? s.net_return_unit / trades : 0;
  const avgWin = Math.abs(s.avg_win_unit);
  const avgLoss = Math.abs(s.avg_loss_unit);
  const breakeven = avgWin + avgLoss > 0 ? avgLoss / (avgWin + avgLoss) : 0;
  const wrMargin = s.win_rate - breakeven;
  const recov = s.max_drawdown_unit > 0 ? s.net_return_unit / s.max_drawdown_unit : 0;
  const gates = {
    trades: trades >= 100,
    expectancy: expectancy > 0.1,
    win_rate: wrMargin > 0.05,
    profit_factor: s.profit_factor > 1.5,
    recovery: recov > 2,
  };
  return {
    label,
    trades,
    wins: s.wins,
    losses: s.losses,
    win_rate: s.win_rate,
    avg_win_r: +avgWin.toFixed(4),
    avg_loss_r: +avgLoss.toFixed(4),
    breakeven_wr: +breakeven.toFixed(4),
    wr_margin_pp: +(wrMargin * 100).toFixed(2),
    expectancy_r: +expectancy.toFixed(4),
    profit_factor: s.profit_factor,
    net_r: s.net_return_unit,
    max_dd_r: s.max_drawdown_unit,
    recovery: +recov.toFixed(2),
    max_loss_streak: s.max_loss_streak,
    blocked: s.blocked,
    open_position: s.open_position,
    all_gates: Object.values(gates).every(Boolean),
    gates,
  };
};

const run = () => {
  const { cs, fs: fut } = sliceByMonth(toCandles(load(SPOT_PATH)), toFutures(load(FUT_PATH)));
  const now = cs.length ? cs[cs.length - 1].t + 2 * 3600_000 : Date.now();
  const rows = [];

  if (MODE === 'native' || MODE === 'both') {
    // native：去掉社区投票因子（use_vote=false，vote 权重按比例分给其余四项）
    const out = computeJinliSignal({ interval: '1h', candles: cs, futures: fut, now }, { ...PARAMS, use_vote: false });
    rows.push(evaluate(out, 'native'));
  }
  if (MODE === 'full' || MODE === 'both') {
    // full：五因子（含 vote）；历史无真实投票 → 用确定性伪投票流
    const votes = synthesizeVotes(cs);
    const out = computeJinliSignal({ interval: '1h', candles: cs, futures: fut, voteAggs: votes, now }, { ...PARAMS, use_vote: true });
    rows.push(evaluate(out, 'full'));
  }

  if (AS_JSON) {
    console.log(JSON.stringify({ bars: cs.length, from: cs[0] && new Date(cs[0].t).toISOString(), to: cs[cs.length - 1] && new Date(cs[cs.length - 1].t).toISOString(), params: { ...DEFAULT_PARAMS, ...PARAMS }, results: rows }, null, 2));
    return;
  }
  console.log(`bars ${cs.length}  ${cs[0] ? new Date(cs[0].t).toISOString().slice(0, 10) : '-'} → ${cs[cs.length - 1] ? new Date(cs[cs.length - 1].t).toISOString().slice(0, 10) : '-'}`);
  for (const r of rows) {
    console.log(`\n[${r.label}] trades=${r.trades} win=${r.win_rate} (BE ${r.breakeven_wr}, +${r.wr_margin_pp}pp) ` +
      `exp=${r.expectancy_r}R PF=${r.profit_factor} net=${r.net_r}R dd=${r.max_dd_r}R recov=${r.recovery} streak=${r.max_loss_streak} blocked=${r.blocked}`);
    const f = Object.entries(r.gates).map(([k, v]) => `${v ? '✓' : '✗'}${k}`).join(' ');
    console.log(`  gates: ${f}  → ${r.all_gates ? 'PASS' : 'FAIL'}`);
  }
};

run();
