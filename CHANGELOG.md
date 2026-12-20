## 0.2.1

- 产物改为 CommonJS（dist/index.js + index.d.ts），修复 CJS 消费者（Node/Vercel）`ERR_REQUIRE_ESM`；ESM 消费者仍可默认导入（Node/Vite 互操作）。

# Changelog

本项目遵循语义化版本：**改策略口径（权重、阈值、风控、出场、统计口径）必须升 version 并在本文件记录**；仅文档/类型/构建脚手架变更可升 patch。

## 0.2.0 (2026-12-20)

- **首次真实实现**：策略主体从 jinli `backend-ts/src/v2/sign-signal.ts` 搬入 `src/index.ts`
  （809 行，纯函数零依赖），删除 0.1.0 的 `not implemented` 骨架与旧类型契约。
- 导出契约（以搬入实现为准）：`computeJinliSignal(input: ComputeInput, params?: Partial<Params>): ComputeOutput`；
  `ComputeInput = { interval, candles, futures?, voteAggs?, now? }`；`ComputeOutput = { markers, summary, stats, trades, position, results }`。
- 导出常量：`DEFAULT_PARAMS`、`SIGN_INTERVALS`、`VOTE_HORIZONS`、`HORIZON_OF`。
- 导出纯函数：`combineScore`、`signalFromScore`、`confidenceOf`、`componentReasons`、
  `periodKey`、`periodBounds`、`round4`、`round6`。
- 导出类型：`SignInterval`、`VoteHorizon`、`SignalSide`、`Candle`、`FuturesPoint`、`VoteAgg`、
  `Params`、`ComputeInput`、`ComputeOutput`、`Components`、`VoteSnapshot`、`Marker`、`TradeDetail`、
  `ExitReason`、`Stats`、`Summary`、`PositionDetail`、`SignalResult`、`PeriodBounds`。
- 测试：搬入 jinli 的 20 个策略口径单测为 `test/strategy.test.mjs`（改为 import `../dist/index.js`）；
  smoke 测试重写为真实导出断言。`npm run build && npm test` 全绿（23 用例）。
- 构建/发布：新增 `prepare: npm run build`（git 依赖安装时自动构建 dist，下游无需手工 build）；
  `files` 增加 `CHANGELOG.md`。
- README 接口契约段改为真实导出；jinli 后端改为依赖导入 `@0xfits/sign`，删除本地镜像文件。



## 0.1.0 (2026-12-20)

- 初始脚手架：`@0xfits/sign` 包结构（package.json / tsconfig / dist 产物契约）。
- 落定 v1 输入输出契约类型：`Candle`、`FuturesPoint`、`VoteAgg`、`Horizon`、`VotesByHorizon`、
  `JinliParams`、`JinliResult`（summary / markers / trades / stats）。
- `DEFAULT_JINLI_PARAMS` 默认参数落库（五因子权重、m0 窗口、basis 阈值与时段窗口、
  EMA/ATR/SMA 周期、信号阈值、TP/SL/最长持有、冷却与连亏暂停、最小投票样本）。
- `computeJinliSignal()` 骨架（抛 `not implemented`）：策略实现由后续对话从 jinli 搬运并补齐。
- smoke 测试（dist 导出存在性 + 基本形状 + 默认参数值）。
