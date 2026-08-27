// ============================================================================
// parts.tsx —— 调试台通用展示组件（分区卡片 / 判定清单 / 结果框）
// ============================================================================
import React, { useState } from 'react';
import type { RunState, CheckItem } from './runner';

export function Section({
  title,
  desc,
  badge,
  children,
}: {
  title: string;
  desc?: string;
  badge?: string;
  children: React.ReactNode;
}) {
  return (
    <section className="mb-5 rounded-lg border border-gray-200 bg-white p-4">
      <div className="mb-1 flex items-center gap-2">
        <h3 className="text-sm font-semibold text-gray-800">{title}</h3>
        {badge && (
          <span className="rounded bg-gray-100 px-1.5 py-0.5 text-[11px] text-gray-500">
            {badge}
          </span>
        )}
      </div>
      {desc && <p className="mb-3 text-xs leading-relaxed text-gray-400">{desc}</p>}
      {children}
    </section>
  );
}

export function CheckList({ items }: { items: CheckItem[] }) {
  if (!items.length) return null;
  return (
    <ul className="mt-2 space-y-1">
      {items.map((c, i) => (
        <li key={i} className="flex items-start gap-2 text-xs">
          <span className={c.pass ? 'text-green-600' : 'text-red-600'}>{c.pass ? '✓' : '✗'}</span>
          <span className={c.pass ? 'text-gray-600' : 'text-red-600'}>{c.label}</span>
          {c.detail && <span className="text-gray-400">— {c.detail}</span>}
        </li>
      ))}
    </ul>
  );
}

/** 结果框：状态徽章 + 耗时 + 缓存标记 + 判定清单 + 结构化数据 + 可折叠原始返回 */
export function ResultBox({ state }: { state: RunState }) {
  const [showRaw, setShowRaw] = useState(false);
  if (state.status === 'idle') return null;

  if (state.status === 'running') {
    return <p className="mt-3 text-xs text-blue-600">运行中…（视觉调用可能要 5-10 秒）</p>;
  }

  if (state.status === 'error') {
    return (
      <div className="mt-3 rounded border border-red-200 bg-red-50 p-3">
        <p className="text-xs font-medium text-red-700">✗ 失败</p>
        <pre className="mt-1 whitespace-pre-wrap break-all text-[11px] text-red-600">
          {state.error}
        </pre>
        {state.raw && (
          <details className="mt-2">
            <summary className="cursor-pointer text-[11px] text-red-500">查看原始返回</summary>
            <pre className="mt-1 max-h-52 overflow-auto whitespace-pre-wrap break-all rounded bg-white p-2 text-[11px] text-gray-600">
              {state.raw}
            </pre>
          </details>
        )}
      </div>
    );
  }

  return (
    <div className="mt-3 rounded border border-green-200 bg-green-50 p-3">
      <div className="flex flex-wrap items-center gap-3 text-xs">
        <span className="font-medium text-green-700">✓ 成功</span>
        {state.ms != null && <span className="text-gray-500">耗时 {Math.round(state.ms)} ms</span>}
        {state.fromCache != null && (
          <span
            className={
              'rounded px-1.5 py-0.5 text-[11px] ' +
              (state.fromCache ? 'bg-amber-100 text-amber-700' : 'bg-gray-100 text-gray-500')
            }
          >
            fromCache: {String(state.fromCache)}
          </span>
        )}
      </div>

      {state.checks && <CheckList items={state.checks} />}

      {state.data !== undefined && (
        <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-all rounded bg-white p-2 text-[11px] leading-relaxed text-gray-700">
          {typeof state.data === 'string' ? state.data : JSON.stringify(state.data, null, 2)}
        </pre>
      )}

      {state.raw && state.raw !== state.data && (
        <>
          <button
            type="button"
            onClick={() => setShowRaw((s) => !s)}
            className="mt-2 text-[11px] text-blue-600 hover:underline"
          >
            {showRaw ? '收起原始返回' : '展开 LLM 原始返回'}
          </button>
          {showRaw && (
            <pre className="mt-1 max-h-52 overflow-auto whitespace-pre-wrap break-all rounded bg-white p-2 text-[11px] text-gray-500">
              {state.raw}
            </pre>
          )}
        </>
      )}
    </div>
  );
}

/** 小号次要按钮，调试台内大量使用 */
export function MiniButton({
  children,
  onClick,
  disabled,
  tone = 'default',
}: {
  children: React.ReactNode;
  onClick?: () => void;
  disabled?: boolean;
  tone?: 'default' | 'primary' | 'danger';
}) {
  const cls =
    tone === 'primary'
      ? 'bg-blue-500 text-white hover:bg-blue-600 border-blue-500'
      : tone === 'danger'
        ? 'border-red-300 text-red-600 hover:bg-red-50'
        : 'border-gray-300 text-gray-700 hover:bg-gray-50';
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={
        'rounded-md border px-3 py-1.5 text-xs font-medium transition disabled:cursor-not-allowed disabled:opacity-50 ' +
        cls
      }
    >
      {children}
    </button>
  );
}
