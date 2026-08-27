# BOSS 直聘自动投递插件 — 技术栈与架构文档

| 项 | 内容 |
|---|---|
| 文档版本 | v2.1 |
| 配套 PRD | PRD.md v2.1 |
| 架构 | LLM Agent + 固化 Workflow |
| 运行环境 | Chrome / Edge 114+（Manifest V3） |
| 变更记录 | 见下方「变更记录 v2.1」 |

### 变更记录 v2.1（2026-08-25）

| # | 变更 | 说明 |
|---|---|---|
| 1 | 决策节点 D1-D5 → D1-D7 | 核心类型契约 / DecisionNodeManager / 技术选型 / 目录结构同步补 D6（页面操作决策）与 D7（分区标签视觉定位） |
| 2 | 薪资判定混合链路 | 可读文本→本地 parseSalaryRange 裁决；乱码→D1 视觉读 salary_text→本地 adjudicateSalary 裁决；LLM 不做区间算术只读原文；D1 输出契约补 salary_text |
| 3 | 筛选器实现方式 | 删除「禁用 jobType=/degree= URL 参数」约束，改为 URL 参数为主路径 + 页面筛选器为兜底（D6 定位） |
| 4 | LLM 协议 | 补 Gemini provider；`LLMConfig.protocol` 增加 `'gemini'`；新增 model-caps 模型能力上限（glm-4v-flash 1024） |
| 5 | 数据模型 | 同步实际 9 张表；`task_state` 改名 `tasks`；opening 缓存并入 `llm_cache` |
| 6 | 输出解析 | 三级兜底升级为四级兜底 + coerceD1Structure 归一化 |
| 7 | LLM 失败策略 | 按节点区分：D1/D2/D3 失败跳过+提示+续跑；D4/D5/D7 失败暂停 |
| 8 | 能力补充 | 9 步进度条、薪资检测面板、D2 差异化降级为单岗关联校验（批量回炉为可选增强） |
| 9 | 版本 | v2.0 升级为 v2.1 |

---

## 1. 技术选型

| 层 | 选型 | 理由 |
|---|---|---|
| 插件规范 | Manifest V3 | Chrome 唯一在维护的规范，MV2 已停止支持 |
| 构建工具 | Vite 5 + `@crxjs/vite-plugin` | 唯一成熟的 MV3 HMR 方案，自动处理 manifest 生成与多入口打包 |
| 语言 | TypeScript 5（strict） | 7 个决策节点的输入输出契约必须靠类型钉死 |
| UI 框架 | React 18 | Options / SidePanel / Popup 三套界面复用组件 |
| 样式 | Tailwind CSS 3 | 插件体积敏感，原子类 + purge 最省 |
| 状态管理 | Zustand | 比 Redux 轻，跨 SW / UI 场景够用 |
| 本地数据库 | Dexie.js 4（IndexedDB） | 9 张表 + 索引 + 版本迁移，chrome.storage 撑不住 |
| 密钥加密 | Web Crypto API（AES-GCM） | 浏览器原生，不引第三方加密库 |
| 跨浏览器 API | `webextension-polyfill` | 统一 Promise 化，便于后续移植 Firefox |
| **LLM Agent 层** | **自研 `src/agent/`** | 七个决策节点 + 提示词管理 + 结构化输出解析 |
| LLM 协议 | 自研多协议适配器 | OpenAI 兼容 / Anthropic / Gemini / 自定义，统一为一个 `generate()` 接口 |
| 视觉输入 | `chrome.tabs.captureVisibleTab` | D1/D3/D4/D7 的截图来源，零额外依赖 |
| 测试 | Vitest + `@testing-library/react` | 单测决策节点解析逻辑与 Repository |

**明确不引入**：任何后端框架、任何云服务 SDK、任何 LangChain 类 Agent 框架（流程是固化的，不需要动态编排引擎，引入只会增加体积和不确定性）。

---

## 2. 目录结构

