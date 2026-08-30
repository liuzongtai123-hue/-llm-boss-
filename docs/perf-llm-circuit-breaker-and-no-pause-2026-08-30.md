# 性能优化 + LLM 不稳不再暂停（2026-08-30）

## 一、要解决的问题

**问题 1（性能）**：模型一不稳，`callWithRetry` 的指数退避（2s→5s→10s；429 时 5s/10s/20s）
会在**每一个**岗位上重跑一整套重试。30 个岗位 ≈ 30 × 17s ≈ 8.5 分钟纯等待，
429 场景 ≈ 17 分钟。任务看起来"在跑"，实际全卡在退避 sleep 上。

**问题 2（打断）**：D5 / D7 分区切换一旦 LLM 失败就抛错冒泡 → `handleRunFailure`
→ 任务进入 `paused` 状态，必须用户手动点「继续」。用户明确要求：
**LLM 不稳只给提示，不要暂停任务。**

## 二、改动

### 新增 `src/llm/circuit-breaker.ts`（性能核心）

LLM 熔断器，三态：

| 状态 | 行为 |
|---|---|
| closed | 正常，照常重试 |
| open | 跳闸：调用直接快速失败，**不打网络、不退避 sleep**（单岗 17s → 0ms） |
| half-open | 冷却结束，放行**一次**探测；成功→合闸，失败→重新跳闸且冷却翻倍 |

默认参数：连续失败 3 次跳闸、冷却 60s、冷却上限 5 分钟（失败翻倍但不超上限）。
单测 `src/llm/circuit-breaker.test.ts` 10 个用例全绿。

两个细节：
- **跳闸期间不空转**：`backoffForLlmCircuit()` 会等到可以探测为止（单次最多 30s），
  期间页面进度条第 6 步显示琥珀色「等待模型恢复」，避免整批岗位被瞬间刷完。
- **ping 绕过熔断**（`skipBreaker`）：ping 是"模型恢复了没"的探测器，
  被拦掉就永远探测不到恢复；成功即自动合闸，任务无需人工干预。

### `src/llm/adapter.ts`
- `callWithRetry` 接入熔断：跳闸 → 立即抛 `LLMUnavailableError`；
  成功 `recordSuccess`、可恢复失败 `recordFailure`。
- **401/403/400/404 等不可恢复错误不计入熔断**：那是配置问题不是抖动，
  用户改完 Key 应立即生效。
- 新增 `RetryOptions.skipBreaker` / `GenerateOpts.skipBreaker`（仅 ping 与配置页「测试连接」用）。

### `src/background/workflow.ts`
| 节点 | 之前 | 现在 |
|---|---|---|
| D1 批量筛选 | 已不暂停 | 不变（+熔断退避） |
| D2 生成开场白 | 已不暂停 | 不变（+熔断退避、**不写 failedKeys**） |
| D5 分区切换 | 抛错 → 暂停 | 提示 + 置 `llmBlockedSwitch` + 返回 false |
| D7 分区视觉 | 抛错 → 暂停 | 提示 + 转 DOM+D5 兜底（决策仍由 LLM 做） |
| **D4 风控** | 抛错 → 暂停 | **保持暂停**（用户要求安全优先），改为编排器内就地 pause |

三个配套修正：
1. **LLM 类失败不写持久化 `failedKeys`**。`markFailed` 是"今日内不再碰"的强去重，
   原本治"同一岗位 D2 触发 11 次"。但模型抖动时岗位本身没问题——一旦落盘，
   用户换好模型续跑时这批岗位今天内再也投不出去，等于把"模型抽风"变成"永久漏投"。
   现在 LLM 类失败只加会话级去重，换模型续跑还能捞回来。
2. **结束原因不再误报**：`llmBlockedSwitch` 为真时报 `llm_blocked`
   （"模型持续不可用，不是投递完了，再点开始即可接着投"），不再报
   `all_exhausted`（"所有分区已投递完毕"，纯误导）。
3. `llm_error` 纳入 `isPauseEnd`，暂停态不生成最终报告。

### `src/background/index.ts`
`handleRunFailure` 的 LLM 分支：`pause('llm_error')` → `done()`，
通知降级为 `warn` 级，TASK_END reason 改 `llm_blocked`。
用户想继续直接再点「开始」（已投岗位靠 BOSS 端「继续沟通」检测兜底防重复）。

### 其它
- `StepProgressStatus` 新增 `'waiting'`（熔断等待态），`live-overlay.ts` 加了琥珀色样式。
- 最终报告「性能统计」新增熔断统计：跳闸次数 / 快速跳过次数 / 估算省下的等待秒数。
- 侧边栏与浮层补了 `llm_blocked` 的图标与中文标签。
- `vitest.config.ts` 加 `setupFiles: src/test/setup.ts`，每个测试文件前复位全局熔断器，
  避免"故意失败"的用例把单例打到跳闸态后污染后续文件。

## 三、验证
- 全量 `vitest` **579/579 通过**（新增 3 个用例：27 D2 不写 failedKeys 可续跑捞回、
  28 D7 失败转兜底不暂停、29 D4 失败仍暂停；改造用例 17 为新口径）。
- `tsc --noEmit` 无错误；`rm -rf dist && npm run build` 打包成功。

## 四、部署（必须做，否则不生效）
1. `chrome://extensions` → 找到「BOSS 直聘自动投递」→ 点**重新加载**。
2. 回 BOSS 页面整页刷新（Ctrl+F5）。

## 五、效果预期
- 模型短暂抽风：前 3 次失败后跳闸 → 期间岗位近乎 0 延迟跳过 → 60s 后自动探测，
  恢复即全速继续。不再出现"30 个岗位全是 17 秒空等"。
- 模型长时间挂掉：任务不会卡在某个岗位的退避上，也不会进暂停态；
  结束时明确告知"是模型问题、不是投完了"，换模型再点开始即可。
- 唯一还会暂停的场景：D4 风控判定失败（看不出账号是否被风控，盲投风险太高）。

## 六、遗留
`src/content/list-state.test.ts` 有 2 个用例（`reason=already` / `reason=ok`）在
**机器满载的并发跑批下偶发失败**（单独跑稳定通过），怀疑与 jsdom 的
`scrollHeight` 覆盖 + 默认 20s budget 在极端调度延迟下的交互有关。
本轮全量已通过，建议后续给这两个用例显式传 `budgetMs` 消除抖动。
