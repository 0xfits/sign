/**
 * @0xfits/sign —— 锦鲤信号 Jinli Signal 策略 v2 公共库
 *
 * 纯函数、零运行时依赖、无 IO（不读文件、不发网络、不碰 DB）：输入已收盘 K 线 /
 * 期货收盘 / 投票聚合 → 输出信号、marker、成交明细、统计与逐 bar 快照。
 *
 * 口径（v3 = 0.4.0 胜率型 61.8%，实现必须与之一致；v2 = 0.3.0 已封存于 tag v0.3.0）：
 *   · 逐根**已收盘** K 线计算五个分量：m0 多窗口动量投票 / basis 期货基差 z / trend EMA+ATR /
 *     volume 量能偏离 / vote 社区投票净方向；score = 加权和（vote 不可用 — use_vote=false 或
 *     样本不足 — 时 0.20 权重按比例分给其余四项 → 0.40/0.275/0.225/0.10），clamp[-1,1]；
 *     use_vote=true 为 full 五因子，use_vote=false 为 native 四因子（去掉社区投票）；
 *   · confidence = clamp(0.5 + 0.5×|score|, 0.5, 0.99)；
 *   · 信号：score ≥ +0.55 → buy；≤ −0.55 → sell；否则 hold；
 *   · 入场过滤（只做多）：趋势过滤 close > EMA200 且 EMA50 > EMA200（regime_filter）；
 *     突破过滤 close ≥ 前 40 根最高价（breakout_lookback，不含当前 bar）；
 *     同向去重（持仓中不重复画 buy）；
 *   · 出场（按序判定，命中即平）：止盈 +5×ATR14 → 锁盈止损（止损价 = entry − 3×ATR14，
 *     持仓期最高收盘 ≥ entry + 1×ATR14 后抬到 entry + 0.5×ATR14，只升不降）→
 *     移动止盈（默认关闭 trail_atr_mult=0）→ 时间获利（持有 ≥ 36 根且收盘 > 入场价 → 平）→
 *     反向 sell（默认关闭 exit_on_flip=false）→ 持有 240 根超时；
 *     连亏 3 笔暂停 10 根、每次平仓冷却 3 根；
 *     被拦候选计入 stats.blocked（shadowCount）。
 *   · 单位口径：所有 R 类统计（return_r / avg_win_unit / avg_loss_unit / net_return_unit /
 *     max_drawdown_unit / profit_factor 分子分母）统一为 **R 单位** —— 1R = 入场时 1×ATR14
 *     的价格风险（与止损距离一致），return_r = (exit−entry)/ATR_entry。
 *
 * period_key 全部按 **UTC** 对齐：1h='YYYY-MM-DDTHH'、D='YYYY-MM-DD'、W=ISO 周 'YYYY-Www'
 * （周一为周首）、M='YYYY-MM'；周期结束 = 下一个边界（1h=整点、D=UTC 零点、W=下周一、M=下月 1 日）。
 *
 * 导出契约：
 *   computeJinliSignal(input: ComputeInput, params?: Partial<Params>): ComputeOutput（带 variant: 'native'|'full'）
 *   computeJinliVariants(input, params?) → { native, full }（一次出两套口径，供下游两屏切换）
 *   类型：Candle、FuturesPoint、VoteAgg、Params、SignalResult（及 ComputeInput/ComputeOutput/
 *         Components/VoteSnapshot/Marker/Action/TradeDetail/Stats/Summary/PositionDetail/SignalSide/
 *         SignInterval/VoteHorizon/ExitReason/PeriodBounds）
 *   输出 actions：买卖动作清单（buy/sell 成对，trade_id 配对，含 time/price/qty/exit_reason）——
 *     给下游在 K 线图上打标记用；qty = 1/ATR_entry（base 单位，使 1R = 1 个计价单位）；
 *     markers 与 trades 也各带 trade_id / qty（sell marker 带 exit_reason）。
 *   常量：DEFAULT_PARAMS、SIGN_INTERVALS、VOTE_HORIZONS、HORIZON_OF
 *   纯函数：combineScore、signalFromScore、confidenceOf、componentReasons、periodKey、periodBounds、
 *           round4、round6
 *
 * 版本规则：修改策略须升 version + 记 CHANGELOG + git tag（下游按 tag 锁依赖）。
 */

// ---------------------------------------------------------------------------
// 类型与常量
// ---------------------------------------------------------------------------

export type SignInterval = '1h' | '1d' | '1w' | '1M';
export type VoteHorizon = '1h' | 'D' | 'W' | 'M';
export type SignalSide = 'buy' | 'sell' | 'hold';

export const SIGN_INTERVALS: readonly SignInterval[] = ['1h', '1d', '1w', '1M'];
export const VOTE_HORIZONS: readonly VoteHorizon[] = ['1h', 'D', 'W', 'M'];

const INTERVAL_SECONDS: Record<SignInterval, number> = {
  '1h': 3600, '1d': 86400, '1w': 604800, '1M': 2592000, // 1M 按 30 天名义值（仅用于 basis 窗口折算）
};

/** K 线周期 → 投票周期（1h↔1h、1d↔D、1w↔W、1M↔M） */
export const HORIZON_OF: Record<SignInterval, VoteHorizon> = {
  '1h': '1h', '1d': 'D', '1w': 'W', '1M': 'M',
};

// ---------------------------------------------------------------------------
// 策略参数（v1 默认口径；调用方可 Partial 覆盖）
// ---------------------------------------------------------------------------