```
boss-zhipin-extension/
├── manifest.config.ts           # MV3 manifest 定义（由 crxjs 消费）
├── vite.config.ts
├── tsconfig.json
├── tailwind.config.js
├── package.json
│
├── public/
│   └── icons/                   # 16/32/48/128
│
└── src/
    │
    ├── shared/                  # 全层共享
    │   ├── types.ts             # 全局类型（含 7 个决策节点的 I/O 类型）
    │   ├── messaging.ts         # SW ↔ CS ↔ UI 消息协议
    │   ├── constants.ts         # 超时、间隔、阈值等常量
    │   └── utils.ts             # normalize / hashJobKey / jdFingerprint / sleep / randomDelay
    │
    ├── storage/                 # 存储层
    │   ├── database.ts          # Dexie schema（9 张表）
    │   ├── crypto.ts            # AES-GCM 加解密
    │   └── repositories/
    │       ├── resume.repo.ts
    │       ├── config.repo.ts
    │       ├── job.repo.ts
    │       ├── match.repo.ts
    │       ├── sent.repo.ts
    │       ├── task.repo.ts
    │       ├── template.repo.ts
    │       ├── cache.repo.ts
    │       └── daily.repo.ts      # daily_communicated_jobs（[jobKey+date] 跨天归零）
    │
    ├── agent/                   # ★ LLM Agent 决策层（本项目的大脑）
    │   ├── decision-nodes.ts    # DecisionNodeManager，D1-D7 七个方法
    │   ├── prompt-manager.ts    # 各节点提示词组装
    │   ├── output-parser.ts     # 结构化输出四级兜底解析
    │   ├── screenshot.ts        # 截图采集与压缩
    │   └── prompts/
    │       ├── d1-screen.ts     # 岗位筛选
    │       ├── d2-opening.ts    # 开场白生成
    │       ├── d3-verify.ts     # 发送校验
    │       ├── d4-anomaly.ts    # 异常检测
    │       ├── d5-tag.ts        # 标签切换
    │       ├── d6-page.ts       # 页面操作决策
    │       └── d7-locate.ts     # 标签/分区定位
    │
    ├── llm/                     # LLM 传输层
    │   ├── adapter.ts           # LLMAdapter 统一接口 + 指数退避
    │   ├── model-caps.ts        # 各模型能力上限表（max_tokens 等）
    │   ├── providers/
    │   │   ├── openai.ts        # OpenAI 兼容协议
    │   │   ├── anthropic.ts     # Anthropic 协议
    │   │   ├── gemini.ts        # Gemini 协议
    │   │   └── custom.ts        # 自定义协议
    │   └── cache.ts             # LLM 响应缓存读写
    │
    ├── background/              # Service Worker
    │   ├── index.ts             # SW 入口，消息路由
    │   ├── workflow.ts          # ★ 固化 Workflow 编排器
    │   ├── task-state.ts        # 任务状态机 + 持久化
    │   ├── keepalive.ts         # SW 三重保活
    │   └── reporter.ts          # 进度 / 最终报告生成
    │
    ├── content/                 # Content Script（注入 zhipin.com）
    │   ├── index.ts             # CS 入口，消息响应
    │   ├── selectors.ts         # ★ 所有 DOM 选择器集中于此
    │   ├── dom-utils.ts         # waitForSelector / readText / scrollOnce
    │   ├── event-utils.ts       # ★ Pointer 事件序列、execCommand 填充
    │   ├── boss-filter.ts       # BOSS 页面筛选器控制
    │   ├── job-discoverer.ts    # 滚动发现 + 去重 + 关键词初筛
    │   ├── jd-extractor.ts      # JD 详情页 7 字段只读提取
    │   ├── sender.ts            # 发送执行器 + 发后守卫
    │   └── anomaly-signal.ts    # 异常信号预检（只出信号）
    │
    ├── options/                 # 配置中心
    │   ├── index.html / main.tsx / App.tsx
    │   └── tabs/
    │       ├── ResumeTab.tsx
    │       ├── ExpectationTab.tsx
    │       ├── OpeningTab.tsx
    │       ├── LLMTab.tsx
    │       └── AdvancedTab.tsx
    │
    ├── sidepanel/               # 任务控制台
    │   ├── index.html / main.tsx / App.tsx
    │   └── components/
    │       ├── TaskControls.tsx
    │       ├── ProgressPanel.tsx       # 9 步固化流程进度条
    │       ├── DecisionLogStream.tsx   # ★ LLM 决策日志流
    │       ├── SalaryPanel.tsx         # 薪资检测面板
    │       └── ReportView.tsx
    │
    └── popup/
        ├── index.html / main.tsx / App.tsx
```

**目录设计的两条原则**：

1. `src/agent/` 与 `src/content/` 严格隔离——决策层不碰 DOM，DOM 层不做判断。
2. `selectors.ts` 是唯一允许出现 BOSS 页面 CSS 选择器的文件。页面改版时只改这一个文件。

---

## 3. manifest 配置

