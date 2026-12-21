# @0xfits/sign

**锦鲤信号 Jinli Signal 策略公共库** —— 纯函数、零运行时依赖、无 IO。

## 库定位

- 本库**只做策略计算**：输入 K 线 / 期货收盘 / 投票聚合 → 输出信号、标记、成交与统计。
- 纯函数：不读文件、不发网络、不碰数据库、不依赖运行时第三方包（devDeps 仅 typescript / @types/node）。
- 同输入必同输出，可直接 `node --test` 单测、可被 Node ESM 与 Vite/esbuild 同时 import（dist 同时提供 `dist/index.js` + `dist/index.d.ts`）。
- 策略口径 **v3（0.4.0 胜率型：回测胜率 61.8%）**，实现已落库（`src/index.ts` 纯函数）；`use_vote` 开关切换 native（四因子，无社区投票）与 full（五因子）。v2（0.3.0，盈亏比型，胜率 42%）已封存并**迁至 `0xfits/lab.abbey`**（站点 https://lab.abq.longx.trade/ ，含 v1/v2 策略思路、参数与回测展示）。jinli 后端通过依赖导入使用本库。策略口径变更流程见下文「版本与变更规则」。

## 治理与迭代约束（2026-12-21）

- **仓库边界**：0.3.0 及之前的策略线（v1 基线 / v2）归 `0xfits/lab.abbey`（策略研究、思路沉淀、展示站点）；本仓自 0.4.0 起只维护**现行生产策略**（jinli 以 git tag 锁定）。
- **迭代约束**：本仓后续迭代以「**胜率保持在 61.8% 附近**」为固定目标（同时五门槛不退化：笔数 ≥ 100 / 期望 > 0.1R / 胜率 ≥ BE+5pp / PF > 1.5 / 回收比 > 2）；不再做以胜率为代价的盈亏比型分支。
- 每次迭代照旧：改 `src/` + `test/` → 升 version → 记 CHANGELOG → 打 tag → jinli 换 pin。

## 安装 / 接入

```bash
npm i github:0xfits/sign#v0.4.0
# 或在 package.json 写死 tag：
"@0xfits/sign": "github:0xfits/sign#v0.4.0"
```

git 依赖安装时 npm 会装本包 devDeps 并自动执行 `prepare`（= `npm run build`），
因此安装后 `node_modules/@0xfits/sign/dist/index.js` 直接可用，无需手工 build。

```ts
import { computeJinliSignal, DEFAULT_PARAMS, periodBounds, periodKey } from '@0xfits/sign';
```

## 输入 / 输出契约（v0.4.2 真实导出）

主入口：`computeJinliSignal(input: ComputeInput, params?: Partial<Params>): ComputeOutput`
（第二参数为参数覆盖，与 `DEFAULT_PARAMS` 合并；多数调用方只传第一参）。

### 输入 `ComputeInput`

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `interval` | `SignInterval` | `'1h'` \| `'1d'` \| `'1w'` \| `'1M'`（必填；决定投票周期与 basis 窗口折算） |
| `candles` | `Candle[]` | 已收盘 K 线，升序；`Candle = { t, o, h, l, c, v }`，`t` 为 bar open 时间戳（ms）；未收盘 bar 由内部按周期桶 `ends_at` 过滤 |
| `futures?` | `FuturesPoint[]` | Binance futures 收盘，同 interval、`t` 与 spot 对齐；`FuturesPoint = { t, c }`；缺省 → basis 分量为 0 |
| `voteAggs?` | `VoteAgg[]` | 投票聚合行；`VoteAgg = { horizon, period_key, bull, bear, total }`（`horizon: '1h'\|'D'\|'W'\|'M'`）；缺省、`use_vote=false` 或 `total < vote_min_total(3)` → vote 权重为 0 并按比例重分配 |
| `now?` | `number` | 计算时刻（ms，默认 `Date.now()`），用于判定 K 线是否已收盘 |

