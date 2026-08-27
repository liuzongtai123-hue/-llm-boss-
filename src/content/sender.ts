// ============================================================================
// 发送执行器（阶段 7 · PRD 5.9 完整链路）
//
// 这是从「点立即沟通」到「确认消息发出并跳回列表」的完整链路。
// 每一步都有 DOM 校验，失败时逐级降级，最终由 D3（截图+LLM）兜底判定。
//
// 链路：
//   不可恢复错误预检 → 会话去重
//   → Pointer 序列点「立即沟通」
//   → pollForSelector('.chat-input', 4000, 400ms)
//   → fillChatInputWithFallback（execCommand → composition → keyboard）
//   → sleep(300) → DOM 校验（textContent 非空 且 btn-send 可用）
//   → clickWithPointerEvents(btn-send)
//   → sleep(800~1200) → 气泡数 +1 校验
//        失败 → 截图 → D3 → LLM 判定
//   → postSendGuard() 三项原子化写入
//   → 返回结果（导航由 index.ts 编排器处理）
//
// 铁律合规：
//   - B1：输入框填充 ONLY execCommand('insertText') / CompositionEvent / keyboard
//   - B2：点击必派 pointerdown→mousedown→pointerup→mouseup→click
//   - B8：每步操作后随机等待 200-500ms
//   - A5：D3 仅在 DOM 校验失败时触发（条件触发，不滥用截图）
//   - 源文件无 .value= / .textContent= / .innerText= 赋值
// ============================================================================
import browser from 'webextension-polyfill';
import { SEL, SEL_EXT } from './selectors';
import { queryOne, queryAll, readText } from './dom-utils';
import {
  clickWithPointerEvents,
  fillChatInputWithFallback as defaultFillFunction,
  findChatInput,
  findSendButton,
  isSendButtonEnabled,
  readEditableText,
  type FillMethod,
  type FillResult,
} from './event-utils';
import type { JobBrief, D3Output } from '../shared/types';
import { envelope } from '../shared/messaging';
import { sleep, randomDelay, todayLocalStr, errMsg } from '../shared/utils';

/* ---------------------------------------------------------------------------
 * 类型
 * ------------------------------------------------------------------------- */

/** 不可恢复错误类型 —— 直接跳过，不消耗重试配额 */
export type UnrecoverableErrorType = 'job_removed' | 'already_communicated';

/** 发送结果 */
export interface SendResult {
  sent: boolean;
  errorType: string | null;
  fillMethod: FillMethod;
  d3Used: boolean;
  /** 不可恢复错误为 true 时，编排器不应重试 */
  unrecoverable: boolean;
  detail?: string;
}

/** 可注入依赖（测试时用 mock 替换） */
export interface SenderDeps {
  /** D3 截图+LLM 校验。生产环境由 index.ts 注入（发消息给 SW） */
  d3Verifier?: (ctx: { bubbleCountBefore: number; openingPrefix: string }) => Promise<D3Output>;
  /** postSendGuard 三项写入。生产环境用 Dexie 事务，测试用 mock */
  postSendWriter?: (params: PostSendWriteParams) => Promise<void>;
  /** 输入框填充函数（测试时可 mock 失败场景），默认用 event-utils 的三级兜底 */
  fillFunction?: (el: HTMLElement | null | undefined, text: string) => Promise<FillResult>;
  /** 每步随机等待下限（ms），默认 200 */
  minStepDelay?: number;
  /** 每步随机等待上限（ms），默认 500 */
  maxStepDelay?: number;
  /** 等待 chat-input 出现的超时（ms），默认 4000 */
  chatInputTimeout?: number;
  /** 轮询间隔（ms），默认 400 */
  pollInterval?: number;
}

/** postSendWriter 参数 */
export interface PostSendWriteParams {
  jobKey: string;
  opening: string;
  sent: boolean;
  errorType: string | null;
  round: number;
  date: string;
}

/* ---------------------------------------------------------------------------
 * 模块级会话暂存（第四重去重 · sender 侧）
 * ------------------------------------------------------------------------- */

const sessionSentStash = new Set<string>();

/** 该 jobKey 在本次运行中是否已发送过 */
export function isSessionSent(jobKey: string): boolean {
  return sessionSentStash.has(jobKey);
}

/** 清空会话暂存（跨任务重置时调用） */
export function clearSessionSentStash(): void {
  sessionSentStash.clear();
}

/* ---------------------------------------------------------------------------
 * 不可恢复错误检测
 * ------------------------------------------------------------------------- */

