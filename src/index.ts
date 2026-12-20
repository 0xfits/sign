/**
 * @0xfits/sign —— 锦鲤信号 Jinli Signal 策略公共库
 *
 * 定位：只做纯函数策略计算，零运行时依赖、无 IO（不读文件、不发网络、不碰 DB）。
 * 口径以 jinli `backend-ts/src/v2/sign-signal.ts`（v1 定稿）为准；策略实现由后续
 * 对话从 jinli 搬运到本仓（只改 src/ 与 test/，升 version、打 tag）。
 *
 * TODO(0.2.0): computeJinliSignal 的策略主体尚未搬运 —— 当前抛 `not implemented`。
 * 搬运时必须逐条对齐 README「v1 口径」章节与 jinli 的 sign-signal.ts 行为。
 */

// ---------------------------------------------------------------------------
// 输入类型
// ---------------------------------------------------------------------------

/** K 线周期 → 投票周期（1h↔1h、D↔1d、W↔1w、M↔1M） */
export type Horizon = '1h' | 'D' | 'W' | 'M';

/** 已收盘 K 线：t 为 bar open 时间戳（ms） */
export interface Candle {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

/** Binance futures 收盘价（同 interval，t 用 openTime 与 spot 对齐，供 basis 计算） */
export interface FuturesPoint {
  t: number;
  c: number;
}

/** 投票聚合行（v2_sign_vote_agg 按 bucket 的查询结果） */
export interface VoteAgg {
  period_key: string;
  bull: number;
  bear: number;
  total: number;
}

/** 按投票周期聚合的投票（缺省周期为 null） */
export type VotesByHorizon = Record<Horizon, VoteAgg | null>;

// ---------------------------------------------------------------------------
// 参数（v1 默认值，改动必须升 version 并记 CHANGELOG）
// ---------------------------------------------------------------------------

export interface JinliWeights {
  m0: number;
  basis: number;
  trend: number;
  vote: number;
  volume: number;
}

export interface JinliM0Params {
  /** 动量回看窗口（根） */
  windows: number[];
  /** 各窗口投票权重（与 windows 一一对应） */
  weights: number[];
  /** 单窗口收益 |r| < threshold 记 0 */
  threshold: number;
}

export interface JinliBasisParams {
  /** basis z 分数阈值：basisScore = −clamp(z / z_threshold, −1, 1) */
  z_threshold: number;
  /** 分时段平滑窗口（分钟，按 UTC+8 小时切换） */
  session_windows_min: {
    /** Asia 08–16 (UTC+8) */
    asia: number;
    /** Europe 16–21 (UTC+8) */
    europe: number;
    /** Americas 其余时段 */
    americas: number;
  };
}

export interface JinliParams {
  /** 五因子权重（vote 样本不足时其权重按比例分给其余四项并归一化） */
  weights: JinliWeights;
  m0: JinliM0Params;
  basis: JinliBasisParams;
  /** trend: EMA 快线周期 */
  ema_fast: number;
  /** trend: EMA 慢线周期 */
  ema_slow: number;
  /** ATR 周期（趋势归一化与 TP/SL 距离都用它） */
  atr_period: number;
  /** volume: 成交量 SMA 周期 */
  vol_sma_period: number;
  /** 信号阈值：|score| ≥ threshold → buy/sell，否则 hold */
  signal_threshold: number;
  /** 止盈 = 入场价 + tp_atr_mult × ATR14 */
  tp_atr_mult: number;
  /** 止损 = 入场价 − sl_atr_mult × ATR14 */
  sl_atr_mult: number;
  /** 最长持有（根），超时平仓 */
  max_hold_bars: number;
  /** 平仓后冷却（根）不出新 buy */
  cooldown_bars: number;
  /** 连亏 N 笔触发暂停 */
  loss_streak_limit: number;
  /** 连亏触发后暂停（根）不出新 buy */
  loss_pause_bars: number;
  /** 最小投票样本：total < min_vote_total → vote 分量按 0 处理并重分配权重 */
  min_vote_total: number;
}

/** v1 默认参数（Kevin 2026-12-20 定稿；改动必须升 version 并记 CHANGELOG） */
export const DEFAULT_JINLI_PARAMS: JinliParams = {
  weights: { m0: 0.32, basis: 0.22, trend: 0.18, vote: 0.20, volume: 0.08 },
  m0: {
    windows: [1, 3, 6, 12],
    weights: [0.35, 0.30, 0.20, 0.15],
    threshold: 0.0003,
  },
  basis: {
    z_threshold: 2.2,
    session_windows_min: { asia: 45, europe: 40, americas: 40 },
  },
  ema_fast: 12,
  ema_slow: 26,
  atr_period: 14,
  vol_sma_period: 20,
  signal_threshold: 0.45,
  tp_atr_mult: 2,
  sl_atr_mult: 1,
  max_hold_bars: 240,
  cooldown_bars: 3,
  loss_streak_limit: 3,
  loss_pause_bars: 10,
  min_vote_total: 3,
};

// ---------------------------------------------------------------------------
// 输出类型
// ---------------------------------------------------------------------------

/** 五因子分量 + 投票样本数 */
export interface Components {
  m0: number;
  basis: number;
  trend: number;
  volume: number;
  vote: number;
  vote_total: number;
}

export interface VoteSnapshot {
  bull: number;
  bear: number;
  total: number;
  net: number;
}

export interface Summary {
  signal: 'buy' | 'sell' | 'hold';
  direction: 'long' | 'short' | 'neutral';
  score: number;
  confidence: number;
  components: Components;
  vote: VoteSnapshot;
  reasons: string[];
  /** 最后一根已收盘 bar 的 open 时间（ms） */
  bar_time: number;
  /** ISO 时间串：计算时刻 */
  as_of: string;
}

export interface Marker {
  time: number;
  signal: 'buy' | 'sell';
  /** K 线 close 价 */
  price: number;
  score: number;
  reasons: string[];
  components: Components;
}

export type ExitReason = 'tp' | 'sl' | 'flip' | 'timeout';

export interface Trade {
  entry_time: number;
  exit_time: number;
  entry_price: number;
  exit_price: number;
  result: 'win' | 'loss' | 'flat';
  /** R 单位收益：(exit−entry)/ATR_entry，1R = 入场时 1×ATR14 的价格风险 */
  return_r: number;
  exit_reason: ExitReason;
}

export interface Stats {
  total_trades: number;
  wins: number;
  losses: number;
  win_rate: number;
  /** Σwin_R / Σ|loss_R|（无亏损封顶 999.9999） */
  profit_factor: number;
  /** R */
  avg_win_unit: number;
  /** R（负数） */
  avg_loss_unit: number;
  /** Σreturn_r（R） */
  net_return_unit: number;
  /** 累计 R 曲线峰谷差（R） */
  max_drawdown_unit: number;
  max_loss_streak: number;
  open_position: boolean;
  /** 被风控拦下的 buy 候选数（shadowCount） */
  blocked: number;
}

/** 策略计算结果（v1 契约；改动必须升 version 并记 CHANGELOG） */
export interface JinliResult {
  /** 口径版本号，与包 version 对齐（如 '0.1.0'） */
  version: string;
  /** 本次计算实际使用的参数（DEFAULT 合并 overrides 后） */
  params: JinliParams;
  summary: Summary;
  markers: Marker[];
  trades: Trade[];
  stats: Stats;
}

// ---------------------------------------------------------------------------
// 主入口
// ---------------------------------------------------------------------------

export interface ComputeInput {
  /** 已收盘 K 线，升序 */
  candles: Candle[];
  /** Binance futures 收盘（与 candles 同 interval、t 对齐）；缺省 → basis 分量为 0 */
  futures?: FuturesPoint[];
  /** 各投票周期的聚合结果；缺省/样本不足 → vote 分量为 0 并重分配权重 */
  votes?: Partial<Record<Horizon, VoteAgg | null>>;
  /** 投票周期；缺省由调用方按 K 线 interval 约定给出 */
  horizon?: Horizon;
  /** 参数覆盖（与 DEFAULT_JINLI_PARAMS 浅/深合并） */
  params?: Partial<JinliParams>;
}

/**
 * 计算锦鲤信号（纯函数、无 IO、同输入必同输出）。
 *
 * TODO(0.2.0): 策略主体待从 jinli `backend-ts/src/v2/sign-signal.ts` 搬运 ——
 * 当前为骨架，调用即抛 `not implemented`。搬运后需补齐 smoke 之外的口径单测。
 */
export function computeJinliSignal(_input: ComputeInput): JinliResult {
  throw new Error(
    'not implemented: computeJinliSignal — 策略实现待从 jinli backend-ts/src/v2/sign-signal.ts 搬运（见 README「v1 口径」）',
  );
}

export default { computeJinliSignal, DEFAULT_JINLI_PARAMS };
