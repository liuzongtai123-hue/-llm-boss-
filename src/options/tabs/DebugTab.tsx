// ============================================================================
// DebugTab.tsx —— 决策调试台（阶段 4 验收专用）
//
// 把五个决策节点的原始输入/输出全部摊开给人看，并对每条验收标准做自动判定。
// 分三区：离线自检（免费）→ 文本决策真机 → 视觉决策真机。
// ============================================================================
import { useState } from 'react';
import { OfflinePanel } from '../debug/OfflinePanel';
import { LivePanel } from '../debug/LivePanel';
import { VisionPanel } from '../debug/VisionPanel';

type Zone = 'offline' | 'live' | 'vision';

const ZONES: Array<{ key: Zone; label: string; hint: string }> = [
  { key: 'offline', label: '离线自检', hint: '不联网、不花钱' },
  { key: 'live', label: '文本决策 D1/D2/D5', hint: '会调用模型' },
  { key: 'vision', label: '视觉决策 D3/D4', hint: '需要截图' },
];

export function DebugTab() {
  const [zone, setZone] = useState<Zone>('offline');

  return (
    <div>
      <div className="mb-4 rounded-lg border border-gray-200 bg-gray-50 p-3">
        <p className="text-xs leading-relaxed text-gray-600">
          这里能手动触发五个决策节点，看到发出去的输入、模型的原始返回、解析后的结构，以及每条验收标准的
          <span className="text-green-600"> ✓ </span>/<span className="text-red-600"> ✗ </span>
          判定。建议顺序：先跑「离线自检」三项（免费，验的是我们自己的代码），再跑「文本决策」，最后截图验「视觉决策」。
        </p>
      </div>

      <nav className="mb-4 flex gap-2">
        {ZONES.map((z) => (
          <button
            key={z.key}
            type="button"
            onClick={() => setZone(z.key)}
            className={
              'rounded-md border px-3 py-2 text-left transition ' +
              (zone === z.key
                ? 'border-blue-500 bg-blue-50'
                : 'border-gray-300 bg-white hover:border-gray-400')
            }
          >
            <span
              className={
                'block text-sm font-medium ' + (zone === z.key ? 'text-blue-700' : 'text-gray-700')
              }
            >
              {z.label}
            </span>
            <span className="block text-[11px] text-gray-400">{z.hint}</span>
          </button>
        ))}
      </nav>

      {zone === 'offline' && <OfflinePanel />}
      {zone === 'live' && <LivePanel />}
      {zone === 'vision' && <VisionPanel />}
    </div>
  );
}
