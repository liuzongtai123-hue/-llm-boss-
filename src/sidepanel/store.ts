// ============================================================================
// store.ts —— Side Panel 控制台状态（阶段 9）
//
// 通过 boss-ui Port 长连接订阅 SW 推送的 SWEvent，维护：
//  - 任务状态 / 进度数字 / 已用时（由 startedAt 计算）
//  - 决策日志流（最近 50 条）
//  - 报告流（REPORT 消息，最近 50 条）
//  - 任务结束原因（lastEnd：TASK_END 事件驱动，UI 据此显示「为什么结束」横幅）
//
// 关键验收点：
//  - 进度数字实时变化：PROGRESS / TASK_STATE 事件驱动
//  - 每次 LLM 决策一条日志：DECISION_LOG 事件驱动
//  - 关掉面板再打开状态不丢：connect() 时发 GET_STATE 从持久化断点恢复；
//    Port 断开后自动重连，重连后再次 GET_STATE
//
// 铁律：本文件是扩展页面（sidepanel）逻辑，不涉及 BOSS 页面 DOM；
// 导出报告用 Blob + setAttribute 触发下载，不写 BOSS 输入。
// ============================================================================
import { create } from 'zustand';
import { errMsg } from '../shared/utils';
import browser from 'webextension-polyfill';
import { envelope } from '../shared/messaging';
import type { SWCommand, SWEvent, TaskEndReason } from '../shared/messaging';
import type { TaskRecord } from '../shared/types';

/** 单条决策日志 */
export interface DecisionLogEntry {
  id: string;
  node: string; // 'D1' / 'D2' / ...
  latencyMs: number;
  summary: string; // '4 岗判 3 通过，跳过 1（薪资低于期望）'
  at: number;
}

/** 单条报告消息 */
export interface ReportEntry {
  id: string;
  message: string;
  at: number;
}

/** 单条顶部通知（阶段 11 异常边界；error=红色 / warn=琥珀色 / info=灰色） */
export interface NotifyEntry {
  id: string;
  level: 'info' | 'warn' | 'error';
  message: string;
  at: number;
}

/** 最近一次任务结束原因（任务从 running 进入 done/terminated/paused 时由 SW 推 TASK_END） */
export interface TaskEndEntry {
  reason: TaskEndReason;
  message: string;
  status: TaskRecord['status'];
  at: number;
}

export interface ProgressView {
  processed: number;
  sent: number;
  skipped: number;
  failed: number;
  target: number;
}

interface SidePanelState {
  connected: boolean;
  status: TaskRecord['status'];
  /** 当前状态来自持久化断点（SW 重启丢内存态，无活动任务可控制） */
  persisted: boolean;
  progress: ProgressView;
  startedAt: number | null;
  endedAt: number | null;
  currentTag?: string;
  pauseReason?: string;
  logs: DecisionLogEntry[];
  reports: ReportEntry[];
  /** 阶段 11：顶部红色/琥珀色通知流（最新在前，最多保留 5 条） */
  notifications: NotifyEntry[];
  lastAction: { ok: boolean; message: string } | null;
  /** 分区切换自检（D7 微探针）实时逐步进度文本（来自 SECTION_PROBE 事件） */
  sectionProbe: string | null;
  /** 最近一次任务结束原因；新一轮任务启动时清空。 */
  lastEnd: TaskEndEntry | null;

  /** 建立/恢复与 SW 的 Port 长连接（幂等） */
  connect: () => void;
  /** 主动断开（组件卸载时调用），清掉重连定时器 */
  disconnect: () => void;
  /** 发送 UI 命令（START/PAUSE/RESUME/TERMINATE），返回 SW 真实成败原因 */
  sendCommand: (cmd: SWCommand) => Promise<{ ok: boolean; message: string }>;
  /** 导出任务报告为 Markdown 下载（优先最终报告，回退日志拼接） */
  exportReport: () => Promise<void>;
  /** 导出任务报告为 JSON 下载（优先最终报告的结构化 JSON） */
  exportReportJson: () => Promise<void>;
  /** 读取 SW 终态最终报告（GET_STATE 回传 final_report）；无终态或未生成时返回 null */
  fetchFinalReport: () => Promise<{ markdown: string; json: string } | null>;
}

const MAX_LOG = 50;

// 模块级连接句柄（store 是单例，跨面板开关保持同一连接语义）
let portRef: { onMessage: { addListener: (cb: (m: unknown) => void) => void }; disconnect: () => void } | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

