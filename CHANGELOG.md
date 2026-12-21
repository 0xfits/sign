## 0.4.3 (2026-12-21) —— strategy.json 增加风险/效率指标（夏普 / 索提诺 / Calmar / 暴露度 …）

策略口径与回测收益数字**完全不变**（仍 v3 胜率型）。只给 `strategy.json` 的 12 组 `backtest_runs` 补风险/效率指标 + 口径说明：

- 每组新增：`sharpe`（**年化夏普：日已实现 R 收益序列，平仓日归集、无交易日=0、365 天/年**）、`sortino`（年化索提诺）、`calmar`（= `recovery` = net_r/max_dd_r）、`trade_sharpe`（逐笔 mean/std，未年化）、`trade_return_sd`、`exposure_pct`（持仓根数占比）、`trades_per_year`、`avg_hold_bars` / `median_hold_bars` / `max_hold_bars`、`payoff_ratio`（avg_win/|avg_loss|）、`kelly_pct`（wr − (1−wr)/payoff，下限 0）、`best_trade_r` / `worst_trade_r`、`max_dd_duration_days`（成交级权益前高→收复）。
- 新增顶层 `metric_defs`：每个指标的中/英口径说明。
- 主要数值（全区间 native）：BTC 259 笔 / **sharpe 1.43 / sortino 2.77 / calmar 9.10** / 暴露 11.98% / 52.7 笔每年 / 持仓中位 17 根 / payoff 1.08 / kelly 26.3% / 最大回撤持续 296 天；ETH 255 笔 / sharpe 1.32 / sortino 2.59 / calmar 7.16。full：BTC sharpe 1.33 / sortino 2.51；ETH 1.27 / 2.50。分段数字同在 `backtest_runs` 里（OOS sharpe 明显更低，如实呈现）。
- 测试：`strategy-meta` 增指标自洽用例（calmar≡recovery、payoff=avg_win/|avg_loss|、exposure∈(0,100) 等）；46 → **47 用例全绿**。

## 0.4.2 (2026-12-21) —— 输出标注口径 `variant`（native / full）+ `computeJinliVariants`

策略口径与回测结果**完全不变**（仍 v3 胜率型：BTC native 259 笔 / 61.78% / PF 1.74）。为下游把两种口径分两屏（用户切换）而加：

- `ComputeOutput.variant: 'native' | 'full'` —— 由 `params.use_vote` 决定（false → native 四因子；true/默认 → full 五因子）；空数据早返回同样带 `variant`。缺 `voteAggs`/样本不足时 full 权重回退，数值等于 native（`variant` 仍标 full）。
- 新增导出 `computeJinliVariants(input, params?) → { native, full }`：一次算两套（等价于分别 `computeJinliSignal(input, { ...params, use_vote: false|true })`），其余 params 覆盖对两者同时生效。
- `strategy.json` 新增 `variants`（native/full 的 use_vote、权重、说明，中英）与 `default_variant: 'full'`。
- 测试：新增 `test/variants.test.mjs`（4 用例）+ `strategy-meta` 的 variants 用例；总计 41 → **46 用例全绿**。

## 0.4.1 (2026-12-21) —— 输出契约：买卖动作 `actions`（时间/价格/数量/配对/出场原因）

策略口径与回测结果**完全不变**（仍 v3 胜率型：BTC native 259 笔 / 胜率 61.78% / PF 1.74；ETH native 255 / 62.35%）。仅输出契约**新增**字段（向后兼容）：

- `ComputeOutput.actions: Action[]` —— 买卖动作清单，专给下游在 K 线图上打标记：`{ trade_id, time, action: 'buy'|'sell', price, qty, score, exit_reason?(仅 sell) }`；按时间升序，每笔成交 = buy + sell 两条（`trade_id` 从 1 起配对；末尾未平仓只有一条 buy，`trade_id = trades.length + 1`）。`time` = bar open ms（该 bar 收盘时执行），`price` = 该 bar 收盘价。
- `qty`（数量）：把每笔风险归一成「1R（1×ATR 价格变动）= 1 个计价单位」时的标的数量 → `qty = 1 / ATR_entry`（base 单位，round6）；按该数量成交时每笔盈亏（计价货币）= `return_r`（R）。换成自己的仓位：`qty_actual = qty × 每 R 资金`。
- `Marker` 增 `trade_id` / `qty`，sell marker 增 `exit_reason`（原来是藏在 `reasons` 里的 `EXIT_REASON_CODE`）。
- `TradeDetail` 增 `trade_id` / `entry_atr` / `qty`。
- 测试：新增 `test/actions.test.mjs`（4 用例：成对/配对/升序；qty = 1/ATR 且 qty×价差 ≈ return_r；markers 带 trade_id/qty/exit_reason；空输入 actions=[]）。总计 37 → **41 用例全绿**。

