// ============================================================================
// ping.ts —— 配置中心的「测试连接」
//
// 阶段 3 后，实际 HTTP 调用全部收敛到 adapter.ts（含协议转换 / 重试 / 视觉）。
// 本文件只做两件事：
//   1. 把 Options 页的 PingConfig 映射成适配器运行时配置 RuntimeLLM；
//   2. 把适配器抛出的 LLMError 翻译成**可读中文提示**（验收要求：不是一堆堆栈），
//      并带上实际请求地址方便诊断。
// ============================================================================
import { type LLMError, type RuntimeLLM } from './adapter';
import { createAdapter } from './factory';

export interface PingConfig {
  protocol: 'openai' | 'anthropic' | 'custom' | 'gemini';
  baseUrl: string;
  apiKey: string; // 明文（来自输入框，未落盘）
  model: string;
  supportsVision: boolean;
  customHeaders?: Record<string, string>;
  customBodyTemplate?: Record<string, unknown>;
  timeoutMs: number;
}

export interface PingResult {
  ok: boolean;
  message: string;
  /** 实际请求地址，用于诊断 */
  requestedUrl?: string;
}

function toRuntime(cfg: PingConfig): RuntimeLLM {
  return {
    protocol: cfg.protocol,
    baseUrl: cfg.baseUrl,
    apiKey: cfg.apiKey,
    model: cfg.model,
    supportsVision: cfg.supportsVision,
    temperature: 0,
    maxTokens: 16,
    timeoutMs: cfg.timeoutMs,
    customHeaders: cfg.customHeaders,
    customBodyTemplate: cfg.customBodyTemplate,
  };
}

function deriveUrl(cfg: PingConfig): string {
  const base = (cfg.baseUrl || '').trim().replace(/\/+$/, '');
  if (cfg.protocol === 'anthropic') return base.includes('/messages') ? base : `${base}/v1/messages`;
  if (cfg.protocol === 'gemini') {
    const b = base || 'https://generativelanguage.googleapis.com/v1beta';
    return `${b}/models/${encodeURIComponent(cfg.model)}:generateContent?key=***`;
  }
  if (base.includes('/chat/completions')) return base;
  return `${base}/chat/completions`;
}

/** 探测模型连通性，返回可读结果 */
export async function testConnection(cfg: PingConfig): Promise<PingResult> {
  if (!cfg.baseUrl.trim()) return { ok: false, message: '请先填写 Base URL' };
  if (!cfg.apiKey.trim()) return { ok: false, message: '请先填写 API Key' };
  if (!cfg.model.trim()) return { ok: false, message: '请先填写模型名（Model）' };

  try {
    const ok = await createAdapter(toRuntime(cfg)).ping();
    const message = ok
      ? cfg.supportsVision
        ? '连接成功：视觉 + JSON 双链路校验通过（图片已被模型识别、且能输出合法 JSON）'
        : '连接成功：连通性与 JSON 校验通过（未启用视觉，未验证看图能力）'
      : '连接失败';
    return { ok, message, requestedUrl: deriveUrl(cfg) };
  } catch (e) {
    const err = e as Partial<LLMError> & Error;
    const url = err?.requestedUrl || deriveUrl(cfg);
    const message = err?.message || (e instanceof Error ? e.message : '未知错误');
    return { ok: false, message, requestedUrl: url };
  }
}