/** 不可恢复错误正则表（只检查特定容器文本，不做整页 indexOf） */
const UNRECOVERABLE_PATTERNS: Array<{ re: RegExp; errorType: UnrecoverableErrorType }> = [
  { re: /岗位已下架|职位已关闭|该职位已失效|职位不存在/, errorType: 'job_removed' },
  { re: /已沟通过|你们已经聊过了/, errorType: 'already_communicated' },
];

/**
 * 检测当前页面是否有不可恢复错误。
 * 检查范围：
 *   1. 「立即沟通」按钮文案是否变为「继续沟通」→ already_communicated
 *   2. 详情面板文本是否包含岗位下架关键词 → job_removed
 *   3. 聊天页顶部是否出现「已沟通过」提示 → already_communicated
 */
export function detectUnrecoverableError(): { errorType: UnrecoverableErrorType; detail: string } | null {
  // 1. 检查「立即沟通」按钮文案
  const startBtn = queryOne<HTMLElement>(SEL.startChatBtn);
  if (startBtn) {
    const btnText = readText(startBtn);
    if (btnText.includes('继续沟通') || btnText.includes('已沟通')) {
      return { errorType: 'already_communicated', detail: `按钮文案为"${btnText}"，已沟通过` };
    }
  }

  // 2. 检查详情面板文本（不做整页 indexOf，只读特定容器）
  const detailContainer = queryOne(SEL_EXT.jobDetailContainer);
  if (detailContainer) {
    const detailText = readText(detailContainer);
    for (const { re, errorType } of UNRECOVERABLE_PATTERNS) {
      if (re.test(detailText)) {
        return { errorType, detail: `详情面板检测到: ${re.source}` };
      }
    }
  }

  // 3. 检查聊天页是否有「已沟通」提示
  const chatContainer = queryOne(SEL_EXT.chatMessageList);
  if (chatContainer) {
    const chatText = readText(chatContainer);
    for (const { re, errorType } of UNRECOVERABLE_PATTERNS) {
      if (re.test(chatText)) {
        return { errorType, detail: `聊天区检测到: ${re.source}` };
      }
    }
  }

  return null;
}

/* ---------------------------------------------------------------------------
 * 沟通按钮状态检测（新限制 1：详情页先判定「立即沟通 / 继续沟通」）
 * ------------------------------------------------------------------------- */

export type ChatButtonState = 'immediate' | 'continue' | 'none';

/**
 * 判定页面沟通按钮状态。
 * - 'continue'：按钮文案为「继续沟通 / 已沟通」→ 该岗位已沟通过，调用方应跳过，绝不重复发；
 * - 'immediate'：按钮文案为「立即沟通」→ 正常发送；
 * - 'none'：页面没有可识别的沟通按钮。
 * 优先检查已知按钮容器（详情面板/详情页顶部），兜底扫描可点击元素文本，
 * 避免把页面其它位置的"立即沟通"字样误判为按钮。
 */
export function detectChatButtonState(): ChatButtonState {
  const known = queryAll<HTMLElement>(SEL_EXT.chatButtonCandidates);
  for (const el of known) {
    const t = readText(el).trim();
    if (t.includes('继续沟通') || t.includes('已沟通')) return 'continue';
    if (t.includes('立即沟通')) return 'immediate';
  }
  const all = queryAll<HTMLElement>('a, button');
  for (const el of all) {
    const t = readText(el).trim();
    if (t === '继续沟通') return 'continue';
    if (t === '立即沟通') return 'immediate';
  }
  return 'none';
}

/* ---------------------------------------------------------------------------
 * 轮询等待元素（PRD 指定每 400ms 轮询，非 MutationObserver）
 * ------------------------------------------------------------------------- */

/**
 * 每 interval ms 轮询一次选择器，最长等待 timeout ms。
 * PRD 5.9 明确要求「每 400ms 轮询」，故此处不用 MutationObserver。
 */
async function pollForSelector<T extends Element = Element>(
  sel: string,
  timeout: number,
  interval: number,
): Promise<T | null> {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const el = queryOne<T>(sel);
    if (el) return el;
    await sleep(interval);
  }
  return queryOne<T>(sel); // 最后再查一次
}

/* ---------------------------------------------------------------------------
 * 气泡计数
 * ------------------------------------------------------------------------- */

/** 统计当前页面上"我方发出的消息气泡"数量 */
function countMyBubbles(): number {
  return queryAll(SEL_EXT.chatMyBubble).length;
}

/* ---------------------------------------------------------------------------
 * 默认 postSendWriter（Dexie 事务，三项原子化写入）
 * ------------------------------------------------------------------------- */