K 线周期 → 投票周期（`HORIZON_OF`）：`1h↔1h`、`1d↔D`、`1w↔W`、`1M↔M`；
`period_key` 全部按 **UTC** 对齐：`1h='YYYY-MM-DDTHH'`、`D='YYYY-MM-DD'`、`W=ISO 周 'YYYY-Www'`（周一为周首）、`M='YYYY-MM'`；周期结束 = 下一个边界（1h=整点、D=UTC 零点、W=下周一、M=下月 1 日）。

### 输出 `ComputeOutput`

```ts
{
  variant: 'native' | 'full'; // 本次口径：params.use_vote=false → native（四因子）；true（默认）→ full（五因子）
  markers: Marker[];          // [{ time, signal: 'buy'|'sell', price, qty, trade_id, exit_reason?, score, reasons, components }]
  actions: Action[];          // 买卖动作清单（画 K 线标记用）：[{ trade_id, time, action: 'buy'|'sell', price, qty,
                              //   score, exit_reason?(仅 sell) }]，按时间升序，每笔成交 = buy+sell 两条（trade_id 配对）；
                              //   末尾未平仓只有一条 buy（trade_id = trades.length+1）
  summary: Summary;           // 最后一根已收盘 bar：{ signal, direction, score, confidence,
                              //   components, vote: {bull,bear,total,net}, reasons,
                              //   bar_time: number|null, as_of }
  stats: Stats;               // { trades, total_trades, wins, losses, win_rate, profit_factor,
                              //   avg_win_unit, avg_loss_unit, net_return_unit, return_unit,
                              //   max_drawdown_unit, max_drawdown, max_loss_streak,
                              //   open_position, blocked }
  trades: TradeDetail[];      // [{ trade_id, entry_time, exit_time, entry_price, exit_price, entry_atr, qty,
                              //   result: 'win'|'loss'|'flat', return_r,
                              //   exit_reason: 'tp'|'sl'|'trail'|'profit_time'|'flip'|'timeout' }]
  position: PositionDetail | null;  // { side:'long', entry_time, entry_price, entry_score, bars_held, unrealized_r }
  results: SignalResult[];    // 逐 bar 快照：{ bar_time, signal, score, confidence, components,
                              //   reasons, vote_snapshot, trades(该 bar 平掉的成交) }，供落库
}
```

**两套口径（`native` / `full`，供下游分两屏切换）**：`computeJinliVariants(input, params?) → { native, full }` 一次算两套（等价于分别 `computeJinliSignal(input, { ...params, use_vote: false|true })`）；每份输出都带 `variant`。缺 `voteAggs` / 样本不足时 full 的权重回退，数值等于 native。

**`qty`（数量）口径**：把每笔风险归一成「1R（= 1×ATR 价格变动）= 1 个计价单位」时的标的数量 →
`qty = 1 / ATR_entry`（base 单位，round6）。按该数量成交时每笔盈亏（计价货币）= `return_r`（R）。换成自己的仓位：`qty_actual = qty × 每 R 资金`。
`time` 为 bar open ms（该 bar 收盘时执行），`price` 为该 bar 收盘价——与 `markers` / `summary.bar_time` 同一时间轴。

### 其余导出

- 常量：`DEFAULT_PARAMS`（`Params` 默认值）、`SIGN_INTERVALS`、`VOTE_HORIZONS`、`HORIZON_OF`
- 函数：`computeJinliVariants(input, params?)` → `{ native, full }`（两套口径）
- 类型：`SignInterval`、`VoteHorizon`、`SignalSide`、`Candle`、`FuturesPoint`、`VoteAgg`、`Params`、
  `ComputeInput`、`ComputeOutput`、`StrategyVariant`、`Components`、`VoteSnapshot`、`Marker`、`Action`、`TradeDetail`、`ExitReason`、
  `Stats`、`Summary`、`PositionDetail`、`SignalResult`、`PeriodBounds`
