// ============================================================================
// SW ↔ CS ↔ UI 消息协议
// 阶段 0 仅定义契约骨架，具体字段在后续阶段填充。
// 统一包一层 { target } 以便运行时路由。
// ============================================================================
import type { JobBrief, AnomalySignal, TaskRecord, UiActionSnapshotItem, JobSearchFilters, ConfigRecord } from './types';
import type { FilterSignal, BossFilterConfig } from '../content/boss-filter';
import type { DiscoverResult } from '../content/job-discoverer';

/* ---------- 实时进度（7 步投递流水线） ---------- */
/**
 * 2026-08-30 新增 'waiting'：LLM 熔断期间的「等待模型恢复」态。
 * 与 pending（还没轮到）区分开——这一步是卡住了在等模型，不是没开始。
 */
export type StepProgressStatus = 'pending' | 'running' | 'done' | 'task_done' | 'waiting';

/** 单步进度载荷：编排器在每个投递步骤 emit，侧边栏 / BOSS 页面共用同一形状 */
export interface StepProgressPayload {
  /** 0-based 步骤序号 */
  index: number;
  /** 步骤总数（固定 7） */
  total: number;
  /** 步骤中文标签 */
  label: string;
  status: StepProgressStatus;
  /** 可选明细（如当前岗位名 / 进度数字） */
  detail?: string;
  /** 当前正在处理的岗位标题 */
  jobTitle?: string;
  /** 当前岗位在批次中的序号（1-based） */
  jobIndex?: number;
  /** 批次岗位总数 */
  jobTotal?: number;
}

/** LLM 连接不稳定时的友好提示：多次重试失败后弹出，替代「3 次重试后仍不可用」的硬结束 */
export const LLM_UNSTABLE_MESSAGE =
  'LLM 连接不稳定，请稍作等待或更换更通畅的模型（如豆包 doubao-seed-2-1-turbo / 通义 qwen-vl-plus）后点「继续」续跑';