/**
 * 默认的 postSendGuard 写入实现：使用 Dexie 事务保证原子性。
 * 三项写入：
 *   1. sent_records 表写入 SentRecord
 *   2. daily_communicated_jobs 表 increment（仅 sent=true 时）
 *   3. 会话暂存 Set.add（由调用方在写入成功后执行）
 *
 * 任一 DB 写入失败 → 整个事务回滚，调用方不更新会话暂存。
 */
async function defaultPostSendWrite(params: PostSendWriteParams): Promise<void> {
  // 延迟导入避免在测试环境（无 IndexedDB）中初始化 Dexie
  const { db } = await import('../storage/database');
  const { jobKey, opening, sent, errorType, round, date } = params;

  const sentRecord = {
    id: `${jobKey}:${round}`,
    jobKey,
    opening_message: opening,
    sent,
    sentAt: Date.now(),
    error_type: errorType,
  };

  await db.transaction('rw', [db.sent_records, db.daily_communicated_jobs], async () => {
    await db.sent_records.put(sentRecord);
    if (sent) {
      const rec = await db.daily_communicated_jobs.get([jobKey, date]);
      if (rec) {
        await db.daily_communicated_jobs.update([jobKey, date], { count: rec.count + 1 });
      } else {
        await db.daily_communicated_jobs.put({ jobKey, date, count: 1 });
      }
    }
  });
}

/* ---------------------------------------------------------------------------
 * 发送主链路
 * ------------------------------------------------------------------------- */

/**
 * 执行完整的发送链路（PRD 5.9）。
 *
 * @param params.job     岗位信息
 * @param params.opening 开场白文本
 * @param params.listUrl 列表页 URL（用于最终跳回，导航由 index.ts 处理）
 * @param params.round   当前轮次（默认 1）
 * @param deps           可注入依赖（测试用）
 */