- 纯函数：`combineScore(c, params?)`、`signalFromScore(score, params?)`、`confidenceOf(score)`、
  `componentReasons(c, score, params?)`、`periodKey(horizon, timeMs)`、`periodBounds(horizon, timeMs)`、
  `round4(v)`、`round6(v)`

## v3 口径（0.4.0 完整；v2/0.3.0 的差异见 CHANGELOG）

逐根**已收盘** K 线计算五个分量，`score = 加权和`，`clamp[-1,1]`。

### 五因子与归一化

| 分量 | 计算 | 归一化 / 取值 |
| --- | --- | --- |
| **m0 多窗口动量投票** | `r_k = close[i]/close[i−k] − 1`，`k = 1,3,6,12`，`|r| < 0.0003` 记 0；窗口权重 `0.35/0.30/0.20/0.15` 得 `weighted` | 符号计数 ≥3 同号取该符号，否则取 `weighted` 符号；全 0 或 `|weighted| < 0.25` → 0；历史不足 12 根 → 0；输出 ∈ {−1, 0, +1} |
| **basis 期货基差 z** | `b = (futClose − spotClose)/spotClose`；按 UTC+8 时段取平滑窗口：**Asia 08–16 → 45 分钟、Europe 16–21 → 40 分钟、Americas 其余 → 40 分钟**，`win = max(5, round(分钟×60/interval秒))`；`z = (b − SMA(b,win)) / STDEV(b,win)`（总体标准差，除以 n） | `basisScore = −clamp(z/2.2, −1, 1)`，**符号约定：期货溢价高（basis 高）= 多头拥挤 → 偏空；现货强于期货 → 偏多**。std ≤ 1e-12 或样本不足 → 0 |
| **trend EMA+ATR** | `tanh((EMA12 − EMA26) / (0.5×ATR14))`，再叠加 EMA12 斜率符号 ×0.5（`(ema12 − ema12[3]) > 0 ? +1 : −1` × 0.5） | `clamp[-1, 1]`；数据不足（< 30 根）或指标缺失 → 0。EMA 用 period 期 SMA 播种、α=2/(n+1)；ATR 用 Wilder 平滑 |
| **volume 量能偏离** | `clamp((vol[i]/SMA(vol,20) − 1) × 2, −1, 1)` × K 线方向（`close ≥ open ? +1 : −1`） | 不足 20 根或 SMA ≤ 0 → 0 |
| **vote 社区投票净方向** | `vote = clamp((bull − bear)/total, −1, 1)`，取该 bar 所属周期桶的聚合 | `total < 3`（最小投票样本）→ 0，且 0.20 权重按比例分给其余四项（÷0.80 归一化 → m0 .40 / basis .275 / trend .225 / volume .10） |

**权重（vote 可用）**：m0 `0.32` / basis `0.22` / trend `0.18` / vote `0.20` / volume `0.08`；vote 不可用（`use_vote=false` 或样本不足）时按上行归一化（m0 .40 / basis .275 / trend .225 / volume .10）。

`use_vote`：`true`（默认）= full 五因子；`false` = **native**（不含社区投票因子，`VOTE_DISABLED` 理由码）。

**confidence** = `clamp(0.5 + 0.5×|score|, 0.5, 0.99)`。

**信号阈值**：`score ≥ +0.55 → buy`；`≤ −0.55 → sell`；否则 `hold`。

### 风控 / 出场 / 统计

- **只做多**：`buy` 入场，`sell` 不再作为出场（`exit_on_flip=false`）；持仓中同向 `buy` 去重（计入 `stats.blocked`）。
- **入场过滤**（`v2` 新增，全部在 `score ≥ 0.55` 的 buy 候选上再判）：
  - **趋势过滤** `regime_filter`：`close > EMA200` 且 `EMA50 > EMA200`（EMA 用 SMA 播种、α=2/(n+1)）；EMA 未播种 → 拦下（`REGIME_FILTER`）。
  - **突破过滤** `breakout_lookback=30`：`close ≥ max(high[i−30 .. i−1])`（不含当前 bar）；0=关闭（`NO_BREAKOUT`）。