/* ---------- SW → CS 命令（编排器驱动手脚） ---------- */
export type CSCommand =
  | { type: 'PING' }
  | { type: 'SCROLL_ONCE'; step?: number }
  /** D7 切换分区前：把页面滚回顶部，让顶部 tab 栏进入视口（captureVisibleTab 只拍可见区域） */
  | { type: 'SCROLL_TO_TOP' }
  /** N1 导航：可带 URL 筛选参数（city/jobType/degree/…），一次导航完成"进列表+筛选" */
  | { type: 'NAVIGATE_LIST'; keyword?: string; filters?: JobSearchFilters }
  | { type: 'SET_BOSS_FILTERS'; config: BossFilterConfig }
  | { type: 'DISCOVER_JOBS'; batchSize: number; keywords?: string[]; communicatedToday?: string[]; sessionSeenKeys?: string[] }
  | { type: 'EXTRACT_JD'; url: string; jobKey: string }
  | { type: 'SEND'; job: JobBrief; opening: string; listUrl: string; round?: number }
  /**
   * N7 新标签页详情投递：在当前标签页已是岗位详情页（/job_detail/...）时，
   * 直接点「立即沟通/继续沟通」并整页跳转到聊天页完成发送。原职位列表标签页不被导航走。
   */
  | { type: 'SEND_DETAIL_TAB'; job: JobBrief; opening: string; listUrl: string; round?: number }
  /**
   * 从列表页右侧面板提取「查看更多信息」的完整 URL（含 securityId）。
   * BOSS 详情页必须携带 securityId，否则会被重定向到首页。
   */
  | { type: 'GET_DETAIL_URL' }
  /** 返回列表页；url 为筛选后的目标地址（缺省用默认列表） */
  | { type: 'RETURN_TO_LIST'; url?: string }
  /** 整页返回列表后恢复发现进度：按离开前保存的卡片数重新滚动并复位滚动条 */
  | { type: 'RESTORE_LIST_PROGRESS' }
  /**
   * 把页面滚动条复位到指定位置（纯滚动，无业务语义）。
   * 用于薪资截图完成后把页面拉回「本岗位卡片所在位置」，
   * 避免页面停在顶部、与正在处理的岗位脱节（2026-08-30）。
   */
  | { type: 'RESTORE_SCROLL'; y: number }
  /** 获取当前页面可用的岗位分区/子分类标签（推荐职位、期望职位及其子类） */
  | { type: 'LIST_JOB_SECTIONS' }
  /** 探测当前是否已在「就绪的列表页」（jobListContainer 存在且已渲染岗位卡片） */
  | { type: 'CHECK_LIST_READY' }
  | { type: 'SWITCH_TAG'; tag: string }
  | { type: 'PRECHECK_ANOMALY' }
  /** D6 页面操作：收集当前页面可交互元素快照（供 LLM 决策"点哪里"） */
  | { type: 'GET_UI_SNAPSHOT'; maxItems?: number }
  /** D6 页面操作：执行一次点击/悬停/关闭弹窗（由 LLM 决定 target_text） */
  | { type: 'EXEC_UI_ACTION'; action: 'click' | 'hover' | 'esc'; target_text?: string }
  /** D7 视觉兜底：按归一化坐标（0~1）点击页面元素（视觉模型给出标签位置，CS 用 viewport 比例换算实际坐标） */
  | { type: 'CLICK_AT'; xf: number; yf: number }
  /** SW → CS：实时进度更新（9 步投递流水线），内容脚本据此渲染页面顶部进度条 */
  | { type: 'STEP_PROGRESS'; payload: StepProgressPayload }
  /** SW → CS：通知转发（侧边栏 NOTIFY 同时推到 BOSS 页面浮层 toast）。 */
  | { type: 'NOTIFY'; level: 'info' | 'warn' | 'error'; message: string; at: number }
  /**
   * SW → CS：任务进入终态（done / terminated / paused / all_exhausted ...），
   * CS 据此把页面顶部进度条切到「任务已结束 ✓」终态（修复 2026-08-23 ctxEl
   * 残留"投递进行中…"的根因：CS 只听 STEP_PROGRESS，对结束事件无知）。
   * 端到端信息附带：已沟通数 sent / 目标 target，方便用户一眼看清任务结果。
   */
  | {
      type: 'TASK_END';
      status: 'done' | 'terminated' | 'paused';
      reason: string;
      message: string;
      at: number;
      /** 已发送数（可选）/ 目标数（可选）。侧边栏 store 在 SW 侧已有终态信息 */
      sent?: number;
      target?: number;
    }
  /**
   * SW → CS：实时刷新进度上下文（当前岗位 / 已发 / 目标），
   * CS 用此驱动 ctxEl 的「用时 + 已发 N / M」实时刷新（每秒一次）。
   */
  | { type: 'TASK_TICK'; elapsedSec: number; sent: number; target: number; at: number }
  /** SW → CS：重置工作记录后，通知 BOSS 页面浮层隐藏并复位（清除底部进度条残留） */
  | { type: 'HIDE_OVERLAY' };