export async function sendMessage(
  params: { job: JobBrief; opening: string; listUrl: string; round?: number },
  deps: SenderDeps = {},
): Promise<SendResult> {
  const { job, opening, round = 1 } = params;
  const minDelay = deps.minStepDelay ?? 200;
  const maxDelay = deps.maxStepDelay ?? 500;
  const chatInputTimeout = deps.chatInputTimeout ?? 4000;
  const pollInterval = deps.pollInterval ?? 400;
  const fillFunction = deps.fillFunction ?? defaultFillFunction;

  // ================================================================
  // 0. 不可恢复错误预检 —— 直接跳过，不消耗重试配额
  // ================================================================
  const unrecoverable = detectUnrecoverableError();
  if (unrecoverable) {
    return {
      sent: false,
      errorType: unrecoverable.errorType,
      fillMethod: 'none',
      d3Used: false,
      unrecoverable: true,
      detail: unrecoverable.detail,
    };
  }

  // ================================================================
  // 0.5 会话去重（第四重去重 · sender 侧）
  // ================================================================
  if (sessionSentStash.has(job.job_key)) {
    return {
      sent: false,
      errorType: 'session_dedup',
      fillMethod: 'none',
      d3Used: false,
      unrecoverable: true,
      detail: '本次运行已发送过该岗位（会话暂存命中）',
    };
  }

  await randomDelay(minDelay, maxDelay);

  // ================================================================
  // 1. 如果不在聊天页，点「立即沟通」
  // ================================================================
  let chatInput = findChatInput();
  if (!chatInput) {
    const startBtn = queryOne<HTMLElement>(SEL.startChatBtn);
    if (startBtn) {
      clickWithPointerEvents(startBtn);
      await randomDelay(minDelay, maxDelay);
    }

    // ================================================================
    // 2. 轮询等待 chat-input 出现（每 400ms，最长 4000ms）
    // ================================================================
    chatInput = await pollForSelector<HTMLElement>(SEL.chatInput, chatInputTimeout, pollInterval);
    if (!chatInput) {
      return {
        sent: false,
        errorType: 'chat_input_timeout',
        fillMethod: 'none',
        d3Used: false,
        unrecoverable: false,
        detail: `等待聊天输入框超时（${chatInputTimeout}ms）`,
      };
    }
  }

  await randomDelay(minDelay, maxDelay);

  // ================================================================
  // 3. 记录发送前的气泡数（D3 上下文 + 气泡增量校验基线）
  // ================================================================
  const bubbleCountBefore = countMyBubbles();

  // ================================================================
  // 4. 填充开场白（三级兜底：execCommand → composition → keyboard）
  // ================================================================
  const fillResult = await fillFunction(chatInput, opening);
  if (!fillResult.ok) {
    return {
      sent: false,
      errorType: 'input_failed',
      fillMethod: fillResult.method,
      d3Used: false,
      unrecoverable: false,
      detail: fillResult.detail ?? '三级兜底填充均失败',
    };
  }

  // ================================================================
  // 5. sleep(300) 后 DOM 校验（textContent 非空 且 btn-send 可用）
  // ================================================================
  await sleep(300);

  const currentText = readEditableText(chatInput);
  const sendBtn = findSendButton();

  if (!currentText.trim()) {
    return {
      sent: false,
      errorType: 'input_lost',
      fillMethod: fillResult.method,
      d3Used: false,
      unrecoverable: false,
      detail: '填充后文本为空（内容丢失）',
    };
  }

  if (!isSendButtonEnabled(sendBtn)) {
    return {
      sent: false,
      errorType: 'button_disabled',
      fillMethod: fillResult.method,
      d3Used: false,
      unrecoverable: false,
      detail: '发送按钮不可用（disabled / aria-disabled / disabled class）',
    };
  }

  await randomDelay(minDelay, maxDelay);

  // ================================================================
  // 6. 点击发送按钮（完整 Pointer 序列）
  // ================================================================
  const clicked = clickWithPointerEvents(sendBtn);
  if (!clicked) {
    return {
      sent: false,
      errorType: 'send_button_not_found',
      fillMethod: fillResult.method,
      d3Used: false,
      unrecoverable: false,
      detail: '发送按钮元素不存在',
    };
  }

  // ================================================================
  // 7. 等待消息发出（800~1200ms 随机）
  // ================================================================
  await sleep(800 + Math.floor(Math.random() * 400));

  // ================================================================
  // 8. 气泡数 +1 校验
  // ================================================================
  const bubbleCountAfter = countMyBubbles();
  const bubbleIncreased = bubbleCountAfter > bubbleCountBefore;

  // ⚠️ 2026-08-21 加强检验（新限制 2）：气泡数增加之外，必须确认消息区
  // 最新一条我方气泡**有文字输出**（开场白真的渲染出来了）。仅气泡 +1 不足
  // 以证明发送成功（可能被静默拦截、或消息未渲染成功）。两条件都满足才算成功；
  // 任一不满足 → 走 D3 截图 + LLM 兜底判定。
  const myBubbles = queryAll<HTMLElement>(SEL_EXT.chatMyMessage);
  const lastMyText = myBubbles.length > 0 ? readText(myBubbles[myBubbles.length - 1]).trim() : '';
  const textOutput = lastMyText.length > 0;

  let sent = bubbleIncreased && textOutput;
  let errorType: string | null = null;
  let d3Used = false;

  // ================================================================
  // 9. 气泡数未增加 → D3 截图 + LLM 判定（铁律 A5：仅条件触发）
  // ================================================================
  if (!sent) {
    d3Used = true;
    const openingPrefix = opening.slice(0, 20);

    if (deps.d3Verifier) {
      try {
        const d3Result = await deps.d3Verifier({
          bubbleCountBefore,
          openingPrefix,
        });
        sent = d3Result.sent;
        errorType = d3Result.error_type;
      } catch (e) {
        errorType = 'd3_failed';
        sent = false;
      }
    } else {
      // 无 D3 依赖可用时，保守判定为发送失败
      errorType = 'silent_blocked';
      sent = false;
    }
  }

  // ================================================================
  // 10. postSendGuard —— 三项原子化写入
  //     sent_records + daily_communicated_jobs 在同一 Dexie 事务中
  //     会话暂存在写入成功后更新
  //     任一 DB 写入失败 → 事务回滚，不更新会话暂存
  // ================================================================
  // 本地时区日期（与 task-state 跨天归零口径一致，避免 UTC 差一天导致重复投递）
  const date = todayLocalStr();
  const writer = deps.postSendWriter ?? defaultPostSendWrite;

  try {
    await writer({
      jobKey: job.job_key,
      opening,
      sent,
      errorType,
      round,
      date,
    });

    // DB 写入成功后才更新会话暂存（保证原子性）
    if (sent) {
      sessionSentStash.add(job.job_key);
    }
  } catch (e) {
    // 写入失败 → 不更新会话暂存，返回错误
    return {
      sent: false,
      errorType: 'guard_write_failed',
      fillMethod: fillResult.method,
      d3Used,
      unrecoverable: false,
      detail: `postSendGuard 写入失败: ${errMsg(e)}`,
    };
  }

  // ================================================================
  // 11. 返回结果（导航由 index.ts 编排器处理，确保结果先发回 SW）
  // ================================================================
  return {
    sent,
    errorType,
    fillMethod: fillResult.method,
    d3Used,
    unrecoverable: false,
  };
}

