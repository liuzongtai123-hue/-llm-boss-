// ============================================================================
// runner.ts —— 调试台运行逻辑（与 UI 分离，方便单测/复用）
//
// 职责：把 Options 页的配置组装成 RuntimeLLM → 建 adapter → 建 DecisionNodeManager，
// 并提供各节点的"验收自动判定"辅助函数（字数/开头/条数/具体性/技能引用）。
// ============================================================================
import { createAdapter } from '../../llm/factory';
import type { LLMAdapter, RuntimeLLM } from '../../llm/adapter';
import { ensureLlmPermission } from '../../llm/permission';
import { DecisionNodeManager } from '../../agent/decision-nodes';
import { PromptManager } from '../../agent/prompt-manager';
import { OutputParser } from '../../agent/output-parser';
import { MemoryCache, createDexieCache, type CachePort } from '../../agent/cache-port';
import type { ConfigRecord, JobBrief } from '../../shared/types';

/** 统一的运行状态，UI 直接渲染 */
export interface RunState {
  status: 'idle' | 'running' | 'ok' | 'error';
  ms?: number;
  fromCache?: boolean;
  data?: unknown;
  raw?: string;
  error?: string;
  /** 自动验收判定项 */
  checks?: CheckItem[];
}

export interface CheckItem {
  label: string;
  pass: boolean;
  detail?: string;
}

export const IDLE: RunState = { status: 'idle' };

/** 从 Options 配置 + 明文 Key 组装运行时 LLM 配置 */
export function toRuntimeLLM(config: ConfigRecord, apiKeyPlain: string): RuntimeLLM {
  return {
    protocol: config.llm.protocol,
    baseUrl: config.llm.baseUrl.trim(),
    apiKey: apiKeyPlain.trim(),
    model: config.llm.model.trim(),
    supportsVision: config.llm.supportsVision,
    temperature: config.llm.temperature,
    maxTokens: config.llm.maxTokens,
    timeoutMs: config.llm.timeoutMs,
    customHeaders: config.llm.customHeaders,
    customBodyTemplate: config.llm.customBodyTemplate,
  };
}

/** 配置完整性预检：缺项直接告诉用户去哪补，避免跑出一堆看不懂的网络错误 */
export function precheckConfig(rt: RuntimeLLM): string | null {
  if (!rt.baseUrl) return '请先到「LLM」页填写 Base URL 并保存';
  if (!rt.apiKey) return '请先到「LLM」页填写 API Key 并保存';
  if (!rt.model) return '请先到「LLM」页填写模型名并保存';
  return null;
}

/**
 * 建一个真机 DecisionNodeManager。
 * useRealCache=true 时用 IndexedDB 真缓存（验证"第二次跑命中缓存"），否则用内存缓存。
 */
export async function buildManager(
  rt: RuntimeLLM,
  useRealCache = true,
): Promise<DecisionNodeManager> {
  const cache: CachePort = useRealCache ? await createDexieCache() : new MemoryCache();
  const adapter: LLMAdapter = createAdapter(rt);
  return new DecisionNodeManager(adapter, new PromptManager(), new OutputParser(), cache);
}

/** 运行前统一申请域名权限（必须在用户点击手势内调用） */
export async function ensurePermission(rt: RuntimeLLM): Promise<string | null> {
  const perm = await ensureLlmPermission(rt.baseUrl);
  return perm.ok ? null : perm.message || '域名权限未授予';
}

/** 清空 D2 开场白缓存（IndexedDB llm_cache 表） */
export async function clearLlmCache(): Promise<number> {
  const { db } = await import('../../storage/database');
  const t = db.table('llm_cache');
  const n = await t.count();
  await t.clear();
  return n;
}

// ---------------------------------------------------------------------------
// 自动验收判定
// ---------------------------------------------------------------------------

/** 空泛理由黑名单：D1 的 reason 只要整体就是这些词，说明模型在敷衍 */
const VAGUE_REASONS = ['不匹配', '匹配', '符合', '不符合', '合适', '不合适', '一般', '可以'];

