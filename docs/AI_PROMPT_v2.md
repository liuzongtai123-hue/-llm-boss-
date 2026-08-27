# BOSS 直聘自动投递插件 — AI 开发指令

| 项 | 内容 |
|---|---|
| 文档版本 | v2.0 |
| 用途 | 直接喂给编码 AI（Claude Code / Cursor / Codex 等），驱动它从零写出整个插件 |
| 配套文档 | PRD.md v2.0、TECH_STACK.md v2.0 |
| 使用方式 | 先把三份文档一起给 AI，再逐阶段下发第 6 节的阶段指令 |

---

## 1. 怎么用这份文档

1. 把 `PRD.md`、`TECH_STACK.md`、本文件三份一起放进 AI 的上下文
2. 先发第 9 节的**总控提示词**，让 AI 建立全局认知
3. 然后按第 6 节的阶段顺序，一次只发一个阶段的指令
4. 每个阶段完成后，用该阶段的**验收清单**逐条检查，不通过就打回重做
5. 全部阶段完成后，跑第 7 节的**总验收清单**

**不要一次性把 12 个阶段全发给 AI**。上下文会稀释，铁律会被忘掉，最后产出一堆看似能跑实则违规的代码。

---

## 2. 项目一句话说明（给 AI 的第一印象）

> 做一个 Chrome MV3 插件，自动在 BOSS 直聘上批量投递。架构是 **LLM Agent + 固化 Workflow**：流程节点写死在代码里，但流程中的 5 个关键判断全部由 LLM 做，代码只负责执行 LLM 给出的结论。

关键区别，务必让 AI 理解：

| 这不是 | 这是 |
|---|---|
| 规则驱动的爬虫脚本，LLM 只用来写开场白 | LLM 全程决策的 Agent，代码只是它的手脚 |
| 动态编排的 Agent 框架（LangChain 那种） | 流程固定、决策自由的混合体 |
| 用 if-else 判断岗位合不合适 | 把 JD 丢给 LLM，问它合不合适 |

---

## 3. 完整流程图（AI 必须严格照此实现）

```
N0  初始化：读配置 + 从 IndexedDB 重载简历 + 建任务 + 初始化去重集合
 ↓
N1  location.href → https://www.zhipin.com/web/geek/job?query=<关键词>
    等待 .job-card-wrapper（超时 15s）
 ↓
N2  点击 BOSS 页面筛选器：求职类型 / 学历 / 城市
 ↓
N3  滚动发现岗位 → 四重去重 → 关键词初筛 → 攒 3-5 个候选
 ↓
N4  逐个进详情页，只读提取 7 字段
 ↓
N5  ★ D1：把整批 JD 丢给 LLM，问哪些该投
 ↓
N6  对每个 match=true 的岗位：
     ★ D2：LLM 生成开场白（先查缓存）
     N7 发送：Pointer 序列点「立即沟通」→ execCommand 填充 → 校验 → 点发送
          └─ DOM 校验失败 → ★ D3：截图问 LLM 到底发出去没有
     N8 发后守卫：3 项写入（必须在导航之前）
     N9 location.href 返回列表
 ↓
N10 每 10 岗预检异常 → 有信号 → ★ D4：截图问 LLM 是不是真风控
 ↓
N11 当前标签刷完 → ★ D5：问 LLM 下一个切哪个标签
 ↓
N12 生成报告
```

带 ★ 的五处就是必须调 LLM 的地方，一处都不能用代码逻辑代替。

---

## 4. 铁律（违反任意一条即判失败）

### 4.1 架构铁律

| # | 铁律 |
|---|---|
| A1 | Content Script 里**不允许出现任何业务判断**。它只能读 DOM、派发事件、滚动、导航。凡是"这个岗位合不合适""这是不是风控"，一律交 LLM |
| A2 | D1-D5 五个决策节点**不允许用 if-else 替代**，哪怕看起来用规则也能算出来 |
| A3 | LLM 调用失败时**禁止静默降级为规则判断**。宁可报错暂停，也不能偷偷用代码算 |
| A4 | D1 **必须批量调用**（一次 3-5 岗）。逐岗调用会击穿 30 秒预算 |
| A5 | D3/D4 **只在条件触发时调用**。正常路径上一次都不能调 |
| A6 | LLM 的所有 JSON 输出**必须经过三级兜底解析**，不允许裸 `JSON.parse` |
| A7 | 编排器只管"何时问 LLM"和"拿到答案怎么执行"，不管"答案该是什么" |

### 4.2 反爬铁律