## 公网元数据 strategy.json（2026-12-21，非策略/非版本变更）

- 新增根目录 `strategy.json`：机器可读的策略元数据（version / 目标 61.8% / 默认参数 / 因子权重 / 规则摘要 / 12 组官方回测含五门槛 / 注意事项），入库并纳入 npm 包（`exports["./strategy.json"]`）→ 公网读 `https://cdn.jsdelivr.net/gh/0xfits/sign@main/strategy.json`。
- 新增 `scripts/build-strategy-meta.mjs`（`npm run strategy:meta`，需 `data/` + `scripts/fetch-data.mjs`）、`scripts/purge-jsdelivr.mjs`（`npm run strategy:purge`，push 后刷 jsDelivr 分支缓存）。
- 新增 `test/strategy-meta.test.mjs`：断言 `strategy.json.version === package.json.version`、params 等于 `DEFAULT_PARAMS`、权重归一、12 组回测自洽、OOS 两币如实标 FAIL。测试总数 29 → 36。
- 用途：jinli `/sign` 前端直接 fetch 该 JSON 展示策略版本 / 口径 / 官方回测，jinli 后端不参与。

## 仓库拆分与迭代约束（2026-12-21，非版本变更）

- 0.3.0 策略线（v1 基线 / v2 的思路、参数、回测展示与策略注册表）拆至 `0xfits/lab.abbey` → 站点 https://lab.abq.longx.trade/ （Worker `lab-abbey`，custom domain `lab.abq.longx.trade`）。
- 本仓（`@0xfits/sign`）自 0.4.0 起只维护现行生产策略，**后续迭代以「胜率保持在 61.8% 附近」为固定目标**，五门槛不退化。
- tag `v0.3.0` 保留作历史引用（`lab.abbey` 的初始快照来源，commit `41511d7`）。

## 0.4.0 (2026-12-21) —— 策略 v3（胜率型，回测胜率 61.8%）

目标：基于 0.3.0 设计胜率在 **61.8%** 附近的新策略（其余口径沿用 0.3.0：native/full 开关、趋势过滤、只做多、阈值 0.55）。

- **止损放宽 + 锁盈**：`sl_atr_mult` 1.25 → **3**；新增 `lock_trigger_atr: 1` / `lock_atr: 0.5` —— 持仓期最高收盘 `≥ entry + 1×ATR` 后止损抬到 `entry + 0.5×ATR`（只升不降，出场仍记 `sl`）。作用：把「冲高后回落」的单子从 −1.25R 亏损变成 +0.5R 小赢。
- **新增时间获利出场** `time_profit_bars: 36` —— 持有 `≥ 36` 根且 `close > entry` → 收盘平仓（`exit_reason: 'profit_time'`，理由码 `PROFIT_TIME_EXIT`）。
- **移动止盈默认关闭**：`trail_atr_mult` 1.75 → **0**（能力保留，可参数覆盖）。
- **突破过滤**：`breakout_lookback` 40 → **30**。
- 其余不变：`tp_atr_mult 5`、`hold_bars_limit 240`、`score_threshold 0.55`、`entry_cooldown_bars 3`、`loss_streak_limit 3`、`loss_pause_bars 10`、`exit_on_flip false`。
- 破坏性变更：`ExitReason` 新增 `'profit_time'`；默认参数再次变化（`sl_atr_mult`/`trail_atr_mult`/`breakout_lookback`）。

### 回测（Binance 1h，2022-01 → 2026-11，43079 bars，0 手续费）

| 组合 | 笔数 | 胜率 | BE 线 | 超出 | 期望 | PF | net/maxDD | 五门槛 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| BTC native（无投票） | 259 | **61.78%** | 48.14% | +13.64pp | 0.7355R | 1.74 | 9.10 | PASS |
| BTC full（伪投票） | 263 | 61.98% | 49.33% | +12.65pp | 0.6720R | 1.67 | 8.44 | PASS |
| ETH native | 255 | 62.35% | 49.99% | +12.36pp | 0.6953R | 1.66 | 7.16 | PASS |
| ETH full | 264 | 60.23% | 48.55% | +11.68pp | 0.6444R | 1.60 | 7.28 | PASS |