export interface Params {
  /** 是否启用社区投票因子（true=full 五因子；false=native 四因子，vote 权重按比例分给其余四项） */
  use_vote: boolean;
  /** |score| ≥ threshold 才出 buy/sell（0.55） */
  score_threshold: number;
  /** vote 分量可用的最小样本 total（<3 → vote=0 并把 0.20 权重按比例分给其余四项） */
  vote_min_total: number;
  /** 趋势过滤：close > EMA(slow) 且 EMA(fast) > EMA(slow) 才允许入场（true） */
  regime_filter: boolean;
  /** 趋势过滤快线 EMA 周期（50） */
  regime_fast_ema: number;
  /** 趋势过滤慢线 EMA 周期（200） */
  regime_slow_ema: number;
  /** 突破过滤：close ≥ 前 N 根最高价才允许入场（30；0=关闭） */
  breakout_lookback: number;
  /** 持有上限：N 根 K 线超时平仓（240） */
  hold_bars_limit: number;
  /** 平仓后冷却 N 根不出新 buy（3） */
  entry_cooldown_bars: number;
  /** 连亏 N 笔触发暂停（3） */
  loss_streak_limit: number;
  /** 触发后暂停 N 根不出新 buy（10） */
  loss_pause_bars: number;
  /** 止盈 = 入场价 + tp_atr_mult × ATR14（5） */
  tp_atr_mult: number;
  /** 止损 = 入场价 − sl_atr_mult × ATR14（3） */
  sl_atr_mult: number;
  /** 锁盈触发：持仓期最高收盘 ≥ 入场价 + lock_trigger_atr × ATR14 → 抬止损（1；0=关闭） */
  lock_trigger_atr: number;
  /** 锁盈水平：触发后止损抬到 入场价 + lock_atr × ATR14（只升不降；0.5） */
  lock_atr: number;
  /** 时间获利：持有 ≥ time_profit_bars 根且收盘 > 入场价 → 收盘平仓（36；0=关闭） */
  time_profit_bars: number;
  /** 移动止盈：持仓期最高收盘 − 当前收盘 ≥ trail_atr_mult × ATR14(入场) 即平（0=关闭；0.3.0 时为 1.75） */
  trail_atr_mult: number;
  /** 反向 sell 信号是否平仓（flip 出场；false=不平，由 tp/sl/trail/timeout 出场） */
  exit_on_flip: boolean;
  /** ATR 周期（14） */
  atr_period: number;
  /** m0 需要的历史根数（k=12 → 12） */
  momentum_min_bar: number;
  /** trend 数据不足（<N 根）→ 0（30） */
  trend_min_bars: number;
  /** volume 需要的 SMA(vol,N) 根数（20） */
  volume_min_bars: number;
  /** score 权重：m0 .32 / basis .22 / trend .18 / vote .20 / volume .08 */
  weights: { m0: number; basis: number; trend: number; vote: number; volume: number };
  /** m0 四窗口权重 [k=1,3,6,12] → 0.35/0.30/0.20/0.15 */
  momentum_weights: number[];
  /** m0 收益率静默阈值：|r| < epsilon 记 0（0.0003） */
  momentum_epsilon: number;
  /** m0 无向阈值：|weighted| < min_abs → 0（0.25） */
  momentum_min_abs: number;
  /** trend 斜率叠加权重（slopeSign × 0.5，叠加后 clamp[-1,1]） */
  trend_slope_weight: number;
  /** basis z 归一除数：basisScore = −clamp(z/divisor, −1, 1)（2.2） */
  basis_z_divisor: number;
}

export const DEFAULT_PARAMS: Params = {
  use_vote: true,
  score_threshold: 0.55,
  vote_min_total: 3,
  regime_filter: true,
  regime_fast_ema: 50,
  regime_slow_ema: 200,
  breakout_lookback: 30,
  hold_bars_limit: 240,
  entry_cooldown_bars: 3,
  loss_streak_limit: 3,
  loss_pause_bars: 10,
  tp_atr_mult: 5,
  sl_atr_mult: 3,
  lock_trigger_atr: 1,
  lock_atr: 0.5,
  time_profit_bars: 36,
  trail_atr_mult: 0,
  exit_on_flip: false,
  atr_period: 14,
  momentum_min_bar: 12,
  trend_min_bars: 30,
  volume_min_bars: 20,
  weights: { m0: 0.32, basis: 0.22, trend: 0.18, vote: 0.20, volume: 0.08 },
  momentum_weights: [0.35, 0.30, 0.20, 0.15],
  momentum_epsilon: 0.0003,
  momentum_min_abs: 0.25,
  trend_slope_weight: 0.5,
  basis_z_divisor: 2.2,
};

// ---------------------------------------------------------------------------
// 输入 / 输出类型
// ---------------------------------------------------------------------------

export interface Candle { t: number; o: number; h: number; l: number; c: number; v: number }
/** 期货收盘点（同 interval，t 用 openTime 与 spot 对齐，供 basis 计算） */
export interface FuturesPoint { t: number; c: number }
/** 投票聚合行（按 bucket 查询结果，来自 v2_sign_vote_agg） */
export interface VoteAgg { horizon: VoteHorizon; period_key: string; bull: number; bear: number; total: number }

export interface Components {
  m0: number; basis: number; trend: number; volume: number; vote: number; vote_total: number;
}
export interface VoteSnapshot { bull: number; bear: number; total: number; net: number }