| # | 铁律 |
|---|---|
| B1 | 输入框填充 **ONLY** `document.execCommand('insertText', false, text)`。禁止 `.value=` / `.textContent=` / `.innerText=` |
| B2 | 点击「立即沟通」必须派发完整序列：`pointerdown → mousedown → pointerup → mouseup → click`。只发 click 点不动 |
| B3 | 输入框选择器是 `.chat-input`（contenteditable DIV），**不是** `#chat-input` |
| B4 | 发送按钮是 `button.btn-send`，内容为空时带 `disabled` class |
| B5 | 实习岗走 `?query=实习` + 页面筛选器。**禁止** `jobType=1902`、`degree=203` 这类 URL 参数，实测会返回空结果 |
| B6 | 城市判定读 `.job-area` 元素文本。**禁止**用 `indexOf` 判断整页文本是否含城市名（公司名带城市会误判） |
| B7 | 返回列表必须 `location.href = 列表URL` 重新加载，不能 `history.back()` |
| B8 | 每步操作后随机等待 200-500ms |
| B9 | 页面底部常驻的 `H3`「安全提示」和 `omnibus-slider-main` 轮播**不是**风控。真风控只认「请按住滑块」「拖动滑块」「安全验证」 |
| B10 | 发后守卫 3 项写入必须在 `location.href` **之前**完成 |
| B11 | 单岗 60 秒超时强制熔断跳过 |

### 4.3 数据铁律

| # | 铁律 |
|---|---|
| C1 | 每次运行启动（无论第几轮）**必须从 IndexedDB 重新加载简历全文**。禁止硬编码锚点，禁止依赖上轮内存变量 |
| C2 | 开场白缓存键必须包含 **JD 指纹**，命中后仍要与本岗 JD 做关联校验，雷同则回炉 |
| C3 | 批量生成开场白后**必须做差异化自检**：任意两条字符重合 ≥80% 判定雷同，须回炉 |
| C4 | API Key 必须 Web Crypto AES-GCM 加密后才落盘 |
| C5 | `daily_communicated_jobs` 跨运行保留，跨天归零 |

---

## 5. 项目初始化命令

```bash
npm create vite@latest boss-zhipin-extension -- --template react-ts
cd boss-zhipin-extension
npm i -D @crxjs/vite-plugin@beta tailwindcss postcss autoprefixer vitest @types/chrome
npm i dexie zustand webextension-polyfill
npx tailwindcss init -p
```

---

## 6. 分阶段开发指令

12 个阶段。每阶段给出：**这一步在干什么**（人话）、**任务清单**（给 AI）、**验收清单**（给你）。

---

### 阶段 0 · 项目脚手架

**这一步在干什么**：搭空架子。装依赖、建目录、配好构建，让插件能被 Chrome 加载出来——虽然点了什么都没有。

**任务**：
1. 按上面的命令初始化项目，安装全部依赖
2. 严格按 TECH_STACK.md 第 2 节建目录，**特别注意建出 `src/agent/` 目录**
3. 配置 `manifest.config.ts`（照 TECH_STACK 第 3 节）、`vite.config.ts`、`tsconfig.json`（strict 打开）、`tailwind.config.js`
4. 建 3 个 HTML 入口：popup / options / sidepanel，各放一句占位文字
5. 建 Service Worker 入口和 Content Script 入口（空壳，只 console.log 一句）
6. 建 `src/storage/database.ts`，定义 9 张 Dexie 表
7. 建 `src/shared/types.ts`，把 TECH_STACK 第 4 节的**全部类型定义抄进去**
8. 建 `src/shared/messaging.ts` 消息协议

**验收**：
- [ ] `npm run build` 无报错，`chrome://extensions` 能加载 dist
- [ ] 点插件图标弹出 Popup，右键能打开 Options 和 Side Panel
- [ ] 打开 zhipin.com，Console 里能看到 Content Script 的 log
- [ ] `chrome://extensions` → Service Worker 链接点进去能看到 SW 的 log
- [ ] DevTools → Application → IndexedDB 里能看到 9 张空表
- [ ] `src/agent/` 目录存在
- [ ] `types.ts` 里 D1Input/D1Output ... D5Input/D5Output 全部齐了

---

### 阶段 1 · 存储层

**这一步在干什么**：把数据读写打通。9 张表各有一个 Repository，API Key 能加密存进去、解密读出来。

**任务**：
1. `src/storage/crypto.ts`：Web Crypto AES-GCM 的 `encrypt(plain)` / `decrypt(cipher)`，密钥派生用固定 salt + 扩展 ID
2. 8 个 Repository 的 CRUD（resume / config / job / match / sent / task / template / cache）
3. `src/shared/utils.ts`：
   - `normalize(s)` 中文文本归一化（去空格、全半角统一、去括号内容）
   - `hashJobKey(company, title)` 岗位唯一键
   - `jdFingerprint(jdText)` JD 要求段落指纹
   - `sleep(ms)` / `randomDelay(min, max)`
4. 写 Vitest 单测覆盖 crypto 与三个 hash 函数

**验收**：
- [ ] `npm run test` 全绿
- [ ] `decrypt(encrypt(x)) === x`
- [ ] 同一家公司同一岗位，不同 URL，`hashJobKey` 结果相同
- [ ] 手动往表里塞条数据，刷新页面还在

---

### 阶段 2 · 配置中心 UI

**这一步在干什么**：把 Options 页做出来。用户能粘简历、填期望、配 LLM，点「测试连接」能真的连上他的模型。