```ts
// manifest.config.ts
import { defineManifest } from '@crxjs/vite-plugin';

export default defineManifest({
  manifest_version: 3,
  name: 'BOSS 直聘自动投递助手',
  version: '2.0.0',
  description: 'LLM 驱动的 BOSS 直聘自动投递工具，全程本地运行',

  permissions: [
    'storage',        // chrome.storage.local / sync
    'tabs',           // 标签页导航与截图
    'scripting',      // 动态注入
    'sidePanel',      // 任务控制台
    'alarms',         // SW 保活
    'activeTab',
  ],

  host_permissions: [
    '*://*.zhipin.com/*',
    // LLM Base URL 由用户在配置页填写后，通过 chrome.permissions.request 动态申请
  ],

  background: { service_worker: 'src/background/index.ts', type: 'module' },

  content_scripts: [{
    matches: ['*://*.zhipin.com/*'],
    js: ['src/content/index.ts'],
    run_at: 'document_idle',
  }],

  action: { default_popup: 'src/popup/index.html' },
  options_page: 'src/options/index.html',
  side_panel: { default_path: 'src/sidepanel/index.html' },
});
```

**注意**：LLM 的 Base URL 不能写死在 `host_permissions` 里（用户地址千变万化），必须在用户保存配置时用 `chrome.permissions.request({ origins: [...] })` 动态申请。这一点漏了会导致 fetch 被 CORS 拦掉。

---

## 4. 核心类型契约

七个决策节点的输入输出是整个系统的骨架，必须先定型再写实现。

```ts
// src/shared/types.ts

/* ---------- 决策节点标识 ---------- */
export type DecisionNode = 'D1' | 'D2' | 'D3' | 'D4' | 'D5' | 'D6' | 'D7';

/* ---------- 统一决策结果包装 ---------- */
export interface DecisionResult<T> {
  node: DecisionNode;
  data: T;
  raw: string;          // LLM 原始返回，便于排查
  latencyMs: number;
  fromCache: boolean;
}

/* ---------- D1 岗位筛选 ---------- */
export interface D1Input {
  user_config: {
    job_keywords: string[];
    salary_min: number;
    experience_years: number;
    boss_active_filter: string[];
  };
  resume_summary: string;
  jobs: JobBrief[];      // 一次 3-5 个
}

export interface JobBrief {
  job_index: number;
  job_title: string;
  company_name: string;
  salary_range: string;  // 原文，如 "15-25K·14薪"
  city: string;
  boss_active: string;
  jd_text: string;
}

export interface D1Output {
  results: Array<{
    job_index: number;
    match: boolean;
    reason: string;
    confidence: number;  // 0-1
    salary_text?: string; // 薪资乱码/无法解析时，LLM 只读原文，交本地 adjudicateSalary 裁决
  }>;
}

/* ---------- D2 开场白 ---------- */
export interface D2Input {
  job: JobBrief;
  resume_facts: ResumeFacts;
  identity_type: 'intern' | 'fresh_graduate' | 'experienced';
}
export type D2Output = string;   // 开场白正文

/* ---------- D3 发送校验 ---------- */
export interface D3Input {
  screenshot: string;            // dataURL
  context: {
    bubble_count_before: number;
    opening_prefix: string;      // 开场白前 20 字
  };
}
export interface D3Output {
  sent: boolean;
  error_type: 'silent_blocked' | 'input_lost' | 'button_disabled' | 'unknown' | null;
}

/* ---------- D4 异常检测 ---------- */
export interface D4Input {
  screenshot: string;
  signal: string;                // 规则预检命中的信号描述
}
export interface D4Output {
  is_risk: boolean;
  type: 'login_expired' | 'captcha' | 'daily_limit' | 'false_alarm' | 'unknown';
  action: 'pause_and_notify' | 'terminate' | 'continue';
}

/* ---------- D5 标签切换 ---------- */
export interface D5Input {
  current_tag: string;
  stats: { scanned: number; matched: number; sent: number; skipped: number };
  available_tags: string[];
  user_config: { job_keywords: string[]; target_count: number; total_sent: number };
}
export interface D5Output {
  next_tag: string | null;
  reason: string;
}

/* ---------- D6 页面操作决策 ---------- */
export interface D6Input {
  screenshot: string;
  task: 'locate_filter' | 'locate_section' | 'confirm';
  page_state_hint?: string;
}
export interface D6Output {
  action: 'click' | 'input' | 'noop' | 'retry' | 'pause';
  target_text: string;      // 目标元素文字
  evidence_text: string;    // 视觉证据
}

/* ---------- D7 标签/分区定位 ---------- */
export interface D7Input {
  screenshot: string;
  available_tags: string[];
  current_tag: string;
}
export interface D7Output {
  found: boolean;
  current_label: string;
  next_label: string;
  bbox_frac: [number, number, number, number];  // 归一化包围盒
}
```