/* ---------- CS → SW 结果 ---------- */
export type CSResult =
  | { type: 'PONG'; url: string; readyState: DocumentReadyState }
  | { type: 'TAG_SWITCHED'; url: string; readyState: DocumentReadyState }
  | { type: 'SCROLLED'; grew: boolean; cardsAfter: number; atBottom: boolean; waitedMs: number }
  /** SCROLL_TO_TOP 执行结果（纯滚动，无业务语义） */
  | { type: 'SCROLLED_TOP' }
  /** RESTORE_SCROLL 执行结果：复位后的实际滚动位置 */
  | { type: 'SCROLL_RESTORED'; y: number }
  | { type: 'FILTERS_APPLIED'; signals: FilterSignal[] }
  | {
      type: 'JOBS_DISCOVERED';
      candidates: JobBrief[];
      stats: DiscoverResult['stats'];
      dedupLogs: string[];
    }
  | { type: 'JD_EXTRACTED'; brief: JobBrief }
  | { type: 'DETAIL_URL'; url: string | null }
  | { type: 'SEND_RESULT'; jobKey: string; sent: boolean; errorType?: string | null }
  /** SEND 在列表页点击「立即沟通」后整页跳转到聊天页的 ack：
   *  CS 不直接返回最终结果，而是等聊天页 completeWorkflowPendingSend 接管后
   *  由聊天页自发回传 SEND_RESULT。编排器据此保持 pending 不提前 resolve。 */
  | { type: 'SEND_NAVIGATING'; jobKey: string }
  | {
      type: 'ANOMALY_SIGNAL';
      /** 只可能是「疑似」信号或 null，结论由 D4 给 */
      signal: AnomalySignal | null;
      detail?: { matchedText: string | null; matchedBy: string | null; excludedRegions: number };
    }
  /** 返回列表结果；navigated=true 表示发生了整页跳转（调用方可等页面加载） */
  | { type: 'RETURNED'; navigated?: boolean }
  /** 列表发现进度恢复结果（滚动重建懒加载卡片 + 复位滚动条） */
  | {
      type: 'LIST_PROGRESS_RESTORED';
      restored: boolean;
      /** 客观原因码：ok/already/no_state/stale/url_mismatch/not_list_page/no_growth/budget */
      reason: string;
      scrolls: number;
      cardCount: number;
      targetCardCount: number;
      scrollY: number;
      targetScrollY: number;
    }
  /** 当前页面可用的岗位分区/子分类标签列表；current 为当前激活的最具体标签 */
  | { type: 'JOB_SECTIONS_LISTED'; sections: string[]; current?: string }
  /** 列表就绪探测结果：ready=已在列表页且已渲染卡片；cardCount=当前可见岗位数 */
  | { type: 'LIST_READY'; ready: boolean; cardCount: number }
  | { type: 'CS_READY'; url: string }
  /** D6 页面操作：当前页面可交互元素快照 */
  | { type: 'UI_SNAPSHOT'; items: UiActionSnapshotItem[]; count: number }
  /** D6 页面操作：一次点击/关闭弹窗的执行结果 */
  | { type: 'UI_ACTION_DONE'; ok: boolean; selected: boolean; detail?: string }
  /** D7 视觉兜底：按坐标点击的执行结果 */
  | { type: 'CLICKED_AT'; ok: boolean; detail?: string }
  /** CS → SW：请求 D3 截图+LLM 校验（气泡数校验失败时触发） */
  | { type: 'D3_VERIFY_REQUEST'; context: { bubble_count_before: number; opening_prefix: string } }
  /** CS 无法处理该命令（未实现 / 执行出错），绝不返回假数据冒充成功 */
  | { type: 'CS_ERROR'; command: string; message: string }
  /** CS 收到 STEP_PROGRESS 的良性 ack（SW 侧 fire-and-forget，不依赖回包） */
  | { type: 'STEP_ACK' };

/* ---------- UI → SW 命令 ---------- */
export type SWCommand =
  | { type: 'START_TASK'; test?: WfTestFlags }
  | { type: 'PAUSE_TASK' }
  | { type: 'RESUME_TASK' }
  | { type: 'TERMINATE_TASK' }
  | { type: 'GET_STATE' }
  /** 重置工作记录：手动点击「重置」按钮触发，清空已投递数 / 三层去重集合 / 报告（持久化 task_state）。
   *  只有用户主动点击才会触发；关闭插件、关闭浏览器、重启电脑都不会自动重置（工作记录本就持久化在 chrome.storage）。 */
  | { type: 'RESET_TASK' }
  /** 测试钩子：立即跑一次异常预检（PRECHECK_ANOMALY→截图→D4），用于不发送消息直接验证 D4 */
  | { type: 'TEST_RUN_ANOMALY' }
  /** 分区切换自检（D7 微探针）：不切换、只观测——滚顶→真实截图→真实 D7→文字回显
   *  模型读到的分区名/坐标 + 真实 DOM 分区文本，用于定位"切不过去"的真因（无需 Console） */
  | { type: 'TEST_SECTION_SWITCH' }
  /**
   * 薪资筛选检测（🔧 诊断面板「💰 薪资筛选检测」按钮）：扫描当前页岗位，
   * 可读薪资走本地硬规则判定，乱码/面议等不可读薪资由 SW 调 D1 视觉判定（附截图）。
   * jobs 为岗位标题+薪资原文；rects 为不可读薪资岗的薪资元素视口 rect（按 job_index 对应），
   * 由 SW 调 captureTabScreenshot + cropImage 完成截图裁剪（content script 无 tabs 权限）。
   */
  | {
      type: 'SALARY_DETECT';
      jobs: SalaryDetectJob[];
      config: ConfigRecord;
      rects: Array<SalaryDetectRect | null>;
    };

