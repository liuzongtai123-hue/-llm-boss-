// ============================================================================
// App.tsx —— Side Panel 任务控制台（阶段 9）
//
// 布局：顶部状态条 + 中部决策日志流 + 底部控制栏。
// 通过 useSidePanelStore 订阅 SW 推送，connect 在挂载时建立 Port 长连接。
// ============================================================================
import { useEffect, useState } from 'react';
import { errMsg } from '../shared/utils';
import browser from 'webextension-polyfill';
import { useSidePanelStore } from './store';
import DecisionLogStream from './DecisionLogStream';

/** 确保已授予 <all_urls> host permission；若未授予，用当前用户手势请求一次 */
async function ensureAllUrlsPermission(): Promise<void> {
  const chromeApi = typeof chrome !== 'undefined' ? chrome : null;
  if (!chromeApi?.permissions) return; // 非扩展环境跳过
  const perms = chromeApi.permissions as unknown as {
    contains: (p: { origins: string[] }, cb: (granted: boolean) => void) => void;
    request: (p: { origins: string[] }, cb: (granted: boolean) => void) => void;
  };
  const has = await new Promise<boolean>((resolve) => {
    perms.contains({ origins: ['<all_urls>'] }, resolve);
  });
  if (has) return;
  const granted = await new Promise<boolean>((resolve, reject) => {
    perms.request({ origins: ['<all_urls>'] }, (g) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
      } else {
        resolve(g);
      }
    });
  });
  if (!granted) throw new Error('用户拒绝了 <all_urls> 权限请求，无法截图');
}

/** 打开配置中心（options 页） */
function openOptions(): void {
  const b = browser as unknown as {
    runtime?: { openOptionsPage?: () => Promise<void>; getURL?: (p: string) => string };
    tabs?: { create?: (o: { url: string }) => Promise<unknown> };
  };
  if (b.runtime?.openOptionsPage) {
    void b.runtime.openOptionsPage().catch(() => {});
  } else if (b.tabs?.create && b.runtime?.getURL) {
    void b.tabs.create({ url: b.runtime.getURL('src/options/index.html') });
  } else {
    alert('请在 chrome://extensions 打开本扩展的「详情 → 扩展选项」进入配置中心');
  }
}

const STATUS_BADGE: Record<string, string> = {
  idle: 'bg-slate-200 text-slate-600',
  running: 'bg-emerald-100 text-emerald-700',
  paused: 'bg-amber-100 text-amber-700',
  done: 'bg-sky-100 text-sky-700',
  terminated: 'bg-rose-100 text-rose-700',
};

const STATUS_LABEL: Record<string, string> = {
  idle: '空闲',
  running: '运行中',
  paused: '已暂停',
  done: '已完成',
  terminated: '已终止',
};

