# PWA 每半月自动性能体检（GitHub Actions 云端）

**完全运行在 GitHub Actions**，不依赖本机开机、Cursor 或本地浏览器。

对照文档：

- 体验黄金基准（只读）：[`docs/PERFORMANCE_GOLDEN_BASELINE.md`](../../docs/PERFORMANCE_GOLDEN_BASELINE.md)
- 风险管理：[`docs/RISK_PREVENTION.md`](../../docs/RISK_PREVENTION.md)
- CI 同环境基线：[`ci-baseline.json`](./ci-baseline.json)
- 历史归档入口：[`docs/performance-history/`](../../docs/performance-history/)

## 何时跑

| 触发 | 说明 |
|------|------|
| 定时 | 每月 **1 日、16 日** **北京时间 08:17**（UTC `17 0 1,16 * *`），同日 **20:17** 补跑一次 |
| 补跑 | 只有同一北京日、同一模式、且结论为 PASS 才跳过。失败、退化和基础设施错误都会补跑。手动触发不跳过 |
| 自动模式 | 1 日 → `monthly`；16 日 → `biweekly` |
| 手动 | Actions → **PWA performance check** → **Run workflow** |

工作流：`.github/workflows/pwa-performance-check.yml`

## 通知

| Verdict | 通知 |
|---------|------|
| `PASS` / `PASS_WITH_WARNINGS` | **不打扰**（仅 Artifact + Summary） |
| `REGRESSION` / `INFRA_OR_SCRIPT_FAILURE` | 失败 + 自动开 Issue |

## 查看结果

1. 仓库 **Actions** → 对应 run  
2. Job Summary  
3. Artifact `perf-healthcheck-<run_id>`（保留 **90 天**）  
4. 异常时看带 `perf-ci` 标签的 Issue  

## 数据安全

定时体检设置 `PERF_CI_ISOLATED=1`。另外还有一道不看这个标记的网络墙：非回环请求一律中止。默认 URL 是 `http://127.0.0.1:8765/`，指向正式站会直接拒绝。`saveState` 突发只在隔离标记为真时执行。

`ci-baseline.json` 的 `metrics` 仍是 null，直到同一 GitHub 提交上有五次 runner 测量并经审阅写入。报告会写「仅通过绝对上限检查，不能证明性能没有退化」。本机测量不能抄进 `metrics`。历史若无法推回 `main`，会追加到 `perf-ci-history`，不删除已有条目。

视口结果是 Playwright 模拟（`viewport-simulation`），不是真机。跨设备同步准确性标为未验证。

## 历史

通过的指标摘要写入 `docs/performance-history/`，只提交这一目录。连续计数存在同目录的 `streak-state.json`，不依赖 Actions cache。缓存名相对 golden-v1 前进记为 info，不升级为警告。

## 可选 Secret

- `PERF_UNLOCK_PASSWORD`：仅当手动设置 `PERF_CI_ALLOW_PRODUCTION_UNLOCK=1` 时才会使用。定时任务不使用它。

## 长期禁用风险（GitHub）

若仓库 **超过约 60 天无推送/活动**，GitHub 可能暂停 schedule。有推送或手动跑一次可恢复。体检报告中的 `github_actions_schedule_disabled_status` 标为 **不可在 runner 内验证**，需在 Actions 页人工确认。

## 成本

每月约 2 次短跑；不对生产阿里云做破坏性或打满式请求；月费硬上限仍 **≤30 元**。
