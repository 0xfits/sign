# NEXT —— 下一次在此仓工作的对话请先读这段

jinli 侧**已新增社区投票聚合 JSON 端点**（公开只读、CORS `*`、无需鉴权、`Cache-Control: 15s`）：
`GET https://jinlibenli.com/api/v2/sign/votes/agg?symbol=BTCUSDT[&horizon=1h|D|W|M][&limit=5000]`，
响应 `{schema:1, symbol, generated_at, vote_min_total:3, periods:[{horizon, period_key, bull, bear, total, net, net_rate, updated_at}]}`（逐周期全历史，按 horizon 固定顺序 + `period_key` 升序；空表 `periods:[]`），字段与本库 `VoteAgg` 直接兼容（多出的 `net`/`net_rate`/`updated_at` 可忽略），`period_key` 为 UTC 对齐（`1h 'YYYY-MM-DDTHH'`、`D 'YYYY-MM-DD'`、`W 'YYYY-Www'`、`M 'YYYY-MM'`）。
**下一步**：可在回测脚本（`scripts/backtest.mjs`）/ 策略评估中**可选择读它**，代替 `synthesizeVotes` 伪投票做**真实投票回测**（仅 `full` 模式需要；`native` 不需要）；投票数据从 **2026-12** 起积累，早期区间样本不足会触发 `total < 3` → vote 权重 0 并重分配。
若需要**更多字段**（如逐笔去重后的钱包数、分位数等），可直接向 jinli 侧提出。
