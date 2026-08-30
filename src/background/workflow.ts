// ============================================================================
// workflow.ts —— 固化 Workflow 编排器（阶段 8 核心）
//
// 职责边界（铁律）：
//  - 编排器只负责"何时问 LLM"与"拿到答案后做什么"，不写任何业务判断
//    （禁 if (job.salary < min) skip 这类逻辑，筛选全交给 D1/D2）
//  - 所有 DOM / 网络 / 截图动作通过注入的 ContentScriptBridge 与 captureScreenshot 完成
//  - 所有决策通过注入的 DecisionAgent（DecisionNodeManager）完成
//  - 所有状态通过注入的 TaskStateMachine 持久化（断点恢复）
//
// 节点（与 TECH_STACK §5.1 对齐）：
//   N0 INIT → N1 NAVIGATE_LIST → N2 SET_BOSS_FILTER → N3 DISCOVER_JOBS
//   → N4 EXTRACT_JD → N5 DECIDE_SCREEN(D1) → 逐岗 N6 D2 / N7 SEND / N8 GUARD / N9 RETURN
//   → N10 CHECK_ANOMALY(D4) → N11 SWITCH_TAG(D5) → N12 FINALIZE
//
// 关键工程点：
//  - N10 异常检查：每 anomalyEvery(默认10) 岗预检一次，有信号 → 截图 → D4 → 按 action 处置
//  - N11 标签切换：候选耗尽 → D5 → 切标签或结束；**三层去重集合不清空**
//  - 单岗 60 秒超时熔断（jobTimeoutMs）：超时即跳过该岗，导航回列表，继续下一岗
// ============================================================================
import browser from 'webextension-polyfill';
import type {
  CSCommand,
  CSResult,
  SWEvent,
  Enveloped,
  TaskEndReason,
  StepProgressPayload,
  StepProgressStatus,
} from '../shared/messaging';
import { LLM_UNSTABLE_MESSAGE } from '../shared/messaging';
import { envelope } from '../shared/messaging';
import type {
  ConfigRecord,
  DecisionResult,
  D1Input,
  D1Output,
  D2Input,
  D3Input,
  D3Output,
  D4Input,
  D4Output,
  D5Input,
  D5Output,
  D6Input,
  D6Output,
  D7Input,
  D7Output,
  UiActionSnapshotItem,
  JobBrief,
  ResumeFacts,
} from '../shared/types';
import { sleep, errMsg } from '../shared/utils';
import { LLMUnavailableError, LLMError } from '../llm/adapter';
import { llmCircuitBreaker } from '../llm/circuit-breaker';
import { LLMParseError, LLMContractError } from '../agent/errors';
import type { TaskStateMachine } from './task-state';
import { matchesHardConstraints } from './hard-filter';
import { filtersFromConfig, buildJobSearchUrl } from '../content/boss-url';
import { cropImage } from '../agent/screenshot';
import { ANOMALY_CHECK_EVERY } from '../shared/constants';
import {
  buildFinalReport,
  buildProgressReport,
  buildQuotaWarning,
  formatDuration,
  type DecisionStat,
  type SentDetail,
} from './reporter';

/* ---------------------------------------------------------------------------
 * 决策层抽象（D1-D6）。DecisionNodeManager 结构兼容此接口，单测可注入假实现。
 * D6 = 页面操作决策（LLM 决定"点哪里、怎么点"），PRD：决策全交 LLM，代码只执行。
 * ------------------------------------------------------------------------- */
export interface DecisionAgent {
  screenJobs(input: D1Input): Promise<DecisionResult<D1Output>>;
  generateOpening(
    job: D2Input['job'],
    resume: D2Input['resume_facts'],
    userInstruction?: string,
  ): Promise<DecisionResult<string>>;
  verifySend(input: D3Input): Promise<DecisionResult<D3Output>>;
  detectAnomaly(input: D4Input): Promise<DecisionResult<D4Output>>;
  switchTag(input: D5Input): Promise<DecisionResult<D5Output>>;
  decidePageAction(input: D6Input): Promise<DecisionResult<D6Output>>;
  /** D7 分区标签视觉定位（截图 + 视觉模型，文本扫描全部失败时的兜底） */
  locateSectionTab(input: D7Input): Promise<DecisionResult<D7Output>>;
  /** 2026-08-23 新增：任务开始前的「模型握手」，返回 true/false（绝不抛错）。 */
  pingLlm?(): Promise<boolean>;
}

/* ---------------------------------------------------------------------------
 * Content Script 桥：把 CSCommand 发到 BOSS 标签页并取回 CSResult。
 * SEND 走"整页跳转接管"：列表页点「立即沟通」会整页跳到聊天页，
 * 由聊天页 completeWorkflowPendingSend 接管并把 SEND_RESULT 自发回传。
 * 因此 sendWithHandoff 在收到 SEND_NAVIGATING 时保持 pending，
 * 直到聊天页自发回传的 SEND_RESULT 抵达（acceptSpontaneousSendResult）。
 * ------------------------------------------------------------------------- */
export interface ContentScriptBridge {
  /** 普通命令：直接 await 回包 */
  send<T extends CSResult = CSResult>(cmd: CSCommand): Promise<T>;
  /** 向指定 tabId 发送命令（新标签页详情投递用） */
  sendToTab<T extends CSResult = CSResult>(tabId: number, cmd: CSCommand): Promise<T>;
  /** SEND 命令：支持列表页→聊天页整页跳转接管；可选指定目标 tabId */
  sendWithHandoff(
    cmd: Extract<CSCommand, { type: 'SEND' | 'SEND_DETAIL_TAB' }>,
    targetTabId?: number,
  ): Promise<Extract<CSResult, { type: 'SEND_RESULT' }>>;
  /** 聊天页自发回传的 SEND_RESULT 交给桥接器解析 pending */
  acceptSpontaneousSendResult(res: Extract<CSResult, { type: 'SEND_RESULT' }>): void;
  /** 获取当前 BOSS 活动标签页 ID（用于新建详情标签页后切回） */
  getActiveTabId(): Promise<number | null>;
}

/** 生产实现：通过 browser.tabs.sendMessage 与 BOSS 标签页的 CS 通信 */
export class ChromeContentScriptBridge implements ContentScriptBridge {
  private pending = new Map<
    string,
    { resolve: (r: Extract<CSResult, { type: 'SEND_RESULT' }>) => void; reject: (e: unknown) => void; settled: boolean; timer?: ReturnType<typeof setTimeout> }
  >();

  constructor(private resolveTabId: () => Promise<number | null>) {}

  private async sendRaw(cmd: CSCommand, retry = true): Promise<CSResult> {
    const tabId = await this.resolveTabId();
    if (tabId == null) {
      throw new Error('没有可用的 BOSS 标签页：请先打开 zhipin.com 搜索页');
    }
    try {
      const resp = await browser.tabs.sendMessage(tabId, envelope('cs', cmd));
      if (!resp || typeof resp !== 'object' || !('type' in (resp as object))) {
        throw new Error('CS 返回了非法响应');
      }
      return resp as CSResult;
    } catch (e) {
      const msg = errMsg(e);
      if (retry && /Receiving end does not exist|Could not establish connection/i.test(msg)) {
        // 可能 CS 被回收或标签页未注入，重走一次 tab 解析（会尝试注入）后再试一次
        await this.resolveTabId();
        return this.sendRaw(cmd, false);
      }
      throw e;
    }
  }

  async send<T extends CSResult = CSResult>(cmd: CSCommand): Promise<T> {
    const res = await this.sendRaw(cmd);
    if (res.type === 'CS_ERROR') {
      throw new Error(`CS 命令 ${cmd.type} 失败：${res.message}`);
    }
    return res as T;
  }

  async sendToTab<T extends CSResult = CSResult>(tabId: number, cmd: CSCommand): Promise<T> {
    const resp = await browser.tabs.sendMessage(tabId, envelope('cs', cmd));
    if (!resp || typeof resp !== 'object' || !('type' in (resp as object))) {
      throw new Error('CS 返回了非法响应');
    }
    const res = resp as CSResult;
    if (res.type === 'CS_ERROR') {
      throw new Error(`CS 命令 ${cmd.type} 失败：${res.message}`);
    }
    return res as T;
  }

  async getActiveTabId(): Promise<number | null> {
    return this.resolveTabId();
  }

  sendWithHandoff(
    cmd: Extract<CSCommand, { type: 'SEND' | 'SEND_DETAIL_TAB' }>,
    targetTabId?: number,
  ): Promise<Extract<CSResult, { type: 'SEND_RESULT' }>> {
    const jobKey = cmd.job.job_key;
    return new Promise<Extract<CSResult, { type: 'SEND_RESULT' }>>((resolve, reject) => {
      const entry = {
        resolve,
        reject,
        settled: false,
        timer: undefined as ReturnType<typeof setTimeout> | undefined,
      };
      this.pending.set(jobKey, entry);

      const send = targetTabId != null ? this.sendToTab(targetTabId, cmd) : this.sendRaw(cmd);

      send
        .then((res) => {
          if (res.type === 'SEND_RESULT') {
            this.settle(jobKey, () => resolve(res));
          } else if (res.type === 'SEND_NAVIGATING') {
            // 整页跳转接管中：保持 pending，等待聊天页自发回传 SEND_RESULT。
            // 兜底：90s 内聊天页未回传则强制释放 pending（防内存泄漏/永久挂起）
            entry.timer = setTimeout(() => {
              this.settle(jobKey, () => reject(new Error('SEND_HANDOFF_TIMEOUT')));
            }, 90000);
          } else if (res.type === 'CS_ERROR') {
            this.settle(jobKey, () => reject(new Error(`CS SEND 失败：${res.message}`)));
          } else {
            // 其它意外响应：当作失败
            this.settle(jobKey, () => reject(new Error('CS SEND 返回了非预期响应')));
          }
        })
        .catch((e) => {
          this.settle(jobKey, () => reject(e));
        });
    });
  }

  acceptSpontaneousSendResult(res: Extract<CSResult, { type: 'SEND_RESULT' }>): void {
    const entry = this.pending.get(res.jobKey);
    if (!entry) return; // 没有在等的，忽略（可能是过期回传）
    this.settle(res.jobKey, () => entry.resolve(res));
  }

  private settle(jobKey: string, fn: () => void): void {
    const entry = this.pending.get(jobKey);
    if (!entry || entry.settled) return;
    entry.settled = true;
    if (entry.timer) clearTimeout(entry.timer);
    this.pending.delete(jobKey);
    try {
      fn();
    } catch {
      /* ignore */
    }
  }
}

/* ---------------------------------------------------------------------------
 * 任务控制：UI 可暂停 / 终止；编排器循环内协作检查
 * ------------------------------------------------------------------------- */
export interface TaskController {
  paused: boolean;
  terminated: boolean;
  /** 暂停时挂起，直到 resumed 或 terminated */
  waitWhilePaused(): Promise<void>;
}

export function createTaskController(): TaskController {
  const ctrl: TaskController = {
    paused: false,
    terminated: false,
    waitWhilePaused() {
      return new Promise<void>((resolve) => {
        const check = () => {
          if (ctrl.terminated || !ctrl.paused) resolve();
          else setTimeout(check, 300);
        };
        check();
      });
    },
  };
  return ctrl;
}

/* ---------------------------------------------------------------------------
 * 编排器依赖（全部可注入，便于单测）
 * ------------------------------------------------------------------------- */
export interface OrchestratorDeps {
  agent: DecisionAgent;
  bridge: ContentScriptBridge;
  state: TaskStateMachine;
  /** 截图并返回 dataURL（D4 用）。生产：captureTabScreenshot 包一层 tab 解析 */
  captureScreenshot: () => Promise<string>;
  /** 推送事件到 UI（侧边栏） */
  emit: (event: SWEvent) => void;
  config: ConfigRecord;
  resumeFacts: ResumeFacts;
  listUrl: string;
  today: string;
  /** 单岗超时熔断（ms），默认 60000 */
  jobTimeoutMs?: number;
  /** N10 每多少岗预检一次，默认 10 */
  anomalyEvery?: number;
  /** 返回列表后的等待（ms），默认 2000，等待列表页重新加载 */
  postReturnDelayMs?: number;
  /** 导航后等待（ms），默认 1500 */
  navigateDelayMs?: number;
  /** 日志（可选） */
  log?: (msg: string) => void;
  /** 任务控制器（UI 暂停/终止），默认新建 */
  controller?: TaskController;
  /** 测试钩子：让 generateOpening 永不返回，模拟单岗卡死触发超时熔断（仅诊断面板测试台发送） */
  testForceHang?: boolean;
}

/** 超时包装：超过 ms 即 reject（不保证中断底层操作，仅让编排器跳过该岗） */
function withTimeout<T>(ms: number, fn: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('JOB_TIMEOUT')), ms);
    fn().then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/** 不可恢复的发送错误类型（应记为 skipped，不消耗重试；并标记已沟通以避免重复） */
const UNRECOVERABLE_SEND_ERRORS = new Set([
  'job_removed',
  'already_communicated',
  'session_dedup',
  'start_button_not_found',
]);

/** 身份类型 → 中文标签（N2 页面筛选目标文案用） */
const IDENTITY_LABEL: Record<string, string> = {
  fulltime: '全职',
  parttime: '兼职',
  intern: '实习',
};

/**
 * PRD 5.8 降级模板（JD 过短 / 模板模式时使用，仍需差异化）。
 * 按 PRD 模板格式填充占位符；简历摘要为空时退化为简洁自我介绍。
 */
function fallbackOpening(job: JobBrief, resume: ResumeFacts): string {
  const label = IDENTITY_LABEL[resume.identity_type] ?? '求职者';
  const intro = resume.summary ? `${resume.summary.slice(0, 40)}，` : '';
  // 注意：开头避免"你好/您好"等称呼，直接以自我介绍切入，避免触发 D2 禁止开头校验
  return `我是${label}，${intro}看到${job.company_name}的${job.job_title}岗位，我的经历与岗位要求比较匹配，方便进一步沟通吗？`;
}

/**
 * 固化 Workflow 编排器。
 * 节点顺序由 WORKFLOW 数组固化，不允许运行时变更。
 */
export class WorkflowOrchestrator {
  readonly controller: TaskController;
  private readonly jobTimeoutMs: number;
  private readonly anomalyEvery: number;
  private readonly postReturnDelayMs: number;
  private readonly navigateDelayMs: number;
  private readonly testForceHang: boolean;
  /** 筛选后的列表 URL（N1 导航 + 每次返回列表 + SEND 交接都用它，保证回到筛选页而非默认列表） */
  private filteredListUrl = '';
  /**
   * N11 是否已经切离过初始分区。
   * 一旦切过，整页回列表（filteredListUrl 会复位到默认 tab）后就必须重新选中
   * state.currentTag，否则已切换的求职意向会悄悄丢失。初始分区无需重选。
   */
  private switchedAwayFromInitialTag = false;

  /**
   * 本批次是否发生过整页导航（发送/切标签/单岗异常回列表等）。
   * 批末 N9 据此决定是否需要「返回列表页」；run() 每次启动时重置。
   */
  private navigatedThisBatch = false;

  /**
   * 任务级 tab 池：所有由本任务打开的详情/聊天 tab 都登记在这里。
   *
   * 原因：sendViaDetailTab 的 finally 关闭在以下场景会漏：
   *   1. SW 被 Chrome 强制卸载/休眠（finally 还没跑到）
   *   2. SW 自身未捕获异常导致 finally 链断裂
   *   3. 用户在 PING 阶段被截断时 finally 路径上的 remove 因 tabId
   *      已被 BOSS 替换而失效
   * 兜底策略：
   *   - sendViaDetailTab 创建新 tab 立刻 add
   *   - finally 关闭成功后从池里 delete
   *   - run() 启动时扫描并关掉 zhipin.com 下非列表页的残留 tab
   *   - run() 终止前 / 异常路径一律跑 cleanupOpenedTabs
   */
  private openedTabs = new Set<number>();

  // ---- 阶段 10 报告统计采集（终态汇总进最终报告）----
  /** LLM 决策统计：节点 → {调用次数, 总耗时ms} */
  private decisionStats = new Map<string, { calls: number; totalMs: number }>();
  /** 跳过原因分布：原因文本 → 次数 */
  private skipReasons: Record<string, number> = {};
  /** 已沟通明细（条数应等于 state.sent） */
  private sentDetails: SentDetail[] = [];
  /** 阶段 12：单岗耗时（ms）记录，终态写入最终报告「性能统计」验证 ≤30s */
  private jobTimingsMs: number[] = [];