---

## 5. 固化 Workflow 编排器

### 5.1 节点定义

```ts
// src/background/workflow.ts

export enum WorkflowNode {
  INIT              = 'N0',
  NAVIGATE_LIST     = 'N1',
  SET_BOSS_FILTER   = 'N2',
  DISCOVER_JOBS     = 'N3',
  EXTRACT_JD        = 'N4',   // → D6（判定详情页动作）
  DECIDE_SCREEN     = 'N5',   // → D1
  GENERATE_OPENING  = 'N6',   // → D2
  SEND_MESSAGE      = 'N7',   // → D3（条件触发）
  POST_SEND_GUARD   = 'N8',
  RETURN_TO_LIST    = 'N9',
  CHECK_ANOMALY     = 'N10',  // → D4（条件触发）
  SWITCH_TAG        = 'N11',  // → D5 + D7（视觉定位）
  FINALIZE          = 'N12',
}

/** 节点顺序固化，不允许运行时变更 */
export const WORKFLOW: WorkflowNode[] = [
  WorkflowNode.INIT,
  WorkflowNode.NAVIGATE_LIST,
  WorkflowNode.SET_BOSS_FILTER,
  WorkflowNode.DISCOVER_JOBS,
  WorkflowNode.EXTRACT_JD,
  WorkflowNode.DECIDE_SCREEN,
  WorkflowNode.GENERATE_OPENING,
  WorkflowNode.SEND_MESSAGE,
  WorkflowNode.POST_SEND_GUARD,
  WorkflowNode.RETURN_TO_LIST,
  WorkflowNode.CHECK_ANOMALY,
  WorkflowNode.SWITCH_TAG,
  WorkflowNode.FINALIZE,
];
```

### 5.2 编排器骨架

```ts
export class WorkflowOrchestrator {
  constructor(
    private agent: DecisionNodeManager,
    private cs: ContentScriptBridge,
    private state: TaskStateMachine,
  ) {}

  async run(taskId: string) {
    await this.state.start(taskId);

    // N0：简历每轮强制从库重载
    const resume = await resumeRepo.getActive();
    const config = await configRepo.getDefault();

    await this.cs.navigateToList(config.job_keywords[0]);
    await this.cs.setBossFilters(config);   // N2

    while (!this.state.isDone()) {
      // N3：攒够一批候选
      const candidates = await this.cs.discoverJobs({ batchSize: 4 });
      if (candidates.length === 0) {
        const tag = await this.agent.switchTag(this.buildD5Input());   // D5
        if (!tag.data.next_tag) break;
        await this.cs.switchTag(tag.data.next_tag);
        continue;
      }

      // N4：逐个提取 JD（只读）
      const briefs: JobBrief[] = [];
      for (const c of candidates) {
        briefs.push(await this.cs.extractJD(c));
        await randomDelay(200, 500);
      }

      // N5 / D1：一次判断整批
      const screen = await this.agent.screenJobs({
        user_config: pickUserConfig(config),
        resume_summary: resume.summary,
        jobs: briefs,
      });

      for (const r of screen.data.results) {
        if (!r.match) { await this.state.skip(briefs[r.job_index], r.reason); continue; }

        const job = briefs[r.job_index];

        // N6 / D2
        const opening = await this.agent.generateOpening(job, resume);

        // N7（内部条件触发 D3）
        const sent = await this.cs.send(job, opening.data);

        // N8 发后守卫（在 CS 内部、导航之前完成）
        // N9 返回列表
        await this.state.record(job, opening.data, sent);
        await randomDelay(200, 500);
      }

      // N10：每 10 岗预检一次
      if (this.state.processed % 10 === 0) {
        const signal = await this.cs.precheckAnomaly();
        if (signal) {
          const shot = await captureTabScreenshot();
          const anomaly = await this.agent.detectAnomaly({ screenshot: shot, signal });  // D4
          if (anomaly.data.action === 'terminate') break;
          if (anomaly.data.action === 'pause_and_notify') { await this.state.pause(anomaly.data.type); return; }
        }
      }
    }

    await reporter.finalize(taskId);   // N12
  }
}
```

**编排器不允许出现的东西**：任何形如 `if (job.salary < config.salary_min) skip()` 的业务判断。它只负责"什么时候问 LLM"和"拿到答案后做什么"。

### 5.3 Service Worker 三重保活

MV3 的 SW 默认 30 秒无事件就被回收，长任务必须保活：