**任务**：
1. Options 页 Tab 布局：简历 / 求职期望 / 开场白 / LLM / 高级
2. 简历 Tab：粘贴全文 → 「解析」按钮 → 填充结构化字段 → 可编辑 → 保存（`raw_text` 必须完整保留）
3. 求职期望 Tab：求职类型（全职/兼职/实习，单选）、学历（多选）、城市（多选）、关键词（多值）、最低薪资、工作年限、Boss 活跃度、目标数、每日上限
4. 开场白 Tab：默认模板 / 自定义模板 / AI 生成，三选一
5. LLM Tab：协议类型、Base URL、API Key（掩码显示）、模型名、视觉能力开关、temperature / maxTokens / 超时、自定义请求头、**测试连接按钮**
6. 保存 LLM 配置时用 `chrome.permissions.request({ origins: [baseUrl] })` 动态申请该域名权限
7. 高级 Tab：限额预警阈值、数据清理按钮

**验收**：
- [ ] 五个 Tab 都能切，UI 不错位
- [ ] 简历粘贴后解析出姓名/学历/技能等字段，且能手改
- [ ] 全部保存后重启浏览器，数据还在
- [ ] API Key 保存后，在 IndexedDB / storage 里看到的是密文不是明文
- [ ] 填自己真实的 LLM 配置，点「测试连接」返回成功
- [ ] 故意填错 Key，点测试返回可读的错误信息（不是一串堆栈）

---

### 阶段 3 · LLM 传输层

**这一步在干什么**：把「怎么调模型」这件事封装好。三种协议对上层长一个样，失败了会自己退避重试。

**任务**：
1. `src/llm/adapter.ts`：`LLMAdapter` 接口 + `generate()` / `generateWithImage()` / `ping()`
2. `src/llm/providers/openai.ts`：OpenAI 兼容协议（含 vision 的 `image_url` 格式）
3. `src/llm/providers/anthropic.ts`：Anthropic 协议（含 vision 的 `source.base64` 格式）
4. `src/llm/providers/custom.ts`：自定义协议，允许用户配请求体模板
5. `callWithRetry()`：指数退避 2s → 5s → 10s，总预算 60s，超时抛 `LLMUnavailableError`
6. `isUnrecoverable(e)`：401 / 403 / 400 直接抛出不重试
7. `src/llm/cache.ts`：按 cache_key 读写 `llm_cache` 表

**验收**：
- [ ] 用 OpenAI 兼容地址调通文本生成
- [ ] 用同一份代码换成 Anthropic 配置也能调通（如果你有）
- [ ] 断网测试：能看到 2s、5s、10s 三次重试日志，最后抛 `LLMUnavailableError`
- [ ] 填错误的 Key：立刻抛错，**不做退避重试**
- [ ] 有视觉能力的模型，`generateWithImage` 传一张截图能返回描述

---

### 阶段 4 · LLM Agent 决策层 ★ 核心阶段

**这一步在干什么**：造大脑。五个决策节点、提示词、结构化输出解析——这是整个项目最关键的一层，做砸了后面全废。

**任务**：
1. `src/agent/output-parser.ts`：三级兜底解析（直接 parse → ```json 块 → 首个 `{` 到末个 `}`），失败抛 `LLMParseError`
2. `src/agent/prompts/` 下五个提示词文件：
   - `d1-screen.ts`：岗位筛选。系统提示词讲清楚判断维度（技能契合、薪资、经验、活跃度），并强调**只输出 JSON**
   - `d2-opening.ts`：开场白。约束 ≤300 字、含 1-2 个 JD 技能→简历经历映射、禁编造、禁模板化、不以 Boss 姓名开头、结尾引导回复；三种身份策略分别成段
   - `d3-verify.ts`：看截图判断消息发出去没有
   - `d4-anomaly.ts`：看截图判断是不是风控。**必须硬编码写明**底部「安全提示」H3 和 omnibus-slider 轮播不是风控
   - `d5-tag.ts`：根据统计数据决定下一个分类标签
3. `src/agent/prompt-manager.ts`：`buildD1` ~ `buildD5`，公共 JSON_ONLY 前缀
4. `src/agent/screenshot.ts`：`captureVisibleTab` + 压缩到 1024 宽 / JPEG 70
5. `src/agent/decision-nodes.ts`：`DecisionNodeManager` 五个方法（照 TECH_STACK 第 6.1 节）
   - `screenJobs()` 要有结果条数校验，数量对不上抛 `LLMContractError`
   - `generateOpening()` 要先查缓存、命中后做关联校验、不过则回炉
6. 开场白差异化自检函数：批量生成后算两两相似度，≥80% 判雷同并回炉

**验收**：
- [ ] 手动构造 4 个岗位的 D1 输入，调用返回 4 条结果，`match`/`reason`/`confidence` 齐全
- [ ] `reason` 是具体的（"React 技能对口但薪资低于期望"），不是空泛的（"不匹配"）
- [ ] 故意让 LLM 少返回一条，能抛 `LLMContractError`
- [ ] 拿三种畸形输出测 OutputParser：裸 JSON、```json 包裹、带前言解释——三种都能解析出来
- [ ] D2 生成的开场白 ≤300 字，能看出引用了具体 JD 技能和简历经历
- [ ] D2 开场白不以「张总您好」「您好，看到您在线」这类开头
- [ ] 同一批 10 条开场白，任意两条字符重合 <80%
- [ ] 第二次跑同类岗位，日志显示 `fromCache: true`，没发起 LLM 请求
- [ ] 截图压缩后体积 <300KB
- [ ] 把 BOSS 页面底部截图丢给 D4，返回 `false_alarm`

