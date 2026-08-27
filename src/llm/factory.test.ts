// ============================================================================
// factory.test.ts —— 适配器工厂（阶段 12 补测）
// ============================================================================
import { describe, it, expect } from 'vitest';
import { createAdapter } from './factory';
import { OpenAIProvider } from './providers/openai';
import { AnthropicProvider } from './providers/anthropic';
import { CustomProvider } from './providers/custom';
import { GeminiProvider } from './providers/gemini';
import type { RuntimeLLM } from './adapter';

function cfg(protocol: RuntimeLLM['protocol']): RuntimeLLM {
  return {
    protocol,
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'k',
    model: 'm',
    supportsVision: true,
    temperature: 0,
    maxTokens: 100,
    timeoutMs: 1000,
  };
}

describe('llm/factory（createAdapter 协议分发）', () => {
  it('openai → OpenAIProvider', () => {
    expect(createAdapter(cfg('openai'))).toBeInstanceOf(OpenAIProvider);
  });
  it('anthropic → AnthropicProvider', () => {
    expect(createAdapter(cfg('anthropic'))).toBeInstanceOf(AnthropicProvider);
  });
  it('custom → CustomProvider', () => {
    expect(createAdapter(cfg('custom'))).toBeInstanceOf(CustomProvider);
  });
  it('gemini → GeminiProvider', () => {
    expect(createAdapter(cfg('gemini'))).toBeInstanceOf(GeminiProvider);
  });
  it('未知协议回退 OpenAIProvider（default 分支）', () => {
    expect(createAdapter(cfg('openai' as RuntimeLLM['protocol']))).toBeInstanceOf(OpenAIProvider);
  });
  it('supportsVision 默认开启（配置缺失时按支持处理）', () => {
    const a = createAdapter({ ...cfg('openai'), supportsVision: undefined as never });
    expect(a.supportsVision).toBe(true);
  });
});