```ts
// src/background/keepalive.ts

// 策略 1：与 Content Script 保持 Port 长连接（最有效）
let port: chrome.runtime.Port | null = null;
chrome.runtime.onConnect.addListener(p => {
  port = p;
  p.onDisconnect.addListener(() => { port = null; });
});

// 策略 2：alarms 周期唤醒（最小周期 30 秒，兜底）
chrome.alarms.create('keepalive', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(() => { /* no-op，仅唤醒 */ });

// 策略 3：状态持久化（被回收也能恢复）
// 每个节点结束后写 tasks 表（原 task_state），SW 重启时读回并从断点继续
```

三条缺一不可：Port 覆盖正常运行，alarms 覆盖 Port 断开，持久化覆盖前两者都失效的极端情况。

---

## 6. LLM Agent 决策层

### 6.1 DecisionNodeManager

七个决策节点收敛在一个类里，对外只暴露七个方法。编排器不允许绕过它直接调 LLM。

```ts
// src/agent/decision-nodes.ts

export class DecisionNodeManager {
  constructor(
    private llm: LLMAdapter,
    private prompts: PromptManager,
    private parser: OutputParser,
    private cache: LLMCache,
  ) {}

  /** D1 岗位筛选 —— 批量，纯文本 */
  async screenJobs(input: D1Input): Promise<DecisionResult<D1Output>> {
    const t0 = performance.now();
    const { system, user } = this.prompts.buildD1(input);
    const raw = await this.llm.generate({ system, user, temperature: 0.2, maxTokens: 800 });
    const data = this.parser.parse<D1Output>(raw);
    this.assertD1(data, input.jobs.length);
    return { node: 'D1', data, raw, latencyMs: performance.now() - t0, fromCache: false };
  }

  /** D2 开场白 —— 带缓存，纯文本 */
  async generateOpening(job: JobBrief, resume: ResumeFacts): Promise<DecisionResult<string>> {
    const key = openingCacheKey(job, resume);
    const hit = await this.cache.get(key);
    if (hit) {
      const filled = fillPlaceholders(hit.skeleton, job, resume);
      if (isRelevant(filled, job)) {
        return { node: 'D2', data: filled, raw: hit.skeleton, latencyMs: 0, fromCache: true };
      }
      // 关联校验不过 → 回炉重生成
    }
    const t0 = performance.now();
    const { system, user } = this.prompts.buildD2(job, resume);
    const raw = await this.llm.generate({ system, user, temperature: 0.7, maxTokens: 500 });
    const text = raw.trim();
    await this.cache.set(key, text, 'D2');
    return { node: 'D2', data: text, raw, latencyMs: performance.now() - t0, fromCache: false };
  }

  /** D3 发送校验 —— 截图，仅 DOM 失败时调用 */
  async verifySend(input: D3Input): Promise<DecisionResult<D3Output>> {
    const t0 = performance.now();
    const { system, user } = this.prompts.buildD3(input.context);
    const raw = await this.llm.generateWithImage({ system, user, image: input.screenshot, temperature: 0 });
    const data = this.parser.parse<D3Output>(raw);
    return { node: 'D3', data, raw, latencyMs: performance.now() - t0, fromCache: false };
  }

  /** D4 异常检测 —— 截图，仅规则触发时调用 */
  async detectAnomaly(input: D4Input): Promise<DecisionResult<D4Output>> {
    const t0 = performance.now();
    const { system, user } = this.prompts.buildD4(input.signal);
    const raw = await this.llm.generateWithImage({ system, user, image: input.screenshot, temperature: 0 });
    const data = this.parser.parse<D4Output>(raw);
    return { node: 'D4', data, raw, latencyMs: performance.now() - t0, fromCache: false };
  }

  /** D5 标签切换 —— 纯文本，极少调用 */
  async switchTag(input: D5Input): Promise<DecisionResult<D5Output>> {
    const t0 = performance.now();
    const { system, user } = this.prompts.buildD5(input);
    const raw = await this.llm.generate({ system, user, temperature: 0.3, maxTokens: 200 });
    const data = this.parser.parse<D5Output>(raw);
    return { node: 'D5', data, raw, latencyMs: performance.now() - t0, fromCache: false };
  }

  /** D6 页面操作决策 —— 截图，筛选器/分区定位兜底 */
  async decidePageAction(input: D6Input): Promise<DecisionResult<D6Output>> {
    const t0 = performance.now();
    const { system, user } = this.prompts.buildD6(input);
    const raw = await this.llm.generateWithImage({ system, user, image: input.screenshot, temperature: 0 });
    const data = this.parser.parse<D6Output>(raw);
    return { node: 'D6', data, raw, latencyMs: performance.now() - t0, fromCache: false };
  }

  /** D7 标签/分区定位 —— 截图，D5 切标签时视觉定位入口 */
  async locateSectionTab(input: D7Input): Promise<DecisionResult<D7Output>> {
    const t0 = performance.now();
    const { system, user } = this.prompts.buildD7(input);
    const raw = await this.llm.generateWithImage({ system, user, image: input.screenshot, temperature: 0 });
    const data = this.parser.parse<D7Output>(raw);
    return { node: 'D7', data, raw, latencyMs: performance.now() - t0, fromCache: false };
  }

  /** D1 结果完整性校验：数量必须对得上，缺一个都不行 */
  private assertD1(out: D1Output, expected: number) {
    if (!out.results || out.results.length !== expected) {
      throw new LLMContractError(`D1 期望 ${expected} 条结果，实际 ${out.results?.length ?? 0} 条`);
    }
  }
}
```