/** 任务结束原因 → 横幅配色与图标（区分正常完成 / 上限 / 风控 / 异常） */
const END_REASON_BADGE: Record<string, { icon: string; cls: string }> = {
  daily_limit: { icon: '🛑', cls: 'bg-rose-50 text-rose-700 border-rose-200' },
  target_reached: { icon: '🎯', cls: 'bg-sky-50 text-sky-700 border-sky-200' },
  all_exhausted: { icon: '📭', cls: 'bg-slate-100 text-slate-600 border-slate-200' },
  user_paused: { icon: '⏸', cls: 'bg-amber-50 text-amber-700 border-amber-200' },
  user_terminated: { icon: '⏹', cls: 'bg-rose-50 text-rose-700 border-rose-200' },
  anomaly_paused: { icon: '⚠️', cls: 'bg-amber-50 text-amber-700 border-amber-200' },
  anomaly_terminated: { icon: '⛔', cls: 'bg-rose-50 text-rose-700 border-rose-200' },
  llm_error: { icon: '🤖', cls: 'bg-rose-50 text-rose-700 border-rose-200' },
  // 2026-08-30：模型持续不可用导致提前结束（done 态，不是暂停），换模型后可再点开始续跑
  llm_blocked: { icon: '🤖', cls: 'bg-amber-50 text-amber-700 border-amber-200' },
  exception: { icon: '💥', cls: 'bg-rose-50 text-rose-700 border-rose-200' },
  completed: { icon: '✅', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
};

export default function App() {
  const {
    connected,
    status,
    persisted,
    progress,
    startedAt,
    endedAt,
    currentTag,
    logs,
    reports,
    notifications,
    lastAction,
    sectionProbe,
    lastEnd,
    pauseReason,
    connect,
    disconnect,
    sendCommand,
    exportReport,
    exportReportJson,
  } = useSidePanelStore();

  // 建立 Port 长连接（关掉面板再打开会自动重连并恢复断点）
  useEffect(() => {
    connect();
    return () => disconnect();
  }, [connect, disconnect]);

  // 已用时实时显示
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (status !== 'running') return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [status]);

  const elapsedSec = startedAt ? Math.max(0, Math.floor((status === 'running' ? now : endedAt ?? now) - startedAt) / 1000) : 0;
  const elapsedText = startedAt
    ? `${Math.floor(elapsedSec / 60)}分${String(Math.floor(elapsedSec % 60)).padStart(2, '0')}秒`
    : '—';

  // 断点僵尸态：SW 重启丢内存态，显示 running/paused 但任务实际已停
  const zombie = persisted && (status === 'running' || status === 'paused');

  const canStart = status === 'idle' || status === 'done' || status === 'terminated' || zombie;
  const canPause = status === 'running' && !zombie;
  const canResume = status === 'paused' && !zombie;
  const canTerminate = status === 'running' || status === 'paused'; // zombie 态也允许终止（清理残留状态）

  return (
    <div className="flex h-screen flex-col bg-slate-50 text-slate-800">
      {/* ===== 顶部：状态 + 进度 + 已用时 ===== */}
      <div className="border-b border-slate-200 bg-white px-3 py-2.5">
        <div className="flex items-center justify-between">
          <h1 className="text-sm font-semibold text-slate-800">BOSS 投递控制台</h1>
          <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${STATUS_BADGE[status] ?? STATUS_BADGE.idle}`}>
            {STATUS_LABEL[status] ?? status}
          </span>
        </div>

        {zombie && (
          <div className="mt-2 rounded-md border border-amber-200 bg-amber-50 px-2 py-1.5 text-[11px] leading-snug text-amber-700">
            ⚠️ 任务已中断（扩展后台重启过），当前进度是断点残留。点「⏹ 终止」清理状态，或点「▶ 开始」重新启动。
          </div>
        )}
        {lastAction && (
          <div className={`mt-2 max-h-20 overflow-y-auto rounded-md px-2 py-1.5 text-[11px] leading-snug ${lastAction.ok ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700'}`}>
            {lastAction.ok ? '✅' : '❌'} {lastAction.message}
          </div>
        )}

        {lastEnd && (
          <div className={`mt-2 max-h-24 overflow-y-auto rounded-md border px-2 py-1.5 text-[11px] leading-snug ${END_REASON_BADGE[lastEnd.reason]?.cls ?? 'bg-slate-100 text-slate-600 border-slate-200'}`}>
            {END_REASON_BADGE[lastEnd.reason]?.icon ?? 'ℹ️'} 任务已结束 · {lastEnd.message}
          </div>
        )}

        {/* 阶段 11：顶部红色/琥珀色通知流（最新在前） */}
        {notifications.length > 0 && (
          <div className="mt-2 max-h-32 overflow-y-auto space-y-1 pr-1">
            {notifications.map((n) => (
              <div
                key={n.id}
                className={`rounded-md border px-2 py-1.5 text-[11px] leading-snug ${
                  n.level === 'error'
                    ? 'border-rose-300 bg-rose-50 text-rose-700'
                    : n.level === 'warn'
                      ? 'border-amber-300 bg-amber-50 text-amber-700'
                      : 'border-slate-200 bg-slate-100 text-slate-600'
                }`}
              >
                {n.level === 'error' ? '⛔ ' : n.level === 'warn' ? '⚠️ ' : 'ℹ️ '}
                {n.message}
              </div>
            ))}
          </div>
        )}

        {/* 暂停原因专属指引：登录失效 / 验证码 → 提示用户先处理后点「继续」 */}
        {status === 'paused' && pauseReason === 'login_expired' && (
          <div className="mt-2 rounded-md border border-amber-300 bg-amber-50 px-2 py-1.5 text-[11px] leading-snug text-amber-700">
            🔐 登录已失效。请先在 BOSS 页面重新登录，再点下方「✅ 我已登录，继续」。
          </div>
        )}
        {status === 'paused' && pauseReason === 'captcha' && (
          <div className="mt-2 rounded-md border border-amber-300 bg-amber-50 px-2 py-1.5 text-[11px] leading-snug text-amber-700">
            🧩 出现滑块验证。请手动完成验证后，再点下方「✅ 验证已处理，继续」。
          </div>
        )}

        <div className="mt-2 grid grid-cols-3 gap-1.5 text-center">
          <Stat label="已处理" value={String(progress.processed)} />
          <Stat label="已发送/目标" value={`${progress.sent}${progress.target ? '/' + progress.target : ''}`} tone="text-emerald-600" />
          <Stat label="跳过" value={String(progress.skipped)} tone="text-amber-600" />
          <Stat label="失败" value={String(progress.failed)} tone="text-rose-600" />
          <Stat label="已用时" value={elapsedText} />
          <Stat label="连接" value={connected ? '已连' : '离线'} tone={connected ? 'text-emerald-600' : 'text-slate-400'} />
        </div>

        {currentTag && (
          <div className="mt-1.5 text-[11px] text-slate-400">
            当前分区：<span className="text-slate-600">{currentTag}</span>
          </div>
        )}
      </div>

      {/* ===== 中部：决策日志流 + 报告 ===== */}
      <div className="flex min-h-0 flex-1 flex-col gap-2 p-2">
        <DecisionLogStream logs={logs} />
        {reports.length > 0 && (
          <div className="max-h-28 overflow-y-auto rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5">
            <div className="mb-1 text-[11px] font-semibold text-amber-700">📋 报告</div>
            <ul className="space-y-1">
              {reports.map((r) => (
                <li key={r.id} className="text-[11px] leading-snug text-amber-800">
                  {r.message}
                </li>
              ))}
            </ul>
          </div>
        )}
        {sectionProbe && (
          <div className="max-h-56 overflow-y-auto rounded-lg border border-fuchsia-300 bg-fuchsia-50 px-2.5 py-1.5">
            <div className="mb-1 text-[11px] font-semibold text-fuchsia-700">🎯 分区切换自检（D7 微探针）</div>
            <pre className="whitespace-pre-wrap break-all text-[11px] leading-snug text-fuchsia-900">{sectionProbe}</pre>
          </div>
        )}
      </div>

      {/* ===== 底部：控制栏 ===== */}
      <div className="border-t border-slate-200 bg-white p-2.5">
        <div className="grid grid-cols-2 gap-1.5">
          <button
            onClick={() => void sendCommand({ type: 'START_TASK' })}
            disabled={!canStart}
            className={btnCls(canStart, 'bg-emerald-600 hover:bg-emerald-700')}
          >
            ▶ 开始
          </button>
          <button
            onClick={() => void sendCommand({ type: 'PAUSE_TASK' })}
            disabled={!canPause}
            className={btnCls(canPause, 'bg-amber-500 hover:bg-amber-600')}
          >
            ⏸ 暂停
          </button>
          <button
            onClick={() => void sendCommand({ type: 'RESUME_TASK' })}
            disabled={!canResume}
            className={btnCls(canResume, 'bg-sky-600 hover:bg-sky-700')}
          >
            {pauseReason === 'login_expired' ? '✅ 我已登录，继续' : pauseReason === 'captcha' ? '✅ 验证已处理，继续' : '▶ 继续'}
          </button>
          <button
            onClick={() => void sendCommand({ type: 'TERMINATE_TASK' })}
            disabled={!canTerminate}
            className={btnCls(canTerminate, 'bg-rose-600 hover:bg-rose-700')}
          >
            ⏹ 终止
          </button>
        </div>
        <button
          onClick={() => openOptions()}
          className="mt-1.5 w-full rounded-md bg-slate-600 py-1.5 text-xs font-medium text-white hover:bg-slate-700"
        >
          ⚙ 配置中心（城市/学历/类型/简历/LLM）
        </button>
        <button
          onClick={() => void exportReport()}
          className="mt-1.5 w-full rounded-md bg-slate-700 py-1.5 text-xs font-medium text-white hover:bg-slate-800"
        >
          📤 导出报告 (Markdown)
        </button>
        <button
          onClick={() => void exportReportJson()}
          className="mt-1.5 w-full rounded-md bg-slate-500 py-1.5 text-xs font-medium text-white hover:bg-slate-600"
        >
          📦 导出报告 (JSON)
        </button>
        <button
          onClick={() =>
            void (async () => {
              if (
                !window.confirm(
                  '确定重置工作记录吗？\n将清空已投递数、已沟通去重集合与报告；不点击则这些记录会一直保留（关闭插件/浏览器、重启电脑都不会自动重置）。',
                )
              ) {
                return;
              }
              await sendCommand({ type: 'RESET_TASK' });
            })()
          }
          className="mt-1.5 w-full rounded-md bg-indigo-600 py-1.5 text-xs font-medium text-white hover:bg-indigo-700"
          title="手动清空已投递数 / 去重集合 / 报告；关闭插件、关闭浏览器、重启电脑都不会自动重置"
        >
          🔄 重置工作记录
        </button>
        <button
          onClick={() =>
            void (async () => {
              try {
                await ensureAllUrlsPermission();
              } catch (e) {
                useSidePanelStore.setState({
                  lastAction: {
                    ok: false,
                    message: errMsg(e),
                  },
                  sectionProbe:
                    '❌ 权限申请失败：' + (errMsg(e)),
                });
                return;
              }
              void sendCommand({ type: 'TEST_SECTION_SWITCH' });
            })()
          }
          className="mt-1.5 w-full rounded-md bg-fuchsia-600 py-1.5 text-xs font-medium text-white hover:bg-fuchsia-700"
          title="先显式申请截图所需 <all_urls> 权限，再触发自检"
        >
          🎯 分区切换自检（D7 微探针）
        </button>
      </div>
    </div>
  );
}

function Stat({ label, value, tone = 'text-slate-800' }: { label: string; value: string; tone?: string }) {
  return (
    <div className="rounded-md bg-slate-50 py-1">
      <div className={`text-sm font-semibold tabular-nums ${tone}`}>{value}</div>
      <div className="text-[10px] text-slate-400">{label}</div>
    </div>
  );
}

function btnCls(enabled: boolean, activeCls: string): string {
  const base =
    'rounded-md py-1.5 text-xs font-medium text-white transition disabled:cursor-not-allowed disabled:bg-slate-200 disabled:text-slate-400';
  return enabled ? `${base} ${activeCls}` : base;
}
