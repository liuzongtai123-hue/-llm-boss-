// ============================================================================
// Content Script 入口 —— 消息响应 + 真机调试句柄
//
// 职责边界（铁律 A1）：这里只做「读 DOM / 派发事件 / 滚动 / 导航」，
// 一行业务判断都没有。命令来自 SW（编排器），结果原样回传。
// ============================================================================
import browser from 'webextension-polyfill';
import type { CSCommand, CSResult, Enveloped } from '../shared/messaging';
import { envelope } from '../shared/messaging';
import { LIST_URL } from '../shared/constants';
import { buildJobSearchUrl } from './boss-url';
import { scrollOnce, queryOne, queryAll } from './dom-utils';
import { findChatInput, clickWithPointerEvents, clickAtViewportPoint } from './event-utils';
import { SEL, SEL_EXT } from './selectors';
import { precheckAnomalyDetail } from './anomaly-signal';
import { buildDebugApi, type BossCsDebugApi } from './debug-api';
import { mountDebugPanel } from './debug-panel';
import { mountLiveOverlay, updateStepProgress, showToast, endOverlay, updateTick, clearOverlay } from './live-overlay';
import {
  applyAllFilters,
  switchJobSection,
  listJobSectionTabs,
  expandMoreSections,
  collapseMoreSections,
} from './boss-filter';
import {
  snapshotClickableElements,
  clickByText,
  hoverByText,
  pressEscape,
  dismissQuotaPopup,
} from './ui-action';
import { discoverJobs, getDedupLogs } from './job-discoverer';
import { extractJobBriefAsync, extractDetailUrlFromPanel, openJobDetailByUrl } from './jd-extractor';
import { saveListProgress, restoreListProgress } from './list-state';
import { sleep, errMsg } from '../shared/utils';
import {
  sendMessage as executeSend,
  type SendResult,
  detectUnrecoverableError,
  detectChatButtonState,
  isSessionSent,
  writeWorkflowPendingSend,
  completeWorkflowPendingSend,
} from './sender';
import { completePendingSend } from './send-test';
import type { D3Output } from '../shared/types';

declare global {
  interface Window {
    __BOSS_CS__?: BossCsDebugApi;
  }
}

const TAG = '[BOSS CS]';

/* ---------------------------------------------------------------------------
 * 命令处理
 * ------------------------------------------------------------------------- */

