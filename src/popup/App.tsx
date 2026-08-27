// ============================================================================
// App.tsx —— Popup 入口页（阶段 9）
//
// 主控制台在 Side Panel（侧边栏）里。点击工具栏图标时，扩展已通过
// sidePanel.setPanelBehavior({ openPanelOnActionClick: true }) 直接打开侧边栏；
// 若浏览器版本较老未自动打开，本页提供「打开任务控制台」按钮兜底，
// 并显示当前任务状态概览。
// ============================================================================
import { useEffect } from 'react';
import { useSidePanelStore } from '../sidepanel/store';

export default function App() {
  const { status, progress, logs, persisted, connect, disconnect, sendCommand, pauseReason } = useSidePanelStore();

  // 打开 popup 时也订阅一次状态（读 SW 断点，展示概览）
  useEffect(() => {
    connect();
    return () => disconnect();
  }, [connect, disconnect]);

  const openSidePanel = (): void => {
    const g = globalThis as unknown as {
      chrome?: { sidePanel?: { open: (o: { windowId: number }) => Promise<void> }; windows?: { WINDOW_ID_CURRENT?: number } };
    };
    const sp = g.chrome?.sidePanel;
    if (sp && typeof sp.open === 'function') {
      void sp.open({ windowId: g.chrome?.windows?.WINDOW_ID_CURRENT ?? -2 });
      return;
    }
    // 极老环境兜底：提示手动打开
    alert('请点击浏览器右上角本扩展图标旁的「>」打开侧边栏，或右键图标选择「在侧边栏中打开」。');
  };

  const running = status === 'running' || status === 'paused';

  // 控制按钮可用性（与控制台一致）：zombie 态（SW 重启残留）允许开始/终止清理
  const zombie = persisted && (status === 'running' || status === 'paused');
  const canStart = status === 'idle' || status === 'done' || status === 'terminated' || zombie;
  const canPause = status === 'running' && !zombie;
  const canResume = status === 'paused' && !zombie;
  const canTerminate = status === 'running' || status === 'paused';

  return (
    <div className="w-72 p-3 text-sm text-gray-800">
      <div className="flex items-center justify-between">
        <h1 className="text-sm font-semibold">BOSS 投递控制台</h1>
        <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
          status === 'running' ? 'bg-emerald-100 text-emerald-700'
            : status === 'paused' ? 'bg-amber-100 text-amber-700'
            : status === 'done' ? 'bg-sky-100 text-sky-700'
            : status === 'terminated' ? 'bg-rose-100 text-rose-700'
            : 'bg-slate-200 text-slate-600'
        }`}>
          {status === 'running' ? '运行中' : status === 'paused' ? '已暂停' : status === 'done' ? '已完成' : status === 'terminated' ? '已终止' : '空闲'}
        </span>
      </div>

      {zombie && (
        <div className="mt-2 rounded border border-amber-200 bg-amber-50 px-2 py-1.5 text-[11px] leading-snug text-amber-700">
          ⚠️ 任务已中断（扩展后台重启过），当前进度是断点残留。点「终止」清理，或点「开始」重新启动。
        </div>
      )}

      {running && (
        <div className="mt-2 grid grid-cols-3 gap-1 text-center text-xs">
          <MiniStat label="已处理" value={String(progress.processed)} />
          <MiniStat label="成功" value={String(progress.sent)} tone="text-emerald-600" />
          <MiniStat label="跳过" value={String(progress.skipped)} tone="text-amber-600" />
        </div>
      )}
      {logs.length > 0 && (
        <div className="mt-2 max-h-28 overflow-hidden rounded border border-slate-200 bg-slate-50 p-2 text-[11px] text-slate-500">
          <div className="mb-1 font-semibold text-slate-600">最近决策</div>
          {logs.slice(-3).map((l) => (
            <div key={l.id} className="truncate">
              {l.node} · {(l.latencyMs / 1000).toFixed(1)}s · {l.summary}
            </div>
          ))}
        </div>
      )}

      {/* 阶段 10：开始 / 暂停 / 终止 三个控制按钮 */}
      <div className="mt-3 grid grid-cols-3 gap-1.5">
        <button
          onClick={() => void sendCommand({ type: 'START_TASK' })}
          disabled={!canStart}
          className={popupBtn(canStart, 'bg-emerald-600 hover:bg-emerald-700')}
        >
          ▶ 开始
        </button>
        <button
          onClick={() => void sendCommand({ type: 'PAUSE_TASK' })}
          disabled={!canPause}
          className={popupBtn(canPause, 'bg-amber-500 hover:bg-amber-600')}
        >
          ⏸ 暂停
        </button>
        <button
          onClick={() => void sendCommand({ type: 'TERMINATE_TASK' })}
          disabled={!canTerminate}
          className={popupBtn(canTerminate, 'bg-rose-600 hover:bg-rose-700')}
        >
          ⏹ 终止
        </button>
      </div>
      {canResume && (
        <button
          onClick={() => void sendCommand({ type: 'RESUME_TASK' })}
          className="mt-1.5 w-full rounded-md bg-sky-600 py-1.5 text-xs font-medium text-white hover:bg-sky-700"
        >
          {pauseReason === 'login_expired' ? '✅ 我已登录，继续' : pauseReason === 'captcha' ? '✅ 验证已处理，继续' : '▶ 继续'}
        </button>
      )}

      <button
        onClick={openSidePanel}
        className="mt-2 w-full rounded-md bg-slate-800 py-2 text-sm font-medium text-white hover:bg-slate-900"
      >
        🖥 打开任务控制台
      </button>
      <button
        onClick={openOptions}
        className="mt-1.5 w-full rounded-md bg-slate-600 py-2 text-sm font-medium text-white hover:bg-slate-700"
      >
        ⚙ 打开配置中心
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
        className="mt-1.5 w-full rounded-md bg-indigo-600 py-2 text-sm font-medium text-white hover:bg-indigo-700"
        title="手动清空已投递数 / 去重集合 / 报告；关闭插件、关闭浏览器、重启电脑都不会自动重置"
      >
        🔄 重置工作记录
      </button>
      <p className="mt-2 text-[11px] leading-snug text-gray-400">
        控制台的决策日志流、暂停/继续、导出报告等在侧边栏中打开。
      </p>
    </div>
  );
}

function popupBtn(enabled: boolean, activeCls: string): string {
  const base =
    'rounded-md py-2 text-xs font-medium text-white transition disabled:cursor-not-allowed disabled:bg-slate-200 disabled:text-slate-400';
  return enabled ? `${base} ${activeCls}` : base;
}

function openOptions(): void {
  const b = (globalThis as unknown as {
    chrome?: {
      runtime?: { openOptionsPage?: () => void; getURL?: (p: string) => string };
      tabs?: { create?: (o: { url: string }) => void };
    };
  }).chrome;
  if (b?.runtime?.openOptionsPage) {
    b.runtime.openOptionsPage();
  } else if (b?.tabs?.create && b.runtime?.getURL) {
    b.tabs.create({ url: b.runtime.getURL('src/options/index.html') });
  } else {
    alert('请在 chrome://extensions 打开本扩展的「详情 → 扩展选项」进入配置中心');
  }
}

function MiniStat({ label, value, tone = 'text-gray-800' }: { label: string; value: string; tone?: string }) {
  return (
    <div className="rounded bg-white py-1">
      <div className={`font-semibold tabular-nums ${tone}`}>{value}</div>
      <div className="text-[10px] text-gray-400">{label}</div>
    </div>
  );
}
