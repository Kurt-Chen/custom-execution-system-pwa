# 性能回归门禁（永久）

> **Cursor 硬性规则**：[`.cursor/rules/performance-regression-gate.mdc`](../.cursor/rules/performance-regression-gate.mdc)  
> **流畅度原则**：[`PERFORMANCE_FIRST.md`](./PERFORMANCE_FIRST.md)  
> **黄金基准（只读）**：[`PERFORMANCE_GOLDEN_BASELINE.md`](./PERFORMANCE_GOLDEN_BASELINE.md) · `golden-v1`  
> **历史**：[`performance-history/`](./performance-history/)

本文件把「何时测、测什么、退化怎么办、结果记在哪」写成长期规范。不追求每次全面优化，也不追求极致跑分。

## 1. 建立前的现状（2026-12-28 核对）

仓库里**已经有**这些机制，但覆盖不完整：

| 机制 | 现状 |
|------|------|
| 定期体检 | 有。GitHub Actions 每月 1 日、16 日，模式为 monthly / biweekly。**不是每周。** |
| 历史记录 | 有。`docs/performance-history/`，最近写入 main 的条目停在 2026-12-12。 |
| 退化预警 | 有。`REGRESSION` / `INFRA_OR_SCRIPT_FAILURE` 会开 Issue。 |
| 每次改代码后的轻量回归 | **没有**自动化脚本，也没有写入 Agent 必跑清单。 |
| 重大更新后的完整基准 | 规则只要求“有风险再验证”，没有固定命令。 |
| 优化前后对照档案 | 会话里测过 V1，但没有固定归档目录。 |

另外核对到：

- 2026-11-16、12-01、12-16 的定时 Actions **全部显示 Failure**。12-16 那次体检步骤本身成功，失败点在历史归档步骤，页面仍把整次任务标红。
- 12-16 归档失败的直接证据：Commit / Push / Report archive 三步退出码 1；体检成功所以没有开 Issue。公开日志需登录才能下载。
- 根因已在本机用 HEAD 上的旧 `publish-history.mjs` 复现：脚本对 `git status --porcelain` 整段 `.trim()`，未暂存修改的首列空格被吃掉，再 `slice(3)` 后 `docs/performance-history/INDEX.md` 变成 `ocs/performance-history/INDEX.md`，脚本误判为历史目录以外的脏文件并拒绝提交。随后 Push 因历史文件仍未提交再次失败。仓外残留文件会加重失败，但不是 12-16 这类“体检成功、归档失败”的必要条件。
- `perf/ci/ci-baseline.json` 的 `metrics` 仍是 `null`。当前 CI 只能做绝对上限检查，**不能证明相对没有退化**。
- 本文件建立时，Cursor 关闭后不会在用户电脑上自动跑测试。无人值守依赖 GitHub Actions；Actions 要等规则与工作流被 push 后才按新日程运行。

## 2. 分层测试

### 每次代码修改后：轻量回归

适用：改了 `index.html`、`sw.js`、启动图片/字体、保存/同步/渲染热路径。

```bash
node perf/ci/light-regression.mjs
```

测量：`index.html` 体积、冷启动到可交互、热启动、一次 `render()`。隔离回环，合成/空数据，不碰正式房间。

第一次没有轻量基线时，结果只能记为 `BASELINE_MISSING` 或 `BASELINE_RECORDED`，不得写成“没有退化”。

### 每次重大功能更新后：完整基准

重大更新包括：新模块、同步/落盘路径、启动流程、大体积资源、列表渲染策略。

```bash
# 先在本机回环提供静态服务，例如 python -m http.server 8765 --bind 127.0.0.1
set PERF_CI_ISOLATED=1
set PERF_CI_MODE=full
set PERF_CI_URL=http://127.0.0.1:8765/
node perf/ci/biweekly-healthcheck.mjs
```

完整基准对照 `golden-v1` 与历史记录。Lighthouse 实验室分数可作为补充，必须标明模拟条件。

### 每周一次：系统性体检

- 主触发：GitHub Actions 每周一北京时间 08:17，同日 20:17 补跑。
- 每月 1 日仍跑 monthly（含规模探针）。
- 检查启动、交互长任务、文件体积、资源请求、合成历史数据规模。
- 本机补跑：`PERF_CI_MODE=weekly`。

## 3. 退化处理

明显退化指轻量回归或周体检给出 `REGRESSION`，或同一指标连续预警升级。

处理顺序：

1. 确认是代码退化，还是 runner / 浏览器 / 本机负载漂移。
2. 定位到启动资源、单文件体积、渲染、落盘或同步中的具体一项。
3. 只做低风险、可回滚的针对性修复。
4. 修完再跑同一层测试，把前后数字写入 `docs/performance-history/optimizations/`。

CI 机器只报告，不改业务代码。本机开发会话应主动做第 2–4 步，不必等使用中出现卡顿。

高风险项（同步架构、数据合并、大拆分）仍先报告，等确认。

## 4. 记录与对照

| 目录 | 内容 |
|------|------|
| `docs/performance-history/light/` | 每次轻量回归 |
| `docs/performance-history/entries/` | 周/月/完整基准 |
| `docs/performance-history/optimizations/` | 优化前后实测对照 |
| `docs/PERFORMANCE_GOLDEN_BASELINE.md` | `golden-v1`，只读，不覆盖 |

`golden-v1` 是体验参照。轻量基线只用于同一台机器的前后对比。GitHub runner 的 `ci-baseline.json` 在五次同环境测量并经审阅前保持 `metrics: null`。本机数字不得抄进该文件。

## 5. 触发与限制

| 环境 | 能否无人值守 | 说明 |
|------|----------------|------|
| GitHub Actions | 能 | 每周体检 + 改 `index.html`/`sw.js` 后的轻量回归。需工作流已 push，且仓库未因长期无活动暂停 schedule。 |
| 本机 Cursor 会话 | 不能在关闭后继续 | Agent 改完相关文件后必须立刻跑轻量回归。 |
| 本机定时任务 | 当前未安装 | 不依赖用户电脑开机。若 Actions 不可用，用手动 `workflow_dispatch` 或本机命令补跑。 |

替代触发：

```bash
node perf/ci/light-regression.mjs
# 完整 / 每周
# GitHub → Actions → PWA performance check → Run workflow
```

若 Actions 连续失败，不得把基础设施失败写成性能通过。

## 6. 监控闭环

一轮 GitHub 体检只有同时完成下面四步，才算成功：

1. 隔离性能测试得出判定
2. 结果写入 Artifact，并追加历史，不覆盖旧条目
3. 与绝对上限、已有历史对照；`ci-baseline.json` 的 metrics 未采纳前，不得写成“相对没有退化”
4. 退化、脚本失败、归档失败或连续失败时开 Issue 或在已有连续失败 Issue 下追加评论

基础设施失败由 `run-healthcheck-with-retry.mjs` 最多再试 2 次。性能退化不重试。`golden-v1` 只读。

归档脚本必须按 porcelain 原样解析路径，禁止对 `git status --porcelain` 整段 `trim()`。监控状态 `monitor-state.json` 要在本轮结束前再次归档，连续失败次数才能跨 run 保留。Artifact 必须在归档和监控记录之后上传，才能带上失败原因。

轻量回归的冷启动目前仍是单次采样。2026-12-28 本机出现过一次 4632 ms 的假 `REGRESSION`，复测为 2445 ms 并通过；该失败记录保留在 `docs/performance-history/light/INDEX.md`，没有覆盖轻量基线。下一轮可把冷启动改成中位数，但不得靠改基线抹掉失败记录。