**这一阶段验不透，后面全是坑。** 建议单独写一个测试页面，能手动触发五个决策节点并看到原始输入输出。

---

### 阶段 5 · Content Script 基础设施

**这一步在干什么**：造手脚。选择器、DOM 工具、事件派发——反爬铁律主要落在这一层。

**任务**：
1. `src/content/selectors.ts`：所有 BOSS 页面选择器集中在此（照 TECH_STACK 第 8.1 节）
2. `src/content/dom-utils.ts`：`waitForSelector(sel, timeout)`、`readText(el)`、`scrollOnce()`（事件驱动等待，最长 500ms）
3. `src/content/event-utils.ts`：
   - `clickWithPointerEvents(el)` 完整 5 步事件序列
   - `fillChatInput(el, text)` 只用 `execCommand('insertText')` + 派发 `InputEvent`
   - `fillWithComposition(el, text)` CompositionEvent 兜底
   - `fillWithKeyboard(el, text)` 键盘降级（限 30 字）
4. `src/content/anomaly-signal.ts`：`precheckAnomaly()` 只返回 `suspected_login_expired` / `suspected_captcha` / `daily_limit_reached` / `null`
5. `src/content/index.ts`：消息监听，把上述能力暴露给 SW

**验收**：
- [ ] 全局搜索 `.value =`、`.textContent =`、`.innerText =`，**在输入相关代码里一个都搜不到**
- [ ] `clickWithPointerEvents` 里五个事件齐全，顺序正确
- [ ] 在真实 BOSS 聊天页手动调 `fillChatInput`，文字进去了且发送按钮变可用
- [ ] `precheckAnomaly()` 在正常页面返回 `null`（**不会被底部安全提示误触发**）
- [ ] 函数名和返回值都体现"疑似"语义，没有任何地方直接下结论

---

### 阶段 6 · 岗位发现 + BOSS 筛选器

**这一步在干什么**：让插件会自己翻列表、设筛选、攒候选岗位。

**任务**：
1. `src/content/boss-filter.ts`：
   - 点「求职类型」→ 等下拉 → 勾选全职/兼职/实习 → 读选中态确认
   - 点「学历要求」→ 勾选 → 确认
   - 点「工作城市」→ 若默认「不限」先取消 → 逐个勾选 → 读筛选栏标签确认
   - 定位失败时返回失败信号（由上层决定截图交 LLM 还是降级）
2. `src/content/job-discoverer.ts`：
   - 滚动主循环
   - 提取 `.job-card-wrapper` 卡片基础信息
   - 四重去重（URL / 归一化 hash / 今日已沟通 / 暂存）
   - 关键词本地初筛（含同义词表，只做粗筛）
   - 攒够 3-5 个候选返回
   - 退出条件：连续 3-4 屏无匹配 / 滚动 ≥40 次 / 已见 ≥300 岗
3. `src/content/jd-extractor.ts`：详情页 7 字段只读提取，城市读 `.job-area`，薪资保留原文不解析

**验收**：
- [ ] 配置求职类型=实习，跑起来后页面筛选栏显示「实习」为选中态
- [ ] 学历、城市同样在筛选栏可见为选中态
- [ ] 全项目搜索 URL 拼接，**没有** `jobType=` 和 `degree=`
- [ ] 滚动能持续发现新卡片，滚到底能正确退出
- [ ] 已投过的岗位再次出现被拦下，日志标明命中第几重去重
- [ ] JD 提取的 7 字段全部非空（面议薪资除外）
- [ ] 城市字段与页面 `.job-area` 显示一致；**找一个公司名带城市名的岗位（如"北京字节跳动"在深圳的岗位）验证不误判**
- [ ] 薪资字段是原文 `15-25K·14薪`，**没有被本地正则拆解**

---

### 阶段 7 · 发送执行器 + D3

**这一步在干什么**：真正把消息发出去，并确认它确实发出去了。

**任务**：
1. `src/content/sender.ts` 完整链路（照 PRD 5.9）：
   ```
   Pointer 序列点「立即沟通」
   → waitForSelector('.chat-input', 4000)，每 400ms 轮询
   → focus + execCommand('insertText')
   → dispatch InputEvent
   → sleep(300)
   → DOM 校验（textContent 非空 且 btn-send 可用）
        失败 → CompositionEvent 兜底 → 再校验 → 键盘降级
   → clickWithPointerEvents(btn-send)
   → sleep(800~1200)
   → DOM 校验气泡数 +1
        失败 → 截图 → D3 → LLM 判定
   → postSendGuard() 三项写入
   → location.href = 列表 URL
   ```
