// ============================================================================
// VisionPanel.tsx —— 视觉决策区（截图压缩 + D3 发送校验 + D4 异常检测）
//
// 截图三种来源：本地上传 / 剪贴板粘贴 / 直接抓取已打开的 BOSS 标签页。
// 拿到图后走生产同款压缩管线，顺带把「压缩后 <300KB」这条验收自动判掉。
// ============================================================================
import { useRef, useState } from 'react';
import { errMsg } from '../../shared/utils';
import { useOptionsStore } from '../store';
import { Section, ResultBox, CheckList, MiniButton } from './parts';
import {
  toRuntimeLLM,
  precheckConfig,
  buildManager,
  ensurePermission,
  checkD4,
  IDLE,
  type RunState,
  type CheckItem,
} from './runner';
import { processShot, fileToDataUrl, imageFromPaste, captureBossTab, type ShotInfo } from './capture';
import { TextInput } from '../ui';

/** D4 预置信号：规则预检命中什么，就把什么描述传给模型 */
const SIGNAL_PRESETS = [
  '页面底部出现「安全提示」字样',
  '页面出现滑块验证元素 omnibus-slider',
  '点击沟通后弹出未知弹窗',
  '页面跳转到登录页',
  '提示今日沟通次数已达上限',
];

export function VisionPanel() {
  const config = useOptionsStore((s) => s.config);
  const apiKeyPlain = useOptionsStore((s) => s.apiKeyPlain);

  const [shot, setShot] = useState<ShotInfo | null>(null);
  const [shotErr, setShotErr] = useState('');
  const [shotBusy, setShotBusy] = useState(false);
  const [d3, setD3] = useState<RunState>(IDLE);
  const [d4, setD4] = useState<RunState>(IDLE);
  const [signal, setSignal] = useState(SIGNAL_PRESETS[0]);
  const [bubbleCount, setBubbleCount] = useState('2');
  const [openingPrefix, setOpeningPrefix] = useState('看到贵司在招前端，JD 里提到');
  const fileRef = useRef<HTMLInputElement>(null);

  const rt = toRuntimeLLM(config, apiKeyPlain);
  const configError = precheckConfig(rt);
  const visionOff = !config.llm.supportsVision;

  const loadShot = async (fn: () => Promise<string>, source: string) => {
    setShotErr('');
    setShotBusy(true);
    try {
      const raw = await fn();
      setShot(await processShot(raw, source));
    } catch (e) {
      setShotErr(errMsg(e));
    } finally {
      setShotBusy(false);
    }
  };

  const onPickFile = async (f: File | null) => {
    if (!f) return;
    await loadShot(() => fileToDataUrl(f), `本地文件 ${f.name}`);
  };

  const onPaste = async (e: React.ClipboardEvent) => {
    const f = imageFromPaste(e);
    if (!f) return;
    e.preventDefault();
    await loadShot(() => fileToDataUrl(f), '剪贴板粘贴');
  };

  const shotChecks: CheckItem[] = shot
    ? [
        {
          label: '压缩后体积 < 300KB',
          pass: shot.compressedKB < 300,
          detail: `${shot.rawKB}KB → ${shot.compressedKB}KB`,
        },
        {
          label: '宽度已压到 ≤ 1024',
          pass: shot.width <= 1024,
          detail: `${shot.width}×${shot.height}`,
        },
      ]
    : [];

  const run = async (
    setter: (s: RunState) => void,
    fn: () => Promise<Omit<RunState, 'status'>>,
  ) => {
    if (configError) return setter({ status: 'error', error: configError });
    if (!shot) return setter({ status: 'error', error: '请先在上方准备一张截图' });
    setter({ status: 'running' });
    const permErr = await ensurePermission(rt);
    if (permErr) return setter({ status: 'error', error: permErr });
    try {
      setter({ status: 'ok', ...(await fn()) });
    } catch (e) {
      setter({ status: 'error', error: e instanceof Error ? `${e.name}: ${e.message}` : String(e) });
    }
  };

  const runD3 = () =>
    run(setD3, async () => {
      const mgr = await buildManager(rt);
      const res = await mgr.verifySend({
        screenshot: shot!.dataUrl,
        context: {
          bubble_count_before: Number(bubbleCount) || 0,
          opening_prefix: openingPrefix.slice(0, 20),
        },
      });
      return {
        ms: res.latencyMs,
        data: res.data,
        raw: res.raw,
        checks: [
          { label: 'sent 为布尔', pass: typeof res.data.sent === 'boolean', detail: String(res.data.sent) },
          {
            label: 'error_type 合法',
            pass: ['silent_blocked', 'input_lost', 'button_disabled', 'unknown', null].includes(
              res.data.error_type,
            ),
            detail: String(res.data.error_type),
          },
        ],
      };
    });

  const runD4 = () =>
    run(setD4, async () => {
      const mgr = await buildManager(rt);
      const res = await mgr.detectAnomaly({ screenshot: shot!.dataUrl, signal });
      return { ms: res.latencyMs, data: res.data, raw: res.raw, checks: checkD4(res.data) };
    });

  return (
    <div onPaste={onPaste}>
      {visionOff && (
        <div className="mb-4 rounded border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-700">
          ⚠ 「LLM」页的视觉能力开关是关闭的，D3/D4 不会把图片发出去，模型只能靠文字瞎猜。要验视觉请先打开它，并确认你的模型支持图片输入。
        </div>
      )}

      <Section
        title="⑧ 截图准备与压缩"
        badge="本地压缩 · 免费"
        desc="三种方式随便挑一种：把 BOSS 页面截图存成文件后上传、直接 Ctrl+V 粘贴、或者点「抓取 BOSS 标签页」自动去拍（需要你已经开着 zhipin.com 的标签页，它会切过去拍完再切回来）。"
      >
        <div className="flex flex-wrap gap-2">
          <MiniButton onClick={() => fileRef.current?.click()} disabled={shotBusy}>
            上传图片
          </MiniButton>
          <MiniButton onClick={() => loadShot(captureBossTab, '抓取 BOSS 标签页')} disabled={shotBusy}>
            抓取 BOSS 标签页
          </MiniButton>
          <span className="self-center text-xs text-gray-400">或在本页直接 Ctrl+V 粘贴截图</span>
        </div>
        <input
          ref={fileRef}
          type="file"
          accept="image/*"
          className="hidden"
          onChange={(e) => onPickFile(e.target.files?.[0] ?? null)}
        />

        {shotBusy && <p className="mt-2 text-xs text-blue-600">处理中…</p>}
        {shotErr && <p className="mt-2 text-xs text-red-600">✗ {shotErr}</p>}

        {shot && (
          <div className="mt-3 flex gap-4">
            <img
              src={shot.dataUrl}
              alt="截图预览"
              className="max-h-44 rounded border border-gray-200 object-contain"
            />
            <div className="flex-1">
              <p className="text-xs text-gray-500">来源：{shot.source}</p>
              <CheckList items={shotChecks} />
            </div>
          </div>
        )}
      </Section>

      <Section
        title="⑨ D4 异常检测 · 是不是风控"
        badge="会调用模型（视觉）"
        desc="最容易误判的一层。把 BOSS 页面底部（有「安全提示」那块）或轮播广告位截下来丢进去，正确答案是 false_alarm / continue —— 那是页面固有元素，不是风控。真遇到验证码或登录过期才该报 pause_and_notify。"
      >
        <div className="mb-2 flex flex-wrap gap-1.5">
          {SIGNAL_PRESETS.map((s) => (
            <button
              key={s}
              type="button"
              onClick={() => setSignal(s)}
              className={
                'rounded-full border px-2.5 py-1 text-[11px] transition ' +
                (signal === s
                  ? 'border-blue-500 bg-blue-50 text-blue-700'
                  : 'border-gray-300 text-gray-600 hover:border-gray-400')
              }
            >
              {s}
            </button>
          ))}
        </div>
        <TextInput value={signal} onChange={setSignal} placeholder="规则预检命中的信号描述" />
        <div className="mt-2">
          <MiniButton tone="primary" onClick={runD4} disabled={!shot || d4.status === 'running'}>
            运行 D4
          </MiniButton>
        </div>
        <ResultBox state={d4} />
      </Section>

      <Section
        title="⑩ D3 发送校验 · 消息到底发出去没有"
        badge="会调用模型（视觉）"
        desc="截一张聊天窗口的图（最好是刚发完消息的状态），告诉模型「发送前有几条气泡」和「开场白前 20 字」，让它看图判断消息是否真的出现在对话流里。"
      >
        <div className="flex flex-wrap items-end gap-3">
          <div>
            <label className="mb-1 block text-xs text-gray-500">发送前气泡数</label>
            <input
              type="number"
              value={bubbleCount}
              onChange={(e) => setBubbleCount(e.target.value)}
              className="w-24 rounded-md border border-gray-300 px-2 py-1.5 text-sm"
            />
          </div>
          <div className="min-w-[260px] flex-1">
            <label className="mb-1 block text-xs text-gray-500">开场白前 20 字</label>
            <TextInput value={openingPrefix} onChange={setOpeningPrefix} />
          </div>
        </div>
        <div className="mt-2">
          <MiniButton tone="primary" onClick={runD3} disabled={!shot || d3.status === 'running'}>
            运行 D3
          </MiniButton>
        </div>
        <ResultBox state={d3} />
      </Section>
    </div>
  );
}
