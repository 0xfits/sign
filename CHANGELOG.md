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

