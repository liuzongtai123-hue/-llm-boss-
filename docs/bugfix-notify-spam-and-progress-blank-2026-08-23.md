# Bugfix: 报告区「LLM 连接不稳定」堆积 + 任务完成后进度条空白

**日期：** 2026-08-23
**反馈人：** 老板
**问题截图：** BOSS 投递插件运行一次任务，右上角报告区堆 30+ 条同模板警告
**影响版本：** dist v2026-08-23-r2 之前的版本

---

## 现场

截图里观测到：

1. **报告区堆 30+ 条** 黄色卡片，每条都是「⚠️ LLM 连接不稳定，请稍作等待或更换更通畅的模型
   （如豆包 doubao-seed-2-1-turbo / 通义 qwen-vl-plus）已启用 [刷新次数]：错误：[错误细节]」。
   30 个岗位的每一次 D1/D2 失败都会 push 一条 REPORT，侧边栏和 BOSS 页面同时还会 push NOTIFY toast。
   用户直观感受："消息刷屏，看不到有用信息"。
2. **任务结束后进度条（页面顶部 7 步 chip）一片空白**
   `emitTaskEnd` 推了 TASK_STATE / TASK_END，但没有同步推 STEP_PROGRESS。
   如果用户在任务过程中切过窗口 / CS 重载，CS 漏接最后几条 STEP_PROGRESS，
   再加上终态没有兜底推送 → 进度条永远停在初始"等待任务开始"。
3. **D1 整批失败被静默跳岗**
   qwen-vl-plus 在「多图 + 长 JD」复合任务中常返回 `{}` → LLMParseError/ContractError。
   之前实现的「跳过本批 + 友好提示」逻辑的确跳了，但**没让用户感知**这是连续失败。
   如果一连 5 批（共 100+ 岗）都因 LLM 失败被跳过，用户什么都不知道，
   任务结束发现只发了 0 岗。

---

## 根因

`src/background/workflow.ts` 的 `emitLlmUnstable(detail)`：

```typescript
private emitLlmUnstable(detail?: string): void {
  this.deps.emit({ type: 'NOTIFY', level: 'warn', message: LLM_UNSTABLE_MESSAGE, at: Date.now() });
  if (detail) {
    this.emitReport(`⚠️ ${LLM_UNSTABLE_MESSAGE}（细节：${detail}）`);
  }
}
```

每次调用都无条件推一条 NOTIFY + 一条 REPORT，**没有任何节流/去重**。

D1 catch 块同样直接 `emitLlmUnstable(...)`，没有累计连续失败计数。

`emitTaskEnd` 也只推 TASK_END，没有 STEP_PROGRESS 的终态兜底。

---

## 修复

### 修复 A：emitLlmUnstable 节流去重

**位置：** `src/background/workflow.ts`

新增任务级节流状态 `llmUnstableThrottle`：

```typescript
private llmUnstableThrottle = {
  count: 0,
  lastNotifyAt: 0,
  lastReportDetail: '',
  lastReportAt: 0,
};
```

`emitLlmUnstable(detail)` 改为：

1. **NOTIFY 节流**：8 秒内只首推；其余累计，文案带「（已 N 次）」
2. **REPORT 节流**：同 detail 30 秒内只首推；
   累计命中 5 / 10 / 20 / 50 / 100 这几个里程碑上各推一条"已 N 次"汇总
3. **任务级 reset**：`resetLlmUnstableThrottle()` 在 run() 开始和 emitTaskEnd 终态时清零

### 修复 B：任务终态后进度条 7 步全 task_done

**位置：**
- `src/shared/messaging.ts`：`StepProgressStatus` 枚举加 `'task_done'`
- `src/background/workflow.ts`：`emitTaskEnd` 终态推 7 个 STEP_PROGRESS(status='task_done')
- `src/content/live-overlay.ts`：
  - `chipCss('task_done')` —— 深绿色（`rgba(46,160,87,0.28)`）+ 加粗
  - `updateStepProgress` 识别 `task_done` → 全 7 chip 一次性置完成 + ✓
  - 上下文行切换为「任务已结束 ✓」
- 关键：**暂停终态（user_paused / anomaly_paused）不刷 task_done**，
  否则用户点继续后会看到进度条是绿的反而困惑。

### 修复 C：D1 整批连续失败升级 NOTIFY error 级

**位置：** `src/background/workflow.ts`

新增字段 `private d1BatchFailureStreak = 0;`

D1 catch 块改为：

```typescript
this.emitLlmUnstable(`D1 批量筛选失败：${...}`);   // 原有的 warn 节流
this.d1BatchFailureStreak += 1;
if (this.d1BatchFailureStreak >= 3) {
  this.deps.emit({
    type: 'NOTIFY',
    level: 'error',                              // 升级红色
    message: `⚠️ 已连续 ${this.d1BatchFailureStreak} 批筛选被 LLM 跳过（每批约 ${briefs.length} 岗），强烈建议立刻暂停任务、切换更稳的模型后再继续。`,
    at: Date.now(),
  });
  this.emitReport(`🛑 D1 连续失败 ${...} ...`);
}
```

D1 成功（`d1Matched > 0`）时清零 streak。

跨任务在 `resetLlmUnstableThrottle()` 里清零。

---

## 测试

新增 4 个测试覆盖：

| 测试 | 覆盖 |
| --- | --- |
| **20 节流去重** | 5 个 D2 失败 → NOTIFY ≤ 1 条 + REPORT ≤ 2 条 |
| **21 task_done 7 步** | 任务结束后 7 个 STEP_PROGRESS.status === 'task_done' |
| **22 D1 升级 error** | D1 连续 ≥3 失败 → 出现 error 级 NOTIFY + 「D1 连续失败」REPORT |
| **23 跨任务重置** | run1 累计到升级，run2 切回正常后无 error 级 NOTIFY |

合计 546 个测试通过（原 542 + 新 4），tsc 通过，dist 已重新打包。

---

## 验证清单（用户上手后）

1. `chrome://extensions` 重新加载插件（dist 已更新到 v2026-08-23-r3）
2. 跑一轮任务，发现报告区最多 5~7 条 LLM 提示，不是 30+
3. 任务完成后页面顶部 7 步进度条全亮深绿色 ✓
4. 切窗口 / 刷新 BOSS 页面后再次进入：进度条仍然是全亮终态（task_done 视觉）

---

## 顺带提示（不动代码的修复）

若用户**依旧看到报告区不收敛**：说明模型本身就极不稳定（如免费档智谱 glm-4.6v-flash / 通义 qwen-vl-plus 高并发）。
建议切到 **`doubao-seed-2-1-turbo`**（已验证真机跑通，需在火山方舟控制台充值）。
详见 `~/.workbuddy/MEMORY.md` 的"Boss 直聘自动投递插件 · LLM 模型铁律"。