export interface Marker {
  time: number;              // bar open ms（该 bar 收盘时执行）
  signal: 'buy' | 'sell';
  price: number;             // 执行价 = 该 bar close 价
  qty: number;               // 数量（标的 base 单位；口径见 Action.qty）
  trade_id: number;          // 所属成交编号（1 起；buy/sell 配对同号；= trades[trade_id-1]）
  exit_reason?: ExitReason;  // 仅 sell：平仓原因
  score: number;
  reasons: string[];
  components: Components;
}

export type ExitReason = 'tp' | 'sl' | 'trail' | 'profit_time' | 'flip' | 'timeout';
export interface TradeDetail {
  trade_id: number;          // 1 起，按开仓顺序
  entry_time: number;
  exit_time: number;
  entry_price: number;
  exit_price: number;
  entry_atr: number;         // 入场时 ATR14
  qty: number;               // 数量（标的 base 单位；口径见 Action.qty）
  result: 'win' | 'loss' | 'flat';
  return_r: number;          // (exit-entry)/ATR_entry，R 单位
  exit_reason: ExitReason;
}

/**
 * 买卖动作（给下游在 K 线图上打标记用）：每笔成交 = 一条 buy + 一条 sell（trade_id 配对），按时间升序。
 *
 * qty 口径：把每笔风险归一成「1R（= 1×ATR 价格变动）= 1 个计价单位」时的标的数量 →
 *   qty = 1 / ATR_entry（base 单位）。按该数量成交时，每笔盈亏（计价货币）= return_r（R，数值相等）。
 *   要换算成自己的仓位：qty_actual = qty × 每 R 资金（计价货币），保持不变的比例关系。
 */
export interface Action {
  trade_id: number;
  time: number;              // bar open ms（该 bar 收盘时执行；与 markers/summary 同一时间轴）
  action: 'buy' | 'sell';
  price: number;             // 执行价 = 该 bar close 价
  qty: number;
  score: number;
  exit_reason?: ExitReason;  // 仅 sell
}

export interface Stats {
  trades: number;            // 兼容 v1：已平仓笔数
  total_trades: number;
  wins: number;
  losses: number;
  win_rate: number;
  profit_factor: number;     // Σwin_R / Σ|loss_R|（无亏损时封顶 999.9999，避免 Infinity 不可序列化）
  avg_win_unit: number;      // R
  avg_loss_unit: number;     // R（负数）
  net_return_unit: number;   // Σreturn_r（R）
  return_unit: number;       // 兼容 v1：= net_return_unit
  max_drawdown_unit: number; // R（累计 R 曲线峰谷差）
  max_drawdown: number;      // 兼容 v1：= max_drawdown_unit
  max_loss_streak: number;
  open_position: boolean;
  blocked: number;           // shadowCount：被风控拦下的 buy 候选
}

export interface PositionDetail {
  side: 'long';
  entry_time: number;
  entry_price: number;
  entry_score: number;
  bars_held: number;
  unrealized_r: number;
}

export interface Summary {
  signal: SignalSide;
  direction: 'long' | 'short' | 'neutral';
  score: number;
  confidence: number;
  components: Components;
  vote: VoteSnapshot;
  reasons: string[];
  bar_time: number | null;
  as_of: string;
}

/** 逐根已收盘 bar 的信号快照（jinli 路由用它做 v2_sign_signal upsert） */
export interface SignalResult {
  bar_time: number;
  signal: SignalSide;
  score: number;
  confidence: number;
  components: Components;
  reasons: string[];
  vote_snapshot: VoteSnapshot;
  trades: TradeDetail[];     // 在该 bar 收盘平掉的成交明细（每 bar 至多 1 笔）
}

export interface ComputeInput {
  interval: SignInterval;
  candles: Candle[];
  futures?: FuturesPoint[];
  voteAggs?: VoteAgg[];
  now?: number;
}

/** 口径变体：native = 无社区投票（四因子，vote 权重按比例分给其余四项）；full = 含社区投票（五因子） */
export type StrategyVariant = 'native' | 'full';

