// ============================================================================
// adapter.ts —— LLM 传输层核心（阶段 3）
//
// 职责（只是"手脚"层，不做任何决策）：
//   1. 统一 LLMAdapter 接口：generate / generateWithImage / ping
//   2. 三种协议（OpenAI 兼容 / Anthropic / 自定义）对上层长一个样
//   3. callWithRetry：指数退避 2s→5s→10s，总预算 60s，超时抛 LLMUnavailableError
//   4. isUnrecoverable：401/403/400/404 直接抛出，不重试
//   5. 统一错误类型 LLMError / LLMUnavailableError（携带 status + 可读信息）
//
// 这是"模型无关"的设计：Adapter 围绕 OpenAI 兼容 Chat Completions 协议，
// 视觉走 image_url；BaseURL / Key / 模型名全在配置页填，兼容绝大多数带视觉的模型。
// ============================================================================

// ---------------------------------------------------------------------------
// 类型
// ---------------------------------------------------------------------------
import { clampMaxTokens } from './model-caps';
import { llmCircuitBreaker, type LlmCircuitBreaker } from './circuit-breaker';
import { errMsg } from '../shared/utils';
// 旧版曾使用 ping-assets.ts 的静态 PNG 探针，但智谱 OpenAI 兼容 vision 端点
// 对 `data:image/png;base64,...` 解析时偶发 400 拒。现改用运行时 OffscreenCanvas
// 动态生成 JPEG 探针，与生产 D1/D3/D4 节点 `mergeSalaryImages` 走的 jpeg 路径完全一致。
// PING_PROBE_CODE 常量仍保留（OCR 目标与生成内容由它驱动），但 IMAGE 改为动态生成。
import { PING_PROBE_CODE } from './ping-assets';
export type LLMProtocol = 'openai' | 'anthropic' | 'custom' | 'gemini';