2. `postSendGuard()` 三项写入原子化，任一失败整体回滚
3. 不可恢复错误识别（岗位已下架、已沟通过等）→ 直接跳过不消耗重试配额

**验收**：
- [ ] 真机跑一个岗位，消息成功发出，聊天区能看到新气泡
- [ ] `sent_records` 里有对应记录，`opening_message` 是完整开场白
- [ ] **人为破坏气泡检测逻辑**（比如把选择器改错），验证 D3 被触发、截图发出去、LLM 正确判断出实际已发送
- [ ] 三项写入在 `location.href` 之前完成——在 `postSendGuard` 后加断点，确认此时页面还没跳
- [ ] 重跑同一个岗位，被去重拦下
- [ ] 每步操作之间有 200-500ms 随机间隔（看日志时间戳）

---

### 阶段 8 · Workflow 编排器 + D4 + D5

**这一步在干什么**：把前面所有零件串成一条流水线，跑通完整闭环。

**任务**：
1. `src/background/workflow.ts`：`WorkflowNode` 枚举 + `WORKFLOW` 固定顺序数组 + `WorkflowOrchestrator`（照 TECH_STACK 第 5 节）
2. `src/background/task-state.ts`：状态机（idle / running / paused / terminated / done）+ 每节点结束持久化到 `task_state`
3. `src/background/keepalive.ts`：Port 长连接 + `chrome.alarms`（0.5 分钟）+ 状态持久化，三重保活
4. N10 异常检查：每 10 岗调 `precheckAnomaly()`，有信号 → 截图 → D4 → 按 action 执行（continue / pause_and_notify / terminate）
5. N11 标签切换：候选耗尽 → D5 → 切标签或结束；**切标签时三层去重集合不清空**
6. 单岗 60 秒超时熔断

**验收**：
- [ ] 完整跑 5 个岗位不中断
- [ ] 关掉 Side Panel 让 SW 闲置 2 分钟，任务仍在跑（保活生效）
- [ ] 手动在页面塞一个假的滑块 DOM，验证 D4 被触发、判定 `captcha`、任务暂停并弹通知
- [ ] 把目标数调大让推荐流刷完，验证 D5 被调用并切到了合理的标签
- [ ] 切标签后已投岗位不会重复出现
- [ ] 人为让某个岗位卡住，验证 60 秒后被熔断跳过

---

### 阶段 9 · Side Panel 控制台

**这一步在干什么**：让用户看得见 AI 在干什么。**LLM 决策日志流是这个产品的灵魂**。

**任务**：
1. 顶部：任务状态 + 已处理/目标 + 成功/跳过/失败 + 已用时
2. 中部 `DecisionLogStream.tsx`：LLM 决策日志流，每条显示节点编号、耗时、结论摘要
   格式示例：`D1 · 1.8s · 4 岗判 3 通过，跳过 1（薪资低于期望）`
3. 底部：开始 / 暂停 / 继续 / 终止 / 导出报告
4. 日志保留最近 50 条，自动滚动到底
5. Zustand store 与 SW 通过 Port 长连接同步状态

**验收**：
- [ ] 任务跑起来后，进度数字实时变化
- [ ] 每次 LLM 决策都在日志流里出现一条，能看到具体理由
- [ ] 点暂停，任务真的停在当前节点；点继续能接着跑
- [ ] 点终止，任务停止并出报告
- [ ] 关掉 Side Panel 再打开，状态不丢

---

### 阶段 10 · Popup + 报告

**任务**：
1. Popup：显示当前状态 + 开始/暂停/终止三个按钮 + 「打开控制台」链接
2. `src/background/reporter.ts`：
   - 进度报告：每 10 岗输出 `[进度] 已处理 X/30 | 发送 Y | 跳过 Z | 用时 M分N秒`
   - 达到预警阈值追加 `⚠️ 今日累计 X 条，剩余 N 条配额`
   - 最终报告：状态、起止时间、总用时、各项计数、已沟通明细表、跳过原因分布、**LLM 决策统计（各节点调用次数与平均耗时）**
3. 导出 Markdown 与 JSON

**验收**：
- [ ] Popup 三个按钮都生效
- [ ] 进度报告格式完全一致（含中文竖线分隔）
- [ ] 最终报告的明细表条数 = 实际发送数
- [ ] LLM 决策统计里能看到 D1/D2 的调用次数，且 D1 次数明显少于岗位数（证明批量生效）
- [ ] 导出的 Markdown 用编辑器打开排版正常

---

### 阶段 11 · 异常与边界

**任务**：
1. LLM 失败全链路：退避重试 → 超 1 分钟 → `LLMUnavailableError` → 任务暂停 → Side Panel 红色通知
2. JSON 解析失败 → 追加格式强调 → 重试 1 次 → 仍失败暂停
3. 登录失效 → 暂停 + 提示用户重新登录 + 提供「已登录，继续」按钮
4. 验证码 → 暂停 + 提示用户手动处理
5. 每日限额 → 终止 + 出报告
6. 网络断开 → 暂停 + 恢复后可续
7. 浏览器关闭 → 重开后能从 `task_state` 恢复
8. JD 过短（<20 字）→ 跳过 D2 直接用降级模板（仍需差异化）

