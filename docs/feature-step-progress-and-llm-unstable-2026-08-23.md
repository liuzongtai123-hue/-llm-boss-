# 特性：7 步实时进度条 + 取消 LLM 不稳自动结束（2026-08-23）

## 一、需求
1. 在 BOSS 页面上用**可视化进度条**展示投递流水线的每一步：筛选岗位 / 滚动页面 / 浏览JD / 点击沟通 / 编辑开场白 / 发送开场白 / 回到原页，让用户知道任务卡在哪一步。
2. **取消「LLM 在 3 次重试后仍不可用就自动结束」**：改为多次请求失败后弹出友好提示「LLM 连接不稳定，请稍作等待或更换更通畅的模型后点『继续』续跑」，且**不再暂停/终止整个任务**。

## 二、改动文件

### 协议层 `src/shared/messaging.ts`
- 新增 `StepProgressStatus` / `StepProgressPayload` 类型。
- `CSCommand` 增加 `STEP_PROGRESS`、`NOTIFY`（后者供 SW 把通知转发到 BOSS 页）。
- `CSResult` 增加 `STEP_ACK`。
- `SWEvent` 增加 `STEP_PROGRESS`。
- 新增常量 `LLM_UNSTABLE_MESSAGE`（友好提示文案）。

### 事件转发 `src/background/keepalive.ts`
- `pushUiEvent` 在收到 `STEP_PROGRESS` 或 `NOTIFY` 事件时，fire-and-forget 经 `queryActiveBossTabId` 转发到 BOSS 标签页（走 `envelope('cs', …)`），页面浮层据此渲染，无需打开侧边栏。

### 编排器 `src/background/workflow.ts`
- 新增私有 `emitStep(index, status, opts?)` 与 `emitLlmUnstable(detail?)`。
- `STEP_LABELS = ['筛选岗位','滚动页面','浏览JD','点击沟通','编辑开场白','发送开场白','回到原页']`。
- 在主循环锚点埋点：N3（筛选+滚动）、N4（浏览JD）、N5/D1（筛选完成）、每岗 D2（编辑开场白）、N7 SEND（点击沟通+发送开场白）、发送后（回到原页）。
- **D1 批量筛选**：`screenJobs` 调用包裹 try/catch，LLM 不可用时弹友好提示并 `continue` 跳过重筛选的本批（回主循环等恢复），不再冒泡暂停。
- **D2 单岗**：LLM 类错误（含 `LLMUnavailableError`/`LLMError`/`LLMParseError`/`LLMContractError`）**不再 `throw` 暂停整体**，改为弹友好提示 + `recordFailed` + `markFailed` + 跳过本岗 + `safeReturnToList` 续跑下一岗。

### 内容脚本
- 新增 `src/content/live-overlay.ts`：`mountLiveOverlay()` / `updateStepProgress(payload)` / `showToast(level,msg)`，渲染页面顶部固定进度条（7 步 chip + 当前岗位上下文行）和居中 toast。**严格遵守铁律 B1**：用 `replaceChildren(document.createTextNode(...))` 而非 `.textContent =`。
- `src/content/index.ts`：安装浮层；`handleCommand` 新增 `STEP_PROGRESS` / `NOTIFY` 分支（返回 `STEP_ACK`）。

### 错误文案 `src/background/index.ts`
- `handleRunFailure` 的 LLM 错误分支文案改为友好提示（LLM 连接不稳定 + 引导换模型后点「继续」），替代「LLM 在 3 次重试后仍不可用」的硬结束措辞。

## 三、验证
- 新增 `workflow.test.ts` 用例 19：D2 持续抛 `LLMUnavailableError` 时，任务**不暂停**（status=done）、失败岗被记录、发出 `NOTIFY(warn)` 友好提示、且确有 `STEP_PROGRESS`（含「编辑开场白」）事件。
- 全量 `vitest` **542/542 通过**（含 iron-rules 铁律守卫）；`tsc --noEmit` 无错误。
- `rm -rf dist && npm run build` 重新打包成功，`dist/` 为最新产物。

## 四、部署说明（重要）
改的是 `src`，**必须重新打包并刷新扩展**：
1. `chrome://extensions` → 找到「BOSS 直聘自动投递」→ 点**重新加载**。
2. 回 BOSS 页面整页刷新（Ctrl+F5）。
3. 启动任务后，页面顶部会出现 7 步进度条；LLM 不稳定时页面中央弹出黄色提示 toast。

## 五、行为变化小结
- 之前：LLM 连发 3 次失败 → 任务暂停（`llm_error`），需手动续跑。
- 现在：LLM 不稳 → 页面弹「LLM 连接不稳定」提示，当前岗被跳过、任务**继续**跑后续岗位；D1 整批不稳 → 跳过重筛本批续跑。进度条实时显示卡在「编辑开场白 / 发送开场白」等哪一步。