async function handleCommand(cmd: CSCommand): Promise<CSResult> {
  switch (cmd.type) {
    /* ---- 阶段 5 ---- */
    case 'PING':
      return { type: 'PONG', url: location.href, readyState: document.readyState };

    case 'PRECHECK_ANOMALY': {
      const d = precheckAnomalyDetail();
      return {
        type: 'ANOMALY_SIGNAL',
        signal: d.signal,
        detail: {
          matchedText: d.matchedText,
          matchedBy: d.matchedBy,
          excludedRegions: d.excludedRegions,
        },
      };
    }

    case 'SCROLL_ONCE': {
      const r = await scrollOnce({ step: cmd.step });
      return {
        type: 'SCROLLED',
        grew: r.grew,
        cardsAfter: r.cardsAfter,
        atBottom: r.atBottom,
        waitedMs: r.waitedMs,
      };
    }

    /* D7 切换分区前：滚回页面顶部，让顶部分区 tab 栏进入视口
     * （captureVisibleTab 只拍可见区域；候选耗尽时列表已滚到底，tab 栏不在画面里，
     *  D7 视觉模型看不到 tab 会误判 found=false → 任务过早终止。纯滚动，符合铁律 B1） */
    case 'SCROLL_TO_TOP': {
      if (typeof window.scrollTo === 'function') {
        window.scrollTo({ top: 0, left: 0, behavior: 'auto' });
      } else if (document.documentElement) {
        document.documentElement.scrollTop = 0;
      }
      await sleep(200);
      return { type: 'SCROLLED_TOP' };
    }

    /* ---- 阶段 6 ---- */
    case 'SET_BOSS_FILTERS': {
      const signals = await applyAllFilters(cmd.config);
      return { type: 'FILTERS_APPLIED', signals };
    }

    /* ---- 阶段 8 · D6 页面操作（LLM 决定点哪里，CS 只执行） ---- */
    case 'GET_UI_SNAPSHOT': {
      const items = snapshotClickableElements(cmd.maxItems ?? 60);
      return { type: 'UI_SNAPSHOT', items, count: items.length };
    }

    case 'EXEC_UI_ACTION': {
      if (cmd.action === 'esc') {
        const r = pressEscape();
        return { type: 'UI_ACTION_DONE', ok: r.ok, selected: false, detail: '已按 ESC 关闭弹窗' };
      }
      if (cmd.action === 'hover') {
        const r = hoverByText(cmd.target_text ?? '');
        return { type: 'UI_ACTION_DONE', ok: r.ok, selected: false, detail: r.detail };
      }
      // 点击前先关掉「每日沟通配额提醒」弹窗（纯 DOM，零 LLM；无弹窗时零开销）。
      // 否则遮罩会吃掉点击导致"点了没反应"。只处理含"沟通机会"的提醒弹窗，不误关其他。
      if (dismissQuotaPopup()) await sleep(150);
      const r = clickByText(cmd.target_text ?? '');
      return {
        type: 'UI_ACTION_DONE',
        ok: r.ok,
        selected: r.selected,
        detail: r.detail,
      };
    }

    case 'DISCOVER_JOBS': {
      const communicatedSet = cmd.communicatedToday
        ? new Set(cmd.communicatedToday)
        : undefined;
      const sessionSeen = cmd.sessionSeenKeys
        ? new Set(cmd.sessionSeenKeys)
        : undefined;

      const result = await discoverJobs({
        maxCandidates: cmd.batchSize,
        keywords: cmd.keywords,
        communicatedToday: communicatedSet,
        sessionSeen,
      });

      return {
        type: 'JOBS_DISCOVERED',
        candidates: result.candidates,
        stats: result.stats,
        // 真实去重日志（哪一重拦截了哪些岗位），供侧边栏/诊断排查
        dedupLogs: getDedupLogs(result.dedupLogs ?? []),
      };
    }

    case 'EXTRACT_JD': {
      const brief = await extractJobBriefAsync(cmd.url, 0);
      // 强制使用发现阶段传入的 jobKey，覆盖右侧面板重新计算的 key。
      // 原因：BOSS 卡片标题/公司名与右侧面板常有差异（如卡片带「-出差」后缀、
      // 面板公司解析逻辑不同），导致同一岗位在发现阶段（extractCardBrief）和
      // 提取阶段（extractJobBrief）算出的 job_key 不一致；若用面板 key 去标记
      // 已发送，下一轮发现仍用卡片 key 去重，就会反复发现、反复投递同一岗位。
      if (cmd.jobKey) {
        brief.job_key = cmd.jobKey;
      }
      return { type: 'JD_EXTRACTED', brief };
    }

    case 'GET_DETAIL_URL': {
      const url = extractDetailUrlFromPanel();
      return { type: 'DETAIL_URL', url };
    }

    /* ---- 阶段 7 + 阶段 8 工作流接管 ---- */
    case 'SEND': {
      // 点击前先关掉「每日沟通配额提醒」弹窗（覆盖列表页点「立即沟通」与聊天页点发送两种场景）
      if (dismissQuotaPopup()) await sleep(150);
      // 已在聊天页：直接执行发送链路（回包即最终结果）
      if (findChatInput() !== null) {
        const result: SendResult = await executeSend(
          {
            job: cmd.job,
            opening: cmd.opening,
            listUrl: cmd.listUrl,
            round: cmd.round ?? 1,
          },
          {
            // D3 截图+LLM 校验：发消息给 SW，SW 负责 captureVisibleTab + LLM 调用
            d3Verifier: async (ctx): Promise<D3Output> => {
              const resp = await browser.runtime.sendMessage(
                envelope('sw', {
                  type: 'D3_VERIFY_REQUEST',
                  context: {
                    bubble_count_before: ctx.bubbleCountBefore,
                    opening_prefix: ctx.openingPrefix,
                  },
                }),
              );
              if (resp && typeof resp === 'object' && 'sent' in resp) {
                return resp as D3Output;
              }
              return { sent: false, error_type: 'unknown' };
            },
          },
        );
        return {
          type: 'SEND_RESULT',
          jobKey: cmd.job.job_key,
          sent: result.sent,
          errorType: result.errorType,
        };
      }

      // 列表页：预检 + 会话去重 → 写 pending 暂存 → 点「立即沟通」整页跳转
      const unrecoverable = detectUnrecoverableError();
      if (unrecoverable) {
        return {
          type: 'SEND_RESULT',
          jobKey: cmd.job.job_key,
          sent: false,
          errorType: unrecoverable.errorType,
        };
      }
      if (isSessionSent(cmd.job.job_key)) {
        return {
          type: 'SEND_RESULT',
          jobKey: cmd.job.job_key,
          sent: false,
          errorType: 'session_dedup',
        };
      }

      // 关键：先点击目标岗位卡片，确保右侧面板显示的是「要沟通的岗位」，
      // 再点「立即沟通」——否则面板停在上一岗位，会向错误的 BOSS 发起沟通。
      const opened = await openJobDetailByUrl(cmd.job.url);
      await sleep(150);
      const startBtn = queryOne<HTMLElement>(SEL.startChatBtn);
      if (!startBtn) {
        // 右侧面板未正确加载对应岗位，或选择器失效；明确失败，避免 SW 死等 90s
        return {
          type: 'SEND_RESULT',
          jobKey: cmd.job.job_key,
          sent: false,
          errorType: opened ? 'start_button_not_found' : 'job_card_not_found',
        };
      }

      // 到这里才写 pending 暂存：前面任何一步失败都不得留下残留 pending，
      // 否则之后的列表页加载会被 completeWorkflowPendingSend 消费，向错误岗位误发。
      writeWorkflowPendingSend({
        job: cmd.job,
        opening: cmd.opening,
        listUrl: cmd.listUrl,
        round: cmd.round ?? 1,
      });
      // 点「立即沟通」会整页跳转，列表 DOM 随之销毁。跳转前先记下发现进度
      // （滚动位置 + 已加载卡片数），返回列表后由 RESTORE_LIST_PROGRESS 重建，
      // 否则下一批 N3 会从列表顶部重扫，且深处的候选卡片点不到。
      saveListProgress();

      clickWithPointerEvents(startBtn);
      // 整页跳转到聊天页，旧上下文将被销毁；最终结果由聊天页
      // completeWorkflowPendingSend 接管后自发回传 SEND_RESULT（SEND_NAVIGATING 告知 SW 保持 pending）
      return { type: 'SEND_NAVIGATING', jobKey: cmd.job.job_key };
    }

    case 'SEND_DETAIL_TAB': {
      // 已在聊天页：直接在当前新标签页完成发送并返回结果（无需跨页接管）
      if (findChatInput() !== null) {
        const result = await executeSend(
          { job: cmd.job, opening: cmd.opening, listUrl: cmd.listUrl, round: cmd.round ?? 1 },
          {
            d3Verifier: async (ctx): Promise<D3Output> => {
              const resp = await browser.runtime.sendMessage(
                envelope('sw', {
                  type: 'D3_VERIFY_REQUEST',
                  context: {
                    bubble_count_before: ctx.bubbleCountBefore,
                    opening_prefix: ctx.openingPrefix,
                  },
                }),
              );
              if (resp && typeof resp === 'object' && 'sent' in resp) {
                return resp as D3Output;
              }
              return { sent: false, error_type: 'unknown' };
            },
          },
        );
        return {
          type: 'SEND_RESULT',
          jobKey: cmd.job.job_key,
          sent: result.sent,
          errorType: result.errorType,
        };
      }

      // 详情页：不可恢复错误预检 + 会话去重
      const unrecoverable = detectUnrecoverableError();
      if (unrecoverable) {
        return {
          type: 'SEND_RESULT',
          jobKey: cmd.job.job_key,
          sent: false,
          errorType: unrecoverable.errorType,
        };
      }
      if (isSessionSent(cmd.job.job_key)) {
        return {
          type: 'SEND_RESULT',
          jobKey: cmd.job.job_key,
          sent: false,
          errorType: 'session_dedup',
        };
      }

      // ⚠️ 2026-08-21 新限制 1：详情页先判定沟通按钮状态。
      // 「继续沟通」= 该岗位已沟通过 → 跳过，绝不重复发送（避免用户实测的
      // "同一岗位重复发送 / 对已沟通过岗位再发一次"）。
      const btnState = detectChatButtonState();
      if (btnState === 'continue') {
        return {
          type: 'SEND_RESULT',
          jobKey: cmd.job.job_key,
          sent: false,
          errorType: 'already_communicated',
        };
      }
      if (btnState === 'none') {
        return {
          type: 'SEND_RESULT',
          jobKey: cmd.job.job_key,
          sent: false,
          errorType: 'start_button_not_found',
        };
      }

      // 详情页顶部按钮文案有两种：未聊过是「立即沟通」，已聊过是「继续沟通」（已在上方拦截）。
      // 这里只点「立即沟通」；点击失败即失败，不再尝试「继续沟通」。
      let clicked = clickByText('立即沟通');
      if (!clicked.ok) {
        return {
          type: 'SEND_RESULT',
          jobKey: cmd.job.job_key,
          sent: false,
          errorType: 'start_button_not_found',
        };
      }

      // 写入 pending 让聊天页接管；不 saveListProgress（原列表标签页 untouched）
      writeWorkflowPendingSend({
        job: cmd.job,
        opening: cmd.opening,
        listUrl: cmd.listUrl,
        round: cmd.round ?? 1,
      });
      return { type: 'SEND_NAVIGATING', jobKey: cmd.job.job_key };
    }

    case 'RETURN_TO_LIST': {
      // 幂等返回列表：已在列表页则 no-op（避免循环内每岗都整页跳转导致页面反复重载）
      if (queryOne(SEL_EXT.jobListContainer) !== null) {
        return { type: 'RETURNED', navigated: false };
      }
      // 带筛选参数回筛选后的职位页（cmd.url），否则回默认列表
      const target = cmd.url || LIST_URL;
      // 导航回列表页（在返回 ack 之后再跳转，确保回包先发出，避免 round-trip 丢失）
      setTimeout(() => {
        location.href = target;
      }, 0);
      return { type: 'RETURNED', navigated: true };
    }

    case 'RESTORE_LIST_PROGRESS': {
      const r = await restoreListProgress();
      return {
        type: 'LIST_PROGRESS_RESTORED',
        restored: r.restored,
        reason: r.reason,
        scrolls: r.scrolls,
        cardCount: r.cardCount,
        targetCardCount: r.targetCardCount,
        scrollY: r.scrollY,
        targetScrollY: r.targetScrollY,
      };
    }

    case 'RESTORE_SCROLL': {
      /* 薪资截图完成后把页面复位到「本岗位卡片所在位置」。
       * 纯滚动、无业务语义（符合铁律 B1）。目的：让用户看到的页面与正在处理的
       * 岗位始终一致，而不是停在薪资截图时被拉去的顶部（2026-08-30）。 */
      try {
        if (typeof window.scrollTo === 'function') {
          window.scrollTo({ top: cmd.y, left: 0, behavior: 'auto' });
        } else if (document.documentElement) {
          document.documentElement.scrollTop = cmd.y;
        }
      } catch {
        /* 复位失败不影响主流程 */
      }
      await sleep(80);
      return { type: 'SCROLL_RESTORED', y: window.scrollY ?? 0 };
    }

    case 'STEP_PROGRESS': {
      // SW → CS：实时进度（7 步投递流水线），渲染页面顶部进度条
      updateStepProgress(cmd.payload);
      return { type: 'STEP_ACK' };
    }

    case 'NOTIFY': {
      // SW → CS：通知转发（如 LLM 连接不稳定提示），渲染页面 toast
      showToast(cmd.level, cmd.message);
      return { type: 'STEP_ACK' };
    }

    case 'TASK_END': {
      // SW → CS：任务进入终态（done / terminated / paused），CS 把进度条切到终态视觉，
      // 避免 ctxEl 残留"投递进行中…"——这是 2026-08-23 截图问题的根因。
      endOverlay(cmd.reason, cmd.message, cmd.sent, cmd.target);
      return { type: 'STEP_ACK' };
    }

    case 'HIDE_OVERLAY': {
      // SW → CS：重置工作记录后，隐藏并复位底部浮层（清除进度条残留）。
      clearOverlay();
      return { type: 'STEP_ACK' };
    }

    case 'TASK_TICK': {
      // SW → CS：每秒心跳（已发 / 目标 / 用时），驱动 ctxEl 实时刷新
      updateTick(cmd.elapsedSec, cmd.sent, cmd.target);
      return { type: 'STEP_ACK' };
    }

    case 'NAVIGATE_LIST': {
      // 进入「推荐/期望职位」主页；带 URL 筛选参数（city/jobType/degree/…）时
      // 直接整页加载带筛选的搜索页（N2 主路径，零交互，规避 hover 菜单问题）
      const target = cmd.filters ? buildJobSearchUrl(LIST_URL, cmd.filters) : LIST_URL;
      setTimeout(() => {
        location.href = target;
      }, 0);
      // 返回良性 ack（PONG 仅作占位，导航随后发生），避免编排器因 CS_ERROR 抛错中断
      return { type: 'PONG', url: location.href, readyState: document.readyState };
    }

    case 'LIST_JOB_SECTIONS': {
      // 先展开「更多」下拉，确保隐藏分区被扫描到；扫描后关闭，避免影响后续点击
      const expanded = await expandMoreSections();
      const result = listJobSectionTabs();
      if (expanded) {
        await collapseMoreSections();
      }
      return { type: 'JOB_SECTIONS_LISTED', sections: result.sections, current: result.current };
    }

    case 'CHECK_LIST_READY': {
      // 探测是否已在「就绪的列表页」：列表容器存在且已渲染出岗位卡片。
      // 用于回列表后等待懒加载渲染完成，避免编排器在空页面发现 0 而误判候选耗尽。
      const listEl = queryOne(SEL_EXT.jobListContainer);
      const ready = listEl !== null && queryAll(SEL.jobCard).length > 0;
      return { type: 'LIST_READY', ready, cardCount: ready ? queryAll(SEL.jobCard).length : 0 };
    }

    case 'SWITCH_TAG': {
      // 切换到另一个岗位分区标签（推荐职位 / 期望职位 / 子分类），不再拼 URL 做关键词搜索
      const ok = await switchJobSection(cmd.tag);
      return { type: ok ? 'TAG_SWITCHED' : 'PONG', url: location.href, readyState: document.readyState };
    }

    case 'CLICK_AT': {
      // D7 视觉兜底：把归一化坐标换算成视口实际像素后点击该位置元素。
      // 视觉模型在截图中定位到分区标签，但我们的文本/选择器匹配失败时，用坐标直接点中。
      // 点击前同样先关「沟通配额提醒」弹窗，防止遮罩把坐标点击吃掉。
      if (dismissQuotaPopup()) await sleep(150);
      const w = typeof window !== 'undefined' ? window.innerWidth : 0;
      const h = typeof window !== 'undefined' ? window.innerHeight : 0;
      const x = Math.round(cmd.xf * w);
      const y = Math.round(cmd.yf * h);
      const ok = clickAtViewportPoint(x, y);
      return { type: 'CLICKED_AT', ok, detail: ok ? `clicked@${x},${y}` : 'element not found' };
    }

    default:
      return {
        type: 'CS_ERROR',
        command: 'unknown',
        message: '未实现命令',
      };
  }
}