**验收**：
- [ ] 拔网线，任务暂停并给出可读提示，插网线后能继续
- [ ] 把 API Key 改错，任务暂停并明确提示是 LLM 的问题
- [ ] **全局搜索所有 catch 块，确认没有任何一处在 LLM 失败后返回规则计算的结果**
- [ ] 关浏览器重开，任务状态能恢复
- [ ] 今日已沟通记录跨运行保留，改系统日期到明天后归零

---

### 阶段 12 · 测试与调优

**任务**：
1. 单测：OutputParser 三级解析、crypto、hash 函数、Repository CRUD、相似度计算
2. 真机连续跑 30 岗，统计单岗耗时分布与 LLM 调用次数
3. 按 TECH_STACK 第 10 节调优到 30 秒内
4. 走一遍第 7 节总验收清单

**验收**：
- [ ] 单测覆盖率 >60%
- [ ] 连续 30 岗单岗平均 ≤30 秒
- [ ] 单岗 LLM 平均调用 ≤2 次
- [ ] 全程无风控触发

---

## 7. 总验收清单

全部阶段完成后逐条过，任意一条不过就是没做完。

### 7.1 架构合规（一票否决）

| # | 检查方式 | 通过标准 |
|---|---|---|
| 1 | 通读 `src/content/` 全部文件 | 没有任何"岗位合不合适"的判断逻辑 |
| 2 | 搜索 `salary_min`、`work_years` 在 content 层的使用 | 零命中 |
| 3 | 检查 D1-D5 五处调用 | 全部真实调 LLM，无 if-else 替代 |
| 4 | 搜索所有 `catch` 块 | 无一处在 LLM 失败后返回规则结果 |
| 5 | 检查 D1 调用点 | 输入 jobs 数组长度 3-5，非 1 |
| 6 | 检查 D3/D4 调用点 | 都在条件分支内，非无条件调用 |
| 7 | 搜索 `JSON.parse(` | 解析 LLM 输出的地方全部走 OutputParser |

### 7.2 反爬合规（一票否决）

| # | 检查方式 | 通过标准 |
|---|---|---|
| 1 | 搜索 `.value =` / `.textContent =` / `.innerText =` | 输入相关代码零命中 |
| 2 | 检查 `clickWithPointerEvents` | 五个事件齐全且顺序正确 |
| 3 | 搜索 `jobType=` / `degree=` | 零命中 |
| 4 | 搜索 `indexOf` 在城市判定处 | 零命中，城市只读 `.job-area` |
| 5 | 搜索 `#chat-input` | 零命中，只用 `.chat-input` |
| 6 | 检查 `sender.ts` | `postSendGuard()` 在 `location.href` 之前 |
| 7 | 检查各步操作 | 都有 `randomDelay(200, 500)` |
| 8 | 检查 D4 提示词 | 含底部安全提示 / 轮播的误判排除说明 |
| 9 | 真机跑 30 岗 | 无验证码触发 |

### 7.3 功能验收

| # | 项 | 标准 |
|---|---|---|
| 1 | 配置持久化 | 重启浏览器数据不丢 |
| 2 | LLM 测试连接 | 成功 / 失败都有可读反馈 |
| 3 | BOSS 筛选器 | 三项都在筛选栏显示为选中态 |
| 4 | JD 提取 | 7 字段齐全，城市不误判，薪资保留原文 |
| 5 | D1 | 批量返回，条数对得上，reason 具体 |
| 6 | D2 | ≤300 字，含 JD→简历映射，不以 Boss 姓名开头 |
| 7 | 差异化 | 10 条任意两条重合 <80% |
| 8 | 发送 | 气泡出现，记录落库 |
| 9 | D3 | 人为破坏 DOM 校验，LLM 能正确兜底 |
| 10 | 发后守卫 | 3 项齐全，重跑不重复投 |
| 11 | D4 | 假滑块能被识别，底部安全提示不误报 |
| 12 | D5 | 标签耗尽能合理切换，去重不清空 |
| 13 | 报告 | 明细完整，可导出 |

### 7.4 性能验收

| # | 项 | 标准 |
|---|---|---|
| 1 | 单岗耗时 | 连续 30 岗平均 ≤30 秒 |
| 2 | LLM 调用 | 单岗平均 ≤2 次 |
| 3 | D1 摊薄 | D1 调用次数 ≈ 岗位数 / 4 |
| 4 | D2 缓存 | 同类岗位第二次起命中率 >50% |
| 5 | 截图体积 | <300KB |
| 6 | SW 保活 | 闲置 2 分钟不断 |

---

## 8. 常见陷阱（AI 极易踩，务必预先警告）