### 6.2 结构化输出四级兜底解析

LLM 吐 JSON 这件事永远不能假设成功。四级兜底是硬性要求：

```ts
// src/agent/output-parser.ts

export class OutputParser {
  parse<T>(response: string): T {
    // 级别 1：直接 parse
    try { return JSON.parse(response) as T; } catch { /* 继续 */ }

    // 级别 2：markdown ```json 代码块
    const fenced = response.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (fenced) {
      try { return JSON.parse(fenced[1]) as T; } catch { /* 继续 */ }
    }

    // 级别 3：抓第一个 { 到最后一个 }
    const first = response.indexOf('{');
    const last = response.lastIndexOf('}');
    if (first !== -1 && last > first) {
      try { return JSON.parse(response.slice(first, last + 1)) as T; } catch { /* 继续 */ }
    }

    // 级别 4：D1 结构归一化（coerceD1Structure）
    // 对结果字段缺失（如缺 salary_text、results 数量不符）做默认值补齐与归一化，
    // 再由 assertD1 做最终数量校验
    if (isD1Like(response)) {
      try { return coerceD1Structure(response) as T; } catch { /* 继续 */ }
    }

    throw new LLMParseError('无法从 LLM 输出中解析出 JSON', response);
  }
}
```

解析失败的处理：捕获 `LLMParseError` → 在提示词尾部追加 `请只输出 JSON，不要任何解释文字` → 重试 1 次 → 仍失败则抛错暂停任务。

### 6.3 提示词管理

每个节点的提示词独立成文件，便于单独调优。共同约束写在 `PromptManager` 的公共前缀里：

```ts
// src/agent/prompt-manager.ts

const JSON_ONLY = '你必须只输出合法 JSON，不要输出任何解释、前言或 markdown 代码块标记。';

export class PromptManager {
  buildD1(input: D1Input) {
    return {
      system: D1_SYSTEM + '\n' + JSON_ONLY,
      user: JSON.stringify(input, null, 0),
    };
  }
  buildD2(job: JobBrief, resume: ResumeFacts) {
    return {
      system: D2_SYSTEM + identityStrategy(resume.identity_type),
      user: buildD2UserPrompt(job, resume),   // D2 输出是自然语言，不加 JSON_ONLY
    };
  }
  // D3 / D4 / D5 / D6 / D7 同理
}
```

D4 的提示词里必须硬编码一条误判排除说明：

```
注意：BOSS 直聘页面底部常驻一个 H3「安全提示」区块和一个 omnibus-slider 轮播广告，
这两者都不是风控弹窗。真正的风控只有「请按住滑块」「拖动滑块」「安全验证」三类文案。
```

### 6.4 截图采集

```ts
// src/agent/screenshot.ts
export async function captureTabScreenshot(tabId?: number): Promise<string> {
  const dataUrl = await chrome.tabs.captureVisibleTab({ format: 'jpeg', quality: 70 });
  return compressIfNeeded(dataUrl, 1024);  // 宽度压到 1024，控制 token
}
```

截图必须压缩。原图动辄 2-3MB，转 base64 后 token 消耗巨大，且会拖慢 D1/D3/D4/D7 视觉调用到 10 秒以上，直接击穿 30 秒预算。

---

## 7. LLM 传输层

### 7.1 统一接口

```ts
// src/llm/adapter.ts

export interface LLMConfig {
  protocol: 'openai' | 'anthropic' | 'gemini' | 'custom';
  baseUrl: string;
  apiKey: string;        // 运行时解密后传入，不落盘
  model: string;
  supportsVision: boolean;
  temperature: number;
  maxTokens: number;
  timeoutMs: number;
  customHeaders?: Record<string, string>;
}

