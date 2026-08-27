// ============================================================================
// send-test.ts —— 诊断面板「发送自测」完整链路
//
// 在不依赖 SW 编排器（阶段 8）的前提下，直接从 Content Script 串联完整链路：
//   ① extractJobBrief() 从当前页右侧面板提取 JD
//   ② 读取 IndexedDB 配置 + 简历 → 解密 API Key → 创建 LLM Adapter
//   ③ DecisionNodeManager.generateOpening() 调 D2 生成开场白
//   ④ sendMessage() 执行发送（点立即沟通→填充→发送→气泡校验→记录写入）
//   ⑤ D3 降级用 DOM 辅助检查（CS 无法截图，标注"非截图+LLM"）
//
// 铁律合规：
//   - 无裸 CSS 选择器（用 SEL）
//   - 无 .value= / .textContent= / .innerText= 赋值
//   - D3 仅在气泡校验失败时触发（由 sender 控制，此处只提供 verifier）
// ============================================================================
import { extractJobBrief } from './jd-extractor';
import {
  sendMessage,
  clearSessionSentStash,
  __test__ as senderTest,
  type SendResult,
} from './sender';
import { queryOne } from './dom-utils';
import { SEL } from './selectors';
import {
  clickWithPointerEvents,
  findChatInput,
  readEditableText,
} from './event-utils';
import { sleep, errMsg } from '../shared/utils';
import {
  loadConfigFromChromeStorage,
  loadResumeFromChromeStorage,
  inspectChromeStorage,
  postSendWriteToChromeStorage,
  loadSentRecordsFromChromeStorage,
  clearOperationalChromeStorage,
} from '../storage/chrome-storage';
import { decrypt } from '../storage/crypto';
import { createAdapter } from '../llm/factory';
import { DecisionNodeManager } from '../agent/decision-nodes';
import { PromptManager } from '../agent/prompt-manager';
import { OutputParser } from '../agent/output-parser';
import { createDexieCache } from '../agent/cache-port';
import type { JobBrief, ResumeFacts, D3Output } from '../shared/types';

/* ---------------------------------------------------------------------------
 * 类型
 * ------------------------------------------------------------------------- */

export interface TestLog {
  ts: number;
  step: string;
  detail?: string;
}

export interface OpeningResult {
  ok: boolean;
  error?: string;
  brief?: JobBrief;
  opening?: string;
  fromCache?: boolean;
  latencyMs?: number;
  logs: TestLog[];
}

export interface SendTestResult {
  ok: boolean;
  error?: string;
  sendResult?: SendResult;
  logs: TestLog[];
}

/* ---------------------------------------------------------------------------
 * 工具
 * ------------------------------------------------------------------------- */

/** 格式化时间戳为 HH:mm:ss.SSS */
export function formatTs(ts: number): string {
  const d = new Date(ts);
  const h = String(d.getHours()).padStart(2, '0');
  const m = String(d.getMinutes()).padStart(2, '0');
  const s = String(d.getSeconds()).padStart(2, '0');
  const ms = String(d.getMilliseconds()).padStart(3, '0');
  return `${h}:${m}:${s}.${ms}`;
}

/** 把日志数组格式化为可读文本 */
export function formatLogs(logs: TestLog[]): string {
  return logs
    .map((l) => {
      const ts = formatTs(l.ts);
      return l.detail ? `[${ts}] ${l.step} — ${l.detail}` : `[${ts}] ${l.step}`;
    })
    .join('\n');
}

/* ---------------------------------------------------------------------------
 * 跨页状态层（sessionStorage）
 *
 * 关键问题：点「立即沟通」会触发整页跳转到聊天页，旧 Content Script 上下文
 * 被销毁，发送流程会挂死、诊断面板（DOM）随之消失。
 * 用 sessionStorage 在同一标签页的导航间交接状态：
 *   - boss_test_opening  生成的开场白 + brief（导航后恢复显示）
 *   - boss_pending_send  待发送（opening + brief），聊天页加载后自动接管
 *   - boss_send_logs     逐步累积的日志（搜索页 + 聊天页合并展示）
 *   - boss_send_result   最终发送结果
 *   - boss_send_phase    'done' 守卫，避免聊天页/搜索页重复执行
 * ------------------------------------------------------------------------- */