| # | 陷阱 | 后果 | 正确做法 |
|---|---|---|---|
| 1 | 用 `.value=` 填输入框 | React 状态不更新，发送按钮永远灰 | 只用 `execCommand('insertText')` |
| 2 | 只派发 `click` | 按钮点不动 | 完整 Pointer 五步序列 |
| 3 | 用 `#chat-input` | 选不到元素 | 用 `.chat-input` |
| 4 | 用 `jobType=1902` 筛实习 | 返回空结果 | `?query=实习` + 页面筛选器 |
| 5 | 用 `indexOf` 判城市 | 公司名带城市名 → 误判 | 读 `.job-area` |
| 6 | 发后守卫写在导航之后 | 写入丢失 → 重复投递 | 守卫必须先于 `location.href` |
| 7 | 把底部「安全提示」当风控 | 每次都误停 | 只认三类滑块文案 + D4 提示词排除 |
| 8 | 简历只在首轮加载 | 多轮后事实库失效 | 每轮从 IndexedDB 重载 |
| 9 | 开场白缓存不含 JD 指纹 | 所有岗位一个模板 | 缓存键含 JD 指纹 + 命中后关联校验 |
| 10 | 跳过差异化自检 | 批量雷同，回复率暴跌 | 强制自检 + 回炉 |
| 11 | 没做 SW 保活 | 任务跑一半 SW 被回收 | Port + alarms + 持久化三重 |
| 12 | API Key 明文存 | 安全风险 | Web Crypto 加密 |
| 13 | 忘记动态申请 LLM 域名权限 | fetch 被 CORS 拦 | `chrome.permissions.request` |
| 14 | 操作没有随机间隔 | 行为特征太机械 | 每步 200-500ms |
| 15 | 单岗没有超时熔断 | 卡死整个任务 | 60 秒强制跳过 |
| 16 | **用 if-else 代替 LLM 决策** | 架构违规，产品行为与承诺不符 | 五个节点必须真调 LLM |
| 17 | **D1 逐岗调用** | 30 秒预算击穿 | 批量 3-5 岗 |
| 18 | **D3/D4 无条件调用** | 每岗多 6-10 秒 | 仅条件触发 |
| 19 | **LLM 失败降级为规则** | 用户不知道 AI 已经罢工 | 报错暂停，绝不静默降级 |
| 20 | **裸 `JSON.parse` 解析 LLM 输出** | 模型带一句解释就崩 | 三级兜底解析 |
| 21 | 截图不压缩 | token 爆炸 + 延迟翻倍 | 压到 1024 宽 / JPEG 70 |
| 22 | 本地正则解析薪资 | `15-25K·14薪` 变体解析不全 | 保留原文交 LLM 理解 |

---

## 9. 代码模板（直接给 AI 参考）

### 9.1 Pointer 事件序列

```ts
export function clickWithPointerEvents(el: Element) {
  const opts = { bubbles: true, cancelable: true, composed: true } as const;
  el.dispatchEvent(new PointerEvent('pointerdown', opts));
  el.dispatchEvent(new MouseEvent('mousedown', opts));
  el.dispatchEvent(new PointerEvent('pointerup', opts));
  el.dispatchEvent(new MouseEvent('mouseup', opts));
  el.dispatchEvent(new MouseEvent('click', opts));
}
```

### 9.2 输入框填充

```ts
export function fillChatInput(el: HTMLElement, text: string): boolean {
  el.focus();
  const ok = document.execCommand('insertText', false, text);
  el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }));
  return ok;
}
```

### 9.3 三级兜底解析

```ts
export class OutputParser {
  parse<T>(response: string): T {
    try { return JSON.parse(response) as T; } catch {}
    const fenced = response.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (fenced) { try { return JSON.parse(fenced[1]) as T; } catch {} }
    const first = response.indexOf('{'), last = response.lastIndexOf('}');
    if (first !== -1 && last > first) {
      try { return JSON.parse(response.slice(first, last + 1)) as T; } catch {}
    }
    throw new LLMParseError('无法从 LLM 输出中解析出 JSON', response);
  }
}
```

### 9.4 指数退避

```ts
const BACKOFF_MS = [2000, 5000, 10000];
const TOTAL_BUDGET_MS = 60000;

export async function callWithRetry<T>(fn: () => Promise<T>): Promise<T> {
  const start = Date.now();
  let lastErr: unknown;
  for (let i = 0; i <= BACKOFF_MS.length; i++) {
    try { return await fn(); }
    catch (e) {
      lastErr = e;
      if (isUnrecoverable(e)) throw e;
      if (i === BACKOFF_MS.length) break;
      const wait = BACKOFF_MS[i];
      if (Date.now() - start + wait > TOTAL_BUDGET_MS) break;
      await sleep(wait);
    }
  }
  throw new LLMUnavailableError('LLM 调用累计超过 1 分钟仍失败', lastErr);
}
```

### 9.5 随机间隔

```ts
export const randomDelay = (min = 200, max = 500) =>
  new Promise(r => setTimeout(r, min + Math.random() * (max - min)));
```

### 9.6 发后守卫顺序

```ts
async function afterSendSuccess(job: JobBrief) {
  await postSendGuard(job);   // 必须先
  location.href = LIST_URL;   // 才能跳
}
```

---

## 10. 总控提示词（复制这段给 AI 开场）