- **出场优先级**（每根按序判定，命中即平）：
  1. `tp`：`≥ entry + 5×ATR14`；
  2. `sl`：`≤ stopPrice`；`stopPrice` 初始 `entry − 3×ATR14`，**锁盈**：持仓期最高收盘 `≥ entry + 1×ATR14` 后抬到 `entry + 0.5×ATR14`（`lock_trigger_atr=1 / lock_atr=0.5`，只升不降，出场仍记 `sl`）；
  3. `trail`：持仓期最高收盘 − 当前收盘 `≥ trail_atr_mult×ATR_entry`（默认 `trail_atr_mult=0` 关闭）；
  4. `profit_time`：持有 `≥ 36` 根且 `close > entry` → 收盘平仓（`time_profit_bars=36`，理由码 `PROFIT_TIME_EXIT`）；
  5. `flip`：仅 `exit_on_flip=true` 时（sell 信号）；
  6. `timeout`：持有满 240 根。
- **冷却**：每次平仓后 3 根 K 线不出新 `buy`；**连亏**：连亏 3 笔 → 暂停 10 根不出新 `buy`（暂停即为惩罚，计数清零；连亏只被「赢」打断）。
- **被拦候选**（同向去重 / 连亏暂停 / 冷却 / 趋势过滤 / 突破过滤 / ATR 预热）计入 `stats.blocked`（shadowCount）。
- **R 单位口径**：所有 R 类统计统一为 **R 单位** —— `1R = 入场时 1×ATR14 的价格风险`（与止损距离一致），`return_r = (exit − entry)/ATR_entry`，不用百分比收益，避免不同品种/周期不可比。
- **统计**：`win_rate = wins/total_trades`；`profit_factor = Σwin_R / Σ|loss_R|`（无亏损封顶 `999.9999`，避免 `Infinity` 不可序列化）；`avg_win_unit = Σwin_R/wins`、`avg_loss_unit = Σloss_R/losses`（负数）；`net_return_unit = Σreturn_r`；`max_drawdown_unit` = 累计 R 曲线的峰谷差；`max_loss_streak` 为最大连亏笔数。

### reason 码

`M0_DIRECTION` / `BASIS_Z` / `TREND` / `VOLUME` / `VOTE_DISABLED` / `VOTE_INSUFFICIENT` / `VOTE_AGREE` / `VOTE_CONFLICT` / `SCORE_BELOW_THRESHOLD`；出场 marker 前缀 `TAKE_PROFIT` / `STOP_LOSS` / `TRAIL_STOP` / `PROFIT_TIME_EXIT` / `REVERSAL_SIGNAL` / `TIMEOUT_EXIT`；无已收盘数据 → `NO_DATA`。

## 版本与变更规则

- 包版本 = 策略口径版本。
- **改策略口径（权重、阈值、风控、出场、统计口径）必须升 version 并在 `CHANGELOG.md` 记录并打 tag**；仅文档/类型/构建脚手架变更可升 patch。
- 下游按 tag 锁版本：`github:0xfits/sign#v0.4.0`（v0.3.0 保留为盈亏比型封存版）。

## 离线回测

`scripts/backtest.mjs`（Node，直接跑 `dist/`）：

```bash
node scripts/backtest.mjs --spot btc_spot.json --futures btc_futures.json --mode both
# --mode native（use_vote=false，去掉社区投票）| full（五因子）| both；--params '<json>'；--json；--from/--to YYYY-MM
```

- 数据源：Binance `data.binance.vision` 月度 1h klines zip（spot + USDⓈ-M futures），解压合并为 `[[t,o,h,l,c,v],...]` 的 JSON（spot 秒/微秒时间戳需统一到 ms）。
- 门槛输出：trades ≥ 100 / expectancy > 0.1R / win_rate ≥ 盈亏平衡线 + 5pp / PF > 1.5 / net÷maxDD > 2（脚本内自动 ✓✗）。
- **full 版的历史投票不存在**（生产 `v2_sign_vote_agg` 仅个位数行）→ 脚本内 `synthesizeVotes` 用确定性伪投票流（追涨杀跌 + 噪声），仅验证 vote 权重机制，**不代表真实社区效果**。
- 手续费/滑点/资金费率 = 0（未建模）。