/** 阶段 8 真机测试用的临时开关（仅诊断面板「Workflow 测试台」发送，生产不带） */
export interface WfTestFlags {
  /** N10 每多少岗预检一次（默认 10），测 D4 时可设 1 */
  anomalyEvery?: number;
  /** 单岗超时熔断（ms，默认 60000），测熔断时可设小（如 3000） */
  jobTimeoutMs?: number;
  /** 测试钩子：让 generateOpening 永不返回，模拟单岗卡死触发超时熔断 */
  forceHang?: boolean;
}

/** 薪资检测：单个岗位的输入（标题 + 薪资原文） */
export interface SalaryDetectJob {
  job_title: string;
  salary_range: string;
}

/** 薪资检测：content script 发给 SW 的薪资元素视口 rect（由 SW 负责截图+裁剪） */
export interface SalaryDetectRect {
  job_index: number;
  x: number;
  y: number;
  width: number;
  height: number;
  vw: number;
  vh: number;
}

/** 薪资检测：单个岗位的判定结果（本地硬规则 + LLM 视觉 + 系统确定性裁决，三者并陈供面板渲染统一模板） */
export interface SalaryDetectItem {
  job_index: number;
  job_title: string;
  /** 薪资原文（可能乱码） */
  salary_text: string;
  /** 本地硬规则判定：decided=false 表示薪资不可读、本地无法判定，需看 llm */
  local: { decided: boolean; ok: boolean; reason: string };
  /** LLM 视觉判定（仅本地不可读岗有值）；截图缺失时为 null */
  llm: { match: boolean; reason: string; /** LLM 从薪资截图读出的原文（如"5-6K"/"150-200元/天"），用于面板渲染"LLM 识别薪资"字段 */ salary_text?: string } | null;
  /** 系统确定性裁决（基于 llm.salary_text + config.salary_ranges）：面板用其渲染"系统判断"字段。
   *  LLM 缺/未输出 salary_text/解析失败/单位未启用时为 undefined。 */
  systemVerdict?: {
    /** LLM 读出的薪资原文（与 llm.salary_text 相同，集中一份方便面板渲染） */
    parsedText: string;
    /** 解析出的单位标签：'元/月' | '元/天' | '元/时' */
    unitLabel: string;
    /** 用户配置中对应单位的范围，格式如 "1000-10000元/月" */
    userRangeText: string;
    /** 系统判断：true 符合用户要求，false 不符合 */
    systemOk: boolean;
    /** 系统裁决的具体原因（面板原样展示） */
    systemReason: string;
  };
  /** 实际发给 LLM 的薪资裁剪图（dataURL）。面板可直接渲染成缩略图，肉眼确认 LLM 收到了什么 */
  salary_image?: string;
  /** 调试用：截图捕获状态与裁剪尺寸（帮助确认 rect 是否对准薪资区域） */
  debug?: {
    /** 原始 rect（CSS 像素，视口坐标） */
    rect?: SalaryDetectRect;
    /** 实际截到的图片尺寸 */
    screenshot?: { width: number; height: number };
    /** 裁剪后小图尺寸 */
    crop?: { width: number; height: number };
    /** 截图/裁剪是否成功 */
    hasScreenshot: boolean;
    /** 若失败，失败原因 */
    error?: string;
  };
}

/** 薪资检测整体返回（SW → 面板） */
export interface SalaryDetectResult {
  ok: boolean;
  results: SalaryDetectItem[];
  message?: string;
}

/* ---------- SW → UI 事件（Port 长连接流） ---------- */
export interface ReportPayload {
  message: string;
  at: number;
  /** 部分 REPORT 会附带当时的任务快照（如任务启动/结束/异常终止），可选 */
  state?: unknown;
}