export interface LLMAdapter {
  generate(req: TextRequest): Promise<string>;
  generateWithImage(req: ImageRequest): Promise<string>;
  ping(): Promise<boolean>;
}
```

四个 provider（openai / anthropic / gemini / custom）各自实现请求体转换，对上暴露同一个接口。切协议只改配置，不改任何决策层代码。

### 7.2 指数退避重试

```ts
const BACKOFF_MS = [2000, 5000, 10000];
const TOTAL_BUDGET_MS = 60000;

export async function callWithRetry<T>(fn: () => Promise<T>, onRetry?: (i: number) => void): Promise<T> {
  const start = Date.now();
  let lastErr: unknown;

  for (let i = 0; i <= BACKOFF_MS.length; i++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      if (isUnrecoverable(e)) throw e;             // 401 / 400 直接抛，不浪费退避
      if (i === BACKOFF_MS.length) break;
      const wait = BACKOFF_MS[i];
      if (Date.now() - start + wait > TOTAL_BUDGET_MS) break;
      onRetry?.(i + 1);
      await sleep(wait);
    }
  }
  throw new LLMUnavailableError('LLM 调用累计超过 1 分钟仍失败', lastErr);
}
```

`LLMUnavailableError` 一路上抛到编排器 → 任务暂停 → 侧边栏通知用户。**不允许在任何 catch 里悄悄 return 一个规则计算的结果。**

### 7.3 视觉能力降级

用户模型不支持视觉时（`supportsVision: false`），D1/D3/D4/D7 改为纯文本输入：把页面关键区域的 DOM 文本摘要传给 LLM。这是**输入形式**的降级，不是**决策主体**的降级——判断依然由 LLM 做。侧边栏日志需明确标注 `D3(text-mode)` 等。

### 7.4 模型能力上限（model-caps）

不同模型的能力上限差异巨大，`src/llm/model-caps.ts` 集中登记，调用前按模型查表兜底：

| 模型 | 能力 | 上限 |
|---|---|---|
| glm-4v-flash | 视觉 | max_tokens 硬上限 1024（代码请求 2000 会被裁断，D1 输出截断风险需接受） |
| doubao-seed-2-1-turbo-260628 | 文本 | 实测唯一真机跑通模型 |

视觉模型输出被截断时：D1 的 salary_text 等字段可能缺失，交由本地 `adjudicateSalary` / 归一化兜底，不阻塞流程。

---

## 8. Content Script 实现要点

### 8.1 选择器集中管理

```ts
// src/content/selectors.ts
export const SEL = {
  jobCard:        '.job-card-wrapper',
  jobArea:        '.job-area',          // 城市：只认这个元素
  jdText:         '.job-detail .text, .job-sec-text',
  chatInput:      '.chat-input',        // contenteditable DIV，不是 #chat-input
  sendButton:     'button.btn-send',
  filterBar:      '.filter-box',
  startChatBtn:   '.btn-startchat',
} as const;
```

### 8.2 Pointer 事件序列（铁律）

BOSS 的 React 组件监听的是 pointer 事件，只派发 `click` 点不动：

```ts
// src/content/event-utils.ts
export function clickWithPointerEvents(el: Element) {
  const opts = { bubbles: true, cancelable: true, composed: true } as const;
  el.dispatchEvent(new PointerEvent('pointerdown', opts));
  el.dispatchEvent(new MouseEvent('mousedown', opts));
  el.dispatchEvent(new PointerEvent('pointerup', opts));
  el.dispatchEvent(new MouseEvent('mouseup', opts));
  el.dispatchEvent(new MouseEvent('click', opts));
}
```

### 8.3 输入框填充（铁律）

```ts
export function fillChatInput(el: HTMLElement, text: string): boolean {
  el.focus();
  // 唯一允许的填充方式
  const ok = document.execCommand('insertText', false, text);
  el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }));
  return ok;
}
```

**禁止**：`el.textContent = text`、`el.innerText = text`、`(el as HTMLInputElement).value = text`。这三种写法不会触发 React 的受控更新，页面看着有字，实际状态是空的，发送按钮永远 disabled。

三级兜底：`execCommand` → 失败则 `CompositionEvent` 模拟输入法 → 再失败则键盘事件逐字符降级（限 30 字以内一次性输入）。

### 8.4 异常信号预检（只出信号）

```ts
// src/content/anomaly-signal.ts
export function precheckAnomaly(): string | null {
  const text = document.body.innerText;
  if (/重新登录|登录已过期/.test(text))       return 'suspected_login_expired';
  if (/请按住滑块|拖动滑块|安全验证/.test(text)) return 'suspected_captcha';
  if (/今日沟通次数已用完/.test(text))         return 'daily_limit_reached';
  return null;
}
```

注意函数名和返回值都是 `suspected_*`——它只报告"疑似"，**结论由 D4 给**。底部常驻的「安全提示」H3 不在匹配范围内，因为它的文案不含上述三类关键词。

### 8.5 发后守卫的执行位置

```ts
// src/content/sender.ts —— 顺序绝不能颠倒
async function afterSendSuccess(job: JobBrief) {
  await postSendGuard(job);          // 1. 三项写入，必须先做
  location.href = LIST_URL;          // 2. 才能导航
}
```

反过来写会导致页面卸载中断写入，下一轮重复投递同一岗位。这是最容易犯也最难排查的错误之一。

---

## 9. 关键工程约束清单

| # | 约束 | 所在文件 |
|---|---|---|
| 1 | 输入框只用 `execCommand('insertText')` | `event-utils.ts` |
| 2 | 点击派发完整 Pointer 序列 | `event-utils.ts` |
| 3 | 输入框选择器 `.chat-input`，发送键 `button.btn-send` | `selectors.ts` |
| 4 | 城市读 `.job-area`，禁 `indexOf` | `jd-extractor.ts` |
| 5 | URL 参数主路径（`jobType=` / `degree=`）+ 页面筛选器兜底 | `boss-filter.ts` |
| 6 | 发后守卫先于 `location.href` | `sender.ts` |
| 7 | 每步随机等待 200-500ms | 全局，`utils.randomDelay` |
| 8 | 简历每轮从 IndexedDB 重载 | `workflow.ts` |
| 9 | D1 必须批量，禁逐岗调用 | `decision-nodes.ts` |
| 10 | D3/D4 仅条件触发 | `workflow.ts` / `sender.ts` |
| 11 | LLM 输出必须过四级解析（含 D1 归一化） | `output-parser.ts` |
| 12 | LLM 失败按节点策略：D4/D5/D7 暂停，D1/D2/D3 跳过+提示+续跑，禁止静默规则降级 | `adapter.ts` / `workflow.ts` |
| 13 | 截图必须压缩到 1024 宽 | `screenshot.ts` |
| 14 | API Key 只以密文落盘 | `crypto.ts` |
| 15 | LLM Base URL 动态申请权限 | `LLMTab.tsx` |
| 16 | 单岗 60 秒超时熔断 | `workflow.ts` |
| 17 | 薪资本地裁决混合链路：可读文本 → parseSalaryRange；乱码 → D1 读 salary_text → adjudicateSalary | `salary.ts` / `decision-nodes.ts` |
| 18 | D2 差异化走单岗关联校验（批量回炉 enforceOpeningDiversity 可选） | `opening-diversity.ts` |

---

## 10. 30 秒预算的工程手段

| 手段 | 节省 |
|---|---|
| D1 批量 3-5 岗一次调用 | 单岗 LLM 调用从 1 次降到 0.2-0.5 次 |
| D2 骨架缓存 + 占位符替换 | 同类岗位第二次起 0 次调用 |
| D3/D4 条件触发 | 正常路径完全不产生视觉调用 |
| 截图压到 1024 宽 / JPEG 70 | 视觉调用延迟从 8-10s 降到 3-5s |
| D1 用 temperature 0.2 + maxTokens 800 | 减少无用输出，缩短生成时间 |
| JD 提取纯 DOM，不逐字解析薪资 | 可读文本走本地 parseSalaryRange，乱码才交 D1 读 salary_text 再 adjudicateSalary |
| 详情页与列表页并行预取 | 下一批候选在当前岗发送期间预加载 |

若实测仍超 30 秒，优先调的旋钮依次是：D1 批量大小（3→5）、D2 缓存命中率、模型换成更快的小模型跑 D1。

---

## 11. 开发环境

```bash
npm create vite@latest boss-zhipin-extension -- --template react-ts
cd boss-zhipin-extension
npm i -D @crxjs/vite-plugin@beta tailwindcss postcss autoprefixer vitest @types/chrome
npm i dexie zustand webextension-polyfill react react-dom
npx tailwindcss init -p

npm run dev     # 产出 dist/，chrome://extensions 加载已解压的扩展程序
npm run build   # 生产构建
npm run test    # 单测
```

调试要点：
- Service Worker 日志在 `chrome://extensions` → 该插件 → 「Service Worker」链接
- Content Script 日志在目标页面的 DevTools Console
- Side Panel 日志需右键 Side Panel → 检查
- IndexedDB 内容在任意页面 DevTools → Application → IndexedDB