```
你要从零开发一个 Chrome MV3 浏览器插件：BOSS 直聘自动投递助手。

【架构定义 —— 这是最重要的一条】
架构是「LLM Agent + 固化 Workflow」：
- 流程框架（节点顺序、输入输出契约、DOM 操作手法）固化在代码里，运行时不可变
- 但流程中的 5 个关键判断，全部由 LLM 做，代码只负责执行 LLM 给出的结论
- 类比：代码是手脚和骨架，LLM 是大脑

【技术栈】
Vite + @crxjs/vite-plugin + React 18 + TypeScript(strict) + Tailwind
+ Zustand + Dexie.js(IndexedDB) + webextension-polyfill + Web Crypto API
不引入任何后端、任何云服务 SDK、任何 Agent 编排框架。

【固化流程】
N0 初始化（从 IndexedDB 重载简历）
N1 导航到岗位列表
N2 点击设置 BOSS 页面筛选器（求职类型/学历/城市）
N3 滚动发现岗位 + 四重去重 + 关键词初筛，攒 3-5 个候选
N4 逐个进详情页只读提取 7 字段
N5 → D1：批量交 LLM 筛选
N6 → D2：LLM 生成开场白（带缓存）
N7 发送（DOM 校验失败 → D3：截图交 LLM 视觉校验）
N8 发后守卫 3 项写入（必须在导航之前）
N9 location.href 返回列表
N10 每 10 岗预检异常 → 有信号 → D4：截图交 LLM 判断
N11 标签耗尽 → D5：LLM 决策下一个标签
N12 生成报告

【5 个 LLM 决策节点】
D1 岗位筛选 —— 批量 3-5 岗，纯文本，输出 {results:[{job_index,match,reason,confidence}]}
D2 开场白生成 —— 带缓存，纯文本，输出 ≤300 字正文
D3 发送校验 —— 仅 DOM 校验失败时，截图+文本，输出 {sent,error_type}
D4 异常检测 —— 仅规则预检出信号时，截图+文本，输出 {is_risk,type,action}
D5 标签切换 —— 标签耗尽时，纯文本，输出 {next_tag,reason}

【22 条铁律，违反任意一条即判失败】
架构类：
A1 Content Script 不允许有任何业务判断，只能读 DOM、派发事件、滚动、导航
A2 D1-D5 不允许用 if-else 替代
A3 LLM 失败时禁止静默降级为规则判断，宁可报错暂停
A4 D1 必须批量调用（3-5 岗一次），禁止逐岗
A5 D3/D4 仅条件触发，正常路径 0 次调用
A6 LLM 的 JSON 输出必须经过三级兜底解析，禁止裸 JSON.parse
A7 编排器只管「何时问 LLM」和「怎么执行答案」

反爬类：
B1 输入框填充 ONLY document.execCommand('insertText')，禁止 .value= / .textContent= / .innerText=
B2 点击「立即沟通」必须派发 pointerdown→mousedown→pointerup→mouseup→click 完整序列
B3 输入框选择器是 .chat-input（contenteditable DIV），不是 #chat-input
B4 发送按钮是 button.btn-send，空内容时带 disabled class
B5 实习岗走 ?query=实习 + 页面筛选器，禁止 jobType=1902 / degree=203 等 URL 参数
B6 城市判定读 .job-area 元素，禁止用 indexOf 判断整页文本含城市名
B7 返回列表必须 location.href 重新加载，不能 history.back()
B8 每步操作后随机等待 200-500ms
B9 页面底部常驻 H3「安全提示」和 omnibus-slider 轮播不是风控；真风控只认「请按住滑块」「拖动滑块」「安全验证」
B10 发后守卫 3 项写入必须在 location.href 之前完成
B11 单岗 60 秒超时强制熔断

数据类：
C1 每次运行必须从 IndexedDB 重新加载简历全文，禁止硬编码锚点、禁止依赖上轮内存变量
C2 开场白缓存键必须含 JD 指纹，命中后仍要与本岗 JD 做关联校验，雷同则回炉
C3 批量生成开场白后必须做差异化自检，任意两条字符重合 ≥80% 判雷同并回炉
C4 API Key 必须 Web Crypto AES-GCM 加密后落盘

【性能目标】
单岗全流程 ≤30 秒。达成手段：D1 批量摊薄、D2 缓存、D3/D4 条件触发、截图压到 1024 宽。
单岗 LLM 调用正常路径 1-2 次。

【开发方式】
分 12 个阶段：
0 脚手架 → 1 存储层 → 2 配置中心 UI → 3 LLM 传输层 → 4 LLM Agent 决策层(核心)
→ 5 CS 基础设施 → 6 岗位发现+筛选器 → 7 发送执行器+D3 → 8 Workflow 编排器+D4/D5
→ 9 Side Panel → 10 Popup+报告 → 11 异常边界 → 12 测试调优

请从阶段 0 开始。每完成一个阶段，向我报告产出的文件清单和自检结果，等我确认后再进入下一阶段。
任何违反上述 22 条铁律的代码都视为失败，需要重写。
```