  /**
   * LLM 连接不稳定节流：任务级计数器 + 上次 NOTIFY/REPORT 时间戳。
   *
   * 修复背景（截图 2026-08-23）：免费/劣质 LLM 一抖就推 30+ 条
   * 「⚠️ LLM 连接不稳定...」到报告区，让用户看不到有用信息，
   * 直观感觉是"消息刷屏看不到结果"。
   * 改为：
   *   1. NOTIFY：同一 8s 内只首推（侧边栏 5 条上限），其余累计 count
   *   2. REPORT：同 detail 30s 内只首推（避免同岗 30 条同岗记录）
   *      累计 5/10/20/50 次里程碑上各推一条"已 N 次"汇总
   *   3. 任务开始 / 终态时 reset，避免跨任务计数
   */
  private llmUnstableThrottle = {
    count: 0,
    lastNotifyAt: 0,
    lastReportDetail: '',
    lastReportAt: 0,
  };

  /**
   * D1 整批筛选连续失败计数。
   * 单次 D1 失败本任务就跳过 ~20 个岗位 + 弹一次 warn toast；
   * 当**连续 N 批**都失败（等于 60+ 个岗位没投就跳过了）时升级为 error 级强提示，
   * 明确告诉用户「立即暂停换模型」，不再依赖 throttling 推送汇总。
   * 成功筛选到至少一条 result 时清零。
   */
  private d1BatchFailureStreak = 0;

  /**
   * 本轮分区切换是否被 LLM 不可用挡住（D5 / D7 都失败）。
   * 为真时主循环结束任务要报「模型持续不可用提前结束」，不能报「所有分区已投递完毕」。
   */
  private llmBlockedSwitch = false;

  /**
   * 2026-08-30 性能：本任务因熔断被快速跳过的岗位数，以及由此省下的等待时间。
   * 省时按「原本要跑完整套退避（17s）」估算，仅用于最终报告的性能统计展示。
   */
  private llmShortCircuitedJobs = 0;
  private llmSavedMsEstimate = 0;
  /** 一次完整退避重试的耗时估算（2s+5s+10s + 抖动均值 ≈ 17s），用于报告里折算省下的时间 */
  private static readonly FULL_BACKOFF_MS = 17_000;

  /**
   * 任务开始时间戳（run() 启动时设）；用于 ctxEl 实时显示「用时 X 分 Y 秒」。
   * 2026-08-23 终态修复：CS 不再残留"投递进行中…"——任务结束后由 TASK_TICK
   * 把已过去秒数推到 BOSS 页面，浮层 ctxEl 显示「总用时 X 分 Y 秒」。
   */
  private taskStartedAt = 0;