/**
 * 任务结束原因分类。
 * 投递任务结束时必须输出一条 TASK_END 事件，明确告诉用户「为什么结束」——
 * 用户主动暂停/终止、达到每日上限/目标投递数、所有分区遍历完没有更多可投、
 * 触发风控、LLM 异常、其它未捕获错误等都对应不同的 reason。
 */
export type TaskEndReason =
  | 'daily_limit' // 达到每日沟通上限
  | 'target_reached' // 达到目标投递数
  | 'all_exhausted' // 所有求职意向分区已遍历，无更多可投岗位
  | 'user_paused' // 用户主动暂停
  | 'user_terminated' // 用户主动终止
  | 'anomaly_paused' // 风控疑似（出现滑块等）→ 暂停
  | 'anomaly_terminated' // 风控确认 → 终止
  | 'llm_error' // LLM 持续调用失败 → 仅 D4 风控路径暂停（其余节点已改为只提示不暂停）
  | 'llm_blocked' // LLM 持续不可用导致分区切换不了，任务提前结束（done，非暂停，可再次开始续跑）
  | 'exception' // 任务异常（未分类错误）
  | 'completed'; // 任务正常结束（流程走完）

export type SWEvent =
  | { type: 'TASK_STATE'; state: TaskRecord }
  | { type: 'DECISION_LOG'; node: string; latencyMs: number; summary: string }
  | {
      type: 'PROGRESS';
      processed: number;
      sent: number;
      skipped: number;
      /** 失败数（发送可恢复失败），可选，向后兼容 */
      failed?: number;
      /** 目标投递数（config.target_count），可选，向后兼容 */
      target?: number;
    }
  | { type: 'REPORT'; report: ReportPayload }
  /**
   * 任务结束事件：投递任务走到 done / terminated / paused（且不再续跑）时推一条。
   * UI 据此在状态条上方展示「为什么结束」横幅，并把 lastEnd 写入 store 供下次启动清空。
   */
  | {
      type: 'TASK_END';
      status: string;
      reason: TaskEndReason;
      message: string;
      at: number;
      /** 已发送数（来自 state.sent，终态时持久化记录的最终值） */
      sent?: number;
      /** 目标投递数（来自 config.target_count；0 或 undefined 表示不限） */
      target?: number;
    }
  /** 工作记录已重置（用户手动点击「重置」）：UI 据此清空「为什么结束」横幅 / 通知 / 进度，状态置 idle。
   *  与 TASK_STATE(idle) 配合，确保侧边栏/弹窗立刻回到初始态。 */
  | { type: 'TASK_RESET'; at: number }
  /** 分区切换自检（D7 微探针）的实时逐步进度：推到 🔧 面板 stateView 即时渲染 */
  | { type: 'SECTION_PROBE'; message: string; at: number }
  /**
   * 红色/琥珀色通知（阶段 11 异常边界）：用于把"任务已因某原因暂停/终止"这类
   * 需要用户立刻看见并操作的事件推到 Side Panel 顶部横幅。level=error 渲染为红色，
   * level=warn 渲染为琥珀色，level=info 为普通提示。
   */
  | { type: 'NOTIFY'; level: 'info' | 'warn' | 'error'; message: string; at: number }
  /** 实时进度（9 步投递流水线）：推到侧边栏状态条，并由 pushUiEvent 同时转发到 BOSS 页面 */
  | { type: 'STEP_PROGRESS'; payload: StepProgressPayload }
  /**
   * 任务心跳（每秒一次）：仅用于 BOSS 页面浮层 ctxEl 实时刷新「用时 X 分｜已发 N/M」。
   * Side Panel / Popup 不订阅此事件（避免大流量无意义渲染）。
   */
  | { type: 'TASK_TICK'; elapsedSec: number; sent: number; target: number; at: number };

export type AnyMessage = CSCommand | CSResult | SWCommand | SWEvent;

export interface Enveloped<T extends AnyMessage = AnyMessage> {
  target: 'sw' | 'cs' | 'ui';
  msg: T;
}

export function envelope(target: 'sw' | 'cs' | 'ui', msg: AnyMessage): Enveloped {
  return { target, msg };
}