/** D1 结果自动判定：条数、字段齐全、reason 是否具体 */
export function checkD1(data: unknown, expected: number): CheckItem[] {
  const results = (data as { results?: Array<Record<string, unknown>> })?.results ?? [];
  const complete = results.every(
    (r) =>
      typeof r.job_index === 'number' &&
      typeof r.match === 'boolean' &&
      typeof r.reason === 'string' &&
      typeof r.confidence === 'number',
  );
  const vague = results.filter((r) => {
    const t = String(r.reason ?? '').trim();
    return t.length < 8 || VAGUE_REASONS.includes(t);
  });
  return [
    {
      label: `返回条数 = 输入岗位数（${expected}）`,
      pass: results.length === expected,
      detail: `实际 ${results.length} 条`,
    },
    {
      label: 'match / reason / confidence 字段齐全',
      pass: complete && results.length > 0,
    },
    {
      label: 'reason 具体（非"不匹配"这类空泛词）',
      pass: vague.length === 0,
      detail: vague.length ? `${vague.length} 条过于空泛` : '全部给出了具体依据',
    },
  ];
}

/** 开场白禁止开头（与 decision-nodes 内的运行时校验保持一致） */
const FORBIDDEN_OPENERS: RegExp[] = [
  /^您好/,
  /^hi[\s,!.]/i,
  /^hello/i,
  /^在吗/i,
  /^亲/i,
  /^老板/i,
  /^尊敬的/i,
  /^贵公司/i,
  /看到您在线/,
  /^[张李王刘陈杨赵黄周吴徐孙马朱胡郭何高林郑谢罗梁宋唐许韩冯邓曹彭曾]总/,
];

/** 从 JD 里抽取可核对的技能词（英文技术词 + 常见中文技术名词） */
export function extractSkillTokens(jd: string): string[] {
  const latin = jd.match(/[A-Za-z][A-Za-z0-9+#.]{1,15}/g) ?? [];
  const cjk =
    jd.match(
      /(微前端|组件库|中后台|可视化|性能优化|服务端渲染|数据看板|工程化|低代码|小程序|埋点|重构)/g,
    ) ?? [];
  const stop = new Set(['and', 'the', 'or', 'for', 'with']);
  return Array.from(new Set([...latin, ...cjk].map((s) => s.trim()).filter((s) => s.length > 1 && !stop.has(s.toLowerCase()))));
}

/** D2 开场白自动判定：字数、开头、是否引用 JD 技能 */
export function checkD2(text: string, job: JobBrief): CheckItem[] {
  const t = (text || '').trim();
  const tokens = extractSkillTokens(job.jd_text);
  const hits = tokens.filter((k) => t.toLowerCase().includes(k.toLowerCase()));
  const badOpener = FORBIDDEN_OPENERS.find((re) => re.test(t));
  return [
    { label: '长度 ≤ 300 字', pass: t.length > 0 && t.length <= 300, detail: `${t.length} 字` },
    {
      label: '不以「您好 / 张总 / hi」等称呼开头',
      pass: !badOpener,
      detail: badOpener ? `命中禁止模式 ${badOpener}` : `开头："${t.slice(0, 12)}…"`,
    },
    {
      label: '引用了 JD 里的具体技能',
      pass: hits.length > 0,
      detail: hits.length ? `命中：${hits.slice(0, 6).join('、')}` : '未检出 JD 技能词（请人工再看一眼）',
    },
  ];
}

/** D3/D4 契约判定 */
export function checkD4(data: unknown): CheckItem[] {
  const d = data as { is_risk?: unknown; type?: unknown; action?: unknown };
  return [
    { label: 'is_risk 为布尔', pass: typeof d?.is_risk === 'boolean', detail: String(d?.is_risk) },
    {
      label: 'type 在允许集合内',
      pass: ['login_expired', 'captcha', 'daily_limit', 'false_alarm', 'unknown'].includes(
        String(d?.type),
      ),
      detail: String(d?.type),
    },
    {
      label: 'action 在允许集合内',
      pass: ['pause_and_notify', 'terminate', 'continue'].includes(String(d?.action)),
      detail: String(d?.action),
    },
  ];
}
