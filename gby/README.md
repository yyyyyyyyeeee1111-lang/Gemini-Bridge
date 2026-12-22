# gby/ — GBY 个人多账号额度监控与托盘

GBY fork 的个人侧工具（不在上游范围），运行时放在 `D:\Projects\GBY\tools\`，`state\` 目录为 `D:\Projects\GBY\state\`。
本目录为仓库内归档副本；改动后请同步回 `D:\Projects\GBY\tools\`。

## 文件

| 文件 | 作用 |
|---|---|
| `gby-quota-monitor.mjs` | 额度监控（Node，单实例）：每 5 分钟经 CDP 开后台标签页读 `gemini.google.com/usage`（读完即关、不抢焦点），解析「已使用 N%」「重置时间：HH:MM（钟点）」「每周限额…重置」，写 `state\quota-monitor.json` / 追加 `state\quota-history.jsonl` / 写 `state\quota-monitor.log`；tiny 用完且不临近重置、tina 未启动时自动拉起 `launch-gby-tina.cmd`；每轮生成单文件状态看板 `state\gby-dashboard.html`（历史曲线、明细表、CSV/JSON 导出）。 |
| `gby-tray.py` | 托盘图标（venv `pythonw` + pystray + Pillow，单实例）：图标显示 tiny 当前 5h 用量百分比；悬停 tooltip 两档：L1 = 5h 额度 + 重置秒级倒计时，L2 = 周额度 + 今日增量/峰值；末行桥接/隧道 ✓✗；双击打开看板；菜单可立即检查/退出。 |
| `run-hidden.vbs` | 用 `wscript.exe //nologo run-hidden.vbs` 启动监控，node.exe 隐藏窗口后台跑、不出现在任务栏。 |

## 状态文件（`D:\Projects\GBY\state\`）

- `quota-monitor.json`：最近一次检查结果 `last`（tiny/tina 用量 + resetAt/weeklyResetAt）、`health`、近 24h `history`、上次切换时间 `switchedAt`。
- `quota-history.jsonl`：全量历史，每行 `{"t":毫秒,"tiny":[当前%,周%]|null,"tina":[...]|null}`。
- `quota-monitor.log`：文本日志；`quota-monitor.pid` / `gby-tray.pid`：单实例锁。
- `gby-dashboard.html`：单文件看板（30 秒自动刷新；导出按钮在前端用嵌入的 `histData` 生成 CSV/JSON）。

## 启动

`install\launch-gby-debug.cmd`（tiny，CDP 9222）与 `install\launch-gby-tina.cmd`（tina，CDP 9225）都会拉起：桥接服务/隧道（`gemini-bridge.exe app --mode tunnel`）、监控（via `run-hidden.vbs`）、托盘（`pythonw gby-tray.py`）。