## 公网元数据 `strategy.json`（jinli 前端直接读，后端不参与）

仓库根目录的 `strategy.json` 是给下游展示用的**机器可读策略元数据**（入库、随包发布）：

- 内容：`version`（= package.json 版本）、`strategy`（胜率型 / 目标胜率 0.618 / **`brief` 一段话策略思路 ≤280 字符·≤140 汉字，给其它 AI 学习** / 测试适用范围 / 注意事项）、`variants`（native / full 两套口径的名称、use_vote、权重、说明）、`default_variant`、`params`（当前 `DEFAULT_PARAMS`）、`factors`（五因子 + full 权重与 native 权重）、`rules`（入场/出场顺序/锁盈/时间获利/冷却…）、`exit_reasons`、`dataset`、`gates`、`metric_defs`（风险指标口径说明）、`backtest_runs`（BTC+ETH × native/full × 全区间·IS·OOS 共 12 组：收益五门槛 + 风险/效率指标 `sharpe`/`sortino`/`calmar`/`trade_sharpe`/`trade_return_sd`/`exposure_pct`/`trades_per_year`/`avg|median|max_hold_bars`/`payoff_ratio`/`kelly_pct`/`best_trade_r`/`worst_trade_r`/`max_dd_duration_days`）、`links`。
- 公网地址（jsDelivr，CORS `*`，免鉴权，**读最新 = @main**）：

  ```
  https://cdn.jsdelivr.net/gh/0xfits/sign@main/strategy.json
  ```

  锁定版本用 `@v0.4.0`（不可变缓存）；`raw.githubusercontent.com` 在国内常不可达，不作主通道。

- 生成：`npm run build && npm run strategy:meta`（需要 `data/`，用 `node scripts/fetch-data.mjs` 下载；`data/` 不进 git）。**改默认参数 / 换策略后必须重跑并提交 `strategy.json`** —— `test/strategy-meta.test.mjs` 断言 `strategy.json.version === package.json.version`、`params === DEFAULT_PARAMS`、12 组回测自洽。
- 发布后刷新 CDN：`npm run strategy:purge`（调 `purge.jsdelivr.net`；分支缓存最长 12h）。
- 也可按包读：`require('@0xfits/sign/strategy.json')`（`exports` 已暴露 `./strategy.json`）。
- 与 jinli 的同步方式：jinli 前端运行时 `fetch` 上述 URL → 渲染版本徽章 / 口径说明 / 因子权重 / 官方回测；**后端零改动**。版本滞后窗口（sign 已发新版而 jinli 依赖 pin 未换）由页面小字注明「线上信号引擎以依赖版本为准」。

## 与 jinli 的分工

| 归属 | 职责 |
| --- | --- |
| **jinli（锦鲤站）** | 投票表 / 投票 agg 写入与查询、投票冷却（**1h→1h、D→1h、W→1D、M→1W**，桶内改向 429 `E_SIGN_VOTE_COOLDOWN`）、Binance 代理、`/sign` 前端渲染、投票数据提供 |
| **本库（@0xfits/sign）** | 只管策略：K 线/期货/投票 → 信号、marker、成交、统计 |

jinli 通过 `npm i github:0xfits/sign#<tag>` 引入本库（`import { computeJinliSignal } from '@0xfits/sign'`）。
策略迭代只在本仓进行：**只改 `src/` 与 `test/`，升版本、记 CHANGELOG、打 tag**。

## 下游数据源：社区投票聚合 JSON（jinli 提供）

jinli 已把社区投票聚合暴露为**公开只读 JSON**，本库下游可直接拉取、不经 jinli 后端鉴权：