const SS_OPENING = 'boss_test_opening';
const SS_PENDING = 'boss_pending_send';
const SS_LOGS = 'boss_send_logs';
const SS_RESULT = 'boss_send_result';
const SS_PHASE = 'boss_send_phase';

function ssGet(key: string): string | null {
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}
function ssSet(key: string, val: string): void {
  try {
    sessionStorage.setItem(key, val);
  } catch {
    /* sessionStorage 不可用时忽略 */
  }
}
function ssRemove(key: string): void {
  try {
    sessionStorage.removeItem(key);
  } catch {
    /* ignore */
  }
}

/** 读取累积日志 */
export function readSendLogs(): TestLog[] {
  const raw = ssGet(SS_LOGS);
  if (!raw) return [];
  try {
    return JSON.parse(raw) as TestLog[];
  } catch {
    return [];
  }
}

/** 追加日志并落盘（搜索页与聊天页共用同一流） */
function appendLogs(logs: TestLog[]): void {
  if (logs.length === 0) return;
  const all = readSendLogs();
  all.push(...logs);
  ssSet(SS_LOGS, JSON.stringify(all));
}

/** 读取生成的开场白 + brief */
export function readOpeningStorage(): { brief: JobBrief; opening: string } | null {
  const raw = ssGet(SS_OPENING);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as { brief: JobBrief; opening: string };
  } catch {
    return null;
  }
}

/** 读取最终发送结果 */
export function readResultStorage(): SendTestResult | null {
  const raw = ssGet(SS_RESULT);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as SendTestResult;
  } catch {
    return null;
  }
}

/** 重置一轮发送的状态（开始生成/发送前调用） */
function resetSendState(): void {
  ssRemove(SS_RESULT);
  ssRemove(SS_PHASE);
  ssRemove(SS_PENDING);
}

/* ---------------------------------------------------------------------------
 * 第一步：生成开场白（提取JD + LLM）
 * ------------------------------------------------------------------------- */