function uid(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export const useSidePanelStore = create<SidePanelState>((set, get) => {
  /** 把单条 SWEvent 应用到 store */
  function applyEvent(ev: SWEvent): void {
    switch (ev.type) {
      case 'TASK_STATE': {
        const s = ev.state;
        set({
          status: s.status,
          // 能收到 TASK_STATE 说明有活动任务在推送 → 非断点残留态，清除 zombie
          persisted: false,
          startedAt: s.startedAt ?? null,
          endedAt: s.endedAt ?? null,
          currentTag: s.current_tag,
          // 阶段 11：暂停原因（login_expired / captcha）→ UI 据此显示对应「继续」按钮
          pauseReason: s.pause_reason,
          progress: {
            processed: s.processed,
            sent: s.sent,
            skipped: s.skipped,
            failed: s.failed ?? 0,
            target: get().progress.target, // target 只有 PROGRESS 带，这里保留
          },
        });
        break;
      }
      case 'PROGRESS': {
        set({
          progress: {
            processed: ev.processed,
            sent: ev.sent,
            skipped: ev.skipped,
            failed: ev.failed ?? 0,
            target: ev.target ?? get().progress.target,
          },
        });
        break;
      }
      case 'DECISION_LOG': {
        const entry: DecisionLogEntry = {
          id: uid(ev.node),
          node: ev.node,
          latencyMs: ev.latencyMs,
          summary: ev.summary,
          at: Date.now(),
        };
        set({ logs: [...get().logs, entry].slice(-MAX_LOG) });
        break;
      }
      case 'REPORT': {
        const entry: ReportEntry = {
          id: uid('r'),
          message: ev.report.message,
          at: ev.report.at,
        };
        set({ reports: [...get().reports, entry].slice(-MAX_LOG) });
        break;
      }
      case 'NOTIFY': {
        // 阶段 11：顶部红色/琥珀色通知。最新在前（unshift），最多保留 5 条
        const entry: NotifyEntry = {
          id: uid('n'),
          level: ev.level,
          message: ev.message,
          at: ev.at,
        };
        set({ notifications: [entry, ...get().notifications].slice(0, 5) });
        break;
      }
      case 'TASK_END': {
        // 任务结束事件：覆盖 lastEnd；新一轮任务启动时会由 UI 主动清空（见 sendCommand START）。
        // 2026-08-23：ev.status 类型放宽为 string（CSCommand 同名字段也放宽），
        // 此处 cast 回 TaskRecord['status']——TASK_END 推出来的 status 始终是终态之一。
        set({
          lastEnd: {
            reason: ev.reason,
            message: ev.message,
            status: ev.status as TaskRecord['status'],
            at: ev.at,
          },
        });
        break;
      }
      case 'SECTION_PROBE': {
        set({ sectionProbe: ev.message });
        break;
      }
      case 'TASK_RESET': {
        // 工作记录已重置：清空「为什么结束」横幅 / 通知 / 进度，状态回到空闲。
        set({
          status: 'idle',
          persisted: false,
          startedAt: null,
          endedAt: null,
          currentTag: undefined,
          pauseReason: undefined,
          lastEnd: null,
          notifications: [],
          progress: { processed: 0, sent: 0, skipped: 0, failed: 0, target: 0 },
        });
        break;
      }
    }
  }

  /** 请求一次断点状态（关掉面板再打开 / 重连后恢复显示） */
  function requestState(): void {
    browser.runtime
      .sendMessage(envelope('sw', { type: 'GET_STATE' }))
      .then((r: unknown) => {
        const res = r as { ok?: boolean; state?: TaskRecord; persisted?: boolean } | undefined;
        if (res && res.ok && res.state) {
          const s = res.state;
          set({
            status: s.status,
            startedAt: s.startedAt ?? null,
            endedAt: s.endedAt ?? null,
            currentTag: s.current_tag,
            pauseReason: s.pause_reason,
            persisted: !!res.persisted,
            progress: {
              ...get().progress,
              processed: s.processed,
              sent: s.sent,
              skipped: s.skipped,
              failed: s.failed ?? 0,
            },
          });
        }
      })
      .catch(() => {
        /* 无活动任务时 SW 返回 ok:true state:null，忽略 */
      });
  }

  function scheduleReconnect(): void {
    if (reconnectTimer != null) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      get().connect();
    }, 1500);
  }

  return {
    connected: false,
    status: 'idle',
    persisted: false,
    progress: { processed: 0, sent: 0, skipped: 0, failed: 0, target: 0 },
    startedAt: null,
    endedAt: null,
    currentTag: undefined,
    pauseReason: undefined,
    logs: [],
    reports: [],
    notifications: [],
    lastAction: null,
    sectionProbe: null,
    lastEnd: null,

    connect() {
      if (portRef) return;
      try {
        const p = browser.runtime.connect({ name: 'boss-ui' });
        portRef = p as unknown as typeof portRef;
      } catch {
        scheduleReconnect();
        return;
      }
      set({ connected: true });
      portRef!.onMessage.addListener((m: unknown) => applyEvent(m as SWEvent));
      // 浏览器主动断开（关面板）时尝试重连，保持保活
      (portRef as unknown as { onDisconnect: { addListener: (cb: () => void) => void } }).onDisconnect.addListener(
        () => {
          portRef = null;
          set({ connected: false });
          scheduleReconnect();
        },
      );
      requestState();
    },

    disconnect() {
      if (reconnectTimer != null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (portRef) {
        try {
          portRef.disconnect();
        } catch {
          /* ignore */
        }
        portRef = null;
      }
      set({ connected: false });
    },

    async sendCommand(cmd: SWCommand) {
      try {
        // 自检探针：清空旧进度，等待 SECTION_PROBE 事件刷新
        if (cmd.type === 'TEST_SECTION_SWITCH') {
          set({ sectionProbe: null, lastAction: null });
        }
        // 新一轮任务启动：清掉上次的「为什么结束」横幅，避免误读成当前任务的结局
        if (cmd.type === 'START_TASK') {
          set({ lastEnd: null, notifications: [], pauseReason: undefined });
        }
        const res = await browser.runtime.sendMessage(envelope('sw', cmd));
        const r = res as { ok?: boolean; message?: string } | undefined;
        const result = { ok: !!r?.ok, message: r?.message ?? (r?.ok ? 'ok' : '无响应') };
        set({ lastAction: result });
        return result;
      } catch (e) {
        const result = { ok: false, message: errMsg(e) };
        set({ lastAction: result });
        return result;
      }
    },

    /** 拉取 GET_STATE 回传的 final_report（阶段 10 结构化最终报告），无则返回 null */
    async fetchFinalReport(): Promise<{ markdown: string; json: string } | null> {
      try {
        const res = (await browser.runtime.sendMessage(
          envelope('sw', { type: 'GET_STATE' }),
        )) as { ok?: boolean; state?: { final_report?: { markdown: string; json: string } } } | undefined;
        return res?.state?.final_report ?? null;
      } catch {
        return null;
      }
    },

    async exportReport() {
      const st = get();
      // 优先用终态生成的结构化最终报告（含明细表/跳过分布/决策统计）
      const finalReport = await get().fetchFinalReport();
      if (finalReport) {
        downloadText(finalReport.markdown, `boss-report-${stamp()}.md`, 'text/markdown;charset=utf-8');
        return;
      }
      // 回退：按当前内存日志拼接（任务进行中或未生成最终报告时）
      const lines: string[] = [];
      lines.push('# BOSS 直聘自动投递 · 任务报告');
      lines.push('');
      lines.push(`- **状态**：${st.status}　**当前分区**：${st.currentTag ?? '-'}`);
      lines.push(
        `- **进度**：已发送 / 目标 ${st.progress.sent}${st.progress.target ? '/' + st.progress.target : '不限'}　` +
          `已处理 ${st.progress.processed}　跳过 ${st.progress.skipped}　失败 ${st.progress.failed}`,
      );
      if (st.startedAt) lines.push(`- **开始**：${new Date(st.startedAt).toLocaleString()}`);
      if (st.endedAt) lines.push(`- **结束**：${new Date(st.endedAt).toLocaleString()}`);
      lines.push('');
      lines.push(`## 决策日志（${st.logs.length} 条）`);
      lines.push('');
      for (const l of st.logs) {
        lines.push(`- \`${l.node} · ${(l.latencyMs / 1000).toFixed(1)}s\` ${l.summary}`);
      }
      lines.push('');
      lines.push(`## 报告流（${st.reports.length} 条）`);
      lines.push('');
      for (const r of st.reports) {
        lines.push(`- ${r.message}`);
      }
      downloadText(lines.join('\n'), `boss-report-${stamp()}.md`, 'text/markdown;charset=utf-8');
    },

    async exportReportJson() {
      const st = get();
      const finalReport = await get().fetchFinalReport();
      if (finalReport) {
        downloadText(finalReport.json, `boss-report-${stamp()}.json`, 'application/json;charset=utf-8');
        return;
      }
      // 回退：用内存日志拼一个最小 JSON
      const obj = {
        status: st.status,
        progress: st.progress,
        startedAt: st.startedAt,
        endedAt: st.endedAt,
        logs: st.logs,
        reports: st.reports,
      };
      downloadText(JSON.stringify(obj, null, 2), `boss-report-${stamp()}.json`, 'application/json;charset=utf-8');
    },
  };
});

/** 触发一次文本文件下载 */
function downloadText(text: string, filename: string, mime: string): void {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.setAttribute('href', url);
  a.setAttribute('download', filename);
  (document.body || document.documentElement).appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** 文件名时间戳：2026-08-20-16-30-12 */
function stamp(): string {
  return new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
}