/** 运行时 LLM 配置（apiKey 已解密，明文只存在于内存） */
export interface RuntimeLLM {
  protocol: LLMProtocol;
  baseUrl: string;
  apiKey: string;
  model: string;
  supportsVision: boolean;
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
  customHeaders?: Record<string, string>;
  /** 自定义协议专属：用户提供的请求体模板（JSON 对象），会与默认 OpenAI 兼容字段深合并，模板字段优先级更高 */
  customBodyTemplate?: Record<string, unknown>;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

/** 视觉输入：原始 base64（不含 data: 前缀） */
export interface ImageInput {
  mime: string; // 如 'image/jpeg'
  base64: string;
}

export interface GenerateOpts {
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
  /**
   * 绕过 LLM 熔断，强制真实调用（默认 false）。仅供 ping / 配置页「测试连接」使用：
   * 它们承担"模型恢复了没"的探测职责，被熔断拦掉就等于永远探测不到恢复。
   */
  skipBreaker?: boolean;
}

export interface ResolvedOpts {
  temperature: number;
  maxTokens: number;
  timeoutMs: number;
}

/** 上层使用的统一适配器接口 */
export interface LLMAdapter {
  generate(messages: ChatMessage[], opts?: GenerateOpts): Promise<string>;
  generateWithImage(messages: ChatMessage[], image: ImageInput, opts?: GenerateOpts): Promise<string>;
  /** 探活：成功返回 true；失败抛 LLMError（由调用方翻译为中文） */
  ping(): Promise<boolean>;
  /**
   * 是否支持视觉输入（来自配置 supportsVision，可选字段便于测试实现省略）。
   * 决策层据此在无视觉能力时明确标注"已降级为纯文本输入"（PRD 5.1.4），
   * 而不是静默丢弃图片导致用户误以为 LLM 看过截图。缺省按支持视觉处理。
   */
  readonly supportsVision?: boolean;
}

// ---------------------------------------------------------------------------
// 错误类型
// ---------------------------------------------------------------------------
export class LLMError extends Error {
  status?: number;
  requestedUrl?: string;
  retryable: boolean;
  constructor(
    message: string,
    opts: { status?: number; requestedUrl?: string; retryable?: boolean } = {},
  ) {
    super(message);
    this.name = 'LLMError';
    this.status = opts.status;
    this.requestedUrl = opts.requestedUrl;
    this.retryable = opts.retryable ?? true;
  }
}

/** 重试预算耗尽 / 网络彻底不可达：这是"手脚"层能给出的最严重结论 */
export class LLMUnavailableError extends LLMError {
  constructor(message: string, opts: { status?: number; requestedUrl?: string } = {}) {
    super(message, { ...opts, retryable: false });
    this.name = 'LLMUnavailableError';
  }
}

const UNRECOVERABLE_STATUS = [400, 401, 403, 404];

/** 401/403/400/404 或显式标记不可重试 → 立刻抛出，不做退避重试 */
export function isUnrecoverable(e: unknown): boolean {
  if (e instanceof LLMError) {
    if (e.retryable === false) return true;
    if (e.status != null && UNRECOVERABLE_STATUS.includes(e.status)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// 指数退避重试
// 默认：2s → 5s → 10s 三次重试，总预算 60s；超时抛 LLMUnavailableError
// 429 限流：用更长退避（5s/10s/20s）+ 更大预算（120s），给免费档 QPS 恢复时间
// ---------------------------------------------------------------------------
const DEFAULT_DELAYS = [2000, 5000, 10000];
const DEFAULT_BUDGET = 60000;
// 免费档（智谱 GLM 等）QPS 极低，插件一轮要发很多调用，极易 429。
// 长退避 + 大预算让限流有时间恢复，避免「3 次重试后仍不可用」误报。
const RATE_LIMIT_DELAYS = [5000, 10000, 20000];
const RATE_LIMIT_BUDGET = 120000;

export interface RetryOptions {
  budgetMs?: number;
  delays?: number[];
  signal?: AbortSignal;
  /**
   * 绕过熔断器，强制真实调用一次（默认 false）。
   * 只有 ping / 配置页「测试连接」用——它们是"模型恢复了没"的探测器，
   * 被熔断拦掉就永远探测不到恢复。业务节点（D1/D2/D5/D7）一律走熔断。
   */
  skipBreaker?: boolean;
  /** 注入熔断器（单测用）；缺省用全局单例 llmCircuitBreaker */
  breaker?: Pick<LlmCircuitBreaker, 'tryAcquire' | 'recordSuccess' | 'recordFailure' | 'msUntilProbe' | 'state'>;
}

/** 可中断的 sleep：signal 触发中止时立即抛 LLMUnavailableError，避免退避等待期间无法取消 */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new LLMUnavailableError('调用已被取消'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new LLMUnavailableError('调用已被取消'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function describe(e: unknown): string {
  if (e instanceof LLMError) return e.message;
  if (e instanceof Error) return e.message;
  return String(e);
}

export async function callWithRetry<T>(fn: () => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const start = Date.now();
  let lastErr: unknown;
  const defaultDelays = opts.delays ?? DEFAULT_DELAYS;
  const defaultBudget = opts.budgetMs ?? DEFAULT_BUDGET;
  const breaker = opts.breaker ?? llmCircuitBreaker;

  // ---- 2026-08-30 熔断前置检查 ----
  // 模型已被判定"这会儿不可用"时，不再打网络、不再退避 sleep，直接快速失败。
  // 这是本轮性能优化的关键：模型挂掉时每个岗位原本要白等 17s（429 场景 35s），
  // 跳闸期间降到 0ms，任务立刻跳过该岗继续跑，而不是原地空转。
  // skipBreaker（ping / 测试连接）不做短路判断，但仍照常上报成功/失败。
  if (breaker && !opts.skipBreaker && !breaker.tryAcquire()) {
    breaker.recordFailure({ shortCircuited: true });
    const left = Math.ceil(breaker.msUntilProbe() / 1000);
    throw new LLMUnavailableError(
      `LLM 熔断中（模型连续不可用，${left}s 后自动重试一次）。本岗先跳过，任务继续跑，不需要手动点「继续」`,
    );
  }

  try {
    for (let attempt = 0; attempt <= defaultDelays.length; attempt++) {
      if (opts.signal?.aborted) {
        throw new LLMUnavailableError('调用已被取消');
      }
      try {
        const value = await fn();
        breaker?.recordSuccess();
        return value;
      } catch (e) {
        lastErr = e;
        // 不可恢复（错 Key / 坏 URL / 坏请求）→ 立刻抛，不重试。
        // 也不计入熔断：这是配置问题不是模型抖动，用户改完配置应立即生效。
        if (isUnrecoverable(e)) throw e;
        // 429 限流：切换长退避 + 大预算，给服务商 QPS 恢复时间
        const isRateLimited = e instanceof LLMError && e.status === 429;
        const delays = isRateLimited ? RATE_LIMIT_DELAYS : defaultDelays;
        const budget = isRateLimited ? RATE_LIMIT_BUDGET : defaultBudget;
        // 已用完所有重试机会
        if (attempt === delays.length) break;
        // 退避 + 随机抖动（±30%），避免多岗位并发重试在同一时刻撞车、互相加剧限流
        let delay = delays[attempt];
        delay = Math.round(delay * (0.7 + Math.random() * 0.6));
        const elapsed = Date.now() - start;
        if (elapsed + delay > budget) {
          throw new LLMUnavailableError(
            `LLM 重试预算耗尽（已用 ${elapsed}ms / 上限 ${budget}ms），最后错误：${describe(e)}`,
          );
        }
        // 可恢复错误（断网 / 超时 / 5xx / 429）→ 退避后重试
        console.warn(
          `[BOSS LLM] 第 ${attempt + 1} 次调用失败${isRateLimited ? '（429 限流，启用长退避）' : ''}，${delay}ms 后重试（剩余预算 ${budget - elapsed}ms）`,
        );
        await sleep(delay, opts.signal);
      }
    }
  } catch (e) {
    // 整段重试走完仍然失败 → 计入熔断（取消/不可恢复错误不计，避免误跳闸）
    const cancelled = e instanceof Error && e.message === '调用已被取消';
    if (breaker && !cancelled && !isUnrecoverable(e)) {
      breaker.recordFailure();
    }
    throw e;
  }
  // 重试机会用尽
  if (breaker) breaker.recordFailure();
  throw new LLMUnavailableError(
    `LLM 在 ${defaultDelays.length} 次重试后仍不可用${lastErr ? `，最后错误：${describe(lastErr)}` : ''}`,
  );
}

// ---------------------------------------------------------------------------
// 工具：Base URL 归一 + 常见错误诊断
// ---------------------------------------------------------------------------
export function normalizeBase(url: string): string {
  return (url || '').trim().replace(/\/+$/, '');
}

/**
 * 对 URL 中的敏感 query 参数（key / api_key / apikey / apiKey）做脱敏。
 * Gemini 协议把 API Key 放在 URL query（...generateContent?key=xxx）里，
 * 若直接作为 requestedUrl 上报，Key 会出现在错误对象、日志与 UI 展示中。必须脱敏。
 */
export function maskSensitiveUrl(url: string): string {
  if (!url) return url;
  try {
    const u = new URL(url);
    for (const k of ['key', 'api_key', 'apikey', 'apiKey']) {
      if (u.searchParams.has(k)) u.searchParams.set(k, '***');
    }
    return u.toString();
  } catch {
    return url.replace(/([?&](?:key|api_key|apikey|apiKey)=)[^&#]*/gi, '$1***');
  }
}

function validateBaseUrl(baseUrl: string): void {
  const u = baseUrl.trim().toLowerCase();
  if (!u) throw new LLMError('Base URL 为空，请先填写', { retryable: false });
  if (u.includes('platform.deepseek.com')) {
    throw new LLMError(
      'Base URL 错误：你填的是 DeepSeek 控制台网页地址，请改为 https://api.deepseek.com/v1',
      { retryable: false },
    );
  }
}

/** 将 HTTP 状态码翻译成中文可读提示（不泄露原始堆栈） */
export function readableHttpError(status: number, detail: string): string {
  const MAP: Record<number, string> = {
    400: '请求被拒绝（400）：请检查模型名或请求格式',
    401: 'API Key 无效（401 未授权）：请检查 Key 是否正确',
    403: '无权限（403）：Key 可能无该模型权限，或域名权限未授予',
    404: '接口不存在（404）：请检查 Base URL 是否正确（OpenAI 兼容需含 /v1）',
    429: '请求过于频繁（429）：请稍后重试',
  };
  const base = MAP[status] || `服务返回错误（HTTP ${status}）`;
  return detail ? `${base} —— ${detail}` : base;
}

// ---------------------------------------------------------------------------
// 探针结果校验（纯函数，便于单测）
// ---------------------------------------------------------------------------
export interface ProbeResult {
  ok: boolean;
  reason?: string;
}

/**
 * 校验 ping 探针返回文本：
 * - 必须是可解析的 JSON（兼容 ```json 包裹 / 前后多余文字，取第一个 {…}）；
 * - 视觉模式还需 code 与探针图中数字一致，证明 image_url 真的被模型消费。
 */
export function parseProbeResult(raw: string, expectCode: number | null): ProbeResult {
  const text = (raw ?? '').trim();
  if (!text) return { ok: false, reason: '模型返回为空，无法验证 JSON 输出能力' };

  let obj: any = null;
  try {
    obj = JSON.parse(text);
  } catch {
    const m = text.match(/\{[\s\S]*\}/);
    if (m) {
      try {
        obj = JSON.parse(m[0]);
      } catch {
        /* 保留 obj=null，走下方失败分支 */
      }
    }
  }
  if (obj === null || typeof obj !== 'object') {
    return { ok: false, reason: 'JSON 校验失败：模型未返回可解析的 JSON 结构（可能该模型不支持纯 JSON 输出）' };
  }
  if (expectCode !== null) {
    const got = typeof obj.code === 'number' ? obj.code : Number(obj.code);
    if (!Number.isFinite(got) || got !== expectCode) {
      return {
        ok: false,
        reason: `视觉校验失败：模型返回了 JSON，但未正确识别图片中的数字（期望 ${expectCode}，识别为 ${Number.isFinite(got) ? got : '无'}）。说明服务端可能未真正启用视觉能力，或图片未被消费。`,
      };
    }
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// 基类：封装 fetch + 超时 + 错误翻译 + 重试包裹
// ---------------------------------------------------------------------------
export abstract class BaseProvider implements LLMAdapter {
  protected cfg: RuntimeLLM;
  /** 视觉能力开关直接透传配置，供上层做降级标注（PRD 5.1.4） */
  readonly supportsVision: boolean;
  constructor(cfg: RuntimeLLM) {
    this.cfg = cfg;
    this.supportsVision = cfg.supportsVision !== false;
  }

  protected abstract endpoint(): string;
  protected abstract headers(): Record<string, string>;
  protected abstract buildBody(messages: ChatMessage[], o: ResolvedOpts, image?: ImageInput): unknown;
  protected abstract parse(data: any): string;

  protected precheck(): void {
    validateBaseUrl(this.cfg.baseUrl);
  }

  /**
   * 运行时动态生成「白底黑字数字 PING_PROBE_CODE」的 JPEG 探针图（320x240）。
   *
   * 为什么不用静态 PNG：智谱 OpenAI 兼容 vision 端点对 `data:image/png;base64,...`
   * 形式偶发 400 拒（GLM-4V-Flash 模型 + 静态 PNG 探针实测被网关拒），而 D1/D3/D4
   * 节点跑通时用的全是 jpeg——所以探针改 jpeg 才能保证与生产路径一致。
   *
   * 运行环境：Service Worker（Chrome 90+ 支持 OffscreenCanvas + convertToBlob）。
   * 失败时抛 LLMError，透传给配置页「测试连接」失败提示。
   */
  protected async generateProbeImage(): Promise<ImageInput> {
    if (typeof OffscreenCanvas === 'undefined') {
      throw new LLMError(
        '当前环境不支持 OffscreenCanvas（需要 Chrome 90+），无法生成视觉探针。请关闭视觉能力或升级浏览器。',
        { retryable: false },
      );
    }
    const W = 320;
    const H = 240;
    const canvas = new OffscreenCanvas(W, H);
    const ctx = canvas.getContext('2d', { willReadFrequently: false });
    if (!ctx) {
      throw new LLMError('OffscreenCanvas 2d context 获取失败，无法生成探针图', { retryable: false });
    }
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = '#000000';
    ctx.font = 'bold 180px Arial, Helvetica, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    // 数字略微偏上，避免 baseline 在底部被裁
    ctx.fillText(String(PING_PROBE_CODE), W / 2, H / 2 - 6);
    // 给字加一个深色边框，提升 OCR 命中率（白底黑字在低对比度截图里易丢特征）
    ctx.strokeStyle = '#000000';
    ctx.lineWidth = 4;
    ctx.strokeRect(2, 2, W - 4, H - 4);

    let blob: Blob;
    try {
      blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.92 });
    } catch (e) {
      throw new LLMError(
        `OffscreenCanvas.convertToBlob 失败：${(e as Error)?.message ?? String(e)}`,
        { retryable: false },
      );
    }
    const buf = new Uint8Array(await blob.arrayBuffer());
    // 分块转字符串，防止大图 btoa 触发栈溢出
    let bin = '';
    const CHUNK = 0x8000;
    for (let i = 0; i < buf.length; i += CHUNK) {
      bin += String.fromCharCode.apply(null, Array.from(buf.subarray(i, i + CHUNK)));
    }
    return { mime: 'image/jpeg', base64: btoa(bin) };
  }

  protected resolveOpts(opts?: GenerateOpts): ResolvedOpts {
    // max_tokens 来自 opts 优先、cfg 次之、最后兜底 800
    const requested = opts?.maxTokens ?? this.cfg.maxTokens ?? 800;
    // 对部分模型（如 GLM-4V-Flash 接口上限 1024）做硬顶裁剪，
    // 避免决策节点硬编码 2000 导致 HTTP 400：
    //   请求被服务端的参数校验在图像解码之前先拒掉，
    //   用户看到的"视觉判定失败"实际是请求体重 max_tokens 超限。
    const clamped = clampMaxTokens(requested, this.cfg.model);
    return {
      temperature: opts?.temperature ?? this.cfg.temperature ?? 0.7,
      maxTokens: clamped.value,
      timeoutMs: opts?.timeoutMs ?? this.cfg.timeoutMs ?? 30000,
    };
  }

  /** 统一执行一次 HTTP POST：成功返回 Response；非 2xx 抛 LLMError（带 status）；网络/超时抛可读 LLMError */
  protected async httpPost(
    url: string,
    headers: Record<string, string>,
    body: unknown,
    timeoutMs = 30000,
  ): Promise<Response> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs || 30000);
    try {
      const resp = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      if (!resp.ok) {
        let detail = '';
        try {
          // ⚠️ 修复：Response body 只能消费一次。之前先 resp.json()（失败被吞）后再
          // resp.text() 已拿不到内容（body 流损坏），外层 catch 也永远不会执行，
          // 导致所有 4xx/5xx 的服务端错误详情（error.message）丢失，用户只见
          // "服务返回错误（HTTP xxx）"而看不到具体原因。正确顺序：先读 text 再 parse。
          const raw = await resp.text().catch(() => '');
          if (raw) {
            try {
              const j = JSON.parse(raw) as { error?: { message?: string }; message?: string };
              detail = j?.error?.message || j?.message || '';
            } catch {
              detail = raw.slice(0, 300); // 非 JSON 错误体：截断保留可读信息
            }
          }
        } catch {
          /* ignore */
        }
        throw new LLMError(readableHttpError(resp.status, detail), {
          status: resp.status,
          requestedUrl: maskSensitiveUrl(url),
        });
      }
      return resp;
    } catch (e) {
      if (e instanceof LLMError) throw e; // 已经带好信息，直接上抛
      if (e instanceof DOMException && e.name === 'AbortError') {
        throw new LLMError(`连接超时（>${Math.round((timeoutMs || 30000) / 1000)}s）：请检查网络或 Base URL`, {
          requestedUrl: maskSensitiveUrl(url),
        });
      }
      const msg = errMsg(e);
      const hint = msg.includes('Failed to fetch')
        ? '无法建立连接：请确认已点击浏览器弹出的「允许」授予该域名权限，且 Base URL 可公网访问。'
        : `无法连接：${msg}`;
      throw new LLMError(hint, { requestedUrl: maskSensitiveUrl(url) });
    } finally {
      clearTimeout(timer);
    }
  }

  private finish(data: any): string {
    const text = this.parse(data);
    if (!text || !text.trim()) {
      throw new LLMError('模型返回为空，请检查模型配置或请求格式', { retryable: false });
    }
    return text;
  }

  async generate(messages: ChatMessage[], opts?: GenerateOpts): Promise<string> {
    this.precheck();
    const o = this.resolveOpts(opts);
    const resp = await callWithRetry(
      () => this.httpPost(this.endpoint(), this.headers(), this.buildBody(messages, o)),
      { skipBreaker: opts?.skipBreaker },
    );
    const data = await resp.json().catch(() => null);
    return this.finish(data);
  }

  async generateWithImage(messages: ChatMessage[], image: ImageInput, opts?: GenerateOpts): Promise<string> {
    this.precheck();
    const o = this.resolveOpts(opts);
    const resp = await callWithRetry(
      () => this.httpPost(this.endpoint(), this.headers(), this.buildBody(messages, o, image)),
      { skipBreaker: opts?.skipBreaker },
    );
    const data = await resp.json().catch(() => null);
    return this.finish(data);
  }

  /**
   * 双链路探测：连通性 +（视觉模式）图像消费 + JSON 可解析。
   *
   * 旧版只发 16-token 纯文本 'ping' 并只看 HTTP 200，完全没验证视觉与 JSON——
   * 以至于「测试连接绿了」却仍可能因模型忽略图片 / 吐不出 JSON 而在运行时崩。
   *
   * 新版：
   * - supportsVision=true：发送探针图（白底黑字数字 PING_PROBE_CODE），要求模型
   *   OCR 图中数字并回 JSON {"code":N}。既验证 image_url 被消费，也验证 JSON 输出。
   * - supportsVision=false：仅验证模型能回可解析 JSON。
   * 任一项不通过都抛 LLMError（带中文原因），由 testConnection 透传给用户。
   */
  async ping(): Promise<boolean> {
    this.precheck();
    const o = this.resolveOpts({ maxTokens: 64, temperature: 0 });
    const vision = !!this.cfg.supportsVision;
    const messages: ChatMessage[] = [
      { role: 'system', content: '你是连通性校验助手。只输出 JSON，不要任何额外文字或解释。' },
      {
        role: 'user',
        content: vision
          ? `这张测试图里显示的数字是多少？请只返回一个 JSON 对象，格式严格为 {"code": <数字>}，不要任何额外文字。`
          : `请只返回一个 JSON 对象，格式严格为 {"code": ${PING_PROBE_CODE}}，不要任何额外文字。`,
      },
    ];
    // 2026-08-30：ping 是"模型恢复了没"的探测器，必须绕过熔断真实打一次——
    // 否则跳闸期间连握手都被拦，永远探测不到恢复。调用成功会由 callWithRetry
    // 自动 recordSuccess 合闸，任务立刻恢复全速，无需用户干预。
    const raw = vision
      ? await this.generateWithImage(messages, await this.generateProbeImage(), { ...o, skipBreaker: true })
      : await this.generate(messages, { ...o, skipBreaker: true });
    const result = parseProbeResult(raw, vision ? PING_PROBE_CODE : null);
    if (!result.ok) {
      throw new LLMError(result.reason ?? '探测失败', { retryable: false });
    }
    return true;
  }
}

// ---------------------------------------------------------------------------
// 工厂 createAdapter 见 factory.ts（隔离循环依赖：providers 反向引用本文件的
// BaseProvider，故工厂单独成文件，避免 adapter 在求值期 import providers 导致 TDZ）
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 从模型返回中提取第一个 JSON 对象（容错：忽略代码块围栏与前后文本）
// 供决策层（阶段 4）与简历解析复用。
// ---------------------------------------------------------------------------
export function extractJson(text: string): any {
  if (!text) return null;
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1] : text;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch {
    return null;
  }
}
