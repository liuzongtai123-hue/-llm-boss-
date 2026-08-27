# BOSS 直聘自动投递插件 · 代码审查与优化报告

- 日期：2026-08-17
- 范围：`src/llm`（LLM 适配层）、`src/agent`（决策层）、`src/background`（编排器）、`src/content`（内容脚本）
- 约束：**不影响任何功能** —— 全部改动后测试 384/384 通过、TypeScript 类型检查通过、vite build 通过
- 审查基准：PRD.md v2.0（重点：§4.3 LLM 失败处理策略、§5.9 发送执行器、§5.10-5.12 决策节点、§9 验收标准）

---

## 一、本次已修复的漏洞（代码层面，共 7 处）

### 1. 【高】HTTP 错误详情提取失效 —— `src/llm/adapter.ts`

**问题**：`httpPost` 非 2xx 分支先 `resp.json().catch(() => null)`，失败后 body 流已损坏，再 `resp.text()` 拿不到内容；外层 catch 永远不会执行（json 已被 catch 吞掉）。结果是所有 4xx/5xx 的**服务端错误详情（error.message）全部丢失**，用户只能看到"服务返回错误（HTTP 4xx）"，无法定位"模型名错误 / Key 无权限 / 接口路径不对"。

**修复**：先 `resp.text()` 读取原始 body，再尝试 `JSON.parse` 提取 `error.message`；非 JSON body 截断保留前 300 字。错误信息质量显著提升（对应 PRD 9.1#2「失败时给出可读错误」）。

### 2. 【高】Gemini API Key 泄露风险 —— `src/llm/adapter.ts`

**问题**：Gemini 协议把 API Key 拼在 URL query 里（`...:generateContent?key=xxx`），`httpPost` 上报的 `requestedUrl` 是**完整 URL 含 Key**。`testConnection` 的 catch 分支优先用 `err.requestedUrl` 展示（`ping.ts:68`），导致 **Key 会出现在错误提示、console 日志与 UI 展示中**。

**修复**：新增 `maskSensitiveUrl()`，对 `key / api_key / apikey / apiKey` 参数统一脱敏为 `***`，httpPost 所有错误路径（状态码 / 超时 / 网络）均上报脱敏后的 URL。

### 3. 【高】JD 提取失败污染"今日已沟通"去重 —— `src/background/workflow.ts`

**问题**：N4 中 JD 提取失败/超时/非预期响应时调用 `state.markCommunicated(c.job_key)`。`communicated` 集合的语义是"**今日已沟通**"（跨运行持久化去重），而提取失败是**暂时性失败**（网络抖动、面板未加载）。写入该集合后，这个岗位**今天内所有后续运行都会被去重跳过**，用户再也收不到这个岗位。违反 PRD §5.5「发送成功后才写入全局集合」的语义。

**修复**：改为写入会话级 `sessionProcessedKeys`（仅本次运行内防死循环），下次运行/重试仍会重新尝试该岗位。

### 4. 【高】D2 两次生成不合规仍发送 —— `src/agent/decision-nodes.ts`

**问题**：`generateOpening` 回炉循环（最多 2 次）结束后，若两次输出都不合规（超 300 字 / 为空 / 以"您好/张总"等禁止称呼开头），`text` 仍被原样返回，编排器会**直接发送不合规开场白**。违反 PRD §9.1#6 验收（D2 ≤300 字、不以 Boss 姓名开头）与 §4.3「宁可停下来报错，也不允许静默降级」。

**修复**：两次均不合规时抛 `LLMContractError` → 编排器暂停任务并提示用户（保留断点可续跑），绝不发送脏文本。

### 5. 【中】LLM 输出 JSON 解析失败无重试 —— `src/agent/decision-nodes.ts`

**问题**：PRD §4.3 明确要求「返回内容 JSON 解析失败 → 重试 1 次（提示词追加格式强调），仍失败则报错暂停」。原实现中 OutputParser 三级兜底失败直接抛 `LLMParseError`，编排器直接暂停，**没有重试**——模型偶发一次"忘记输出 JSON"就会中断整个批量任务。

**修复**：新增统一通道 `callAndParse()`，所有决策节点（D1/D3/D4/D5/D6/D7）第一次解析失败时，**自动在用户提示词追加格式强调后重调 LLM 一次**；仍失败才上抛。这是对"LLM 输出不稳定"最核心的容错，直接降低任务中断率。

### 6. 【中】D3/D4 无视觉能力时静默降级无标注 —— `src/agent/decision-nodes.ts` + `src/llm/adapter.ts`

**问题**：PRD §5.1.4 要求视觉开关关闭时 D3/D4「降级为纯文本 DOM 摘要输入并在日志标注」。原实现图片被 `buildBody` 静默丢弃，用户误以为 LLM 看过截图。

**修复**：`LLMAdapter` 增加 `supportsVision` 字段（生产由 BaseProvider 透传配置）。D3/D4 关闭视觉时**不发图、不浪费 token**，并输出明确告警"已降级为纯文本输入，判定可能不准确"；D7 关闭视觉时直接报可读错误（分区定位必须看图）。

### 7. 【中】岗位发现"已见数"重复计数导致提前切分区 —— `src/content/job-discoverer.ts`

**问题**：`gatherCards()` 每次滚动后都对 DOM 中**全量卡片**执行 `totalSeen += 1`（含已见过的），300 上限被前几屏提前耗尽 → 任务过早判定"候选耗尽"→ 误切分区/提前结束，实际扫描广度远小于预期（PRD §5.4「已见 ≥300 岗」语义是不同岗位数）。

**修复**：改为按 URL/job_key 判定**新岗位**才计数。maxSeen 现在真正表示"扫描过的不同岗位数"，发现广度恢复。

---