export async function generateOpeningForTest(): Promise<OpeningResult> {
  const logs: TestLog[] = [];
  const log = (step: string, detail?: string) => logs.push({ ts: Date.now(), step, detail });

  try {
    // 生成开场白即重置上一轮发送状态（新一轮开始）
    resetSendState();
    ssSet(SS_LOGS, JSON.stringify(logs));

    log('开始', '从当前页面提取 JD');

    // ① 提取 JD
    const brief = extractJobBrief(location.href, 0);
    if (!brief.jd_text || brief.jd_text.trim().length < 10) {
      log('失败', '未提取到有效 JD，请确认在搜索结果页且已选中岗位');
      return { ok: false, error: '未提取到有效 JD，请确认在搜索结果页且右侧面板已显示岗位详情', logs };
    }
    log('JD 提取完成', `${brief.job_title} @ ${brief.company_name}（${brief.jd_text.length} 字）`);

    // ② 读取配置（从 chrome.storage.local，options 页与 CS 共享）
    log('读取配置', 'chrome.storage.local');
    const config = await loadConfigFromChromeStorage();
    if (!config) {
      log('失败', '未找到配置');
      return {
        ok: false,
        error:
          '未找到配置。请先在配置页填写 LLM 参数并点击底部的「保存全部配置」；仅点击「测试连接」不会写入 chrome.storage.local。',
        logs,
      };
    }
    if (!config.llm || !config.llm.baseUrl || !config.llm.encryptedApiKey) {
      log('失败', 'LLM 配置不完整');
      return { ok: false, error: 'LLM 配置不完整，请先在配置页填写 Base URL / API Key / 模型名', logs };
    }

    // ③ 读取简历（从 chrome.storage.local）
    log('读取简历', 'chrome.storage.local');
    const resume = await loadResumeFromChromeStorage();
    if (!resume || !resume.raw_text) {
      log('失败', '未找到简历');
      return {
        ok: false,
        error: '未找到简历。请先在「简历」Tab 填写简历并点击底部的「保存全部配置」。',
        logs,
      };
    }
    log('配置就绪', `模型:${config.llm.model} 协议:${config.llm.protocol}`);

    // ④ 解密 API Key + 创建 Adapter
    log('解密 API Key');
    const apiKey = await decrypt(config.llm.encryptedApiKey);
    const adapter = createAdapter({
      protocol: config.llm.protocol,
      baseUrl: config.llm.baseUrl,
      apiKey,
      model: config.llm.model,
      supportsVision: config.llm.supportsVision,
      temperature: config.llm.temperature,
      maxTokens: config.llm.maxTokens,
      timeoutMs: config.llm.timeoutMs,
      customHeaders: config.llm.customHeaders,
      customBodyTemplate: config.llm.customBodyTemplate,
    });

    // ⑤ 创建 DecisionNodeManager
    const prompts = new PromptManager();
    const parser = new OutputParser();
    const cache = await createDexieCache();
    const dnm = new DecisionNodeManager(adapter, prompts, parser, cache);

    const resumeFacts: ResumeFacts = {
      raw_text: resume.raw_text,
      identity_type: config.identity_type,
      summary: resume.summary,
      highlights: resume.highlights,
    };

    // ⑥ 调 D2 生成开场白
    // 2026-08-24 修复：必须把用户在配置中心填写的自定义提示词（opening_instruction）传进去，
    // 否则 LLM 跑的是不带自定义要求的 prompt，用户无论怎么填、怎么重载都不会生效。
    log('调用 D2', `LLM 生成开场白中...（自定义提示词：${config.opening_instruction ? '已注入' : '无'}）`);
    const d2Result = await dnm.generateOpening(brief, resumeFacts, config.opening_instruction);
    log(
      'D2 完成',
      `${d2Result.fromCache ? '缓存命中' : 'LLM 生成'}（${Math.round(d2Result.latencyMs)}ms，${d2Result.data.length} 字）`,
    );

    // 落盘开场白 + brief，供导航后聊天页恢复显示
    ssSet(SS_OPENING, JSON.stringify({ brief, opening: d2Result.data }));

    return {
      ok: true,
      brief,
      opening: d2Result.data,
      fromCache: d2Result.fromCache,
      latencyMs: d2Result.latencyMs,
      logs,
    };
  } catch (e) {
    const msg = errMsg(e);
    log('异常', msg);
    return { ok: false, error: msg, logs };
  }
}

/* ---------------------------------------------------------------------------
 * 第二步：发送消息（导航感知）
 *
 * 问题：点「立即沟通」会触发整页跳转到聊天页，旧 CS 上下文被销毁，
 * 原函数（单页连续执行）会挂死、面板随之消失。
 *
 * 解决：
 *   - 若已在聊天页（chat-input 存在）→ 直接同上下文发送
 *   - 否则：写入 boss_pending_send，点击「立即沟通」，
 *     轮询等待 chat-input（同上下文 SPA）或 URL 变化（整页跳转）；
 *     整页跳转后由聊天页的 completePendingSend() 接管完成发送
 *   - 全程日志落盘 sessionStorage，面板跨页恢复 + 实时轮询
 * ------------------------------------------------------------------------- */

/** 等待聊天输入框出现（跨上下文通用） */
async function waitForChatInput(timeoutMs: number): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (findChatInput()) return true;
    await sleep(300);
  }
  return findChatInput() != null;
}

/**
 * 实际执行发送（同上下文内）。搜索页内联与聊天页接管共用。
 * 幂等：若 boss_send_phase 已是 'done' 且已有结果，直接返回已存结果。
 */
