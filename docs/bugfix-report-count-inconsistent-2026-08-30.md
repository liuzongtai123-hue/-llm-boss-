# 修复：最终报告计数加不拢（2026-08-30）

## 一、问题

最终报告的「性能统计」与进度行展示四个数：

```
已处理 X | 发送 Y | 跳过 Z | 失败 W | 目标 N
```

用户默认这四个数能对上：**X === Y + Z + W**。实际跑完经常对不上，
历史上表现为「显示投了 31 个，实际只送到 9 个」——差额全部来自漏记的分支。

## 二、根因：两处漏记，方向还相反

`processed` 只在 `processMatchedJobs` 开头 `recordProcessed()` 一次（每个进 D1 的岗位）。
走查该函数所有退出路径后发现两个方向的漏洞：

### 漏洞 1：只记 processed，不记 skipped / failed（已处理虚高）

| 分支 | 位置 | 修复前 |
|---|---|---|
| D1 结果 `job_index` 越界或岗位缺失 | `processMatchedJobs` 的 `if (!job)` | `continue`，什么都不记 |
| 防重拦截（本会话已处理 / 已失败） | `sessionProcessedKeys.has(...)` 分支 | `continue`，什么都不记 |

### 漏洞 2：只记 skipped，不记 processed（跳过反过来超过已处理）

`preHardFilter`（D1 之前的前置硬校验）里：

```ts
await state.markCommunicated(job.job_key);
await state.recordSkipped();   // ← 记了跳过
                               // ← 但没有 recordProcessed()
```

实测：5 个岗位全被硬校验拦截时，`processed = 0` 而 `skipped = 5`，
报告出现「已处理 0 | 跳过 5」这种说不通的数字。

这是本轮修「漏洞 1」时顺带走查才发现的，不在最初的排查清单里。

## 三、改动

全部在 `src/background/workflow.ts`：

1. `processMatchedJobs` 的 `if (!job)` 分支 → 补 `recordSkipReason` + `recordSkipped` + `emitProgress`
2. 同函数的防重分支 → 同样补三件套。
   记 **skipped 而非 failed**：岗位本身没问题，只是本轮不该再碰；
   记 failed 会让用户误以为投递出错。
3. `preHardFilter` 的硬校验拦截分支 → 补 `recordProcessed()`。
   这些岗位已走完「发现 → 提取 JD → 截薪资图」，确实被处理过。

**不变量：`processed === sent + skipped + failed`**

## 四、回归测试

`src/background/workflow.test.ts` 新增 describe「30) 计数口径」：

- **30a** 正常投递（5 岗全发出）→ `processed === sent + skipped + failed`
- **30b** 前置硬校验全拦截 → `skipped === 5`、`processed === 5`、等式成立

**已做反向验证**：临时撤掉 `preHardFilter` 的 `recordProcessed()` 后，
30b 立即失败（`expected +0 to be 5`），确认测试真能抓到该 bug，不是摆设。

## 五、验证

- `tsc --noEmit`：0 错误
- 全量 `vitest`：**581/581 通过**（原 579 + 新增 2）
- `rm -rf dist && vite build` 成功（21.4s）
- grep dist 产物确认新文案已入包（`dist/assets/index.ts-BBIOR04q.js`）

## 六、部署（必须做，否则不生效）

1. `chrome://extensions` → 点**重新加载**
2. 回 BOSS 页面 **Ctrl+F5** 硬刷新

## 七、遗留

JD 提取失败（`extractJds` 的 catch 分支）的岗位只加 `sessionProcessedKeys`，
不计入任何计数。这类岗位没进 D1，不破坏上面的等式，但也不会出现在报告里；
发现数与已处理数的差额里包含它们。报告区已有「本轮发现：扫描 X 岗，候选 Y」
单独展示该阶段数据，暂不并入四个主计数，避免「投递失败」与「提取失败」语义混淆。
