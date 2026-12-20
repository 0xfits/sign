# Changelog

本项目遵循语义化版本：**改策略口径（权重、阈值、风控、出场、统计口径）必须升 version 并在本文件记录**；仅文档/类型/构建脚手架变更可升 patch。

## 0.1.0 (2026-12-20)

- 初始脚手架：`@0xfits/sign` 包结构（package.json / tsconfig / dist 产物契约）。
- 落定 v1 输入输出契约类型：`Candle`、`FuturesPoint`、`VoteAgg`、`Horizon`、`VotesByHorizon`、
  `JinliParams`、`JinliResult`（summary / markers / trades / stats）。
- `DEFAULT_JINLI_PARAMS` 默认参数落库（五因子权重、m0 窗口、basis 阈值与时段窗口、
  EMA/ATR/SMA 周期、信号阈值、TP/SL/最长持有、冷却与连亏暂停、最小投票样本）。
- `computeJinliSignal()` 骨架（抛 `not implemented`）：策略实现由后续对话从 jinli 搬运并补齐。
- smoke 测试（dist 导出存在性 + 基本形状 + 默认参数值）。