/* ---------------------------------------------------------------------------
 * 消息监听
 * ------------------------------------------------------------------------- */

function isCsEnvelope(raw: unknown): raw is Enveloped<CSCommand> {
  if (typeof raw !== 'object' || raw === null) return false;
  const env = raw as { target?: unknown; msg?: unknown };
  if (env.target !== 'cs') return false;
  return typeof env.msg === 'object' && env.msg !== null && 'type' in (env.msg as object);
}

browser.runtime.onMessage.addListener((raw: unknown) => {
  if (!isCsEnvelope(raw)) return undefined;

  const cmd = raw.msg;
  return handleCommand(cmd).catch((e: unknown): CSResult => {
    const message = errMsg(e);
    console.warn(TAG, 'command failed', cmd.type, message);
    return { type: 'CS_ERROR', command: cmd.type, message };
  });
});

/* ---------------------------------------------------------------------------
 * 启动
 * ------------------------------------------------------------------------- */

function install(): void {
  // 与 SW 建立 Port 长连接（保活策略 1：防止 SW 被回收）
  try {
    browser.runtime.connect({ name: 'boss-cs' });
  } catch (e) {
    console.warn(TAG, 'keepalive port connect failed', e);
  }

  try {
    window.__BOSS_CS__ = buildDebugApi();
  } catch (e) {
    console.warn(TAG, 'debug api install failed', e);
  }

  try {
    mountDebugPanel();
  } catch (e) {
    console.warn(TAG, 'debug panel mount failed', e);
  }

  try {
    mountLiveOverlay();
  } catch (e) {
    console.warn(TAG, 'live overlay mount failed', e);
  }

  // 聊天页加载时，若搜索页点击「立即沟通」触发了整页跳转，
  // 由此处接管完成「填充→发送→校验→记录」（导航感知核心，诊断用）
  void completePendingSend().catch((e) => {
    console.warn(TAG, 'completePendingSend failed', e);
  });

  // 工作流整页跳转接管：列表页点「立即沟通」跳到聊天页后，聊天页加载时
  // 由此接管完成「填充→发送→守卫」，并自发把 SEND_RESULT 回传 SW。
  void completeWorkflowPendingSend().catch((e) => {
    console.warn(TAG, 'completeWorkflowPendingSend failed', e);
  });

  void browser.runtime
    .sendMessage(envelope('sw', { type: 'CS_READY', url: location.href }))
    .catch(() => undefined);
}

install();