```
GET https://jinlibenli.com/api/v2/sign/votes/agg?symbol=BTCUSDT[&horizon=1h|D|W|M][&limit=5000]
```

- **访问特性**：公开只读、`Access-Control-Allow-Origin: *`（CORS）、**无需鉴权**、`Cache-Control: max-age=15`（15s 缓存）。
- **`horizon`** 缺省返回全部四种；**`limit`** 缺省 = 单 horizon 全历史（上限 5000 行）。

**响应结构**（`schema: 1`）：

```jsonc
{
  "schema": 1,
  "symbol": "BTCUSDT",
  "generated_at": "…",              // 生成时刻（ISO 8601）
  "vote_min_total": 3,              // 最小投票样本阈值
  "periods": [                      // 逐周期全历史
    {
      "horizon": "1h",              // '1h' | 'D' | 'W' | 'M'
      "period_key": "2026-12-01T00", // UTC 对齐周期键（见下）
      "bull": 12, "bear": 4, "total": 16,
      "net": 8,                     // bull − bear（本库不使用）
      "net_rate": 0.5,              // net / total（本库不使用）
      "updated_at": "…"             // 该行最后更新时刻（本库不使用）
    }
  ]
}
```

- **排序**：`periods` 按 **horizon 固定顺序（`1h` → `D` → `W` → `M`）+ `period_key` 升序**；该 symbol 无数据时空表返回 `periods: []`。
- **字段兼容**：每行**直接兼容本库 `VoteAgg`**（`{ horizon, period_key, bull, bear, total }`），多出的 `net` / `net_rate` / `updated_at` 可忽略（多余字段不影响 `computeJinliSignal` 的 `voteAggs` 输入）。
- **采样阈值**：响应里的 `vote_min_total`（=3）与本库一致 —— `total < 3` → vote 权重为 0 并把 0.20 权重按比例重分配给其余四项。
- **`period_key` 为 UTC 对齐**：`1h = 'YYYY-MM-DDTHH'`、`D = 'YYYY-MM-DD'`、`W = ISO 周 'YYYY-Www'`（周一为周首）、`M = 'YYYY-MM'` —— 与本库 `periodKey(horizon, timeMs)` 输出完全一致，可直接对齐 K 线周期桶。
- **用途边界**：**仅供 `full` 模式（`use_vote=true`）回测 / 真实社区因子评估**；`native` 模式（四因子）不需要。
- **数据积累**：投票历史**从 2026-12 起开始积累**，故**未来可做真实投票回测**（替代下文「离线回测」里的 `synthesizeVotes` 伪投票流）；早期区间仍会因样本不足触发 `VOTE_INSUFFICIENT`。

## 开发

```bash
npm install
npm run build   # tsc -p tsconfig.json → dist/（index.js + index.d.ts）
npm test        # node --test test/*.test.mjs（strategy + smoke + strategy-meta，36 用例）
npm run strategy:meta    # 重生成 strategy.json（需 data/）
npm run strategy:purge   # push 后刷新 jsDelivr @main 缓存
```

当前状态：v0.4.3 —— 策略 v3 口径（胜率型：锁盈止损 + 时间获利出场）不变；输出带 `variant`（native/full）+ `actions` + `computeJinliVariants`；`strategy.json` 增风险指标（BTC native 夏普 1.43 / 索提诺 2.77 / Calmar 9.10）；47 个单测全绿。

**v3 回测（BTCUSDT 1h 2022-01..2026-11，native 无投票）**：259 笔，胜率 **61.78%**（BE 48.14%，+13.64pp），期望 0.7355R，PF 1.74，net/maxDD 9.10 → 五门槛全过；full（伪投票）263 笔，胜率 61.98%，PF 1.67，recov 8.44 → 全过。ETHUSDT：native 255 笔，胜率 62.35%，PF 1.66，recov 7.16 → 全过。
（胜率来自锁盈止损把一部分原本的亏损单变成 +0.5R 小赢 + 36 根时间获利出场；分段表现见 CHANGELOG 0.4.0 的 IS/OOS 表）