/* ---------------------------------------------------------------------------
 * 测试导出
 * ------------------------------------------------------------------------- */
export const __test__ = {
  detectUnrecoverableError,
  pollForSelector,
  countMyBubbles,
  sessionSentStash,
  UNRECOVERABLE_PATTERNS,
};

/* ---------------------------------------------------------------------------
 * 工作流整页跳转接管（列表页 → 聊天页）
 *
 * 列表页点「立即沟通」会整页跳转到聊天页，旧 CS 上下文被销毁。
 * 与 send-test 的会话暂存同理：列表页把待发送信息写入 sessionStorage，
 * 聊天页加载时由 completeWorkflowPendingSend 接管完成填充→发送→守卫，
 * 并把 SEND_RESULT 自发回传给 SW（SW 的桥接器据此 resolve pending）。
 * ------------------------------------------------------------------------- */
const WF_PENDING_KEY = 'boss_wf_pending_send';

export interface WorkflowPendingSend {
  job: JobBrief;
  opening: string;
  listUrl: string;
  round: number;
}

/** 列表页：记录待发送，等聊天页接管 */
export function writeWorkflowPendingSend(p: WorkflowPendingSend): void {
  try {
    sessionStorage.setItem(WF_PENDING_KEY, JSON.stringify(p));
  } catch {
    /* 忽略写入失败 */
  }
}

/**
 * 聊天页加载时调用：若存在待发送暂存，则完成发送并把结果回传 SW。
 * 无任何暂存时直接返回（不影响普通页面）。
 */
export async function completeWorkflowPendingSend(): Promise<void> {
  let raw: string | null = null;
  try {
    raw = sessionStorage.getItem(WF_PENDING_KEY);
  } catch {
    return;
  }
  if (!raw) return;

  // 防错发（高危路径）：只有当确实在「聊天页」时才接管发送。
  // 若 pending 是残留（跳转失败 / SEND 提前返回留下的），在非聊天页（如列表页）
  // 加载时会因 findChatInput() 为空而触发 sendMessage 去点「立即沟通」，
  // 把开场白发给当前任意选中的岗位 —— 这是向错误 BOSS 发消息的直接原因。
  // 因此：非聊天页 → 清掉残留 pending，绝不发送。
  if (!location.pathname.includes('chat')) {
    try {
      sessionStorage.removeItem(WF_PENDING_KEY);
    } catch {
      /* ignore */
    }
    return;
  }

  let pending: WorkflowPendingSend;
  try {
    pending = JSON.parse(raw) as WorkflowPendingSend;
  } catch {
    try {
      sessionStorage.removeItem(WF_PENDING_KEY);
    } catch {
      /* ignore */
    }
    return;
  }
  // 先清除，避免聊天页重复加载时重复发送
  try {
    sessionStorage.removeItem(WF_PENDING_KEY);
  } catch {
    /* ignore */
  }

  const d3Verifier = async (ctx: {
    bubbleCountBefore: number;
    openingPrefix: string;
  }): Promise<D3Output> => {
    try {
      const resp = await browser.runtime.sendMessage(
        envelope('sw', {
          type: 'D3_VERIFY_REQUEST',
          context: {
            bubble_count_before: ctx.bubbleCountBefore,
            opening_prefix: ctx.openingPrefix,
          },
        }),
      );
      if (resp && typeof resp === 'object' && 'sent' in (resp as object)) {
        return resp as D3Output;
      }
    } catch {
      /* ignore */
    }
    return { sent: false, error_type: 'unknown' };
  };

  try {
    const result = await sendMessage(
      { job: pending.job, opening: pending.opening, listUrl: pending.listUrl, round: pending.round },
      { d3Verifier },
    );
    await browser.runtime.sendMessage(
      envelope('sw', {
        type: 'SEND_RESULT',
        jobKey: pending.job.job_key,
        sent: result.sent,
        errorType: result.errorType,
      }),
    );
  } catch (e) {
    // 即便发送链路异常，也回传一个失败结果，避免 SW 侧 pending 永久挂起
    try {
      await browser.runtime.sendMessage(
        envelope('sw', {
          type: 'SEND_RESULT',
          jobKey: pending.job.job_key,
          sent: false,
          errorType: 'handoff_failed',
        }),
      );
    } catch {
      /* ignore */
    }
  }
}