export interface ComputeOutput {
  /** 本次结果的口径：由 params.use_vote 决定（false → native，true → full） */
  variant: StrategyVariant;
  markers: Marker[];
  /** 买卖动作清单（buy/sell 成对，带 time/price/qty/exit_reason）——给下游画 K 线标记用 */
  actions: Action[];
  summary: Summary;
  stats: Stats;
  trades: TradeDetail[];
  position: PositionDetail | null;
  results: SignalResult[];
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

const roundTo = (v: number, dp: number): number => {
  if (!Number.isFinite(v)) return 0;
  const m = 10 ** dp;
  return Math.round(v * m) / m;
};
export const round4 = (v: number): number => roundTo(v, 4);
export const round6 = (v: number): number => roundTo(v, 6);

const pad2 = (n: number): string => String(n).padStart(2, '0');

const mergeParams = (overrides?: Partial<Params>): Params => {
  if (!overrides) return DEFAULT_PARAMS;
  return {
    ...DEFAULT_PARAMS,
    ...overrides,
    weights: { ...DEFAULT_PARAMS.weights, ...(overrides.weights || {}) },
    momentum_weights: overrides.momentum_weights
      ? [...overrides.momentum_weights]
      : [...DEFAULT_PARAMS.momentum_weights],
  };
};

// ---------------------------------------------------------------------------
// period_key / 周期边界（UTC 对齐）
// ---------------------------------------------------------------------------

const isoWeek = (d: Date): { year: number; week: number } => {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const dayNum = (t.getUTCDay() + 6) % 7; // 周一=0
  t.setUTCDate(t.getUTCDate() - dayNum + 3); // 该 ISO 周的周四（决定周所属年）
  const year = t.getUTCFullYear();
  const yearStart = new Date(Date.UTC(year, 0, 1));
  const week = Math.ceil(((t.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
  return { year, week };
};

/** 当前周期桶的 period_key（按 timeMs 所在桶，UTC） */
export const periodKey = (horizon: VoteHorizon, timeMs: number): string => {
  const d = new Date(timeMs);
  const y = d.getUTCFullYear();
  const mo = pad2(d.getUTCMonth() + 1);
  const day = pad2(d.getUTCDate());
  const ymd = `${y}-${mo}-${day}`;
  switch (horizon) {
    case '1h': return `${ymd}T${pad2(d.getUTCHours())}`;
    case 'D': return ymd;
    case 'W': {
      const w = isoWeek(d);
      return `${w.year}-W${pad2(w.week)}`;
    }
    case 'M': return `${y}-${mo}`;
  }
};

export interface PeriodBounds { period_key: string; starts_at: number; ends_at: number }

/** 周期桶边界（UTC）：starts_at = 桶起点 ms，ends_at = 下一边界 ms（1h=整点、D=零点、W=下周一、M=下月 1 日） */
export const periodBounds = (horizon: VoteHorizon, timeMs: number): PeriodBounds => {
  const d = new Date(timeMs);
  switch (horizon) {
    case '1h': {
      const s = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours());
      return { period_key: periodKey('1h', s), starts_at: s, ends_at: s + 3600_000 };
    }
    case 'D': {
      const s = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
      return { period_key: periodKey('D', s), starts_at: s, ends_at: s + 86400_000 };
    }
    case 'W': {
      const dayNum = (d.getUTCDay() + 6) % 7;
      const s = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - dayNum);
      return { period_key: periodKey('W', s), starts_at: s, ends_at: s + 7 * 86400_000 };
    }
    case 'M': {
      const s = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
      return { period_key: periodKey('M', s), starts_at: s, ends_at: Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) };
    }
  }
};

// ---------------------------------------------------------------------------
// 指标原语
// ---------------------------------------------------------------------------

/** EMA（period 期 SMA 播种，alpha=2/(n+1)；播种前为 null） */
const emaSeries = (values: number[], period: number): (number | null)[] => {
  const out: (number | null)[] = new Array(values.length).fill(null);
  if (values.length < period) return out;
  let sum = 0;
  for (let k = 0; k < period; k++) sum += values[k];
  let prev = sum / period;
  out[period - 1] = prev;
  const alpha = 2 / (period + 1);
  for (let k = period; k < values.length; k++) {
    prev = (values[k] - prev) * alpha + prev;
    out[k] = prev;
  }
  return out;
};

/** ATR（Wilder 平滑：首值 = 前 period 个 TR 的 SMA，其后 (prev×(n−1)+TR)/n） */
const atrSeries = (candles: Candle[], period: number): (number | null)[] => {
  const out: (number | null)[] = new Array(candles.length).fill(null);
  if (candles.length < period + 1) return out;
  const tr: number[] = [];
  for (let k = 1; k < candles.length; k++) {
    const c = candles[k];
    const p = candles[k - 1];
    tr.push(Math.max(c.h - c.l, Math.abs(c.h - p.c), Math.abs(c.l - p.c)));
  }
  let sum = 0;
  for (let k = 0; k < period; k++) sum += tr[k];
  let prev = sum / period;
  out[period] = prev;
  for (let k = period; k < tr.length; k++) {
    prev = (prev * (period - 1) + tr[k]) / period;
    out[k + 1] = prev;
  }
  return out;
};

/** 截至 i（含）的 SMA；样本不足返回 null */
const smaAt = (values: number[], i: number, win: number): number | null => {
  if (i + 1 < win) return null;
  let s = 0;
  for (let k = i - win + 1; k <= i; k++) s += values[k];
  return s / win;
};

// ---------------------------------------------------------------------------
// 分量
// ---------------------------------------------------------------------------

/**
 * m0 多窗口动量投票：r_k = close[i]/close[i−k]−1（k=1,3,6,12），|r|<epsilon 记 0，
 * 权重 0.35/0.30/0.20/0.15 → weighted ∈[−1,1]；4 个符号 ≥3 同号取该符号，否则取 weighted 符号；
 * 无向（signals 全 0 或 |weighted|<min_abs）→ 0；历史不足 → 0。
 */
const momentumAt = (closes: number[], i: number, p: Params): number => {
  if (i < p.momentum_min_bar) return 0;
  const ks = [1, 3, 6, 12];
  const ws = p.momentum_weights;
  let weighted = 0;
  let pos = 0;
  let neg = 0;
  let any = false;
  for (let n = 0; n < ks.length; n++) {
    const k = ks[n];
    const r = closes[i] / closes[i - k] - 1;
    const s = Math.abs(r) < p.momentum_epsilon ? 0 : Math.sign(r);
    if (s > 0) { pos += 1; any = true; }
    else if (s < 0) { neg += 1; any = true; }
    weighted += (ws[n] ?? 0) * s;
  }
  if (!any || Math.abs(weighted) < p.momentum_min_abs) return 0;
  if (pos >= 3) return 1;
  if (neg >= 3) return -1;
  return weighted > 0 ? 1 : weighted < 0 ? -1 : 0;
};

/**
 * trend = tanh((EMA12−EMA26)/(0.5×ATR14))，再叠加 EMA12 斜率符号 ×slope_weight
 * （[(ema12−ema12[3])>0 ? +1 : −1] × 0.5 叠加）后 clamp[−1,1]；数据不足 → 0。
 */
const trendAt = (
  closes: number[],
  ema12: (number | null)[],
  ema26: (number | null)[],
  atrVal: (number | null)[],
  i: number,
  p: Params,
): number => {
  if (i + 1 < p.trend_min_bars) return 0;
  const e12 = ema12[i];
  const e26 = ema26[i];
  const a = atrVal[i];
  const e12Prev = ema12[i - 3];
  if (e12 === null || e26 === null || a === null || e12Prev === null) return 0;
  const denom = Math.max(0.5 * a, 1e-12);
  const base = Math.tanh((e12 - e26) / denom);
  const slopeSign = (e12 - e12Prev) > 0 ? 1 : -1;
  return clamp(base + slopeSign * p.trend_slope_weight, -1, 1);
};

/** volume = clamp((vol[i]/SMA(vol,N)−1)×2, −1,1) ×（close≥open ? +1 : −1）；不足 → 0 */
const volumeAt = (
  opens: number[],
  closes: number[],
  vols: number[],
  i: number,
  p: Params,
): number => {
  if (i + 1 < p.volume_min_bars) return 0;
  const sma = smaAt(vols, i, p.volume_min_bars);
  if (sma === null || !(sma > 0)) return 0;
  const raw = clamp((vols[i] / sma - 1) * 2, -1, 1);
  return raw * (closes[i] >= opens[i] ? 1 : -1);
};

/**
 * basis（M1）：b=(futClose−spotClose)/spotClose；分时段窗口（UTC+8 小时）：
 * Asia 8–16 → 45 分钟、Europe 16–21 → 40、否则 Americas → 40；
 * win = max(5, round(分钟×60/interval秒))；z=(b−SMA(b,win))/STDEV(b,win)（总体标准差，
 * std≤1e-12 或样本不足 → 0）；basisScore = −clamp(z/divisor, −1, 1)
 * （期货溢价高 = 多头拥挤 → 偏空；现货强于期货 → 偏多）。
 */
const basisAt = (
  basis: (number | null)[],
  bar: Candle,
  interval: SignInterval,
  i: number,
  p: Params,
): number => {
  const bi = basis[i];
  if (bi === null) return 0;
  const localHour = new Date(bar.t + 8 * 3600_000).getUTCHours(); // UTC+8
  const minutes = (localHour >= 8 && localHour < 16) ? 45 : 40;
  const win = Math.max(5, Math.round((minutes * 60) / INTERVAL_SECONDS[interval]));
  if (i + 1 < win) return 0;
  const window: number[] = [];
  for (let j = i - win + 1; j <= i; j++) {
    const v = basis[j];
    if (v === null) return 0;
    window.push(v);
  }
  if (window.length < win) return 0;
  const mean = window.reduce((s, v) => s + v, 0) / window.length;
  const variance = window.reduce((s, v) => s + (v - mean) ** 2, 0) / window.length;
  const std = Math.sqrt(variance);
  if (!(std > 1e-12)) return 0;
  const z = (bi - mean) / std;
  return -clamp(z / p.basis_z_divisor, -1, 1);
};

// ---------------------------------------------------------------------------
// score / confidence / 信号
// ---------------------------------------------------------------------------

/**
 * 加权合成：vote_total < vote_min_total 时 vote 权重 0.20 按比例分给其余四项
 * （其余权重归一化 ÷0.80 → 0.40/0.275/0.225/0.10），结果 clamp[−1,1]。
 */
export const combineScore = (c: Components, params?: Partial<Params>): number => {
  const p = mergeParams(params);
  const w = (p.use_vote && c.vote_total >= p.vote_min_total)
    ? p.weights
    : {
      m0: p.weights.m0 / (1 - p.weights.vote),
      basis: p.weights.basis / (1 - p.weights.vote),
      trend: p.weights.trend / (1 - p.weights.vote),
      vote: 0,
      volume: p.weights.volume / (1 - p.weights.vote),
    };
  const s = w.m0 * c.m0 + w.basis * c.basis + w.trend * c.trend + w.vote * c.vote + w.volume * c.volume;
  // 10 位小数对齐 v1 口径的精确权重值（0.32/0.8 = 0.399999… → 0.40），远高于阈值 0.45 的精度需求
  return clamp(roundTo(s, 10), -1, 1);
};

export const signalFromScore = (score: number, params?: Partial<Params>): SignalSide => {
  const p = mergeParams(params);
  if (score >= p.score_threshold) return 'buy';
  if (score <= -p.score_threshold) return 'sell';
  return 'hold';
};

/** confidence = 0.5 + 0.5×|score|，夹 0.5..0.99（与 light2 score 同形） */
export const confidenceOf = (score: number): number => clamp(0.5 + 0.5 * Math.abs(score), 0.5, 0.99);

/** 分量理由码（写进每个 marker / summary / 持久化行） */
export const componentReasons = (c: Components, score: number, params?: Partial<Params>): string[] => {
  const p = mergeParams(params);
  const reasons: string[] = [];
  if (c.m0 !== 0) reasons.push('M0_DIRECTION');
  if (c.basis !== 0) reasons.push('BASIS_Z');
  if (c.trend !== 0) reasons.push('TREND');
  if (c.volume !== 0) reasons.push('VOLUME');
  if (!p.use_vote) reasons.push('VOTE_DISABLED');
  else if (c.vote_total < p.vote_min_total) reasons.push('VOTE_INSUFFICIENT');
  else if (c.vote !== 0 && score !== 0) reasons.push(c.vote * score > 0 ? 'VOTE_AGREE' : 'VOTE_CONFLICT');
  if (Math.abs(score) < p.score_threshold) reasons.push('SCORE_BELOW_THRESHOLD');
  return reasons;
};

const EXIT_REASON_CODE: Record<ExitReason, string> = {
  tp: 'TAKE_PROFIT',
  sl: 'STOP_LOSS',
  trail: 'TRAIL_STOP',
  profit_time: 'PROFIT_TIME_EXIT',
  flip: 'REVERSAL_SIGNAL',
  timeout: 'TIMEOUT_EXIT',
};

const markerComponents = (c: Components): Components => ({
  m0: round6(c.m0),
  basis: round6(c.basis),
  trend: round6(c.trend),
  volume: round6(c.volume),
  vote: round6(c.vote),
  vote_total: c.vote_total,
});

const emptyStats = (): Stats => ({
  trades: 0, total_trades: 0, wins: 0, losses: 0, win_rate: 0, profit_factor: 0,
  avg_win_unit: 0, avg_loss_unit: 0, net_return_unit: 0, return_unit: 0,
  max_drawdown_unit: 0, max_drawdown: 0, max_loss_streak: 0, open_position: false, blocked: 0,
});

// ---------------------------------------------------------------------------
// 主入口
// ---------------------------------------------------------------------------

interface InternalPos {
  tradeId: number;
  qty: number;
  entryIndex: number;
  entryTime: number;
  entryPrice: number;
  entryAtr: number;
  entryScore: number;
  /** 持仓期最高收盘（移动止盈基准） */
  bestClose: number;
  /** 止损价 = entry − sl_atr_mult × ATR_entry；锁盈触发后抬到 entry + lock_atr × ATR_entry（只升不降） */
  stopPrice: number;
}

/**
 * 计算锦鲤信号（纯函数，可单测）：输入收盘 K 线 + futures 收盘 + voteAgg，输出
 * markers（buy/sell 执行点）、summary（最新已收盘 bar）、stats/trades（R 单位回测）、
 * position（当前持仓）与 results（逐 bar 快照，供 jinli 落库）。
 */
export const computeJinliSignal = (
  input: ComputeInput,
  params?: Partial<Params>,
): ComputeOutput => {
  const p = mergeParams(params);
  const variant: StrategyVariant = p.use_vote ? 'full' : 'native';
  const interval = input.interval;
  const horizon = HORIZON_OF[interval];
  const now = input.now ?? Date.now();

  const sorted = [...input.candles].sort((a, b) => a.t - b.t);
  // 只处理**已收盘**的 K 线：bar 收盘时刻 = 该周期桶的 ends_at
  const closed = sorted.filter((c) => periodBounds(horizon, c.t).ends_at <= now);

  const asOf = new Date(now).toISOString();
  if (closed.length === 0) {
    const zeroComponents: Components = { m0: 0, basis: 0, trend: 0, volume: 0, vote: 0, vote_total: 0 };
    return {
      variant,
      markers: [],
      actions: [],
      summary: {
        signal: 'hold', direction: 'neutral', score: 0, confidence: 0.5,
        components: zeroComponents, vote: { bull: 0, bear: 0, total: 0, net: 0 },
        reasons: ['NO_DATA'], bar_time: null, as_of: asOf,
      },
      stats: emptyStats(),
      trades: [],
      position: null,
      results: [],
    };
  }

  const closes = closed.map((c) => c.c);
  const opens = closed.map((c) => c.o);
  const vols = closed.map((c) => c.v);
  const ema12 = emaSeries(closes, 12);
  const ema26 = emaSeries(closes, 26);
  const atrVal = atrSeries(closed, p.atr_period);
  const emaFast = p.regime_filter ? emaSeries(closes, p.regime_fast_ema) : [];
  const emaSlow = p.regime_filter ? emaSeries(closes, p.regime_slow_ema) : [];
  // 突破过滤用：highBefore[i] = max(high[i−N .. i−1])（不含当前 bar）；不足 N 根为 null
  const highBefore: (number | null)[] = new Array(closed.length).fill(null);
  if (p.breakout_lookback > 0) {
    const K = p.breakout_lookback;
    for (let i = K; i < closed.length; i++) {
      let m = -Infinity;
      for (let k = 1; k <= K; k++) {
        const h = closed[i - k].h;
        if (h > m) m = h;
      }
      highBefore[i] = m;
    }
  }

  const futByT = new Map<number, number>();
  for (const f of input.futures ?? []) futByT.set(f.t, f.c);
  const basis: (number | null)[] = closed.map((c) => {
    const fc = futByT.get(c.t);
    if (fc === undefined || !Number.isFinite(fc) || !(c.c > 0)) return null;
    return (fc - c.c) / c.c;
  });

  const aggMap = new Map<string, VoteAgg>();
  for (const a of input.voteAggs ?? []) aggMap.set(`${a.horizon}|${a.period_key}`, a);

  // ① 逐根求分量与信号
  const comps: Components[] = [];
  const voteSnaps: VoteSnapshot[] = [];
  for (let i = 0; i < closed.length; i++) {
    const m0 = momentumAt(closes, i, p);
    const trend = trendAt(closes, ema12, ema26, atrVal, i, p);
    const volume = volumeAt(opens, closes, vols, i, p);
    const basisScore = basisAt(basis, closed[i], interval, i, p);
    // vote：取该 bar 所属桶（bar open 所在的 horizon 桶）的 agg；total<vote_min → 0（样本不足）
    const agg = aggMap.get(`${horizon}|${periodKey(horizon, closed[i].t)}`);
    const bull = agg ? agg.bull : 0;
    const bear = agg ? agg.bear : 0;
    const total = agg ? agg.total : 0;
    const vote = total >= p.vote_min_total ? clamp((bull - bear) / total, -1, 1) : 0;
    comps.push({ m0, basis: basisScore, trend, volume, vote, vote_total: total });
    voteSnaps.push({ bull, bear, total, net: bull - bear });
  }

  const scores = comps.map((c) => round4(combineScore(c, p)));
  const signals = scores.map((s) => signalFromScore(s, p));
  const confidences = scores.map((s) => round4(confidenceOf(s)));
  const reasonsPerBar = comps.map((c, i) => componentReasons(c, scores[i], p));

  // ② 风控 + 回测（出场优先于入场；只做多 buy 入场，sell 只作为出场）
  const markers: Marker[] = [];
  const actions: Action[] = [];
  const trades: TradeDetail[] = [];
  let tradeSeq = 0;
  const blockedReasonAt: (string | null)[] = new Array(closed.length).fill(null);
  let position: InternalPos | null = null;
  let cooldownUntil = -1;
  let pauseUntil = -1;
  let lossStreak = 0;
  let maxLossStreak = 0;
  let wins = 0;
  let losses = 0;
  let grossWin = 0;    // Σ 正 return_r（R）
  let grossLoss = 0;   // Σ 负 return_r（R，负数）
  let equity = 0;      // 累计 R 曲线
  let peak = 0;
  let maxDrawdown = 0; // R
  let blocked = 0;

  for (let i = 0; i < closed.length; i++) {
    const bar = closed[i];
    const price = bar.c;
    const compsI = comps[i];

    // ---- ②a 持仓出场（tp → sl(含锁盈) → trail → profit_time → flip → timeout，命中即平）----
    if (position) {
      if (price > position.bestClose) position.bestClose = price;
      // 锁盈：涨幅达标后把止损抬到 entry + lock_atr × ATR（只升不降，出场仍记 'sl'）
      if (p.lock_trigger_atr > 0 && p.lock_atr > 0
        && position.bestClose >= position.entryPrice + p.lock_trigger_atr * position.entryAtr) {
        const locked = position.entryPrice + p.lock_atr * position.entryAtr;
        if (locked > position.stopPrice) position.stopPrice = locked;
      }
      let exitReason: ExitReason | null = null;
      if (price >= position.entryPrice + p.tp_atr_mult * position.entryAtr) exitReason = 'tp';
      else if (price <= position.stopPrice) exitReason = 'sl';
      else if (p.trail_atr_mult > 0 && position.bestClose - price >= p.trail_atr_mult * position.entryAtr) exitReason = 'trail';
      else if (p.time_profit_bars > 0 && i - position.entryIndex >= p.time_profit_bars && price > position.entryPrice) exitReason = 'profit_time';
      else if (p.exit_on_flip && signals[i] === 'sell') exitReason = 'flip';
      else if (i - position.entryIndex >= p.hold_bars_limit) exitReason = 'timeout';

      if (exitReason !== null) {
        const returnR = round4((price - position.entryPrice) / position.entryAtr);
        const result: TradeDetail['result'] = returnR > 0 ? 'win' : returnR < 0 ? 'loss' : 'flat';
        trades.push({
          trade_id: position.tradeId,
          entry_time: position.entryTime,
          exit_time: bar.t,
          entry_price: round6(position.entryPrice),
          exit_price: round6(price),
          entry_atr: round6(position.entryAtr),
          qty: position.qty,
          result,
          return_r: returnR,
          exit_reason: exitReason,
        });
        if (result === 'win') {
          wins += 1;
          grossWin += returnR;
          lossStreak = 0; // 连亏只被「赢」打断
        } else if (result === 'loss') {
          losses += 1;
          grossLoss += returnR;
          lossStreak += 1;
          if (lossStreak > maxLossStreak) maxLossStreak = lossStreak;
        }
        equity += returnR;
        if (equity > peak) peak = equity;
        const dd = peak - equity;
        if (dd > maxDrawdown) maxDrawdown = dd;

        markers.push({
          time: bar.t,
          signal: 'sell',
          price: round6(price),
          qty: position.qty,
          trade_id: position.tradeId,
          exit_reason: exitReason,
          score: scores[i],
          reasons: [EXIT_REASON_CODE[exitReason], ...reasonsPerBar[i].filter((r) => r !== 'SCORE_BELOW_THRESHOLD')],
          components: markerComponents(compsI),
        });
        actions.push({
          trade_id: position.tradeId,
          time: bar.t,
          action: 'sell',
          price: round6(price),
          qty: position.qty,
          score: scores[i],
          exit_reason: exitReason,
        });

        position = null;
        cooldownUntil = i + p.entry_cooldown_bars;
        if (lossStreak >= p.loss_streak_limit) {
          pauseUntil = i + p.loss_pause_bars; // 连亏 N 笔 → 暂停 N 根
          lossStreak = 0;                     // 暂停即为惩罚，计数清零
        }
      }
    }

    // ---- ②b 入场候选（raw signal = buy）：去重 / 连亏暂停 / 冷却 / ATR 预热 ----
    if (signals[i] === 'buy') {
      if (position) {
        blocked += 1; // 同向去重：持仓中不重复画 buy
        blockedReasonAt[i] = 'DUPLICATE_SIGNAL';
      } else if (i <= pauseUntil) {
        blocked += 1;
        blockedReasonAt[i] = 'LOSS_STREAK_PAUSE';
      } else if (i <= cooldownUntil) {
        blocked += 1;
        blockedReasonAt[i] = 'COOLDOWN';
      } else if (p.regime_filter && !(
        emaFast[i] !== null && emaSlow[i] !== null
        && price > (emaSlow[i] as number) && (emaFast[i] as number) > (emaSlow[i] as number)
      )) {
        blocked += 1;
        blockedReasonAt[i] = 'REGIME_FILTER';
      } else if (p.breakout_lookback > 0 && !(
        highBefore[i] !== null && price >= (highBefore[i] as number)
      )) {
        blocked += 1;
        blockedReasonAt[i] = 'NO_BREAKOUT';
      } else {
        const entryAtr = atrVal[i];
        if (entryAtr === null || !(entryAtr > 0)) {
          blocked += 1;
          blockedReasonAt[i] = 'ATR_WARMUP';
        } else {
          const tradeId = ++tradeSeq;
          const qty = round6(1 / entryAtr); // 1R(=1×ATR) 对应 1 个计价单位的标的数量
          position = {
            tradeId,
            qty,
            entryIndex: i,
            entryTime: bar.t,
            entryPrice: price,
            entryAtr,
            entryScore: scores[i],
            bestClose: price,
            stopPrice: price - p.sl_atr_mult * entryAtr,
          };
          markers.push({
            time: bar.t,
            signal: 'buy',
            price: round6(price),
            qty,
            trade_id: tradeId,
            score: scores[i],
            reasons: reasonsPerBar[i],
            components: markerComponents(compsI),
          });
          actions.push({
            trade_id: tradeId,
            time: bar.t,
            action: 'buy',
            price: round6(price),
            qty,
            score: scores[i],
          });
        }
      }
    }
  }

  // ③ 统计（单位统一为 R，见文件头注释）
  const totalTrades = trades.length;
  const winRate = totalTrades > 0 ? round4(wins / totalTrades) : 0;
  const grossLossAbs = Math.abs(grossLoss);
  const profitFactor = grossLossAbs > 0
    ? round4(grossWin / grossLossAbs)
    : (grossWin > 0 ? 999.9999 : 0);
  const avgWinUnit = wins > 0 ? round4(grossWin / wins) : 0;
  const avgLossUnit = losses > 0 ? round4(grossLoss / losses) : 0;
  const netReturnUnit = round4(equity);
  const maxDrawdownUnit = round4(maxDrawdown);

  const lastIdx = closed.length - 1;
  const lastBar = closed[lastIdx];
  const stats: Stats = {
    trades: totalTrades,
    total_trades: totalTrades,
    wins,
    losses,
    win_rate: winRate,
    profit_factor: profitFactor,
    avg_win_unit: avgWinUnit,
    avg_loss_unit: avgLossUnit,
    net_return_unit: netReturnUnit,
    return_unit: netReturnUnit,
    max_drawdown_unit: maxDrawdownUnit,
    max_drawdown: maxDrawdownUnit,
    max_loss_streak: maxLossStreak,
    open_position: position !== null,
    blocked,
  };

  const positionOut: PositionDetail | null = position
    ? {
      side: 'long',
      entry_time: position.entryTime,
      entry_price: round6(position.entryPrice),
      entry_score: round4(position.entryScore),
      bars_held: lastIdx - position.entryIndex,
      unrealized_r: round4((lastBar.c - position.entryPrice) / position.entryAtr),
    }
    : null;

  // ④ summary（最后一根已收盘 bar）
  const lastReasons = [...reasonsPerBar[lastIdx]];
  if (blockedReasonAt[lastIdx]) lastReasons.push(blockedReasonAt[lastIdx] as string);
  const summary: Summary = {
    signal: signals[lastIdx],
    direction: signals[lastIdx] === 'buy' ? 'long' : signals[lastIdx] === 'sell' ? 'short' : 'neutral',
    score: scores[lastIdx],
    confidence: confidences[lastIdx],
    components: markerComponents(comps[lastIdx]),
    vote: voteSnaps[lastIdx],
    reasons: lastReasons,
    bar_time: lastBar.t,
    as_of: asOf,
  };

  // ⑤ 逐 bar 快照（jinli 路由持久化用）：trades 挂在平仓 bar 上
  const exitsByBar = new Map<number, TradeDetail[]>();
  for (const trade of trades) {
    const arr = exitsByBar.get(trade.exit_time) ?? [];
    arr.push(trade);
    exitsByBar.set(trade.exit_time, arr);
  }
  const results: SignalResult[] = closed.map((bar, i) => ({
    bar_time: bar.t,
    signal: signals[i],
    score: scores[i],
    confidence: confidences[i],
    components: markerComponents(comps[i]),
    reasons: reasonsPerBar[i],
    vote_snapshot: voteSnaps[i],
    trades: exitsByBar.get(bar.t) ?? [],
  }));

  return { variant, markers, actions, summary, stats, trades, position: positionOut, results };
};

/**
 * 一次算出 native / full 两套结果（同一个 input，供下游分成两个屏让用户切换）：
 *   · native = use_vote:false —— 四因子（m0/basis/trend/volume，vote 的 0.20 权重按比例分给其余四项）
 *   · full   = use_vote:true  —— 五因子（含 vote；投票样本不足 / 缺 voteAggs 时权重自动回退，结果等于 native）
 * params 的其余覆盖对两者同时生效；两套结果各自带 `variant` 字段。
 * 等价于分别调 computeJinliSignal(input, { ...params, use_vote: false|true })。
 */
export const computeJinliVariants = (
  input: ComputeInput,
  params?: Partial<Params>,
): { native: ComputeOutput; full: ComputeOutput } => ({
  native: computeJinliSignal(input, { ...params, use_vote: false }),
  full: computeJinliSignal(input, { ...params, use_vote: true }),
});