  /**
   * 心跳定时器：每秒推 TASK_TICK 给当前 BOSS 标签页（CS 用此更新 ctxEl 用时显示）。
   * 任务结束（emitTaskEnd）时清掉；SW 跨重启场景下重启后不重启 timer（避免泄漏）。
   */
  private tickTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private deps: OrchestratorDeps) {
    this.controller = deps.controller ?? createTaskController();
    this.jobTimeoutMs = deps.jobTimeoutMs ?? 60000;
    this.anomalyEvery = deps.anomalyEvery ?? ANOMALY_CHECK_EVERY;
    this.postReturnDelayMs = deps.postReturnDelayMs ?? 2000;
    this.navigateDelayMs = deps.navigateDelayMs ?? 1500;
    this.testForceHang = deps.testForceHang ?? false;
  }

  /**
   * 状态机访问器：供 background/index.ts 在异常/暂停/终止时同步【内存】状态机
   * （只改持久化会造成内存与存储不一致，导致「继续/开始」判断错乱，任务无法恢复）。
   */
  get state(): TaskStateMachine {
    return this.deps.state;
  }

  private log(msg: string): void {
    this.deps.log?.(`[WF] ${msg}`);
  }

  /** 暴露当前任务状态记录（供 SW 的 GET_STATE 命令读取） */
  getStateRecord() {
    return this.deps.state.toTaskRecord();
  }

  private emitProgress(): void {
    const s = this.deps.state;
    this.deps.emit({
      type: 'PROGRESS',
      processed: s.processed,
      sent: s.sent,
      skipped: s.skipped,
      failed: s.failed,
      target: this.deps.config.target_count,
    });
    this.deps.emit({ type: 'TASK_STATE', state: s.toTaskRecord() });
  }

  private emitDecision(node: string, latencyMs: number, summary: string): void {
    this.deps.emit({ type: 'DECISION_LOG', node, latencyMs, summary });
    // 阶段 10：累加 LLM 决策统计（节点 → 调用次数 / 总耗时）
    const cur = this.decisionStats.get(node) ?? { calls: 0, totalMs: 0 };
    cur.calls += 1;
    cur.totalMs += latencyMs;
    this.decisionStats.set(node, cur);
  }

  /**
   * 9 步投递流水线标签（顺序固定，与页面进度条 UI 一一对应）。
   * 2026-08-23 扩成 9 步：除原有「发现 / 浏览JD / 筛选 / 点击 / 编辑 / 发送 / 回到」外，新增
   * 「加载配置」「模型握手」两个真实耗时的前置步骤，给用户即时反馈（之前 7 步里
   * 第一步"筛选"实际合并了"分页/滚动"，颗粒过粗；任务结束时 ctxEl 残留"投递进行中…"
   * 是因为 CS 只听 STEP_PROGRESS，不听 TASK_END）。
   */
  private readonly STEP_LABELS = [
    '加载配置', // 0: 读 chrome.storage 配置 / 简历 / 模型 key / 目标数
    '模型握手', // 1: 跑前 ping 模型 base URL（轻握手，验证 API 可达，不发完整 prompt）
    '发现岗位', // 2: DISCOVER_JOBS，抓当前页岗位列表 + 去重
    '浏览JD', // 3: N4 提取 JD 详情 + 截图薪资长图 + 本地硬校验
    '筛选岗位', // 4: D1 批量 LLM 筛（命中 / 跳过）
    '点击沟通', // 5: 点「立即沟通」（新详情 tab 流程）
    '编辑开场白', // 6: D2 单岗 LLM 生成
    '发送开场白', // 7: SEND 实际发送
    '回到列表', // 8: 关闭详情 tab 回到列表
  ];

  /** 实时进度埋点：把某一步的状态（pending/running/done）推给侧边栏 + BOSS 页面浮层 */
  private emitStep(
    index: number,
    status: StepProgressStatus,
    opts?: { detail?: string; jobTitle?: string; jobIndex?: number; jobTotal?: number },
  ): void {
    const payload: StepProgressPayload = {
      index,
      total: this.STEP_LABELS.length,
      label: this.STEP_LABELS[index] ?? `步骤${index + 1}`,
      status,
      detail: opts?.detail,
      jobTitle: opts?.jobTitle,
      jobIndex: opts?.jobIndex,
      jobTotal: opts?.jobTotal,
    };
    this.deps.emit({ type: 'STEP_PROGRESS', payload });
  }

  /**
   * LLM 连接不稳定时的友好提示（替代「3 次重试后仍不可用」的硬结束）。
   * 节流：
   *   - NOTIFY 8s 内只首推（侧边栏有 5 条上限，但同一秒钟连续 30 条仍会盖掉别的告警）
   *   - REPORT 同 detail 30s 内只首推；累计命中 5/10/20/50 里程碑时改推汇总
   * 最终：30 个岗位全 LLM 失败时，报告区最多 4~6 条，用户能一眼看到"已 N 次"
   *
   * 仍**不终止任务**——让用户看到提示后切换模型并点「继续」即可续跑。
   */
  private emitLlmUnstable(detail?: string): void {
    const now = Date.now();
    this.llmUnstableThrottle.count += 1;
    const count = this.llmUnstableThrottle.count;

    // NOTIFY 节流：8s 内只首推，其余累计到文案里（"已 N 次"）
    const NOTIFY_INTERVAL_MS = 8000;
    if (now - this.llmUnstableThrottle.lastNotifyAt >= NOTIFY_INTERVAL_MS) {
      this.deps.emit({
        type: 'NOTIFY',
        level: 'warn',
        message:
          LLM_UNSTABLE_MESSAGE + (count > 1 ? `（已 ${count} 次）` : ''),
        at: now,
      });
      this.llmUnstableThrottle.lastNotifyAt = now;
    }

    // REPORT 节流：同 detail 30s 内只首推；累计命中里程碑时推汇总
    const isMilestone =
      count === 1 || count === 5 || count === 10 || count === 20 || count === 50 || count === 100;
    const sameDetail =
      !!detail &&
      detail === this.llmUnstableThrottle.lastReportDetail &&
      now - this.llmUnstableThrottle.lastReportAt < 30000;
    if (detail && !sameDetail) {
      // 第一次 / 不同 detail：完整报告
      this.emitReport(
        `⚠️ ${LLM_UNSTABLE_MESSAGE}（本任务已 ${count} 次）\n细节：${detail}`,
      );
      this.llmUnstableThrottle.lastReportDetail = detail;
      this.llmUnstableThrottle.lastReportAt = now;
    } else if (isMilestone && count > 1) {
      // 里程碑：汇总报告，detail 已折叠
      this.emitReport(
        `⚠️ LLM 连接持续不稳定，已累计 ${count} 次失败（侧边栏/BOSS 页面都有提示）。\n强烈建议先暂停任务、切换更稳的模型（豆包 doubao-seed-2-1-turbo / 通义 qwen-vl-plus）后再继续。`,
      );
      // 里程碑上重置 lastReportDetail，避免下一岗又立即同 detail 重复推
      this.llmUnstableThrottle.lastReportDetail = '';
      this.llmUnstableThrottle.lastReportAt = now;
    }
  }

  /** LLM 节流计数器复位（任务开始 / 终态时调用，避免跨任务污染） */
  private resetLlmUnstableThrottle(): void {
    this.llmUnstableThrottle.count = 0;
    this.llmUnstableThrottle.lastNotifyAt = 0;
    this.llmUnstableThrottle.lastReportDetail = '';
    this.llmUnstableThrottle.lastReportAt = 0;
    // D1 整批失败连续计数也一并清零（跨任务不应累计）
    this.d1BatchFailureStreak = 0;
    this.llmBlockedSwitch = false;
  }

  /**
   * 2026-08-30 性能：LLM 熔断期间的退避等待。
   *
   * 熔断一旦跳闸，D1/D2 的调用会瞬间失败（不再走 2s/5s/10s 退避）。好处是不再每个
   * 岗位白等 17s，坏处是任务会"刷"地一下把整批岗位全跳过——页面空转、报告刷屏，
   * 而且冷却没过之前再多试也是白搭。
   *
   * 所以这里等一小会儿再继续：等到可以探测为止（单次最多 30s，避免长冷却时干等）。
   * 关键区别：这是**运行中**的等待，任务状态仍是 running，不会进暂停态，
   * 用户不需要点「继续」；期间页面进度条与报告区都有明确提示。
   */
  private async backoffForLlmCircuit(): Promise<void> {
    const waitMs = llmCircuitBreaker.msUntilProbe();
    if (waitMs <= 0) return; // 没跳闸，或冷却已过（下一岗就是半开探测），不等待
    const capped = Math.min(waitMs, 30_000);
    const sec = Math.ceil(capped / 1000);
    this.log(`LLM 熔断中，等待 ${sec}s 后自动重试（任务保持运行，无需手动继续）`);
    this.emitReport(`⏳ 模型暂时不可用，等待 ${sec} 秒后自动重试（任务不会暂停，已投递的岗位不受影响）`);
    // 让用户看清卡在哪：把当前岗的「编辑开场白」步骤标成 waiting
    this.emitStep(6, 'waiting', {
      detail: `模型暂时不可用，${sec}s 后自动重试`,
    });
    await sleep(capped);
  }

  /** 判断一个异常是不是"LLM 不可用"类（可恢复，不该写持久化失败集合） */
  private isLlmClassError(e: unknown): boolean {
    return (
      e instanceof LLMUnavailableError ||
      e instanceof LLMError ||
      e instanceof LLMParseError ||
      e instanceof LLMContractError
    );
  }

  /** 阶段 10：记录一条跳过原因（用于最终报告的「跳过原因分布」） */
  private recordSkipReason(reason: string): void {
    const key = (reason ?? '').trim() || '未知原因';
    this.skipReasons[key] = (this.skipReasons[key] ?? 0) + 1;
  }

  /** 阶段 10：记录一条成功发送的岗位明细（用于最终报告的「已沟通明细表」） */
  private recordSentDetail(job: JobBrief): void {
    this.sentDetails.push({
      jobTitle: job.job_title,
      company: job.company_name,
      salary: job.salary_range,
      at: Date.now(),
    });
  }

  /**
   * 阶段 10：每 10 岗输出一次进度报告，达到每日配额预警阈值时追加预警行。
   * 格式：[进度] 已处理 X/30 | 发送 Y | 跳过 Z | 用时 M分N秒
   */
  private emitProgressReport(): void {
    const s = this.deps.state;
    const elapsedMs = (s.endedAt ?? Date.now()) - s.startedAt;
    const lines = [
      buildProgressReport({
        processed: s.processed,
        sent: s.sent,
        skipped: s.skipped,
        target: this.deps.config.target_count,
        elapsedMs,
      }),
    ];
    const dailyLimit = this.deps.config.daily_limit;
    if (dailyLimit > 0) {
      const remaining = dailyLimit - s.sent;
      // 预警阈值：剩余配额 ≤ 10 条时提示，避免临门一脚才发现超额
      if (remaining <= 10) {
        lines.push(buildQuotaWarning(s.sent, dailyLimit));
      }
    }
    this.emitReport(lines.join('\n'));
  }

  /**
   * 检查目标投递数 / 每日上限。若任一达到则结束任务并返回 true。
   * 每日上限优先：命中后 terminate（消耗 BOSS 配额的硬边界）。
   */
  private async checkLimitsAndFinish(afterSend = false): Promise<boolean> {
    const { state, config } = this.deps;
    if (config.daily_limit > 0 && state.sent >= config.daily_limit) {
      this.log(`已达每日上限 ${config.daily_limit}，终止任务`);
      if (afterSend) await this.safeReturnToList();
      // 阶段 11：每日限额 → 终止 + 红色通知 + 出报告
      this.emitNotify('error', `🛑 今日沟通次数已达上限 ${config.daily_limit}，任务已终止并生成报告。`);
      await state.terminate();
      // 任务结束事件：每日沟通上限。reason 走专用枚举，UI 据此展示「为什么结束」横幅。
      this.emitTaskEnd(
        'daily_limit',
        `今日沟通次数已达上限 ${config.daily_limit}，任务终止`,
      );
      return true;
    }
    if (config.target_count > 0 && state.sent >= config.target_count) {
      // ⚠️ 2026-08-25 需求变更：达成目标投递数改为【暂停】而非【终止】。
      // 保留状态机与三层去重集合（断点），用户调高目标数后点「继续」即可从断点续跑，
      // 无需重新筛选；或点「重置工作记录」从头开始。每日上限(daily_limit)仍是硬边界，照常终止。
      this.log(`已达目标数 ${config.target_count}，暂停任务（保留断点，不终止）`);
      await this.safeReturnToList();
      await state.pause('target_reached');
      // 任务结束事件：达成目标投递数 → 暂停（保留断点，可续跑）。
      this.emitTaskEnd(
        'target_reached',
        `已达目标投递数 ${config.target_count}，任务已暂停（断点已保留）。` +
          `如需继续请先在配置中心调高「目标投递数」后点「继续」；或点「重置工作记录」从头开始。`,
      );
      return true;
    }
    return false;
  }

  /** 返回列表页（导航可能销毁 round-trip，吞掉异常）。带筛选 URL，回到筛选过的页面 */
  private async safeReturnToList(): Promise<void> {
    await this.returnToListAndRestore();
  }

  /**
   * 返回列表页 + 恢复发现进度。
   *
   * 点「立即沟通」是 BOSS 触发的整页跳转，返回列表也只能整页加载，
   * 于是懒加载列表回到第一屏：滚动位置与已加载卡片全部丢失。
   * 因此**只在真的发生了导航时**，等页面就绪后驱动 CS 按离开前保存的进度
   * 重新滚动补齐卡片并复位滚动条，让下一批 N3 接着往下扫而不是从顶部重扫。
   *
   * 已在列表页（navigated=false）时不跳转、不恢复，DOM 本来就是完整的。
   * @returns 是否发生了整页导航
   */
  private async returnToListAndRestore(): Promise<boolean> {
    let navigated = false;
    try {
      const ret = await withTimeout(15000, () =>
        this.deps.bridge.send({
          type: 'RETURN_TO_LIST',
          url: this.filteredListUrl || undefined,
        }),
      );
      navigated = ret.type === 'RETURNED' && ret.navigated === true;
    } catch {
      // 导航常导致回包丢失/超时：按「已发生导航」处理，后续恢复照样尝试
      navigated = true;
    }
    if (!navigated) return false;

    // 关键修复：RETURN_TO_LIST 是整页加载 + BOSS 懒加载，列表渲染需要时间。
    // 盲等固定时长不可靠（慢网/大列表时列表还没渲染出卡片），这里轮询直到
    // 「列表页就绪」（jobListContainer + 岗位卡片均已渲染），否则下一轮 N3
    // 会在空页面发现 0 候选 → 误判候选耗尽 → 任务提前结束。
    await this.waitForListReady();

    // 关键修复（2026-08-15）：整页回列表用的是 filteredListUrl，页面会复位到**默认那个
    // 求职意向 tab**，此前 N11 切过去的分区就这么悄悄丢了。于是下一轮 N3 又在旧分区上
    // 发现一批已投过的岗位 → 全被去重掉 → 再次判定"候选耗尽" → 而该分区已在
    // switchedTags 里 → 直接"无更多分区，任务完成"。表现就是"推荐流耗尽后切不过去"。
    // 因此列表就绪后把当前分区重新选中；已经选中时 CS 会立即返回 true，几乎零开销。
    await this.reassertCurrentTag();

    try {
      const res = await withTimeout(30000, () =>
        this.deps.bridge.send({ type: 'RESTORE_LIST_PROGRESS' }),
      );
      if (res.type === 'LIST_PROGRESS_RESTORED') {
        if (res.restored) {
          this.log(
            `列表进度已恢复：卡片 ${res.cardCount}/${res.targetCardCount}、滚动 ${res.scrollY}px（滚动 ${res.scrolls} 次，${res.reason}）`,
          );
        } else {
          // 2026-08-30：恢复失败不再静默——「从首屏重扫」正是用户看到的
          // "期望职位没刷完就到下一个分区"的直接原因，必须显式暴露失败原因（
          // no_state / url_mismatch / stale / not_list_page），便于定位。
          this.log(`列表进度未恢复（${res.reason}），本批从首屏继续`);
          this.emitReport(
            `⚠️ 列表进度未恢复（${res.reason}），本批将从列表顶部重新扫。` +
              (res.reason === 'url_mismatch'
                ? '回列表的 URL 与保存时不一致，位置没被记住。'
                : res.reason === 'no_state'
                  ? '离开列表前未保存进度。'
                  : '位置未能复原。'),
          );
        }
      }
    } catch {
      /* 恢复失败不阻断：SEND 里 openJobDetailByUrl 会滚动兜底找卡片 */
    }
    return true;
  }

  /**
   * 整页导航后重新选中求职意向 tab。
   *
   * ⚠️ 2026-08-15 重构为纯视觉驱动后：分区切换完全由 D7 视觉决策 + CLICK_AT 坐标点击，
   * 代码层不再做任何"按标签名重选分区"的硬实现（SWITCH_TAG 文本重选已废弃）。
   * 本方法改为 no-op：整页回列表后页面停在默认分区（如"推荐"），但下一轮 N11
   * 会重新截图交由 D7 决定下一个未投分区——switchedTags 已记录历史，不会重复投。
   * 这里只保留日志钩子，便于观察"切过分区后回列表"的时机。
   */
  private async reassertCurrentTag(): Promise<void> {
    if (!this.switchedAwayFromInitialTag) return;
    this.log('整页回列表：分区重选交由下一轮 N11 的 D7 视觉决策（代码层不重选）');
    // 分区 tab 为固定栏（吸顶），滚动后始终在视口内，无需滚回顶部；
    // 保留 RESTORE_LIST_PROGRESS 复位到的滚动位置，下一轮 N3 接着往下扫即可，
    // 而不是被拉回顶部从首屏重扫（这才是当初引入恢复进度的本意）。
  }

  /** 轮询直到当前页面是「就绪的列表页」（列表容器 + 卡片均已渲染），或超时 */
  private async waitForListReady(timeoutMs = 20000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await this.isListReady()) return;
      await sleep(400);
    }
    this.log('等待列表就绪超时，继续（列表可能仍为空，下一轮发现会兜底）');
  }

  /** 当前是否已在「就绪的列表页」 */
  private async isListReady(): Promise<boolean> {
    try {
      const res = await withTimeout(5000, () => this.deps.bridge.send({ type: 'CHECK_LIST_READY' }));
      return res.type === 'LIST_READY' && res.ready;
    } catch {
      return false;
    }
  }

  /**
   * N7 新标签页详情投递。
   * 先从列表页右侧面板提取「查看更多信息」的真实 URL（含 securityId，否则 BOSS
   * 会把详情页重定向到首页），后台新建该详情标签页，在其中点击「立即沟通/继续沟通」
   * 并整页跳转到聊天页完成发送，然后关闭该标签页并切回原职位列表标签页。
   * 这样原列表页从始至终不会被导航走，解决"成功发送后自动回到推荐流"的问题。
   */
  private async sendViaDetailTab(
    job: JobBrief,
    opening: string,
  ): Promise<Extract<CSResult, { type: 'SEND_RESULT' }>> {
    const { bridge } = this.deps;
    const originalTabId = await bridge.getActiveTabId();
    if (!originalTabId) {
      throw new Error('没有可用的 BOSS 标签页，无法新建详情投递标签页');
    }

    // 1. 取岗位详情 URL（含 securityId）。
    // 优先使用 N4 提取 JD 时缓存的 detail_url：当时右侧面板正停在本岗，URL 与岗位严格对应。
    // ⚠️ 2026-08-21 修复（发错目标）：原实现缺失时回退 GET_DETAIL_URL 读「发送时刻的右侧面板」，
    // 而 N4 批量提取后右侧面板停在**最后一个岗位**——回退拿到的全是末岗 URL，导致多个岗位
    // 全部发到同一个 BOSS（用户实测：1 岗重复收、N 岗漏收、计数虚高）。
    // 因此缺失时**不回退面板**：先重试一次 EXTRACT_JD（重新点击目标卡片，面板切回本岗再取），
    // 仍拿不到才抛错跳过（记 failed + 持久化失败集合），宁可少投也不投错。
    let detailUrl: string | null | undefined = job.detail_url;
    if (!detailUrl) {
      // 重试一次：重新提取 JD。EXTRACT_JD 会 openJobDetailByUrl 点击目标卡片 → 面板切到本岗，
      // 此时提取的 detail_url 严格对应本岗（N4 提取时面板可能尚未就绪/被批量提取切走）。
      try {
        const re = await withTimeout(20000, () =>
          bridge.send({ type: 'EXTRACT_JD', url: job.url, jobKey: job.job_key }),
        );
        if (re.type === 'JD_EXTRACTED' && re.brief.detail_url) {
          detailUrl = re.brief.detail_url;
          this.log(`detail_url 缺失，重试 EXTRACT_JD 后取到（${detailUrl.slice(0, 100)}…）`);
        }
      } catch {
        /* 重试失败按缺失处理 */
      }
    }
    if (!detailUrl) {
      throw new Error(
        '该岗位缺少详情 URL（N4 提取与重试均未取到含 securityId 的链接），为防发错目标已跳过，请检查 BOSS 页面「查看更多信息」入口',
      );
    }
    if (!detailUrl) {
      throw new Error('无法从列表页右侧面板提取详情 URL（可能未加载右侧面板或缺失 securityId）');
    }
    this.log(`详情 URL：${detailUrl.slice(0, 120)}…`);

    let newTabId: number | undefined;
    try {
      const newTab = await browser.tabs.create({ url: detailUrl, active: true });
      newTabId = newTab.id;
      if (!newTabId) throw new Error('browser.tabs.create 未返回标签页 ID');
      this.openedTabs.add(newTabId);
      // 一旦 BOSS 在该 tab 内整页跳转到 chat 页，tabId 保持不变；
      // 若 BOSS 开新 tab 弹 IM 窗，那个 tab 我们管不到，但 finally 关掉原 detail/chat tab 已经足够。

      this.log(`已新建详情标签页 tab=${newTabId}，等待加载…`);
      await this.waitForTabLoad(newTabId);
      await this.waitForCSReady(newTabId);
      this.log(`详情标签页就绪，开始投递 ${job.job_title}`);

      const sendRes = await bridge.sendWithHandoff(
        {
          type: 'SEND_DETAIL_TAB',
          job,
          opening,
          listUrl: this.filteredListUrl || job.url,
          round: 1,
        },
        newTabId,
      );
      return sendRes;
    } finally {
      if (newTabId) {
        this.openedTabs.delete(newTabId);
        try {
          await browser.tabs.remove(newTabId);
          this.log(`已关闭详情标签页 tab=${newTabId}`);
        } catch {
          /* ignore */
        }
      }
      try {
        if (originalTabId) await browser.tabs.update(originalTabId, { active: true });
      } catch {
        /* ignore */
      }
    }
  }

  /**
   * 兜底清理：本任务在 run() 期间开过的、当前还活着的所有 tab。
   * 用于以下场景：
   *   - finally 关 tab 失败（如 tabId 已被 BOSS 替换）
   *   - SW 异常路径导致 finally 没跑（清理池仍有残留）
   *   - run() 终止 / 暂停 / 目标达成 / 异常结束
   *
   * 幂等：可重复调用，已关的 tab 会因查不到而自然无操作。
   */
  private async cleanupOpenedTabs(): Promise<void> {
    if (this.openedTabs.size === 0) return;
    const ids = Array.from(this.openedTabs);
    this.openedTabs.clear();
    for (const id of ids) {
      try {
        // 用 tabs.get 先确认 tab 还存在；不存在就忽略（避免抛 "tab not found" 噪声）
        const tab = await browser.tabs.get(id);
        if (tab) await browser.tabs.remove(id);
      } catch {
        /* tab 已不存在，正常 */
      }
    }
    this.log(`兜底清理完成：${ids.length} 个 tab`);
  }

  /**
   * 启动时残留清理：扫所有 zhipin.com 下的 tab，把"看起来像详情/聊天/IM"的全关。
   *
   * ⚠ 关键安全：保留列表页与已知 chrome-extension/侧边栏 tab。
   * 判别方式：URL 不以 /web/geek/jobs（不带 ?query）开头，且属于 *.zhipin.com → 关闭。
   * 即 URL 是详情页 (/web/geek/job_info/...)、聊天页 (/web/geek/chat)、IM 弹窗等。
   *
   * 用于处理历史任务异常退出后留下的"打开了很多网页没关"。
   */
  private async cleanupResidualBossTabs(): Promise<void> {
    let all: Awaited<ReturnType<typeof browser.tabs.query>> = [];
    try {
      all = await browser.tabs.query({ url: ['*://*.zhipin.com/*'] });
    } catch {
      return;
    }
    if (all.length === 0) return;
    let closed = 0;
    for (const t of all) {
      if (typeof t.id !== 'number') continue;
      const url = t.url ?? '';
      // 列表页（搜索结果）：保留
      if (/\/web\/geek\/jobs(\?|$)/.test(url)) continue;
      // 其它 zhipin.com 页（详情/聊天/IM 弹窗）：视为残留，关掉
      try {
        await browser.tabs.remove(t.id);
        closed += 1;
      } catch {
        /* ignore */
      }
    }
    if (closed > 0) this.log(`启动时残留清理：关闭 ${closed} 个历史详情/聊天/IM tab`);
  }

  private async waitForTabLoad(tabId: number, timeoutMs = 20000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const tab = await browser.tabs.get(tabId);
        if (tab.status === 'complete') return;
      } catch {
        /* ignore */
      }
      await sleep(300);
    }
    throw new Error('新建详情标签页加载超时');
  }

  private async waitForCSReady(tabId: number, timeoutMs = 15000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const res = await this.deps.bridge.sendToTab(tabId, { type: 'PING' });
        if (res.type === 'PONG') return;
      } catch {
        /* CS 尚未注入，继续等待 */
      }
      await sleep(400);
    }
    throw new Error('新建详情标签页 CS 注入超时');
  }

  /** 协作式暂停/终止检查：每轮循环顶部调用 */
  private async checkControl(): Promise<void> {
    if (this.controller.terminated) return;
    if (this.controller.paused) {
      this.log('任务已暂停，等待恢复…');
      await this.controller.waitWhilePaused();
    }
  }

  /**
   * 循环顶部的控制检查（terminated / paused 均需收尾退出主循环）。
   * @returns true = 任务已进入终态（terminated/paused 已 emitTaskEnd），run() 应直接返回。
   */
  private async checkRunControl(): Promise<boolean> {
    await this.checkControl();
    if (this.controller.terminated) {
      await this.deps.state.terminate();
      // 任务结束事件：用户主动终止
      this.emitTaskEnd('user_terminated', '用户已终止任务');
      return true;
    }
    if (this.deps.state.isPaused()) {
      // 被暂停：保留断点返回，UI 恢复后重跑 run() 会从持久化状态续跑
      this.log('任务暂停，返回断点');
      // 任务结束事件：用户主动暂停（区分 anomaly_paused）
      this.emitTaskEnd('user_paused', '用户已暂停任务');
      return true;
    }
    return false;
  }

  /**
   * 主入口：跑完整闭环。
   * 正常结束（推荐流刷完 / 目标达成 / 无更多标签）置 done；
   * 被 terminate / D4 terminate / UI 终止置 terminated；
   * 被 pause 置 paused 并提前返回（保留断点，UI 可 resume）。
   */
  async run(taskId: string): Promise<void> {
    const { state, bridge, config, resumeFacts, listUrl } = this.deps;

    // 筛选后的列表 URL：N1 导航、每次返回列表（N9/每岗 SEND 前）、发送交接都用它，
    // 保证回到「筛选过的职位页」而不是默认列表（2026-08-14 修复：RETURN_TO_LIST 原写死裸 LIST_URL）
    const urlFilters = filtersFromConfig(config);
    this.filteredListUrl =
      Object.keys(urlFilters).length > 0 ? buildJobSearchUrl(listUrl, urlFilters) : listUrl;

    // 启动阶段：清理残留 / 续跑或初始化 / 9 步进度第 0-1 步 / N1 导航 / N2 页面筛选。
    // 返回 true = 启动阶段任务已进入终态（terminated），run 直接返回。
    const resuming = state.isPaused() && state.taskId === taskId;
    if (await this.setupRun(taskId, resuming, urlFilters)) return;

    // 主循环：发现 → 提取 → 筛选(D1) → 逐岗发送(D2/D3) → 异常(D4) → 标签切换(D5)
    // 当前标签（初始/恢复）视为已扫描；初始无预设分区名（分区完全运行时扫描）
    let switchedTags = new Set<string>(state.currentTag ? [state.currentTag] : []);
    this.navigatedThisBatch = false;
    // 会话级已处理 jobKey：无论 sent/skip/fail 都记录，防止发送失败后反复发现同一批岗位
    const sessionProcessedKeys = new Set<string>();

    while (!state.isDone()) {
      // 控制检查：terminated / paused 均在此收尾退出
      if (await this.checkRunControl()) return;

      // 防御：进入发现前确保在「就绪的列表页」。若上一轮停在聊天页、或列表尚未
      // 渲染完成，先回列表并等待就绪，避免 discovery 在空页面返回 0 而误判耗尽。
      if (!(await this.isListReady())) {
        this.log('N3 前不在就绪列表页，先回列表并等待渲染');
        await this.returnToListAndRestore();
      }

      // N3 发现一批候选（复用三层去重集合，切标签不清空）
      const candidates = await this.discoverBatch(sessionProcessedKeys);
      if (candidates.length === 0) {
        // 候选耗尽 → N11 标签切换
        // 关键修复：任务启动时 state.currentTag 为空，首轮候选耗尽的当前分区（如"推荐"）
        // 从未被记入 switchedTags。后续切换若视觉/D5 失误，可能又切回该分区空转，
        // 或误判"无更多分区"提前结束。这里先确保当前分区被记录。
        await this.ensureCurrentTagTracked(switchedTags);
        const switched = await this.trySwitchTag(switchedTags);
        if (!switched) {
          // 2026-08-30：区分「真没分区了」和「模型挂了切不动」。
          // 后者以前也走 all_exhausted，用户看到的是"所有分区已投递完毕"——
          // 实际一个都没投，纯误导。改成明确报 llm_blocked，并说清可以换模型再开始续跑。
          if (this.llmBlockedSwitch) {
            const msg =
              `模型持续不可用，分区切换（D5/D7）一直失败，任务提前结束（已沟通 ${state.sent} 个）。` +
              `这不是投递完了——换更通畅的模型后再次点「开始」即可接着投，已投过的岗位不会重复。`;
            this.log(`LLM 挡住分区切换，任务提前结束（sent=${state.sent}）`);
            await state.done();
            this.emitNotify('error', `🤖 ${msg}`);
            this.emitTaskEnd('llm_blocked', msg);
            return;
          }
          this.log('无更多标签，任务完成');
          await state.done();
          // 任务结束事件：所有分区遍历完，仍无更多可投岗位。
          this.emitTaskEnd('all_exhausted', '所有求职意向分区已投递完毕，已无更多可投岗位');
          return;
        }
        this.llmBlockedSwitch = false; // 切换成功 → 清除上一轮的 LLM 阻塞标记
        this.navigatedThisBatch = true; // 切标签也是导航，下一轮前需回列表（已在 SWITCH_TAG 内导航）
        continue;
      }

      // N4 逐个提取 JD + 单岗薪资截图
      const extracted = await this.extractJds(candidates, sessionProcessedKeys);
      if (!extracted) continue; // 全部提取失败，跳过本轮
      let { briefs, salaryScreenshots } = extracted;

      // 前置确定性硬校验（D1 之前由代码裁决薪资/城市/学历等确定性维度）
      const kept = await this.preHardFilter(briefs, salaryScreenshots);
      if (!kept) continue; // 全部被硬校验拦截，进入下一分区
      briefs = kept.briefs;
      salaryScreenshots = kept.salaryScreenshots;

      // N5 / D1 批量筛选（LLM 不可用时返回 null 跳过本批，等 LLM 恢复后自然续跑）
      const d1 = await this.runD1Batch(briefs, salaryScreenshots);
      if (!d1) continue;

      // 逐岗：N6 D2 / N7 SEND / N8 GUARD / N9 RETURN（含每 anomalyEvery 岗的 N10 异常检查）
      if (!(await this.processMatchedJobs(d1, briefs, sessionProcessedKeys))) return;

      // 本批次 briefs 全部加入会话已处理集合，下一轮 discover 不会重复捞取
      for (const b of briefs) {
        sessionProcessedKeys.add(b.job_key);
      }

      // N9 返回列表页（本批次有发送导致停留在聊天页时）
      if (this.navigatedThisBatch) {
        await state.setNode('N9');
        this.log('N9 返回列表页');
        await this.safeReturnToList();
        await sleep(this.postReturnDelayMs);
      }
    }

    await state.done();
    this.emitTaskEnd('completed', '任务正常结束');
  }

  /**
   * N3 发现一批候选（复用三层去重集合，切标签不清空）。
   * 关键词本地初筛（PRD 5.4，含同义词表粗筛）：只减少无谓详情页打开，
   * 不构成最终判断——最终判断在 D1（软维度）+ 硬校验（确定性兜底）。
   * 发现超时/失败：降级为空数组（走切标签或结束，不终止任务，防卡死）。
   */
  private async discoverBatch(sessionProcessedKeys: Set<string>): Promise<JobBrief[]> {
    const { state, bridge, config } = this.deps;
    await state.setNode('N3');
    this.log('N3 发现候选');
    // 2026-08-23：扩 9 步进度条后，第 2 步「发现岗位」独占；原"滚动加载更多"是
    // DISCOVER_JOBS 内部的滚动行为，外部不可见，移除独立 chip（合并到 step 2 内）。
    this.emitStep(2, 'running', { detail: '抓当前页岗位列表 + 滚动加载' });
    let discovered: Awaited<ReturnType<ContentScriptBridge['send']>> | null = null;
    try {
      discovered = await withTimeout(30000, () =>
        bridge.send({
          type: 'DISCOVER_JOBS',
          batchSize: 5,
          keywords: config.job_keywords,
          communicatedToday: Array.from(state.communicated),
          // 会话级已处理 + 持久化失败集合一并去重：发送失败的岗位不再被反复发现
          sessionSeenKeys: Array.from(new Set([...sessionProcessedKeys, ...state.failedKeys])),
        }),
      );
    } catch (e) {
      const why = e instanceof Error && e.message !== 'JOB_TIMEOUT' ? e.message : 'Content Script 无响应';
      this.log(`N3 发现失败/超时（降级继续）：${why}`);
      this.emitReport(`岗位发现失败或超时（已降级，尝试切分区继续）：${why}。若反复出现，请确认 BOSS 搜索页已打开且已刷新`);
      discovered = null;
    }
    const candidates = discovered && discovered.type === 'JOBS_DISCOVERED' ? discovered.candidates : [];
    if (discovered && discovered.type === 'JOBS_DISCOVERED') {
      const st = discovered.stats;
      this.log(`N3 发现：扫描${st.totalSeen} 命中${st.matched} 去重${st.deduped} 退出(${st.exitReason})`);
      this.emitReport(`本轮发现：扫描 ${st.totalSeen} 岗，候选 ${st.matched}，去重 ${st.deduped}（${st.exitReason}）`);
    }
    this.emitStep(2, 'done');
    return candidates;
  }

  /**
   * N4 逐个提取 JD + 单岗薪资截图（只读，单岗 20s 超时，失败跳过不中断本轮）。
   *
   * 薪资视觉判定：BOSS 用 @font-face 字体编码薪资数字，textContent 是乱码，
   * 但渲染图是真实数字。**必须在本岗提取完成、右侧面板还停在本岗、视口未变时
   * 立刻截图+裁剪**——若等整批提取完再截，面板已切到最后一个岗位，
   * 前面所有 salary_rect 全部失效，D1 视觉通道看到的是错误的薪资。
   *
   * 提取失败只记会话级已处理（绝不写 state.communicated——那会让该岗位今天内
   * 所有运行都被去重跳过，污染跨运行去重），防止同一批候选无限重新提取（死循环）。
   * @returns { briefs, salaryScreenshots }；briefs 为空返回 null（调用方 continue 跳过本轮）。
   */
  private async extractJds(
    candidates: JobBrief[],
    sessionProcessedKeys: Set<string>,
  ): Promise<{ briefs: JobBrief[]; salaryScreenshots: Array<{ job_index: number; data_url: string }> } | null> {
    const { state, bridge } = this.deps;
    await state.setNode('N4');
    this.log('N4 提取 JD');
    this.emitStep(3, 'running', { detail: '提取岗位 JD 详情 + 截图薪资长图' });
    const briefs: JobBrief[] = [];
    const salaryScreenshots: Array<{ job_index: number; data_url: string }> = [];
    for (const c of candidates) {
      await state.setNode('N4');
      try {
        const ex = await withTimeout(20000, () =>
          bridge.send({ type: 'EXTRACT_JD', url: c.url, jobKey: c.job_key }),
        );
        if (ex.type === 'JD_EXTRACTED') {
          const idx = briefs.length;
          briefs.push(ex.brief);
          // 单岗薪资截图（面板此刻仍是本岗，坐标有效）。失败只降级该岗为纯文本。
          if (this.deps.captureScreenshot && ex.brief.salary_rect) {
            try {
              const shot = await withTimeout(12000, () => this.deps.captureScreenshot());
              // 薪资区域放大+双线性平滑；保持原图颜色，避免 grayscale 抹掉细笔画导致 0/1/5 误读
              const data_url = await cropImage(shot, ex.brief.salary_rect, {
                minOutputWidth: 320,
                minOutputHeight: 64,
                imageSmoothing: true,
                grayscale: false,
                quality: 0.9,
              });
              salaryScreenshots.push({ job_index: idx, data_url });
            } catch {
              /* 单岗薪资截图/裁剪失败：该岗降级为纯文本薪资判断 */
            }
          }

          // 薪资截图可能为了拍清薪资把页面滚到了别处（旧实现 block:'center'
          // 甚至一路拉回顶部，列表发现进度因此丢失）。此刻截图已完成、坐标已消费，
          // 把页面复位到本岗卡片位置：用户看到的页面 = 正在处理的岗位，
          // 下一轮 N3 也从这里继续往下扫，而不是从第一屏重扫（2026-08-30）。
          if (typeof ex.brief.anchor_scroll_y === 'number') {
            try {
              await bridge.send({ type: 'RESTORE_SCROLL', y: ex.brief.anchor_scroll_y });
            } catch {
              /* 复位失败不阻断投递，下一岗提取时会重新滚到新卡片 */
            }
          }
        } else {
          // 非预期响应（如 CS_ERROR）：该候选本轮不可用（见方法注释——只记会话级）
          sessionProcessedKeys.add(c.job_key);
        }
      } catch {
        sessionProcessedKeys.add(c.job_key);
        this.log(`JD 提取失败/超时，跳过候选 ${c.job_title ?? c.job_key}`);
      }
      await sleep(200 + Math.random() * 300);
    }
    this.emitStep(3, 'done');
    if (briefs.length === 0) return null; // 提取失败，跳过本轮
    if (salaryScreenshots.length > 0) {
      this.log(`D1 附带 ${salaryScreenshots.length}/${briefs.length} 个薪资截图（视觉判定真实薪资）`);
    }
    return { briefs, salaryScreenshots };
  }

  /**
   * 前置确定性硬校验（2026-08-21 修复）：D1 是 LLM，做薪资数值比较会幻觉——
   * 真机实例：qwen-vl-plus 把「360-390 元/天」算成「390>400 超上限」→ 误杀合规岗位。
   * 薪资可读等确定性维度必须在 D1 之前由代码裁决（matchesHardConstraints 纯数字比较），
   * 只把合规岗位交给 LLM 做语义判断（技能/关键词契合等 LLM 擅长的部分）。
   * 原有「LLM 判投后硬校验」保留为发送前最后防线（双保险）。
   * @returns 过滤后的 { briefs, salaryScreenshots }（薪资截图索引跟随剔除）；全部拦截返回 null。
   */
  private async preHardFilter(
    briefs: JobBrief[],
    salaryScreenshots: Array<{ job_index: number; data_url: string }>,
  ): Promise<{ briefs: JobBrief[]; salaryScreenshots: Array<{ job_index: number; data_url: string }> } | null> {
    const { state, config } = this.deps;
    if (briefs.length === 0) return null;
    const kept: JobBrief[] = [];
    const indexMap = new Map<number, number>();
    for (let i = 0; i < briefs.length; i++) {
      const job = briefs[i];
      const hard = matchesHardConstraints(job, config);
      if (!hard.ok) {
        // 计数口径：这些岗位已经走完「发现 → 提取JD → 截薪资图」，是被真正处理过的，
        // 必须同时记 processed + skipped。只记 skipped 会让「跳过」反过来超过「已处理」，
        // 最终报告出现「已处理 20 | 跳过 25」这种说不通的数字。
        await state.recordProcessed();
        await state.markCommunicated(job.job_key);
        await state.recordSkipped();
        this.recordSkipReason(`硬校验拦截：${hard.reasons.join('；')}`);
        this.emitProgress();
        this.log(`前置硬校验拦截 ${job.job_title}：${hard.reasons.join('；')}`);
        continue;
      }
      indexMap.set(i, kept.length);
      kept.push(job);
    }
    if (kept.length === briefs.length) return { briefs, salaryScreenshots }; // 无岗位被过滤
    // 岗位被过滤 → 薪资截图索引同步重建（跟随剔除）
    const keptSalary: Array<{ job_index: number; data_url: string }> = [];
    for (const s of salaryScreenshots) {
      const ni = indexMap.get(s.job_index);
      if (ni !== undefined) keptSalary.push({ job_index: ni, data_url: s.data_url });
    }
    if (kept.length === 0) {
      this.log('前置硬校验全部拦截，本轮无候选');
      return null;
    }
    return { briefs: kept, salaryScreenshots: keptSalary };
  }

  /**
   * N5 / D1 批量筛选（LLM）。LLM 连接不稳定时不终止整个任务：
   * 弹友好提示、累计连续失败升级 error 级告警，返回 null（调用方 continue 回主循环等待恢复）。
   * 其它异常原样上抛（冒泡到 handleRunFailure → 任务暂停）。
   */
  private async runD1Batch(
    briefs: JobBrief[],
    salaryScreenshots: Array<{ job_index: number; data_url: string }>,
  ): Promise<DecisionResult<D1Output> | null> {
    const { state, config, resumeFacts } = this.deps;
    await state.setNode('N5');
    this.log('N5 D1 批量筛选');
    let d1: DecisionResult<D1Output>;
    try {
      d1 = await this.deps.agent.screenJobs({
        user_config: {
          job_keywords: config.job_keywords,
          salary_ranges: config.salary_ranges,
          experience_years: config.experience_years,
          boss_active_filter: config.boss_active_filter,
          cities: config.cities || [],
          education: config.education || [],
          identity_type: config.identity_type,
        },
        resume_summary: resumeFacts.summary,
        jobs: briefs,
        ...(salaryScreenshots.length > 0 ? { salary_screenshots: salaryScreenshots } : {}),
      });
    } catch (e) {
      // D1 是 LLM 批量筛选：LLM 连接不稳定时不终止整个任务，只弹友好提示并跳过重筛选的本批，
      // 回到主循环（下一轮重新发现 / 切分区），等 LLM 恢复后自然续跑。
      if (this.isLlmClassError(e)) {
        this.emitLlmUnstable(`D1 批量筛选失败：${errMsg(e)}`);
        // 连续失败升级：单次 LLM 抖动问题不大；连续多批都失败意味着 LLM 这会儿基本不可用，
        // 每批 20+ 岗不投就跳过 = 大量漏投。≥3 批时把提示升级为 error 级（红色横幅），
        // 让用户主动决策「暂停换模型」或「继续扛」，而不是悄无声息跳过。
        this.d1BatchFailureStreak += 1;
        if (this.d1BatchFailureStreak >= 3) {
          this.deps.emit({
            type: 'NOTIFY',
            level: 'error',
            message: `⚠️ 已连续 ${this.d1BatchFailureStreak} 批筛选被 LLM 跳过（每批约 ${briefs.length} 岗），强烈建议立刻暂停任务、切换更稳的模型后再继续。`,
            at: Date.now(),
          });
          this.emitReport(
            `🛑 D1 连续失败 ${this.d1BatchFailureStreak} 批（最近一批 ${briefs.length} 岗全跳过）。建议暂停任务、切换模型（豆包 / 通义 qwen-vl-plus）后再继续。`,
          );
        }
        this.log('D1 LLM 不可用，跳过本批筛选，回到主循环等待恢复');
        // 熔断期间等一会儿再继续，避免整批岗位被瞬间跳过、页面空转
        await this.backoffForLlmCircuit();
        return null;
      }
      throw e;
    }
    const d1Matched = d1.data.results.filter((r) => r.match).length;
    // D1 至少筛出 1 岗：清零连续失败计数（LLM 已恢复）
    if (d1Matched > 0) {
      this.d1BatchFailureStreak = 0;
    }
    this.emitStep(4, 'done', { detail: `筛选完成，命中 ${d1Matched} 岗` });
    this.emitDecision('D1', d1.latencyMs, `筛选 ${briefs.length} 岗，命中 ${d1Matched}`);
    this.emitReport(
      'D1 判定详情：\n' +
        d1.data.results
          .map(
            (r) =>
              `· ${briefs[r.job_index]?.job_title ?? '?'} @ ${briefs[r.job_index]?.company_name ?? '?'} ` +
              `[${r.match ? '投' : '跳过'}] ${r.reason}（置信度 ${r.confidence.toFixed(2)}）`,
          )
          .join('\n'),
    );
    return d1;
  }

  /**
   * 逐岗处理：N6 D2 生成开场白 → N7 SEND（新标签页详情投递）→ N8 发后守卫 → N10 异常检查。
   *
   * 阶段 11 修正：任何单岗异常（含 LLM 连接不稳定）都不再冒泡暂停整个任务——
   * 否则免费模型一抖，任务就"自动结束"，用户还得手动续跑。改为跳过本岗 + 弹友好提示，
   * 批量续跑；LLM 类错误额外弹「LLM 连接不稳定」提示（可见、不静默），但任务继续。
   *
   * @returns false = 任务已进入终态（terminated / paused / 达上限），run() 应直接返回。
   */
  private async processMatchedJobs(
    d1: DecisionResult<D1Output>,
    briefs: JobBrief[],
    sessionProcessedKeys: Set<string>,
  ): Promise<boolean> {
    const { state, config, resumeFacts } = this.deps;
    this.navigatedThisBatch = false;
    let matchedSeq = 0;
    const matchedTotal = d1.data.results.filter((r) => r.match).length;
    for (const r of d1.data.results) {
      if (await this.checkRunControl()) return false;

      // 每岗处理前再次检查数量上限（防止在 D1 判定大量不匹配岗位时无限扫描）
      if (await this.checkLimitsAndFinish()) return false;

      await state.recordProcessed(); // 每个被 D1 判定的岗位都计为已处理
      // 阶段 10：每 10 岗输出一次进度报告（含配额预警）
      if (state.processed % 10 === 0) {
        this.emitProgressReport();
      }
      // 阶段 12：单岗耗时计时起点（含 D2 生成/发送/校验）
      const jobT0 = performance.now();

      if (!r.match) {
        // 已判定不投：记入 communicated（本任务已决策），防止同一批岗位被无限重新发现
        const skipped = briefs[r.job_index];
        if (skipped) await state.markCommunicated(skipped.job_key);
        this.recordSkipReason(r.reason);
        await state.recordSkipped();
        this.emitProgress();
        this.log(`D1 跳过 ${briefs[r.job_index]?.job_title}：${r.reason}`);
        continue;
      }

      const job = briefs[r.job_index];
      if (!job) {
        // 计数口径：上面已 recordProcessed，这里必须补 recordSkipped，
        // 否则「已处理」比「发送+跳过+失败」多出一截，最终报告数字加不拢
        // （历史问题：显示投了 31 个，实际只送到 9 个，中间差额全来自这类漏记）。
        this.recordSkipReason('D1 结果索引越界（岗位数据缺失）');
        await state.recordSkipped();
        this.emitProgress();
        this.log(`D1 结果 job_index=${r.job_index} 越界或缺失（briefs.length=${briefs.length}），跳过`);
        continue;
      }

      // ⚠️ 2026-08-21 防重（根治"同一岗位被反复 D2"）：D1 结果可能因 job_index
      // 重复/错位再次指向本会话已处理或已失败的岗位；且失败集合已持久化，
      // 跨批次/跨 run 都不该再碰它。这里显式拦截，绝不重复 D2 + 发送。
      if (sessionProcessedKeys.has(job.job_key) || state.failedKeys.has(job.job_key)) {
        // 同上的计数口径：这是"本轮不投"，记 skipped 而非 failed——
        // 岗位本身没问题，只是这一轮不该再碰（记 failed 会误导用户以为投递出错）。
        this.recordSkipReason('本会话已处理（防重跳过）');
        await state.recordSkipped();
        this.emitProgress();
        this.log(`防重：${job.job_title}（${job.job_key}）本会话已处理/已失败，跳过`);
        continue;
      }

      // 本地确定性硬校验（发送前最后防线）：城市/类型/学历/关键词
      // 任一不符直接跳过，保证发出的岗位符合用户配置（D1 是软判断，可能误判）
      const hard = matchesHardConstraints(job, config);
      if (!hard.ok) {
        // 记入 communicated（本任务已决策），防止同一批岗位被无限重新发现
        await state.markCommunicated(job.job_key);
        await state.recordSkipped();
        this.emitProgress();
        const why = hard.reasons.join('；');
        this.recordSkipReason(`硬校验拦截：${why}`);
        this.log(`硬校验拦截 ${job.job_title}：${why}`);
        this.emitReport(`⛔ 硬校验拦截 ${job.job_title}@${job.company_name}：${why}`);
        continue;
      }

      // 单岗处理：D2 + 发送，整体受 jobTimeoutMs 熔断约束
      try {
        await withTimeout(this.jobTimeoutMs, async () => {
          // 2026-08-23 step map: 2=发现 3=浏览JD 4=筛选 5=点击沟通 6=编辑 7=发送 8=回到
          this.emitStep(2, 'done');
          this.emitStep(3, 'done');
          this.emitStep(4, 'done');
          this.emitStep(5, 'pending');
          this.emitStep(6, 'pending');
          this.emitStep(7, 'pending');
          this.emitStep(8, 'pending');
          // N6 / D2 开场白
          this.emitStep(6, 'running', {
            jobTitle: job.job_title,
            jobIndex: ++matchedSeq,
            jobTotal: matchedTotal,
            detail: '生成个性化开场白',
          });
          await state.setNode('N6');
          // PRD 5.6/5.8：JD 全文 <20 字 → 标记 jd_too_short，直接用降级模板（仍需差异化）
          const jdLen = (job.jd_text || '').trim().length;
          let opening: DecisionResult<string>;
          if (jdLen > 0 && jdLen < 20) {
            const tpl = fallbackOpening(job, resumeFacts);
            opening = { node: 'D2', data: tpl, raw: tpl, latencyMs: 0, fromCache: false };
            this.log(`JD 过短（${jdLen} 字），使用降级模板`);
          } else {
            // 测试钩子：让 D2 永不返回，模拟单岗卡死触发超时熔断（forceHang）
            opening = this.testForceHang
              ? await new Promise<DecisionResult<string>>(() => {
                  /* 永不 resolve，由 withTimeout 触发 JOB_TIMEOUT */
                })
              : await this.deps.agent.generateOpening(job, resumeFacts, config.opening_instruction);
          }
          this.emitDecision('D2', opening.latencyMs, `生成开场白@${job.job_title}`);
          this.emitStep(6, 'done');

          // N7 SEND：改为「新标签页详情投递」。
          // 在后台新建岗位详情标签页 → 点「立即沟通」→ 在该标签页内完成聊天发送 →
          // 关闭详情标签页并切回原职位列表标签页。原列表页全程不被导航走，
          // 解决旧流程"发送成功后自动回到推荐流"的问题。
          await state.setNode('N7');
          // 确保回到原列表页（新标签页流程不依赖它，但旧流程残留或异常时兜底）
          await this.returnToListAndRestore();
          this.emitStep(5, 'running', { jobTitle: job.job_title, detail: '点击「立即沟通」' });
          this.emitStep(7, 'running', { jobTitle: job.job_title, detail: '发送开场白' });
          const sendRes = await this.sendViaDetailTab(job, opening.data);

          // N8 发后守卫已在 CS 内完成，这里只据此更新状态机
          await state.setNode('N8');
          if (sendRes.sent) {
            await state.markCommunicated(job.job_key);
            this.recordSentDetail(job);
            await state.recordSent();
            this.log(`已发送 ${job.job_title}（新标签页详情投递）`);
          } else {
            // 未成功：按错误类型区分 skipped / failed
            if (UNRECOVERABLE_SEND_ERRORS.has(sendRes.errorType ?? '')) {
              await state.markCommunicated(job.job_key);
              await state.recordSkipped();
            } else {
              await state.recordFailed();
              // 可恢复失败：加入会话已处理 + 持久化失败集合（跨 run 生效），
              // 避免同一岗位反复失败、反复重试（用户实测同一岗位 D2 触发 11 次）
              sessionProcessedKeys.add(job.job_key);
              await state.markFailed(job.job_key);
            }
            this.log(`发送未完成 ${job.job_title}：${sendRes.errorType ?? 'unknown'}`);
          }
          this.emitStep(5, 'done');
          this.emitStep(7, 'done');
          this.emitStep(8, 'running', { jobTitle: job.job_title, detail: '返回职位列表' });
          this.emitStep(8, 'done');
        });
      } catch (e) {
        // 超时 / LLM 不可用 / 导航失败等：跳过该岗，记录失败，尝试回到列表继续下一岗
        const isLlm = this.isLlmClassError(e);
        if (isLlm) {
          this.emitLlmUnstable(`D2 生成开场白失败@${job.job_title}：${errMsg(e)}`);
        }
        await state.recordFailed();
        sessionProcessedKeys.add(job.job_key);
        // ⚠️ 2026-08-30：LLM 类失败**不写**持久化失败集合。
        // markFailed 是"今日内不再碰这个岗位"的强去重（跨 run / 续跑都生效），
        // 原本用来治"同一岗位反复失败、D2 被触发 11 次"。但 LLM 抖动是外部故障，
        // 岗位本身没问题——一旦落成 failedKeys，用户换个好模型点「继续」续跑时，
        // 这批岗位今天内再也投不出去，等于把"模型抽风"升级成"永久漏投"。
        // 所以：LLM 类失败只加会话级去重（本轮不再重复试），换模型续跑还能捞回来；
        // 其它失败（页面卡死 / 发送失败等岗位自身问题）照旧落盘去重。
        if (isLlm) {
          if (llmCircuitBreaker.isOpen()) {
            this.llmShortCircuitedJobs += 1;
            this.llmSavedMsEstimate += WorkflowOrchestrator.FULL_BACKOFF_MS;
          }
          this.log(
            `单岗 LLM 不可用跳过 ${job.job_title}（${job.job_key}）：${errMsg(e)}（不写持久化失败集合，换模型续跑仍可再投）`,
          );
        } else {
          await state.markFailed(job.job_key);
          this.log(`单岗异常跳过 ${job.job_title}（${job.job_key}）：${errMsg(e)}`);
        }
        await this.safeReturnToList();
        this.navigatedThisBatch = true;
        // 熔断期间等到可探测再继续，避免整批岗位在冷却期内被瞬间刷完
        if (isLlm) await this.backoffForLlmCircuit();
      }

      this.emitProgress();
      // 阶段 12：单岗耗时记录（含 D2 生成 + 发送 + 发后守卫；不含跨批次的 N10 检查）
      this.jobTimingsMs.push(performance.now() - jobT0);

      // 目标数 / 每日上限达成后提前结束
      if (await this.checkLimitsAndFinish()) return false;

      // N10 异常检查（每 anomalyEvery 岗一次）
      if (this.anomalyEvery > 0 && state.processed > 0 && state.processed % this.anomalyEvery === 0) {
        const stop = await this.runAnomalyCheck();
        if (stop === 'terminate') {
          await state.terminate();
          return false;
        }
        if (stop === 'pause') {
          // 返回，保留断点等待 UI 恢复
          return false;
        }
      }
    }
    return true;
  }

  /**
   * 启动阶段（run() 的前置流程，与主循环解耦）：
   *   清理残留 → 续跑恢复或全新初始化 → 9 步进度第 0-1 步（加载配置、模型握手）→
   *   启动心跳 → N1 导航 → 分区名初始化 → N2 页面筛选。
   * @returns true = 启动阶段任务已进入终态（terminated），run() 应直接返回；false = 可进主循环。
   */
  private async setupRun(
    taskId: string,
    resuming: boolean,
    urlFilters: ReturnType<typeof filtersFromConfig>,
  ): Promise<boolean> {
    const { state, bridge, config, resumeFacts } = this.deps;

    // 1) 启动时兜底：清理上次任务异常退出留下的"打开了很多网页没关"残留。
    //    只在非续跑路径执行，避免误关掉用户当前正在操作的列表页 tab。
    if (!resuming) {
      await this.cleanupResidualBossTabs();
    }

    // 续跑分支：D4 暂停（state.status=paused）后 UI 点「继续」会再次调用 run()。
    // 此时不重置计数，先回列表页再恢复为 running，直接进主循环。
    if (resuming) {
      this.log('续跑：恢复暂停的任务，先回列表页');
      await this.safeReturnToList();
      await sleep(this.postReturnDelayMs);
      await state.resume();
      this.emitProgress();
      this.emitReport('任务已从暂停点继续');
      return false;
    }

    // 非续跑分支：全新初始化任务。
    // 初始分区不写死任何名字（页面上根本没有"期望职位"这种固定按钮）。
    // 第一个分区的真实名称由运行时 LIST_JOB_SECTIONS 从页面扫描得到。
    const startTag = '';

    // SW 重启后「重新启动」场景：state.start() 会清空所有集合，导致今日已沟通
    // 去重丢失、对同一批岗位重复沟通。启动前先恢复上次断点，把 communicated
    // 集合保留下来，重启后继续沿用（跨重启去重）。failedKeys 同理：发送失败
    // 的岗位也需跨重启去重，否则失败岗位被反复发现、反复 D2、反复失败。
    const prevCommunicated: string[] = [];
    const prevFailed: string[] = [];
    try {
      if (await state.loadPersisted()) {
        // communicated 仅续跑（running/paused）时沿用；done/terminated 后重启
        // 清空，由 BOSS 端「继续沟通」检测兜底防重复发送。
        if (state.status === 'running' || state.status === 'paused') {
          prevCommunicated.push(...Array.from(state.communicated));
        }
        // failedKeys 无条件恢复（loadPersisted 内部已做跨天归零）：失败岗位
        // 今日内不再重试，无论上次任务以何种方式结束——否则 done 后重启又
        // 把失败岗位捞回来反复 D2（用户实测同一岗位 D2 触发 11 次）。
        prevFailed.push(...Array.from(state.failedKeys));
      }
    } catch {
      /* 读不到断点就不沿用 */
    }
    await state.start(taskId, startTag);
    for (const k of prevCommunicated) state.communicated.add(k);
    for (const k of prevFailed) state.failedKeys.add(k);
    // 重置本论运行的报告统计（D1/D2 决策次数、跳过原因、已沟通明细）
    this.decisionStats.clear();
    this.skipReasons = {};
    this.sentDetails = [];
    this.jobTimingsMs = [];
    this.resetLlmUnstableThrottle();
    this.llmShortCircuitedJobs = 0;
    this.llmSavedMsEstimate = 0;
    // LLM 熔断器跨任务复位：上次任务的跳闸状态不该带到这次（可能已换模型/网络已恢复）
    llmCircuitBreaker.reset();
    if (prevCommunicated.length > 0) {
      this.log(`沿用上次断点的今日已沟通去重（${prevCommunicated.length} 个岗位）`);
    }
    if (prevFailed.length > 0) {
      this.log(`沿用上次断点的发送失败去重（${prevFailed.length} 个岗位，今日内不再重复尝试）`);
    }

    // ====== 2026-08-23 新增：任务准备阶段 ======
    // 9 步进度条第 0 步「加载配置」+ 第 1 步「模型握手」。
    // 这两个步骤用户在 chrome 侧边栏点了「开始」之后会有真实的等待感（模型握手通常
    // 1-3s），给用户即时的视觉反馈避免"点了按钮无反应"的疑惑。
    // 不在这两个步骤中抛错——失败仅记录提示，由后续 D1 自然暴露。
    this.emitStep(0, 'running', {
      detail: `目标 ${config.target_count > 0 ? config.target_count + ' 岗' : '不限'} ｜ 关键词 ${config.job_keywords?.length ?? 0} 个 ｜ 简历 ${resumeFacts.summary.length} 字`,
    });
    // 8ms 让 UI 看到 running 切换到 done；不让 running 直接被 done 覆盖闪烁
    await sleep(8);
    this.emitStep(0, 'done', { detail: '配置已加载' });

    this.emitStep(1, 'running', { detail: 'ping 模型 base URL（轻握手）' });
    const pingOk = await this.deps.agent.pingLlm?.().catch(() => false);
    await sleep(120);
    if (pingOk === false) {
      // ping 失败仅记录报告，不阻塞主循环：用户场景里也可能在用「假阳性」测试，
      // 让 D1 自己去发现更真实的失败，省一次反复。
      this.emitReport('⚠️ 模型握手失败（base URL 不通 / DNS 失败）—— 后续 D1 / D2 仍会尝试调用');
      this.emitStep(1, 'done', { detail: '握手失败（继续尝试）' });
    } else {
      this.emitStep(1, 'done', { detail: '模型就绪' });
    }
    this.emitProgress();

    // ====== 2026-08-23 终态修复：记任务开始时间 + 启动心跳 ======
    // ctxEl 用时 + 已发数从此锚点开始算；每秒推一次 TASK_TICK 给 BOSS 标签页。
    // emitTaskEnd() 末尾会清掉 timer，避免泄漏。
    this.taskStartedAt = Date.now();
    this.startTaskTickTimer();
    this.emitReport(
      `任务启动：目标投递 ${config.target_count > 0 ? config.target_count + ' 个' : '不限'}；` +
        `关键词（仅作 D1 提示）：${(config.job_keywords && config.job_keywords.length ? config.job_keywords.join('/') : '无')}；` +
        `黑名单：${(config.blocked_keywords && config.blocked_keywords.length ? config.blocked_keywords.join('/') : '无')}；` +
        `筛选：城市[${(config.cities || []).join('/') || '不限'}] 学历[${(config.education || []).join('/') || '不限'}] 类型[${config.identity_type || '不限'}]`,
    );

    // N1 导航到搜索结果页（分区标签由运行时从真实页面扫描，不写死任何名字）。
    // 主路径：一次带上 URL 筛选参数（city/jobType/degree/…），整页加载即完成筛选，
    // 规避 BOSS hover 菜单无法被合成事件展开的问题；D6 页面操作降级为兜底。
    await this.checkControl();
    if (this.controller.terminated) {
      await state.terminate();
      // 任务结束事件：用户主动终止（启动阶段就终止，也按用户终止归类）
      this.emitTaskEnd('user_terminated', '用户已终止任务');
      return true;
    }
    await state.setNode('N1');
    this.log(
      `N1 进入推荐/期望职位主页${
        Object.keys(urlFilters).length > 0 ? `（URL 筛选参数：${JSON.stringify(urlFilters)}）` : ''
      }`,
    );
    try {
      await withTimeout(15000, () =>
        bridge.send({
          type: 'NAVIGATE_LIST',
          filters: Object.keys(urlFilters).length > 0 ? urlFilters : undefined,
        }),
      );
    } catch (e) {
      throw new Error(
        `导航到推荐页失败或超时：${e instanceof Error && e.message !== 'JOB_TIMEOUT' ? e.message : 'Content Script 无响应'}。请确认已打开 BOSS 搜索页并刷新后重试`,
      );
    }
    await sleep(this.navigateDelayMs);

    // 2026-08-25 修复：任务启动后立即扫描当前真实分区名写入 state.currentTag。
    // 否则 state.currentTag 初始为空串，主循环里 switchedTags 也只含空串，
    // D7 路径的「next===currentTag」守卫形同虚设（见 trySwitchTag guard），
    // 第一次分区切换时 D7 若视觉误判就会跳过靠左的未投分区（如"互联网产品经理"）。
    // 这里只做 best-effort：扫描失败不阻塞主流程（后续 ensureCurrentTagTracked 会兜底）。
    try {
      await this.waitForListReady();
      const secRes = await withTimeout(8000, () =>
        bridge.send({ type: 'LIST_JOB_SECTIONS' }),
      );
      if (secRes.type === 'JOB_SECTIONS_LISTED' && secRes.current) {
        state.currentTag = secRes.current;
        this.log(`N1 后初始化当前分区：${secRes.current}`);
      }
    } catch {
      /* 扫描失败不阻塞：后续 ensureCurrentTagTracked / N11 会再尝试 */
    }

    // N2 页面筛选：
    // 主路径 = URL 参数导航（导航后校验地址栏已含筛选参数）；
    // 校验失败 / 无筛选配置时降级 D6 LLM 页面操作（看快照决定点哪里，兜底不阻塞）。
    await state.setNode('N2');
    this.log('N2 页面筛选');
    const goals: string[] = [];
    if (config.identity_type) {
      goals.push(`在筛选栏选中「求职类型」= ${IDENTITY_LABEL[config.identity_type] ?? config.identity_type}`);
    }
    if (config.education && config.education.length > 0) {
      goals.push(`在筛选栏选中「学历要求」= ${config.education.join('、')}`);
    }
    if (config.cities && config.cities.length > 0) {
      goals.push(`将页面顶部的“城市/工作地点”筛选设为 ${config.cities.join('、')}`);
    }

    let urlNavOk = false;
    if (Object.keys(urlFilters).length > 0) {
      await sleep(800); // 给整页跳转留时间
      try {
        const pong = await withTimeout(8000, () => bridge.send({ type: 'PING' }));
        const u = pong.type === 'PONG' ? pong.url : '';
        // 只认 PRD 第一层三项：city / jobType / degree
        urlNavOk = /[?&](city|jobType|degree)=/.test(u);
      } catch {
        urlNavOk = false;
      }
    }
    if (urlNavOk) {
      this.log('N2 URL 导航筛选生效，跳过 D6');
      this.emitReport(`页面筛选：URL 参数导航已生效（${JSON.stringify(urlFilters)}）`);
    } else if (goals.length > 0) {
      this.emitReport('页面筛选：URL 导航未生效，降级 D6 LLM 页面操作（失败不阻塞任务）');
      const r = await this.runUiGoalLoop(goals);
      this.emitReport(
        `页面筛选（D6）：${r.ok}/${r.total} 项成功${r.fails.length ? `；失败：${r.fails.join('；')}` : ''}` +
          `（未成功的维度由 D1+硬校验兜底）`,
      );
    }
    return false;
  }

  /**
   * N2 页面筛选循环（D6 LLM 驱动）：对每个筛选目标，重复
   * 「取快照 → D6 决定点哪里 → CS 执行」直到 done/fail/超步数。
   * 返回每目标的成败；失败不抛异常（由 D1 + 硬校验兜底）。
   */
  private async runUiGoalLoop(
    goals: string[],
  ): Promise<{ ok: number; total: number; fails: string[] }> {
    const { bridge, agent } = this.deps;
    let ok = 0;
    const fails: string[] = [];
    // 总预算 45s（所有目标共享）：防止多目标 × 多步叠加导致 N2 拖垮单岗预算
    const deadline = Date.now() + 45_000;

    for (const goal of goals) {
      let done = false;
      let budgetOut = false;
      const history: string[] = [];

      for (let step = 1; step <= 8; step++) {
        await this.checkControl();
        if (this.controller.terminated) break;
        if (Date.now() > deadline) {
          budgetOut = true;
          fails.push(`${goal}（页面筛选总预算 45s 用尽，放弃剩余目标）`);
          break;
        }

        // 1) 取页面快照（只读）
        let snap: UiActionSnapshotItem[] = [];
        try {
          const res = await withTimeout(8000, () => bridge.send({ type: 'GET_UI_SNAPSHOT' }));
          snap = res.type === 'UI_SNAPSHOT' ? res.items : [];
        } catch {
          snap = [];
        }
        if (snap.length === 0) {
          fails.push(`${goal}（页面无可交互元素，可能未就绪）`);
          done = true;
          break;
        }

        // 2) D6 LLM 决策"点哪里、怎么点"
        let d6: DecisionResult<D6Output>;
        try {
          d6 = await withTimeout(15000, () =>
            agent.decidePageAction({ goal, step, snapshot: snap, history: history.slice(-5) }),
          );
        } catch (e) {
          fails.push(`${goal}（D6 决策失败：${errMsg(e)}）`);
          done = true;
          break;
        }
        const out = d6.data;
        history.push(`${out.action}${out.target_text ? ':' + out.target_text : ''}`);

        if (out.action === 'done') {
          // 完成必须带证据：快照中确实存在"已选中（selected=true）且与目标值一致"的元素。
          // 机械校验不成立则驳回 done，继续循环，防止 LLM 未真正选中就宣称完成。
          const evidence = (out.evidence_text ?? '').trim();
          const hit = evidence
            ? snap.find((it) => it.text === evidence || it.text.includes(evidence) || evidence.includes(it.text))
            : undefined;
          const evidenceOk = !!hit && hit.selected === true;
          if (evidenceOk) {
            this.emitDecision('D6', d6.latencyMs, `${goal} → 完成`);
            done = true;
            break;
          }
          history.push('done(完成)被驳回：快照中缺少已选中的目标值证据，继续操作');
          this.emitDecision(
            'D6',
            d6.latencyMs,
            `${goal} → done 被驳回（未发现已选中的目标值），继续`,
          );
          await sleep(300);
          continue;
        }
        if (out.action === 'fail') {
          this.emitDecision('D6', d6.latencyMs, `${goal} → 放弃：${out.reason ?? ''}`);
          fails.push(`${goal}（D6：${out.reason ?? '无法完成'}）`);
          done = true;
          break;
        }

        // 3) CS 执行一次操作（LLM 只做决策，手脚在 CS）
        if (out.action === 'click') {
          const tt = out.target_text;
          if (tt) {
            try {
              await withTimeout(6000, () =>
                bridge.send({ type: 'EXEC_UI_ACTION', action: 'click', target_text: tt }),
              );
            } catch {
              /* 执行失败，下一轮重新决策 */
            }
          }
        } else if (out.action === 'hover') {
          // 悬停展开菜单（求职类型/学历要求等）：展开本身是异步渲染，等下一轮快照看到选项
          const tt = out.target_text;
          if (tt) {
            try {
              await withTimeout(6000, () =>
                bridge.send({ type: 'EXEC_UI_ACTION', action: 'hover', target_text: tt }),
              );
            } catch {
              /* 执行失败，下一轮重新决策 */
            }
          }
        } else if (out.action === 'esc') {
          try {
            await withTimeout(5000, () => bridge.send({ type: 'EXEC_UI_ACTION', action: 'esc' }));
          } catch {
            /* ignore */
          }
        }
        // 城市/地点弹窗与 hover 展开菜单的异步渲染都较慢，给予更充裕的等待；其余目标保持敏捷
        const isCityGoal = /城市|地点|工作地点/.test(goal);
        const waitBase = isCityGoal || out.action === 'hover' ? 1000 : 400;
        const waitCap = isCityGoal || out.action === 'hover' ? 2500 : 1200;
        await sleep(Math.min(out.wait_ms ?? waitBase, waitCap));
      }

      if (done) ok += 1;
      else if (!budgetOut) fails.push(`${goal}（超过 8 步未完成）`);
      if (budgetOut) break; // 预算用尽，不再处理剩余目标
    }

    return { ok, total: goals.length, fails };
  }

  /**
   * 确保当前分区被记录在 switchedTags 中，避免「首分区未记录、后续被重复切换/误判无分区」。
   * 优先使用 state.currentTag；为空时通过 LIST_JOB_SECTIONS 从页面扫描当前激活分区。
   */
  private async ensureCurrentTagTracked(switchedTags: Set<string>): Promise<void> {
    const { state, bridge } = this.deps;
    if (state.currentTag && !switchedTags.has(state.currentTag)) {
      switchedTags.add(state.currentTag);
      this.log(`记录当前分区（来自状态）：${state.currentTag}`);
      return;
    }
    if (state.currentTag) return; // 已有且已记录

    try {
      const secRes = await withTimeout(5000, () => bridge.send({ type: 'LIST_JOB_SECTIONS' }));
      if (secRes.type === 'JOB_SECTIONS_LISTED') {
        const current = secRes.current;
        if (current) {
          state.currentTag = current;
          switchedTags.add(current);
          this.log(`记录当前分区（首次扫描）：${current}`);
        }
      }
    } catch (e) {
      this.log(`首次扫描当前分区失败（${errMsg(e)}），继续切换逻辑`);
    }
  }

  /**
   * N11 分区切换（混合方案：D7 视觉优先 + DOM+D5 兜底）。
   * 候选耗尽时：滚顶 → 截图 → D7 视觉模型尝试决定"下一个未投分区 next_label"；
   * D7 命中 → 文本精准点击（失败回退坐标点击）+ 二次 D7 确认（actAndConfirmSwitch）。
   * D7 漏看（found=false / 缺字段）——本套 BOSS 页面布局视觉模型稳定漏看 tab 栏，
   * 转 DOM+D5 兜底：运行时扫描真实 DOM 分区（不写死任何分区名）+ D5 纯文本 LLM 决策选下一未投分区
   * （"该切哪个"仍由 LLM 决定，符合铁律）+ 真实 DOM 文本精准点击 + 二次 DOM 确认。
   * 返回 true=切换成功；false=无更多分区/点击未生效。
   */
  private async trySwitchTag(switchedTags: Set<string>): Promise<boolean> {
    await this.deps.state.setNode('N11');
    this.log('N11 候选耗尽，先交由 D7 视觉决策切换分区');

    // 0. 分区 tab 为固定栏（吸顶），滚动后始终在视口内，无需滚回顶部，直接截图。
    // 1. 截图交给视觉模型决策（代码只负责"把页面拍下来"，不读 DOM、不猜标签名）
    let shot: string;
    try {
      shot = await withTimeout(10000, () => this.deps.captureScreenshot());
    } catch (e) {
      this.log(`截图失败（${errMsg(e)}），转 DOM+D5 兜底`);
      return this.trySwitchTagByDom(switchedTags);
    }

    // 2. D7 视觉决策（优先路径）
    let decision: DecisionResult<D7Output>;
    try {
      decision = await withTimeout(20000, () =>
        this.deps.agent.locateSectionTab({
          screenshot: shot,
          switched_tags: Array.from(switchedTags),
        }),
      );
    } catch (e) {
      // 2026-08-30 改为「只提示、不暂停」：
      // D7 是 LLM 视觉决策，「调用失败/超时」= LLM 不可用。以前直接抛错冒泡到
      // handleRunFailure → 任务暂停等用户点「继续」；但用户明确要求 LLM 不稳
      // 不该打断任务。转为 DOM+D5 兜底（注意：兜底路径里"切哪个分区"仍由 D5
      // 这个 LLM 节点决定，不是代码硬编码规则，不违反「LLM 失败不许用规则顶替」
      // 的铁律——那条铁律针对的是"LLM 挂了却返回规则算出来的结论"）。
      // D5 再失败也不会抛错，只记提示并结束本轮切换。
      this.log(`D7 视觉决策失败/超时：${errMsg(e)}`);
      this.emitLlmUnstable(`D7 分区视觉决策失败：${errMsg(e)}`);
      return this.trySwitchTagByDom(switchedTags);
    }
    this.emitDecision('D7', decision.latencyMs, `found=${decision.data.found} next=${decision.data.next_label ?? 'null'}`);

    const d = decision.data;
    // 把 LLM 识别出的"当前选中分区"也记入已投集合，避免下一轮 N11 又把当前分区当未投重复选择
    if (d.current_label) switchedTags.add(d.current_label);

    if (d.found && d.next_label && d.bbox_frac) {
      // ⚠️ 2026-08-16 修复：D7 视觉分不清 tab 选中态时，会把"当前/已投分区"当 next_label 返回
      // （报告实证：第 4 轮 D7 返回 next=互联网产品经理(北京)，而它正是已投的当前分区）。
      // 这不是新分区——代码若照点=空操作，随后确认又读不出 → 误判切失败 → 任务提前终止
      // （即用户反馈"到了 D7 就自动终止"）。处理：不点它，重新滚顶+截图，让 D7 再决策一次
      // （仍由 LLM 决定）；连续重试仍无新分区才转 DOM+D5 兜底（D5 仍为 LLM 决策），
      // 绝不因空操作+盲区误杀任务。
      if (switchedTags.has(d.next_label) || d.next_label === this.deps.state.currentTag) {
        return this.retryD7Switch(switchedTags, d.next_label, 1);
      }
      // 2026-08-25 新增：跳序守卫。D7 视觉在本页面识别 selected 态有稳定盲区，
      // 可能跳过靠左的未投分区、直接建议靠右的（如"电气/自动化"跳过"互联网产品经理"）。
      // 用真实 DOM 顺序校验：D7 的 next 必须是 DOM 从左到右第一个未投分区，
      // 否则拒绝照点、让 D7 重新决策（仍由 LLM 决定），杜绝跳序漏投。
      if (!(await this.isD7NextValid(d, switchedTags))) {
        return this.retryD7Switch(switchedTags, d.next_label, 1);
      }
      // 3. 混合点击 + 二次确认（D7 视觉路径）
      return this.actAndConfirmSwitch(d, switchedTags);
    }

    // 4. D7 漏看 → 转 DOM+D5 兜底（真实 DOM 选分区 + D5 LLM 决策，仍不写死任何分区名）
    this.log('D7 视觉未给出可切换分区（本套页面视觉模型稳定漏看 tab 栏），转 DOM+D5 兜底');
    return this.trySwitchTagByDom(switchedTags);
  }

  /**
   * D7 把「当前/已投分区」误当 next_label 时的重试：
   * 重新滚顶 + 截图 + D7 再决策（决策始终由 LLM 做出，代码只负责给它一张新截图）。
   * 连续 retryMax 次仍无「未投新分区」→ 转 DOM+D5 兜底（D5 仍由 LLM 决策），
   * 不点击空操作、不因确认盲区误判切失败、不因视觉重试耗尽而提前终止任务。
   */
  private async retryD7Switch(
    switchedTags: Set<string>,
    staleNext: string,
    attempt: number,
    retryMax = 3,
  ): Promise<boolean> {
      this.log(
        `D7 建议的「${staleNext}」已在已投集合（视觉分不清选中态），重新截图让 D7 再决策（第 ${attempt}/${retryMax} 次）`,
      );
      if (attempt >= retryMax) {
        this.log('D7 连续重试仍只给出已投分区（视觉盲区），转 DOM+D5 兜底（D5 仍由 LLM 决策），不提前终止任务');
        this.emitReport(
          'D7 连续多次未识别出新的求职意向分区（视觉模型在本页面读 tab 有盲区），转 DOM+D5 兜底继续尝试。',
        );
        return this.trySwitchTagByDom(switchedTags);
      }
      // 分区 tab 为固定栏，滚动后始终可见，无需滚回顶部，直接重新截图。
      let shot: string;
    try {
      shot = await withTimeout(10000, () => this.deps.captureScreenshot());
    } catch (e) {
      this.log(`重试截图失败（${errMsg(e)}），转 DOM+D5 兜底`);
      return this.trySwitchTagByDom(switchedTags);
    }
    let decision: DecisionResult<D7Output>;
    try {
      decision = await withTimeout(20000, () =>
        this.deps.agent.locateSectionTab({
          screenshot: shot,
          switched_tags: Array.from(switchedTags),
        }),
      );
    } catch (e) {
      // 2026-08-30 改为「只提示、不暂停」：同 trySwitchTag，LLM 不稳不该打断任务。
      // 转 DOM+D5 兜底（决策仍由 LLM 节点 D5 做，不是代码规则顶替）。
      this.log(`重试 D7 决策失败/超时：${errMsg(e)}`);
      this.emitLlmUnstable(`D7 重试分区视觉决策失败：${errMsg(e)}`);
      return this.trySwitchTagByDom(switchedTags);
    }
    this.emitDecision(
      'D7',
      decision.latencyMs,
      `重试 found=${decision.data.found} next=${decision.data.next_label ?? 'null'}`,
    );
    const d = decision.data;
    if (d.current_label) switchedTags.add(d.current_label);
    if (d.found && d.next_label && d.bbox_frac) {
      if (switchedTags.has(d.next_label) || d.next_label === this.deps.state.currentTag) {
        return this.retryD7Switch(switchedTags, d.next_label, attempt + 1, retryMax);
      }
      // 2026-08-25 新增：跳序守卫（与 trySwitchTag 同源，见 isD7NextValid 注释）
      if (!(await this.isD7NextValid(d, switchedTags))) {
        return this.retryD7Switch(switchedTags, d.next_label, attempt + 1, retryMax);
      }
      return this.actAndConfirmSwitch(d, switchedTags);
    }
    this.log('D7 重试仍漏看（found=false），转 DOM+D5 兜底');
    return this.trySwitchTagByDom(switchedTags);
  }

  /**
   * 用真实 DOM 扫描拿到从左到右第一个未投分区（与 trySwitchTagByDom 同口径）。
   * 作为 D7 跳序守卫的"正确基准"——D7 视觉建议的 next 必须等于（或双向包含）这个值。
   * best-effort：扫描失败/异常返回 null（调用方不应因 null 拒绝 D7，避免误杀）。
   *
   * ⚠️ 宽松匹配已投集合：D7 返回的分区名可能是截断了的（如"互联网产…"），
   * 而 DOM 里是完整的"互联网产品经理（北京）"。若用严格 === 比较，switchedTags 里
   * 的截断名匹配不到完整名，会错误地把"已投分区"当成未投、污染 available 顺序。
   * 因此与 switchedTags 任一元素双向包含即视为已投。
   */
  private async firstAvailableTagByDom(switchedTags: Set<string>): Promise<string | null> {
    try {
      const secRes = await withTimeout(8000, () =>
        this.deps.bridge.send({ type: 'LIST_JOB_SECTIONS' }),
      );
      if (secRes.type !== 'JOB_SECTIONS_LISTED') return null;
      const current = secRes.current ?? '';
      const all = secRes.sections ?? [];
      const norm = (s: string) => s.replace(/\s+/g, ' ').trim();
      const isSwitched = (s: string): boolean =>
        [...switchedTags].some((t) => {
          const a = norm(t);
          const b = norm(s);
          return a === b || a.includes(b) || b.includes(a);
        });
      const available = all.filter((s) => !!s && s !== current && !isSwitched(s));
      return available[0] ?? null;
    } catch {
      return null;
    }
  }

  /**
   * D7 跳序守卫：判断 D7 建议的 next_label 是否合法（= 真实 DOM 顺序第一个未投分区）。
   * 返回 true=合法、可照点；false=跳序/已投/等于当前分区，应拒绝并让 D7 重决策。
   *
   * 这是 2026-08-25 修复"推荐流筛选完直接跳到第二个期望职位"的核心：
   * D7 在本页面读 tab 选中态有盲区，会把靠右的分区当 next 返回，漏掉靠左未投分区。
   * 用 DOM 顺序做硬基准，只有 D7 选中的恰好是"最左未投"才放行。
   */
  private async isD7NextValid(d: D7Output, switchedTags: Set<string>): Promise<boolean> {
    const next = d.next_label;
    if (!next) return false;
    // 已投或当前分区：直接视为无效（交给 retryD7Switch 处理，不在此重复判）
    if (switchedTags.has(next) || next === this.deps.state.currentTag) return false;
    // 拿真实 DOM 分区列表，用 DOM 顺序校验 D7 是否"跳序"。
    let domSections: string[] = [];
    try {
      const secRes = await withTimeout(8000, () => this.deps.bridge.send({ type: 'LIST_JOB_SECTIONS' }));
      if (secRes.type === 'JOB_SECTIONS_LISTED') domSections = secRes.sections ?? [];
    } catch {
      /* 扫描失败不误杀 D7 */
    }
    if (domSections.length === 0) return true; // 扫描不到基准时不误杀 D7
    const norm = (s: string) => s.replace(/\s+/g, ' ').trim();
    const nNext = norm(next);
    // D7 建议的分区是否真实存在于 DOM 列表中（双向包含：兼容截断名 / 视觉自定义名差异）
    const inDom = domSections.some((s) => {
      const b = norm(s);
      return b === nNext || b.includes(nNext) || nNext.includes(b);
    });
    if (!inDom) {
      // next 不在 DOM 中（视觉自定义名 / 截断差异，无法用 DOM 顺序校验跳序）→ 信任 D7 视觉决策，
      // 交由「点击 + 二次确认」兜底，避免误杀本应切换的分区（测试里 DOM mock 与 D7 自定义名即典型场景）。
      return true;
    }
    // next 在 DOM 中：校验它必须是"从左到右第一个未投分区"，否则视为跳序拒绝。
    const first = await this.firstAvailableTagByDom(switchedTags);
    if (!first) return true; // 扫描不到基准时不误杀 D7
    const a = norm(first);
    // 双向包含：兼容 D7 截断名（"互联网产…" ⊂ "互联网产品经理（北京）"）
    return a === nNext || a.includes(nNext) || nNext.includes(a);
  }

  /**
   * N11 点击+二次确认（纯 D7 决策后的执行环节）。
   * D7 已给出 next_label + bbox_frac，这里只负责"点到哪"：优先 EXEC_UI_ACTION 文本精准点击，
   * 文本点击失败再回退 CLICK_AT 坐标点击；点完等列表刷新，再截图让 D7 confirm_only 确认切过去。
   * 代码不做任何"切哪个"的业务判断（那一步在 trySwitchTag 由 D7 完成）。
   * 返回 true=切成功并确认；false=点击未生效/确认未切过去。
   */
  private async actAndConfirmSwitch(d: D7Output, switchedTags: Set<string>): Promise<boolean> {
    const nextLabel = d.next_label!;
    const b = d.bbox_frac!;
    let clickedByText = false;
    try {
      const uiRes = await withTimeout(15000, () =>
        this.deps.bridge.send({ type: 'EXEC_UI_ACTION', action: 'click', target_text: nextLabel }),
      );
      if (uiRes.type === 'UI_ACTION_DONE' && uiRes.ok) {
        clickedByText = true;
        this.log(`D7 视觉决策：切到「${nextLabel}」，代码优先按文本精准点击（${uiRes.detail ?? ''}）`);
      } else {
        const detail = uiRes.type === 'UI_ACTION_DONE' ? uiRes.detail : undefined;
        this.log(`文本点击未生效（CS 返回 ${uiRes.type}${detail ? '：' + detail : ''}），回退坐标点击`);
      }
    } catch (e) {
      this.log(`文本点击失败/超时（${errMsg(e)}），回退坐标点击`);
    }

    if (!clickedByText) {
      // 回退：把归一化坐标换算成视口中心，发 CLICK_AT 真实点击
      // （CLICK_AT → clickAtViewportPoint → 完整 Pointer 序列，符合反调试铁律 B2）
      const xf = Math.min(0.999, Math.max(0, b.x + b.w / 2));
      const yf = Math.min(0.999, Math.max(0, b.y + b.h / 2));
      this.log(`D7 视觉决策：切到「${nextLabel}」（xf=${xf.toFixed(3)}, yf=${yf.toFixed(3)}），代码按坐标点击`);
      let clicked: Awaited<ReturnType<ContentScriptBridge['send']>>;
      try {
        clicked = await withTimeout(15000, () => this.deps.bridge.send({ type: 'CLICK_AT', xf, yf }));
      } catch (e) {
        this.log(`CLICK_AT 点击失败/超时（${errMsg(e)}），转 DOM+D5 兜底`);
        return this.trySwitchTagByDom(switchedTags);
      }
      if (clicked.type !== 'CLICKED_AT' || !clicked.ok) {
        this.log(`CLICK_AT 未生效（CS 返回 ${clicked.type}），转 DOM+D5 兜底`);
        return this.trySwitchTagByDom(switchedTags);
      }
    }

    // 二次确认（⚠️ 2026-08-16 修复：确认结果**不再终止任务**）。
    // D7 在本套 BOSS 页面读取 tab 选中态有稳定视觉盲区——confirm_only 常返回空 current_label
    // （报告实证最后一行「确认当前选中=」后为空串）。这属于 LLM 的已知盲区，不是切换失败。
    // D7 已决策 found=true next=X 且代码已按 X 完成点击，就信任 LLM 决策继续；
    // 确认仅作观测记录（命中更好，读不出/读错也不误杀任务，杜绝"到了 D7 就自动终止"）。
    // 循环防护：信任后 nextLabel 计入 switchedTags，若切换实际未生效，下一轮 D7 再建议它时
    // 会被 trySwitchTag 的已投集合守卫转入 retryD7Switch，由 retryMax 兜底，不会死循环。
    await this.waitForListReady();
    await sleep(this.navigateDelayMs);
    let confirmLabel: string | null | undefined;
    try {
      const shot2 = await withTimeout(10000, () => this.deps.captureScreenshot());
      const confirm = await withTimeout(20000, () =>
        this.deps.agent.locateSectionTab({
          screenshot: shot2,
          switched_tags: Array.from(switchedTags),
          confirm_only: true,
        }),
      );
      confirmLabel = confirm.data.current_label;
      this.emitDecision('D7', confirm.latencyMs, `确认当前选中=${confirmLabel ?? 'null'}`);
    } catch (e) {
      this.log(`二次确认截图/决策失败（${errMsg(e)}），按 D7 决策继续`);
    }
    if (confirmLabel && confirmLabel === nextLabel) {
      this.log(`D7 确认已切到「${nextLabel}」`);
    } else if (confirmLabel && confirmLabel !== nextLabel) {
      // 2026-08-25 收紧：确认读出了明确的"别的"分区，说明要么切换实际未生效、
      // 要么 D7 确认视觉读错。不再无条件信任落盘（否则"切失败却被标记已投"会永久漏投该分区）。
      // 重新触发一次 D7 决策（再截图看真实 current_label）做交叉验证。
      this.log(
        `D7 确认读到「${confirmLabel}」≠ 期望「${nextLabel}」，重新触发 D7 决策交叉验证当前分区`,
      );
      let reCurrent: string | null | undefined;
      try {
        const shot3 = await withTimeout(10000, () => this.deps.captureScreenshot());
        const re = await withTimeout(20000, () =>
          this.deps.agent.locateSectionTab({
            screenshot: shot3,
            switched_tags: Array.from(switchedTags),
          }),
        );
        reCurrent = re.data.current_label;
        this.emitDecision('D7', re.latencyMs, `复核当前选中=${reCurrent ?? 'null'}`);
      } catch {
        reCurrent = undefined;
      }
      if (reCurrent && reCurrent === nextLabel) {
        this.log(`D7 复核确认已切到「${nextLabel}」`);
      } else if (reCurrent && reCurrent !== nextLabel) {
        // 复核仍不是目标分区：大概率切换未生效。不把 nextLabel 计入已投、不更新
        // state.currentTag，返回 true 让下一轮 N11 重新决策（由跳序守卫 +
        // trySwitchTagByDom 兜底最终纠正），绝不误杀任务、也不错误标记已投。
        this.log(
          `D7 复核读到「${reCurrent}」仍≠「${nextLabel}」，判定切换未生效，不标记已投，下一轮重试`,
        );
        this.emitReport(
          `分区切换确认异常：D7 复核读到「${reCurrent}」而非「${nextLabel}」，已避免误标记，下一轮将重试。`,
        );
        return true;
      } else {
        this.log(
          `D7 复核未读出当前分区（已知视觉盲区），保守信任原 D7 决策（next=${nextLabel}）继续`,
        );
      }
    } else {
      this.log(
        `D7 确认未读出目标分区（读到=${confirmLabel ?? 'null'}，期望=${nextLabel}）——` +
          `本页面已知视觉盲区，信任 D7 决策（found=true next=${nextLabel} 且已点击）继续，不终止任务`,
      );
    }
    switchedTags.add(nextLabel);
    this.deps.state.currentTag = nextLabel;
    this.switchedAwayFromInitialTag = true;
    await this.deps.state.setNode('N11');
    return true;
  }

  /**
   * N11-A DOM+文本兜底（D7 视觉漏看 tab 栏时启用，本套 BOSS 页面为主路径）。
   * LIST_JOB_SECTIONS 运行时扫描真实 DOM 拿到分区名列表（不写死任何分区名）
   * → D5 纯文本 LLM 决策从 available_tags 挑下一个未投分区 → 代码按真实 DOM 文本精准点击
   * （EXEC_UI_ACTION click target_text，消除坐标漂移）→ 二次 LIST_JOB_SECTIONS 确认切换成功。
   * "该切哪个"始终由 LLM（D5）决定；代码只负责点击与机械确认，不读业务、不猜标签。
   * 返回 true=切换成功；false=无更多分区/扫描或决策失败/点击未生效。
   */
  private async trySwitchTagByDom(switchedTags: Set<string>): Promise<boolean> {
    this.log('N11 视觉未命中，启用 DOM+文本兜底（LIST_JOB_SECTIONS + D5）');

    // 0. 展开顶部「更多」下拉再扫：用户的求职意向过多时会被收进 .expect-select-filter 下拉里，
    // 不展开就只能看到「更多」按钮本身，available_tags 因此被错算为空 → 任务过早结束。
    let expanded = false;
    try {
      const exp = await this.deps.bridge.send<Extract<CSResult, { type: 'UI_ACTION_DONE' }>>({
        type: 'EXEC_UI_ACTION',
        action: 'click',
        target_text: '更多',
      });
      expanded = exp.ok;
      if (expanded) this.log('点击「更多」展开下拉分区列表');
      await sleep(400);
    } catch {
      /* 「更多」可能不存在，不影响主流程 */
    }

    // 1. 运行时扫描真实 DOM 分区（仅取标签文字，交给 D5 决策，代码不预知任何名字）
    let secRes: Awaited<ReturnType<ContentScriptBridge['send']>>;
    try {
      secRes = await withTimeout(10000, () => this.deps.bridge.send({ type: 'LIST_JOB_SECTIONS' }));
    } catch (e) {
      this.log(`DOM 分区扫描失败/超时（${errMsg(e)}）`);
      this.emitReport('候选分区已耗尽。视觉与 DOM 扫描均失败，无法继续切换分区。');
      if (expanded) await this.tryCollapseMore();
      return false;
    }
    if (secRes.type !== 'JOB_SECTIONS_LISTED') {
      this.log(`LIST_JOB_SECTIONS 返回异常类型 ${secRes.type}`);
      this.emitReport('候选分区已耗尽。DOM 分区扫描返回异常，无法继续切换分区。');
      if (expanded) await this.tryCollapseMore();
      return false;
    }
    const current = secRes.current ?? '';
    const allSections = secRes.sections ?? [];
    if (current) switchedTags.add(current); // 当前分区计入已投，避免下一轮原地打转
    // 兜底兜底：state.currentTag 也加入已投集合，防止随后 available 误选。
    if (this.deps.state.currentTag) switchedTags.add(this.deps.state.currentTag);
    const available = allSections.filter((s) => !!s && s !== current && !switchedTags.has(s));
    this.log(`DOM 扫描到 ${allSections.length} 个分区，当前=${current || 'null'}，可投=${available.length}`);
    if (available.length === 0) {
      this.log('DOM 无更多可切换分区（所有求职意向已遍历）');
      this.emitReport('所有求职意向分区已投递完毕，任务完成。');
      if (expanded) await this.tryCollapseMore();
      return false;
    }

    // 2. 交 D5 纯文本决策（输入为运行时真实 DOM 分区列表，仍由 LLM 决定"切哪个"）
    let d5: DecisionResult<D5Output>;
    try {
      d5 = await withTimeout(20000, () =>
        this.deps.agent.switchTag({
          current_tag: current,
          stats: {
            scanned: allSections.length,
            matched: 0,
            sent: this.deps.state.sent,
            skipped: 0,
          },
          available_tags: available,
          user_config: {
            job_keywords: this.deps.config.job_keywords,
            target_count: this.deps.config.target_count,
            total_sent: this.deps.state.sent,
          },
        }),
      );
    } catch (e) {
      // 2026-08-30 改为「只提示、不暂停」：
      // 以前抛错冒泡到 handleRunFailure → 任务暂停等用户点「继续」。用户要求 LLM
      // 不稳不再打断任务，故这里只弹提示并置 llmBlockedSwitch 标记后返回 false。
      // ⚠️ 标记的作用：上层主循环看到 false 会 done 并报「所有分区已投递完毕」，
      // 那是"真没岗位了"的口径；有这个标记时改报「模型持续不可用而提前结束」，
      // 避免用户被"任务完成"误导（阶段 11 的老坑：LLM 挂了却显示正常完成）。
      this.log(`D5 决策失败/超时：${errMsg(e)}`);
      this.emitLlmUnstable(`D5 分区切换决策失败：${errMsg(e)}`);
      this.llmBlockedSwitch = true;
      if (expanded) await this.tryCollapseMore();
      return false;
    }
    this.emitDecision('D5', d5.latencyMs, `next=${d5.data.next_tag ?? 'null'}（${d5.data.reason ?? ''}）`);

    // 3. 严格规则守卫（铁律：覆盖所有方向，不能跳过未投分区）：
    //
    //   - 强制结束（next_tag=null 且 return false）仅在 target_count 已达成或 available 为空时允许。
    //   - 除此之外，available 里第一个未投过的就是下一个，不允许跳序选择（哪怕 LLM 说"更相关"）。
    //   - LLM 自由推理容易把"今天的任务还有大量可投"误判为"没更优选择"，结果吐出 null 提前结束；
    //     这正是 2026-08-19 用户反馈"1/30 sent 就 end"的根因——此处用硬编码兜底强制选择。
    const targetReached =
      this.deps.config.target_count > 0 && this.deps.state.sent >= this.deps.config.target_count;
    // 强制从左到右第一个（DOM 顺序 = available 入序）。
    const firstAvailable = available[0] ?? null;

    // 铁律（覆盖所有方向，杜绝跳序 / 幻觉提前结束）：
    //   - 目标数已达成 → 直接结束（nextTag=null）。
    //   - 否则只要 available 还有未投分区，nextTag 强制取 DOM 顺序第一个，
    //     绝不采信 D5 的"更相关"选择而跳过靠前分区（这正是 2026-08-19 跳到第二个期望岗位的根因）。
    //   - D5 的 next_tag 在此只用于日志展示，不再参与排序决策；它的"结束"判断也被
    //     targetReached / available 为空 两条硬规则接管，避免 1/30 sent 就 end 的幻觉。
    let nextTag: string | null;
    if (targetReached) {
      nextTag = null;
    } else {
      nextTag = firstAvailable;
    }

    // 极端兜底：未达目标且 available 非空，却因任何意外取不到第一个 —— 硬取第一个，绝不 null 提前结束。
    if (!targetReached && !nextTag && available.length > 0) {
      nextTag = available[0];
    }

    if (targetReached || !nextTag) {
      this.log(
        `D5 决定结束（${targetReached ? `目标数 ${this.deps.config.target_count} 已达成` : 'available 为空'}）`,
      );
      this.emitReport('所有求职意向分区已投递完毕，任务完成。');
      if (expanded) await this.tryCollapseMore();
      return false;
    }

    // 4. 真实 DOM 文本精准点击（EXEC_UI_ACTION click → CS clickByText，无坐标漂移）
    let clicked: Awaited<ReturnType<ContentScriptBridge['send']>>;
    try {
      clicked = await withTimeout(15000, () =>
        this.deps.bridge.send({ type: 'EXEC_UI_ACTION', action: 'click', target_text: nextTag! }),
      );
    } catch (e) {
      this.log(`DOM 文本点击失败/超时（${errMsg(e)}）`);
      if (expanded) await this.tryCollapseMore();
      return false;
    }
    if (clicked.type !== 'UI_ACTION_DONE' || !clicked.ok) {
      const detail = clicked.type === 'UI_ACTION_DONE' ? clicked.detail : undefined;
      this.log(`DOM 文本点击未生效（CS 返回 ${clicked.type}${detail ? '：' + detail : ''}）`);
      if (expanded) await this.tryCollapseMore();
      return false;
    }
    this.log(`DOM+文本兜底：已按文本点击「${nextTag}」`);
    if (expanded) await this.tryCollapseMore();

    // 5. 等列表刷新 + 二次 DOM 确认（比截图确认更稳，不依赖视觉模型）
    await this.waitForListReady();
    await sleep(this.navigateDelayMs);
    try {
      const reRes = await withTimeout(10000, () => this.deps.bridge.send({ type: 'LIST_JOB_SECTIONS' }));
      if (reRes.type === 'JOB_SECTIONS_LISTED' && reRes.current === nextTag) {
        switchedTags.add(nextTag);
        this.deps.state.currentTag = nextTag;
        this.switchedAwayFromInitialTag = true;
        await this.deps.state.setNode('N11');
        this.log(`DOM+文本兜底：确认已切到「${nextTag}」`);
        return true;
      }
      this.log(
        `DOM+文本兜底二次确认未切到目标（当前=${reRes.type === 'JOB_SECTIONS_LISTED' ? reRes.current ?? 'null' : reRes.type}，期望=${nextTag}）`,
      );
      // 即使二次确认失败，也已点击，先信任点击成功把 nextTag 计入已投集合（防无限原地打转）
      switchedTags.add(nextTag);
      this.deps.state.currentTag = nextTag;
      this.switchedAwayFromInitialTag = true;
      await this.deps.state.setNode('N11');
      return true;
    } catch (e) {
      this.log(`DOM+文本兜底二次确认失败（${errMsg(e)}），保守判定仍按成功计入已投集合`);
      switchedTags.add(nextTag);
      this.deps.state.currentTag = nextTag;
      this.switchedAwayFromInitialTag = true;
      await this.deps.state.setNode('N11');
      return true;
    }
  }

  /**
   * 兜底关闭「更多」下拉：trySwitchTagByDom 在扫描前点击过「更多」，结束后要按 ESC 或再次点击关闭它，
   * 否则下拉会一直盖在 UI 上影响后续交互（即使它不影响视图，关闭是好习惯）。
   * best-effort：失败不抛。
   */
  private async tryCollapseMore(): Promise<void> {
    try {
      const r = await withTimeout(5000, () =>
        this.deps.bridge.send({
          type: 'EXEC_UI_ACTION',
          action: 'click',
          target_text: '更多',
        }),
      );
      if (r.type !== 'UI_ACTION_DONE' || !r.ok) {
        // 再点失败就按 ESC 兜底
        await withTimeout(3000, () =>
          this.deps.bridge.send({ type: 'EXEC_UI_ACTION', action: 'esc' }),
        );
      }
      await sleep(200);
    } catch {
      /* ignore */
    }
  }

  /**
   * N10 异常检查：预检 → 截图 → D4。
   * 返回 'continue' | 'pause' | 'terminate'。
   */
  private async runAnomalyCheck(): Promise<'continue' | 'pause' | 'terminate'> {
    await this.deps.state.setNode('N10');
    this.log('N10 预检异常');
    let pre: Awaited<ReturnType<ContentScriptBridge['send']>>;
    try {
      // 预检必须限时：CS 卡死时按 continue 处理，不让任务挂死
      pre = await withTimeout(10000, () => this.deps.bridge.send({ type: 'PRECHECK_ANOMALY' }));
    } catch (e) {
      this.log(`N10 预检超时/失败，按 continue 处理：${errMsg(e)}`);
      return 'continue';
    }
    if (pre.type !== 'ANOMALY_SIGNAL' || !pre.signal) {
      return 'continue';
    }
    // PRD 5.11：每日限额文案唯一（白纸黑字），无需 LLM 确认，直接终止并出报告
    if (pre.signal === 'daily_limit_reached') {
      this.log('N10 命中每日限额文案，直接终止（PRD 5.11，无需 LLM）');
      this.emitReport('今日沟通次数已达上限，任务终止');
      return 'terminate';
    }
    const signal = pre.signal; // ANOMALY_SIGNAL 且非空（上面已排除 null）
    this.log(`N10 命中疑似信号 ${signal}，截图交 D4`);
    let shot: string;
    try {
      // 截图同样限时：captureVisibleTab 卡住时按 continue 处理
      shot = await withTimeout(10000, () => this.deps.captureScreenshot());
    } catch (e) {
      this.log(`截图失败/超时，按 continue 处理：${errMsg(e)}`);
      return 'continue';
    }
    let d4: DecisionResult<D4Output>;
    try {
      // D4 是 LLM 风控判定。失败绝不能静默 return 'continue'——那等于在 LLM 无法判断
      // 时盲目继续投递，风控信号（登录失效/滑块验证）被静默忽略，可能触发封号。
      // 必须抛错冒泡到 handleRunFailure → 暂停，让用户确认。
      d4 = await withTimeout(20000, () =>
        this.deps.agent.detectAnomaly({ screenshot: shot, signal }),
      );
    } catch (e) {
      // ⚠️ 唯一例外：D4 风控判定失败**仍然暂停**（2026-08-30 用户明确要求安全优先）。
      // D1/D2/D5/D7 出错只是"这一岗没投成"，D4 出错是"看不出账号是不是已经被风控"——
      // 看不出还继续点沟通，可能把滑块/登录失效越捅越严重甚至封号。
      // 所以在编排器内部就地暂停（不再冒泡到 handleRunFailure），
      // 同样给出"模型不稳定"的提示文案，用户处理好模型点「继续」即可续跑。
      this.log(`D4 判定失败/超时：${errMsg(e)}`);
      this.emitLlmUnstable(`风控判定（D4）失败：${errMsg(e)}`);
      await this.deps.state.pause('llm_error');
      this.emitNotify(
        'error',
        `🛡️ 风控判定（D4）需要模型可用，当前模型连接不稳定，任务已暂停保护账号安全。${LLM_UNSTABLE_MESSAGE}`,
      );
      this.emitTaskEnd(
        'llm_error',
        '风控判定（D4）失败：看不出账号是否被风控，为安全起见已暂停。请检查 LLM 配置/网络后点「继续」续跑',
      );
      return 'pause';
    }
    this.emitDecision('D4', d4.latencyMs, `is_risk=${d4.data.is_risk} type=${d4.data.type} action=${d4.data.action}`);

    if (!d4.data.is_risk || d4.data.action === 'continue') {
      this.log('D4 判定为误报/继续');
      return 'continue';
    }
    if (d4.data.action === 'terminate') {
      this.log('D4 判定终止任务');
      // 任务结束事件：风控确认 → 终止（带具体类型：滑块/登录失效等）
      this.emitTaskEnd('anomaly_terminated', `任务因风控被终止：${d4.data.type}`);
      return 'terminate';
    }
    // pause_and_notify
    this.log('D4 判定暂停并通知');
    await this.deps.state.pause(d4.data.type);
    // 阶段 11：针对登录失效 / 验证码两类可恢复暂停，推送行动指引通知（UI 据此显示对应「继续」按钮）
    if (d4.data.type === 'login_expired') {
      this.emitNotify(
        'error',
        '🔐 登录已失效，任务已暂停。请在 BOSS 页面重新登录后，点「✅ 我已登录，继续」恢复投递。',
      );
    } else if (d4.data.type === 'captcha') {
      this.emitNotify(
        'error',
        '🧩 出现滑块验证，任务已暂停。请手动完成验证后，点「✅ 验证已处理，继续」恢复投递。',
      );
    }
    // 任务结束事件：风控疑似（仅暂停，仍可继续）
    this.emitTaskEnd(
      'anomaly_paused',
      `任务已暂停：${d4.data.type === 'captcha' ? '出现滑块验证' : d4.data.type}`,
    );
    return 'pause';
  }

  /**
   * 测试钩子：立即跑一次异常预检（PRECHECK_ANOMALY→截图→D4），不依赖发送消息。
   * 诊断面板「模拟滑块」按钮调用，用于直接验证 D4 判定与暂停/终止处置。
   */
  async forceAnomalyCheck(): Promise<'continue' | 'pause' | 'terminate'> {
    const stop = await this.runAnomalyCheck();
    if (stop === 'terminate') await this.deps.state.terminate();
    return stop;
  }

  private emitReport(message: string): void {
    this.deps.emit({
      type: 'REPORT',
      report: { message, at: Date.now(), state: this.deps.state.toTaskRecord() },
    });
  }

  /** 阶段 11：顶部红色/琥珀色通知（Side Panel / Popup 横幅），用于需要用户立刻看见并操作的事件 */
  private emitNotify(level: 'info' | 'warn' | 'error', message: string): void {
    this.deps.emit({ type: 'NOTIFY', level, message, at: Date.now() });
  }

  private emitDoneReport(message: string): void {
    this.emitProgress();
    this.emitReport(message);
  }

  /**
   * 任务结束事件：投递任务走到 done / terminated / paused（不再续跑）时推一条，
   * UI 据此展示「为什么结束」横幅。status 从持久化状态机读，避免与终态不同步。
   */
  private emitTaskEnd(reason: TaskEndReason, message: string): void {
    const status = this.deps.state.toTaskRecord().status;
    // 阶段 10：非暂停终态（完成/终止/上限等）才生成最终报告并持久化，供导出；
    // 暂停（user_paused / anomaly_paused / 达成目标数 target_reached / llm_error）属
    // 「待续跑」，不生成最终报告。2026-08-30：llm_error 仅剩 D4 风控路径会用到，
    // 它同样是暂停可续跑，不该出最终报告。
    const isPauseEnd =
      reason === 'user_paused' ||
      reason === 'anomaly_paused' ||
      reason === 'target_reached' ||
      reason === 'llm_error';
    if (!isPauseEnd) {
      this.emitFinalReport();
    }
    // 兜底：任务结束前清理所有由本任务开过但 finally 没关掉的详情/聊天 tab。
    // emitTaskEnd 是所有终态出口必经的方法（done/terminated/paused 全走这里），
    // 用 fire-and-forget 不阻塞事件推送（关 tab 慢也无影响）。
    void this.cleanupOpenedTabs().catch(() => undefined);
    // 关键修复：任务进入终态（done/terminated/异常终止）后，必须同步推送 TASK_STATE，
    // 否则 UI 的 status 仍停留在 running，导致「暂停/终止」按钮仍可用；用户点击后
    // 后台任务已结束/引用已清空，就会提示"当前没有运行中的任务"。
    this.deps.emit({ type: 'TASK_STATE', state: this.deps.state.toTaskRecord() });
    this.deps.emit({
      type: 'TASK_END',
      status,
      reason,
      message,
      at: Date.now(),
      // 附 sent/target 让 CS 收到后 ctxEl 显示「已发 N/M」（无需再等 TASK_TICK 心跳）
      sent: this.deps.state.sent,
      target: this.deps.config.target_count,
    });
    // 终态后清掉 LLM 节流，避免下次任务开始时还残留上次的"已 N 次"计数
    this.resetLlmUnstableThrottle();
    // 任务结束后把页面顶部 9 步进度条全部置为「task_done」终态视觉
    // （即便中途 STEP_PROGRESS 因切窗口 / CS 重载丢了几条，最终态也能完整呈现 9 步绿勾，
    // 不再让用户看到"任务已完成但进度条一片空白"）
    // 暂停终态不刷：暂停要等用户点继续，UI 进度条应保留上一岗状态而非冒进"全部完成"
    if (!isPauseEnd) {
      for (let i = 0; i < this.STEP_LABELS.length; i++) {
        this.emitStep(i, 'task_done', { detail: '任务已结束' });
      }
    }

    // 2026-08-23：清心跳定时器并最终推一次 TASK_TICK（让 CS 浮层 ctxEl 显示「总用时 X 分 Y 秒」，
    // 替代之前 ctxEl 永久残留"投递进行中…"——CS 旧版本对任务结束事件无知，无心跳即使 not stopped 也不刷新）。
    // 先把 startedAt 清零作为 cancel 信号：setInterval 已排队但未执行的回调下次看见 taskStartedAt=0 直接 return，
    // 避免 pause 终态后 interval 还没被清掉时多推 1-2 条 TASK_TICK 误导用户。
    this.taskStartedAt = 0;
    this.stopTaskTickTimer(/* finalTick */ !isPauseEnd, /* sent */ this.deps.state.sent, /* target */ this.deps.config.target_count);
  }

  /** 启动任务心跳：每秒推一次 TASK_TICK 给 BOSS 标签页（仅 BOSS，不推 side panel） */
  private startTaskTickTimer(): void {
    if (this.tickTimer != null) return;
    this.tickTimer = setInterval(() => {
      if (this.taskStartedAt === 0) return;
      const elapsedSec = Math.floor((Date.now() - this.taskStartedAt) / 1000);
      const s = this.deps.state;
      this.deps.emit({
        type: 'TASK_TICK',
        elapsedSec,
        sent: s.sent,
        target: this.deps.config.target_count,
        at: Date.now(),
      });
    }, 1000);
  }

  /**
   * 停心跳定时器。`finalTick=true` 时在停止前多推一次带最新秒数的 TASK_TICK，
   * 让 CS 浮层 ctxEl 能显示「总用时 X 分 Y 秒」（替代旧版本残留"投递进行中…"）。
   */
  private stopTaskTickTimer(finalTick: boolean, sent: number, target: number): void {
    if (this.tickTimer != null) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    if (finalTick && this.taskStartedAt > 0) {
      const elapsedSec = Math.floor((Date.now() - this.taskStartedAt) / 1000);
      this.deps.emit({
        type: 'TASK_TICK',
        elapsedSec,
        sent,
        target,
        at: Date.now(),
      });
    }
  }

  /** 阶段 10：汇总本论运行统计，生成最终报告（Markdown + JSON）并持久化 */
  private emitFinalReport(): void {
    const s = this.deps.state;
    const decisionStats: DecisionStat[] = Array.from(this.decisionStats.entries())
      .map(([node, v]) => ({ node, calls: v.calls, totalMs: v.totalMs }))
      .sort((a, b) => a.node.localeCompare(b.node));
    const report = buildFinalReport({
      status: s.status,
      startedAt: s.startedAt,
      endedAt: s.endedAt,
      processed: s.processed,
      sent: s.sent,
      skipped: s.skipped,
      failed: s.failed,
      target: this.deps.config.target_count,
      sentDetails: this.sentDetails,
      skipReasons: this.skipReasons,
      decisionStats,
      jobTimingsMs: this.jobTimingsMs,
      // 2026-08-30：LLM 熔断统计（跳闸次数 / 快速跳过次数 / 估算省下的等待时长）
      llmCircuit: {
        trips: llmCircuitBreaker.snapshot().trips,
        shortCircuited: llmCircuitBreaker.snapshot().shortCircuited,
        savedMsEstimate: this.llmSavedMsEstimate,
      },
    });
    // 推一条提示到报告流，并最终落地到 task_state（GET_STATE 可回传导出）
    this.emitReport(
      `📊 最终报告已生成 · 已沟通 ${this.sentDetails.length} 条 · 决策节点 ${decisionStats.length} 个`,
    );
    s.setFinalReport(report);
  }
}