## 二、本次实施的代码流畅度优化（无行为变化）

| 文件 | 优化 | 说明 |
|---|---|---|
| `src/llm/adapter.ts` | `sleep` 支持 AbortSignal 中断 | 退避等待期间可被取消，不再最多空等 10s |
| `src/background/hard-filter.ts` | 薪资硬校验四段 if-else 折叠为两段 | 原 4 个分支语义等价（`min>max` 蕴含 `max>max`），折叠后消除冗余与错误缩进；文案完全一致 |
| `src/background/workflow.ts` | 删除死变量 `today` | `OrchestratorDeps.today` 从未被使用 |
| `src/content/sender.ts` | 删除死变量 `listUrl` | 解构后从未使用 |
| `src/background/index.ts` | 收紧 LLM 错误识别正则 | 原 `/接口\|请求/` 过宽（"该请求被拒绝"会被误判为 LLM 错误而暂停而非终止），改为 LLM 专有特征词 |
| `src/content/job-discoverer.ts` + `index.ts` | DISCOVER_JOBS 返回真实去重日志 | 原 `getDedupLogs([])` 恒返回空数组，现在把「哪一重拦截了哪些岗位」真实上报（可观测性） |

---

## 三、发现但未改动的隐患（需决策 / 属架构权衡）

### 3.1 LLM 适配专项

1. **`callWithRetry` 的 60s 预算只统计"等待间隔"，不含单次调用耗时**（`adapter.ts`）。若单次超时 30s，4 次尝试最多耗时 30s×4+退避 ≈ 2 分钟，远超 PRD §4.3「累计等待超过 1 分钟」的字面含义。**建议**：把每次调用耗时也计入预算，或把单次 `timeoutMs` 上限收紧。当前实现偏向"慢模型也能用"，改动会影响体验，故保留原行为，仅记录。

2. **HTTP 200 但响应体非 JSON / 为空 → 直接失败不重试**（`adapter.ts` `finish()` 抛 `retryable:false`）。PRD §4.3 的"JSON 解析失败重试"本次已在决策层落地（见修复 5），传输层这一处仍按"配置/网关错误"处理。实际极少出现，未改。

3. **Gemini 多轮对话会丢弃 assistant 轮次**（`providers/gemini.ts` `buildBody` 只取 `role==='user'`）。当前 D1-D7 均为单轮调用，无实际影响；若未来引入多轮上下文需修复。

4. **D2 缓存键与 PRD §5.8 不完全一致**：PRD 定义 `hash(JD 指纹 + 岗位关键词前3 + 公司行业 + 身份类型 + 模板ID)`，实现为 `d2:{JD指纹}:{简历指纹}:{身份}`。两者都满足"同 JD 同人命中、不同 JD 不命中"，实现更简洁；且缓存生命周期仅限单次运行（MemoryCache），符合 PRD「禁止跨运行长期复用」。未改。

### 3.2 架构权衡（建议关注，暂不建议改）

5. **发后守卫的 Dexie 写入对跨运行去重无效**（`content/sender.ts`）：`defaultPostSendWrite` 把 sent_records / daily_communicated_jobs 写入 **Content Script 的 IndexedDB（zhipin.com origin）**。BOSS 页面每次跳转 CS 上下文即销毁，且 SW/options 页读不到该 origin 数据——真正的跨运行去重实际靠 `chrome.storage` 的 `communicated` Set（`task-state.ts`）。PRD §5.9 的"3 项原子化写入"在**当前运行时内**成立，但 Dexie 侧是"写了没人读"。这是 MV3 下 SW 不能用 IndexedDB 的现实约束所致，属于已注释的架构妥协。**若未来要支持"重启后跨运行去重"依赖 DB 查询，需要换用 chrome.storage 版 writer**（`chrome-storage.ts` 已有 `postSendWriteToChromeStorage`）。

6. **`D1 判跳过 / 硬校验拦截` 也写入 `communicated`**（`workflow.ts`）：语义是"今日已决策"，防止同一批岗位反复调 LLM。副作用：用户改简历/期望后重跑，今日被跳过过的岗位不会重新评估。当前符合"今日去重"产品语义，保留。

7. **`withTimeout` 超时不中断底层操作**（`workflow.ts`）：超时只是让编排器跳过该岗，底层 LLM 请求可能仍在飞行。已注释说明，是刻意设计。

8. **IndexedDB 与 chrome.storage 双写配置**（`store.ts` save）：options 页同时写 IndexedDB 与 chrome.storage，读时前者优先。历史兼容设计，无问题。

---

## 四、验证结果

| 项目 | 结果 |
|---|---|
| `npm test`（vitest） | **384/384 通过**（29 个测试文件，改动前后一致） |
| `npx tsc --noEmit` | 0 错误 |
| `npx vite build --emptyOutDir false` | 构建成功（7.09s） |

> 注：`build.log` 中的构建失败是 WorkBuddy 安全删除组件（genie-trash）清理 dist 目录超时所致，**与代码无关**。本机验证用 `--emptyOutDir false` 跳过清空即构建成功。

## 五、改动文件清单（8 个）

```
src/llm/adapter.ts                错误详情提取修复 / Key 脱敏 / 可中断 sleep / supportsVision
src/agent/decision-nodes.ts       JSON 解析失败重试 / D2 不合规抛错 / D3/D4 视觉降级标注
src/background/workflow.ts        N4 提取失败改会话级去重 / 删死变量
src/content/job-discoverer.ts     已见岗位唯一计数 / 返回真实去重日志
src/content/index.ts              DISCOVER_JOBS 上报真实去重日志
src/content/sender.ts             删死变量
src/background/hard-filter.ts     薪资校验折叠重构（语义等价）
src/background/index.ts           收紧 LLM 错误识别正则
```
