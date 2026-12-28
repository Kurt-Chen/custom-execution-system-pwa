# PWA 性能体检（轻量回归 · 每周 · 每月）

每周 / 每月体检跑在 **GitHub Actions**，不依赖本机开机。改代码后的轻量回归在本机或 PR 工作流执行。

对照文档：

- 体验黄金基准（只读）：[`docs/PERFORMANCE_GOLDEN_BASELINE.md`](../../docs/PERFORMANCE_GOLDEN_BASELINE.md)
- 风险管理：[`docs/RISK_PREVENTION.md`](../../docs/RISK_PREVENTION.md)
- CI 同环境基线：[`ci-baseline.json`](./ci-baseline.json)
- 历史归档入口：[`docs/performance-history/`](../../docs/performance-history/)

## 何时跑

| 触发 | 说明 |
|------|------|
| 改启动相关文件后 | push / PR 触发 **PWA performance light regression** |
| 每周 | 每周一 **北京时间 08:17**（UTC `17 0 * * 1`），同日 **20:17** 补跑 `weekly` |
| 每月 | 每月 **1 日** 北京时间 08:17 / 20:17 跑 `monthly` |
| 补跑 | 只有同一北京日、同一模式、且结论为 PASS 才跳过。失败、退化和基础设施错误都会补跑。手动触发不跳过 |
| 手动 | Actions → **PWA performance check** → **Run workflow** |
| 本机改代码后 | `node perf/ci/light-regression.mjs` |

工作流：`.github/workflows/pwa-performance-check.yml`、`.github/workflows/pwa-performance-light.yml`

## 通知

| Verdict | 通知 |
|---------|------|
| `PASS` / `PASS_WITH_WARNINGS` | **不打扰**（仅 Artifact + Summary） |
| `REGRESSION` / `INFRA_OR_SCRIPT_FAILURE` / 归档失败 / 连续失败 | 失败 + 自动开 Issue |
| 轻量回归失败 | 失败 + 自动开 Issue |

## 查看结果

1. 仓库 **Actions** → 对应 run  
2. Job Summary  
3. Artifact `perf-healthcheck-<run_id>`（保留 **90 天**）  
4. 异常时看带 `perf-ci` 标签的 Issue  

## 数据安全

定时体检设置 `PERF_CI_ISOLATED=1`。另外还有一道不看这个标记的网络墙：非回环请求一律中止。默认 URL 是 `http://127.0.0.1:8765/`，指向正式站会直接拒绝。`saveState` 突发只在隔离标记为真时执行。

`ci-baseline.json` 的 `metrics` 仍是 null，直到同一 GitHub 提交上有五次 runner 测量并经审阅写入。报告会写「仅通过绝对上限检查，不能证明性能没有退化」。本机测量不能抄进 `metrics`。历史若无法推回 `main`，会追加到 `perf-ci-history`，不删除已有条目。归档失败会记录 `last-archive-error.json` / `last-archive-push.json` 并开 Issue。基础设施失败最多重试 2 次。

视口结果是 Playwright 模拟（`viewport-simulation`），不是真机。跨设备同步准确性标为未验证。

## 历史

通过的指标摘要写入 `docs/performance-history/`，只提交这一目录。连续计数存在同目录的 `streak-state.json`，不依赖 Actions cache。缓存名相对 golden-v1 前进记为 info，不升级为警告。

## 可选 Secret

- `PERF_UNLOCK_PASSWORD`：仅当手动设置 `PERF_CI_ALLOW_PRODUCTION_UNLOCK=1` 时才会使用。定时任务不使用它。

## 长期禁用风险（GitHub）

若仓库 **超过约 60 天无推送/活动**，GitHub 可能暂停 schedule。有推送或手动跑一次可恢复。体检报告中的 `github_actions_schedule_disabled_status` 标为 **不可在 runner 内验证**，需在 Actions 页人工确认。

## 成本

每月约 2 次短跑；不对生产阿里云做破坏性或打满式请求；月费硬上限仍 **≤30 元**。
