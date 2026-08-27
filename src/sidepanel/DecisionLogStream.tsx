// ============================================================================
// DecisionLogStream.tsx —— 决策日志流（阶段 9 核心组件）
//
// 渲染最近 50 条 LLM 决策日志，每条一行：节点编号 · 耗时 · 结论摘要。
// 新日志到达自动滚动到底（scrollTop = scrollHeight）。
// ============================================================================
import { useEffect, useRef } from 'react';
import type { DecisionLogEntry } from './store';

/** 节点配色：一眼区分 D1-D5 / N 节点 */
const NODE_COLORS: Record<string, string> = {
  D1: 'bg-sky-500',
  D2: 'bg-emerald-500',
  D3: 'bg-violet-500',
  D4: 'bg-amber-500',
  D5: 'bg-rose-500',
  N: 'bg-slate-500', // 编排节点（N1-N12）兜底
};

function nodeColor(node: string): string {
  if (NODE_COLORS[node]) return NODE_COLORS[node];
  if (/^D\d/.test(node)) return 'bg-indigo-500';
  if (/^N\d/.test(node)) return 'bg-slate-500';
  return 'bg-slate-400';
}

export default function DecisionLogStream({ logs }: { logs: DecisionLogEntry[] }) {
  const endRef = useRef<HTMLDivElement | null>(null);

  // 新日志到达自动滚动到底
  useEffect(() => {
    endRef.current?.scrollIntoView({ block: 'end', behavior: 'smooth' });
  }, [logs]);

  return (
    <div className="flex h-full flex-col overflow-hidden rounded-lg border border-slate-200 bg-white">
      <div className="flex items-center justify-between border-b border-slate-100 px-3 py-1.5">
        <span className="text-xs font-semibold text-slate-600">决策日志流</span>
        <span className="text-[11px] text-slate-400">最近 {logs.length}/50 条</span>
      </div>

      <div className="flex-1 overflow-y-auto px-2 py-2">
        {logs.length === 0 ? (
          <div className="flex h-full items-center justify-center text-xs text-slate-400">
            暂无决策日志 · 启动任务后这里会实时滚动显示每次 LLM 判定
          </div>
        ) : (
          <ul className="space-y-1">
            {logs.map((log) => (
              <li key={log.id} className="flex items-start gap-2 text-[12px] leading-snug">
                <span
                  className={`mt-0.5 inline-flex h-5 min-w-[2.2rem] shrink-0 items-center justify-center rounded px-1 text-[11px] font-bold text-white ${nodeColor(
                    log.node,
                  )}`}
                >
                  {log.node}
                </span>
                <span className="shrink-0 tabular-nums text-slate-400">
                  {(log.latencyMs / 1000).toFixed(1)}s
                </span>
                <span className="text-slate-700">{log.summary}</span>
              </li>
            ))}
            <div ref={endRef} />
          </ul>
        )}
      </div>
    </div>
  );
}
