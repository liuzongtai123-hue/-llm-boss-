// LLM Tab：协议 / Base URL / API Key(掩码) / 模型 / 视觉 / 参数 / 自定义头 / 测试连接
import { useState } from 'react';
import { Field, TextInput, NumberInput, Toggle, Button, RadioGroup, MaskedApiKeyInput } from '../ui';
import { useOptionsStore } from '../store';
import { PROTOCOL_OPTIONS } from '../../shared/constants';
import { testConnection, type PingConfig } from '../../llm/ping';
import { ensureLlmPermission } from '../../llm/permission';
import { GEMINI_DEFAULT_BASE } from '../../llm/providers/gemini';
import { getModelCap } from '../../llm/model-caps';

/**
 * 国内多模态视觉模型一键预设（大陆可达 + 支持中文薪资 OCR）。
 * 选中即自动开启 supportsVision —— 薪资检测必须依赖视觉，这是用户最容易漏开的开关。
 */
const PRESETS = [
  { label: 'DeepSeek', protocol: 'openai' as const, baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  { label: 'OpenAI', protocol: 'openai' as const, baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  { label: 'Anthropic', protocol: 'anthropic' as const, baseUrl: 'https://api.anthropic.com', model: 'claude-3-5-sonnet-20241022' },
  { label: 'Gemini', protocol: 'gemini' as const, baseUrl: GEMINI_DEFAULT_BASE, model: 'gemini-2.5-flash' },
];

/** 检测并修正常见错误 Base URL，返回提示语 */
function checkBaseUrl(raw: string): { fixed?: string; hint?: string } {
  const u = raw.trim().toLowerCase();
  if (u.includes('platform.deepseek.com')) {
    return {
      fixed: 'https://api.deepseek.com/v1',
      hint: '检测到 DeepSeek 控制台地址，已自动替换为 API 接口地址',
    };
  }
  if ((u === 'https://api.deepseek.com' || u === 'http://api.deepseek.com') && !u.endsWith('/v1')) {
    return { fixed: 'https://api.deepseek.com/v1', hint: 'DeepSeek 接口需要以 /v1 结尾，已自动补全' };
  }
  if (u.includes('api.openai.com') && !u.endsWith('/v1')) {
    return { fixed: `${raw.trim()}/v1`, hint: 'OpenAI 接口需要以 /v1 结尾，已自动补全' };
  }
  return {};
}

export function LLMTab() {
  const config = useOptionsStore((s) => s.config);
  const patchLlm = useOptionsStore((s) => s.patchLlm);
  const apiKeyPlain = useOptionsStore((s) => s.apiKeyPlain);
  const setApiKeyPlain = useOptionsStore((s) => s.setApiKeyPlain);
  const save = useOptionsStore((s) => s.save);

  const [pinging, setPinging] = useState(false);
  const [pingMsg, setPingMsg] = useState<{ ok: boolean; text: string; requestedUrl?: string } | null>(null);
  const [permState, setPermState] = useState<'unknown' | 'granted' | 'missing'>('unknown');
  const [baseHint, setBaseHint] = useState<{ fixed: string; hint: string } | null>(null);
  const [headerText, setHeaderText] = useState(
    config.llm.customHeaders ? JSON.stringify(config.llm.customHeaders, null, 2) : '',
  );
  const [headerErr, setHeaderErr] = useState('');
  const [templateText, setTemplateText] = useState(
    config.llm.customBodyTemplate ? JSON.stringify(config.llm.customBodyTemplate, null, 2) : '',
  );
  const [templateErr, setTemplateErr] = useState('');
  const [saveNote, setSaveNote] = useState('');

  const onTest = async () => {
    setPinging(true);
    setPingMsg(null);
    setPermState('unknown');
    setBaseHint(null);

    // 0. 基础校验
    if (!config.llm.baseUrl.trim()) {
      setPingMsg({ ok: false, text: '请先填写 Base URL' });
      setPinging(false);
      return;
    }
    if (!apiKeyPlain.trim()) {
      setPingMsg({ ok: false, text: '请先填写 API Key' });
      setPinging(false);
      return;
    }
    if (!config.llm.model.trim()) {
      setPingMsg({ ok: false, text: '请先填写模型名（Model）' });
      setPinging(false);
      return;
    }

    // 1. 关键：测试连接前必须先动态申请该 LLM 域名权限，
    // 否则扩展页发起的 fetch 会被浏览器拦截（表现为"正确 Key 也连不上"）。
    const perm = await ensureLlmPermission(config.llm.baseUrl);
    if (!perm.ok) {
      setPermState('missing');
      setPingMsg({ ok: false, text: perm.message ?? '未获得模型域名权限' });
      setPinging(false);
      return;
    }
    setPermState('granted');

    // 2. 自定义头：解析 headerText，失败则提示但不阻断（测试连接仍用无头请求）
    let customHeaders: Record<string, string> | undefined;
    if (headerText.trim()) {
      try {
        customHeaders = JSON.parse(headerText);
        setHeaderErr('');
      } catch {
        setHeaderErr('自定义请求头不是合法 JSON，已忽略');
      }
    }
    const pingCfg: PingConfig = {
      protocol: config.llm.protocol,
      baseUrl: config.llm.baseUrl,
      apiKey: apiKeyPlain,
      model: config.llm.model,
      supportsVision: config.llm.supportsVision,
      customHeaders,
      customBodyTemplate: config.llm.customBodyTemplate,
      timeoutMs: config.llm.timeoutMs,
    };
    const res = await testConnection(pingCfg);

    // 连接测试成功后自动保存配置，避免用户在诊断面板点击「发送自测」时读到空配置
    if (res.ok) {
      const saveRes = await save();
      if (saveRes.ok) {
        setSaveNote('配置已自动保存');
      } else {
        setSaveNote('连接成功，但自动保存失败：' + (saveRes.error ?? '未知错误') + '，请手动点击「保存全部配置」');
      }
    }

    setPingMsg({ ok: res.ok, text: res.message, requestedUrl: res.requestedUrl });
    setPinging(false);
  };

  return (
    <div className="max-w-2xl">
      <Field label="协议类型">
        <RadioGroup
          options={PROTOCOL_OPTIONS}
          value={config.llm.protocol}
          onChange={(v) => {
            const updates: Partial<typeof config.llm> = { protocol: v };
            if (v === 'gemini') updates.baseUrl = GEMINI_DEFAULT_BASE;
            patchLlm(updates);
            setBaseHint(null);
          }}
        />
      </Field>

      <Field
        label="常用服务商预设"
        hint="点击自动填充 Base URL 与模型名，仍需手动填写 API Key"
      >
        <div className="flex items-center gap-2">
          {PRESETS.map((p) => (
            <button
              key={p.label}
              type="button"
              onClick={() => {
                patchLlm({ protocol: p.protocol, baseUrl: p.baseUrl, model: p.model });
                setBaseHint(null);
              }}
              className="rounded-md border border-gray-300 px-2 py-1 text-xs text-gray-600 hover:bg-gray-50"
            >
              {p.label}
            </button>
          ))}
        </div>
      </Field>

      <Field
        label="Base URL"
        hint={
          config.llm.protocol === 'gemini'
            ? 'Gemini 协议使用 Google 官方端点，如需自定义地区/代理可修改。'
            : 'OpenAI 兼容填 https://xxx/v1；Anthropic 填 https://api.anthropic.com。保存时会动态申请该域名权限。'
        }
      >
        <TextInput
          value={config.llm.baseUrl}
          onChange={(v) => {
            patchLlm({ baseUrl: v });
            setBaseHint(null);
          }}
          onBlur={() => {
            const check = checkBaseUrl(config.llm.baseUrl);
            if (check.fixed) {
              patchLlm({ baseUrl: check.fixed });
              setBaseHint({ fixed: check.fixed, hint: check.hint ?? '' });
            }
          }}
          placeholder="https://api.openai.com/v1"
        />
        {baseHint && <p className="mt-1 text-xs text-amber-600">{baseHint.hint}</p>}
        <p className="mt-1 text-xs text-gray-500">
          实际请求地址：
          {(() => {
            const base = config.llm.baseUrl.replace(/\/+$/, '');
            if (config.llm.protocol === 'gemini') {
              return `${base || GEMINI_DEFAULT_BASE}/models/${config.llm.model || '{model}'}:generateContent?key=***`;
            }
            if (config.llm.baseUrl.includes('/chat/completions')) return config.llm.baseUrl;
            if (config.llm.protocol === 'anthropic') return `${base}/v1/messages`;
            return `${base}/chat/completions`;
          })()}
        </p>
      </Field>

      <Field label="API Key（掩码显示，密文落盘）" hint="保存后以 AES-GCM 密文写入 IndexedDB，绝不存明文。">
        <MaskedApiKeyInput value={apiKeyPlain} onChange={setApiKeyPlain} />
      </Field>

      <Field label="模型名">
        <TextInput value={config.llm.model} onChange={(v) => patchLlm({ model: v })} placeholder="gpt-4o / claude-3-5-sonnet-20241022 / 自建模型名" />
      </Field>

      <Field label="视觉能力" hint="D3/D4 截图校验依赖视觉。无视觉能力的模型会自动降级为纯文本输入（判断仍由 LLM 做）。">
        <Toggle checked={config.llm.supportsVision} onChange={(v) => patchLlm({ supportsVision: v })} label={config.llm.supportsVision ? '开启' : '关闭'} />
      </Field>

      <div className="grid grid-cols-3 gap-4">
        <Field label="Temperature">
          <NumberInput value={config.llm.temperature} onChange={(v) => patchLlm({ temperature: v })} min={0} max={2} step={0.1} />
        </Field>
        <Field
          label={
            (() => {
              const cap = getModelCap(config.llm.model);
              return cap ? `Max Tokens（上限 ${cap.max_tokens}）` : 'Max Tokens';
            })()
          }
          hint={
            (() => {
              const cap = getModelCap(config.llm.model);
              if (!cap) return '决策节点（D1/D5/6/7）可能自行覆盖此值，框架会按模型上限自动裁剪。';
              if (config.llm.maxTokens > cap.max_tokens) {
                return `⚠️ ${cap.note}。当前 ${config.llm.maxTokens} 超过上限，运行时会被自动压到 ${cap.max_tokens}，建议手动调到 ${cap.max_tokens} 以避免被压后导致 D1 视觉判定截断 JSON。`;
              }
              return `当前模型硬上限 ${cap.max_tokens} tokens（已自动校验：未超限）。`;
            })()
          }
        >
          <NumberInput
            value={config.llm.maxTokens}
            onChange={(v) => patchLlm({ maxTokens: v })}
            min={1}
            max={(() => {
              const cap = getModelCap(config.llm.model);
              return cap ? Math.max(cap.max_tokens, 8000) : 8000;
            })()}
          />
        </Field>
        <Field label="超时(ms)">
          <NumberInput value={config.llm.timeoutMs} onChange={(v) => patchLlm({ timeoutMs: v })} min={1000} max={120000} step={1000} />
        </Field>
      </div>

      <Field label="自定义请求头（JSON，可选）" hint='如 {"Authorization": "Bearer xxx"} 已由上方 Key 处理，此处用于额外头。'>
        <textarea
          value={headerText}
          onChange={(e) => setHeaderText(e.target.value)}
          rows={3}
          className="w-full rounded-md border border-gray-300 px-3 py-2 text-xs font-mono focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
          placeholder='{ "X-Custom": "value" }'
        />
        {headerErr && <p className="mt-1 text-xs text-red-500">{headerErr}</p>}
      </Field>

      {config.llm.protocol === 'custom' && (
        <Field
          label="自定义请求体模板（JSON，可选）"
          hint="仅 custom 协议生效。与默认 OpenAI 兼容字段深合并，模板字段优先级更高。可用来改名 model/messages 或追加自定义参数。"
        >
          <textarea
            value={templateText}
            onChange={(e) => {
              const v = e.target.value;
              setTemplateText(v);
              if (!v.trim()) {
                patchLlm({ customBodyTemplate: undefined });
                setTemplateErr('');
                return;
              }
              try {
                const parsed = JSON.parse(v);
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                  patchLlm({ customBodyTemplate: parsed });
                  setTemplateErr('');
                } else {
                  setTemplateErr('模板必须是 JSON 对象（非数组）');
                }
              } catch {
                setTemplateErr('不是合法 JSON');
              }
            }}
            rows={5}
            className="w-full rounded-md border border-gray-300 px-3 py-2 text-xs font-mono focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
            placeholder={'{\n  "model": "my-model",\n  "messages": [ ... ]\n}'}
          />
          {templateErr && <p className="mt-1 text-xs text-red-500">{templateErr}</p>}
        </Field>
      )}

      <div className="flex items-center gap-2">
        <Button variant="secondary" onClick={onTest} disabled={pinging}>
          {pinging ? '连接中…' : '测试连接'}
        </Button>
      </div>
      {saveNote && (
        <p className={'mt-2 text-sm ' + (saveNote.startsWith('连接成功') ? 'text-amber-600' : 'text-green-600')}>
          {saveNote}
        </p>
      )}
      {pingMsg && (
        <div className={'mt-2 text-sm ' + (pingMsg.ok ? 'text-green-600' : 'text-red-600')}>
          <p>
            {pingMsg.ok ? '✓ ' : '✗ '}
            {pingMsg.text}
          </p>
          {pingMsg.requestedUrl && (
            <p className={'mt-1 text-xs ' + (pingMsg.ok ? 'opacity-80' : 'opacity-90')}>
              请求地址：{pingMsg.requestedUrl}
            </p>
          )}
          {permState === 'missing' && (
            <p className="mt-1 text-xs">请在浏览器地址栏左侧或弹出的权限框中点击「允许」访问该域名。</p>
          )}
        </div>
      )}

      <div className="mt-4 rounded-md bg-gray-50 p-3 text-xs text-gray-600">
        <p className="font-medium">诊断提示</p>
        <ul className="mt-1 list-inside list-disc space-y-0.5">
          <li>点「测试连接」时浏览器会弹出权限确认，必须点「允许」。</li>
          <li>OpenAI 兼容 Base URL 通常以 /v1 结尾，如 https://api.openai.com/v1。</li>
          <li>若 Base URL 不可公网访问（如 localhost/内网），扩展页面无法连接。</li>
        </ul>
      </div>
    </div>
  );
}