分段时间检验（native）：

| 段 | BTC 笔/胜率/PF/recov | ETH 笔/胜率/PF/recov |
| --- | --- | --- |
| IS 2022-01..2024-12 | 154 / 64.94% / 2.07 / 6.98 | 154 / 67.53% / 1.82 / 6.55 |
| OOS 2025-01..2026-11 | 103 / 56.31% / 1.32 / 2.29 | 99 / 54.55% / 1.51 / 2.51 |

**判断**：全区间胜率 61.78% 达标，但胜率优势主要在 2022–2024 段（64.9%），2025 起回落到 56.3%（仍高于 BE 线 6.9pp，PF 1.32）。参数邻域 729 格中 441 格胜率落在 61.8%±5pp、106 格全过五门槛 → 不是单点尖峰，但 61.8% 这个数字依赖 IS 段，外推时按 55–62% 区间预期更稳。与 0.3.0 对比：期望与 PF 全区间都更高（0.735 vs 0.576R），但 OOS 段 PF 反而不如 0.3.0（1.32 vs 1.74）。

- 测试：29 用例全绿（新增 lock-in / profit_time 用例；MECH 隔离参数补 `lock_trigger_atr:0 / time_profit_bars:0`）。

## 0.3.0 (2026-12-21) —— 策略 v2（回测门槛达标版，封存）

目标：同一策略出 native（无社区投票）/ full（含投票）两版，native 必须过门槛
trades ≥ 100、expectancy > 0.1R、win_rate ≥ 盈亏平衡线 + 5pp、PF > 1.5、net/maxDD > 2。

- **新增 `use_vote: boolean`（默认 true）**：false = native（vote 因子权重为 0 并重归一化到其余四项 0.40/0.275/0.225/0.10，理由码 `VOTE_DISABLED`）；true = full 五因子。
- **阈值**：`score_threshold` 0.45 → **0.55**。
- **新增趋势过滤**：`regime_filter: true`、`regime_fast_ema: 50`、`regime_slow_ema: 200` —— 仅当 `close > EMA200` 且 `EMA50 > EMA200` 才允许入场（被拦 `REGIME_FILTER`）。
- **新增突破过滤**：`breakout_lookback: 40` —— `close ≥ 前 40 根最高价`（不含当前 bar；被拦 `NO_BREAKOUT`）。
- **出场改版**：`tp_atr_mult` 2 → **5**；`sl_atr_mult` 1 → **1.25**；新增 **移动止盈** `trail_atr_mult: 1.75`（持仓期最高收盘 − 当前收盘 ≥ 1.75×ATR_entry → 平，出场原因新增 `trail` / 理由码 `TRAIL_STOP`）；新增 `exit_on_flip: false`（反向 sell 信号默认不再平仓）。
- **离线回测**：新增 `scripts/backtest.mjs`（native/full 两版 + 五门槛自动判定；数据源 Binance data.binance.vision 1h klines；无手续费/滑点建模）。
- **实测（BTCUSDT 1h，2022-01..2026-11，43079 根）**：
  - native：255 笔，win 41.96%（BE 30.25%，+11.71pp），expectancy 0.5759R，PF 1.667，net 146.85R，maxDD 13.38R，net/maxDD 10.98 → 五门槛全过
  - full（伪投票流，仅验证机制）：254 笔，win 42.52%，expectancy 0.5644R，PF 1.653，net/maxDD 12.69 → 五门槛全过
  - 稳健性：ETHUSDT 同参数全过（243 笔 / PF 1.685 / 期望 0.6129R / recov 8.94）；IS 2022–24 vs OOS 2025–26 两段 PF 均 ≥ 1.5
- **测试**：27 用例全绿（机制类用例用 `MECH` 参数对象隔离 v1 状态机断言；新增 use_vote / 趋势过滤 / 突破过滤 / 移动止盈 用例）。
- **破坏性变更**：默认参数与 v1 不同；`ExitReason` 新增 `'trail'`（下游若做 exit_reason 文案映射需补 `trail`）。