async function doSendTest(pending: { opening: string; brief: JobBrief }): Promise<SendTestResult> {
  // 幂等守卫：避免搜索页与聊天页重复执行
  if (ssGet(SS_PHASE) === 'done') {
    const cached = readResultStorage();
    if (cached) return cached;
  }
  ssSet(SS_PHASE, 'pending');

  const logs: TestLog[] = [];
  const log = (step: string, detail?: string) => {
    const entry: TestLog = { ts: Date.now(), step, detail };
    logs.push(entry);
    appendLogs([entry]);
  };

  try {
    log('开始发送', `岗位:${pending.brief.job_title ?? pending.brief.job_key} 开场白:${pending.opening.slice(0, 30)}...`);

    const result = await sendMessage(
      { job: pending.brief, opening: pending.opening, listUrl: location.href },
      {
        // postSendGuard 使用 chrome.storage.local，确保 options 页/SW 能读到发送记录
        postSendWriter: (params) =>
          postSendWriteToChromeStorage({
            jobKey: params.jobKey,
            opening: params.opening,
            sent: params.sent,
            errorType: params.errorType,
            round: params.round,
            date: params.date,
          }),
        // D3 降级：CS 无法调用 chrome.tabs.captureVisibleTab，
        // 用 DOM 辅助检查替代截图+LLM（标注"非截图+LLM"）
        d3Verifier: async (ctx): Promise<D3Output> => {
          log('D3 触发', `气泡前:${ctx.bubbleCountBefore} 前缀:"${ctx.openingPrefix}"`);

          // DOM 辅助检查：输入框是否已清空（通常意味着消息已发出）
          const chatInput = findChatInput();
          const inputCleared = chatInput ? !readEditableText(chatInput).trim() : false;

          log('D3 辅助检查', `输入框已清空:${inputCleared}（DOM 检查，非截图+LLM）`);

          if (inputCleared) {
            log('D3 判定', '已发送（输入框已清空）');
            return { sent: true, error_type: null };
          }

          log('D3 判定', '未发送（DOM 辅助检查未发现已发送迹象）');
          return { sent: false, error_type: 'unknown' };
        },
      },
    );

    log(
      '发送完成',
      `sent=${result.sent} error=${result.errorType} d3=${result.d3Used} fill=${result.fillMethod} unrecoverable=${result.unrecoverable}`,
    );

    const out: SendTestResult = { ok: result.sent, sendResult: result, logs: readSendLogs() };
    ssSet(SS_RESULT, JSON.stringify(out));
    ssSet(SS_PHASE, 'done');
    return out;
  } catch (e) {
    const msg = errMsg(e);
    log('异常', msg);
    const out: SendTestResult = { ok: false, error: msg, logs: readSendLogs() };
    ssSet(SS_RESULT, JSON.stringify(out));
    ssSet(SS_PHASE, 'done');
    return out;
  }
}

/**
 * 搜索页「确认发送」按钮入口。
 * 返回结果在「同上下文」时有效；若发生整页跳转，结果由聊天页接管后写回 sessionStorage。
 */
export async function sendTestMessage(brief: JobBrief, opening: string): Promise<SendTestResult> {
  // 新一轮发送：清掉上一轮结果与守卫（保留已生成的开场白用于恢复显示）
  ssRemove(SS_RESULT);
  ssRemove(SS_PHASE);
  ssRemove(SS_PENDING);

  // 已在聊天页（如从聊天页直接点）→ 同上下文直接发
  if (findChatInput()) {
    return doSendTest({ opening, brief });
  }

  // 写入待发送，交由聊天页接管
  ssSet(SS_PENDING, JSON.stringify({ opening, brief }));
  ssSet(SS_PHASE, 'pending');
  appendLogs([{ ts: Date.now(), step: '发起发送', detail: '搜索页写入待发送并点击「立即沟通」' }]);

  // 点「立即沟通」
  const startBtn = queryOne<HTMLElement>(SEL.startChatBtn);
  if (startBtn) {
    clickWithPointerEvents(startBtn);
  } else {
    const out: SendTestResult = { ok: false, error: '未找到「立即沟通」按钮', logs: readSendLogs() };
    ssSet(SS_RESULT, JSON.stringify(out));
    ssSet(SS_PHASE, 'done');
    return out;
  }

  // 轮询等待 chat-input 出现：
  //   - 同上下文 SPA 路由 → 出现后直接同上下文完成
  //   - 整页跳转（full reload）→ 本上下文被销毁，循环随之终止，
  //     由聊天页 completePendingSend() 接管完成
  // 注意：不依赖 location.href 变化判断，因为 SPA 路由（URL 变但上下文不销毁）
  // 与整页跳转（上下文销毁）行为不同，统一以 chat-input 是否出现为准，
  // 避免 SPA 下"URL 已变但 chat-input 尚未渲染"时过早返回导致发送中断。
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    if (findChatInput()) {
      return doSendTest({ opening, brief });
    }
    await sleep(300);
  }

  // 超时：再确认一次 chat-input（防 SPA 慢加载）
  if (findChatInput()) {
    return doSendTest({ opening, brief });
  }

  const out: SendTestResult = {
    ok: false,
    error: 'chat_input_timeout',
    logs: readSendLogs(),
  };
  ssSet(SS_RESULT, JSON.stringify(out));
  ssSet(SS_PHASE, 'done');
  return out;
}

/**
 * 聊天页加载时由 index.ts 调用：若有待发送任务且当前在聊天页，
 * 则接管完成「填充→发送→校验→记录」。整页跳转后唯一能继续执行的入口。
 */
export async function completePendingSend(): Promise<void> {
  const pendingRaw = ssGet(SS_PENDING);
  if (!pendingRaw) return;

  // 已完成守卫
  if (ssGet(SS_PHASE) === 'done') {
    ssRemove(SS_PENDING);
    return;
  }

  let pending: { opening: string; brief: JobBrief };
  try {
    pending = JSON.parse(pendingRaw) as { opening: string; brief: JobBrief };
  } catch {
    ssRemove(SS_PENDING);
    return;
  }

  appendLogs([{ ts: Date.now(), step: '聊天页接管', detail: '检测到待发送，开始填充并发送' }]);

  // 等待聊天输入框（BOSS 跳转后输入框可能稍迟渲染）
  const ready = await waitForChatInput(6000);
  if (!ready) {
    const out: SendTestResult = {
      ok: false,
      error: 'chat_input_not_found_after_nav',
      logs: readSendLogs(),
    };
    ssSet(SS_RESULT, JSON.stringify(out));
    ssSet(SS_PHASE, 'done');
    ssRemove(SS_PENDING);
    return;
  }

  await doSendTest(pending);
  ssRemove(SS_PENDING);
}

/* ---------------------------------------------------------------------------
 * 辅助：查看配置 / 发送记录 / 会话暂存
 * ------------------------------------------------------------------------- */

/** 读取 chrome.storage.local 中的配置/简历，格式化为可读文本（用于诊断） */
export async function inspectConfig(): Promise<string> {
  return inspectChromeStorage();
}

/** 读取 chrome.storage.local 中的 sent_records，格式化为可读文本 */
export async function viewSentRecords(): Promise<string> {
  const records = await loadSentRecordsFromChromeStorage();
  if (records.length === 0) return '（无发送记录）';

  const lines = records.map((r) => {
    const time = new Date(r.sentAt).toLocaleString('zh-CN', { hour12: false });
    const opening =
      r.opening_message.length > 60
        ? r.opening_message.slice(0, 60) + '...'
        : r.opening_message;
    return `[${time}] jobKey=${r.jobKey}  sent=${r.sent}  error=${r.error_type ?? 'null'}\n  opening: "${opening}"`;
  });
  return lines.join('\n\n');
}

/** 清空 chrome.storage.local 中的运行期数据（发送记录 + 今日已沟通） */
export async function clearOperationalStash(): Promise<void> {
  await clearOperationalChromeStorage();
}

/** 读取会话暂存 Set 中的 jobKey 列表 */
export function viewSessionStash(): string[] {
  return Array.from(senderTest.sessionSentStash);
}

/** 清空会话暂存 */
export function clearStash(): void {
  clearSessionSentStash();
}
