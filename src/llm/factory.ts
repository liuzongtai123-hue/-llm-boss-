// ============================================================================
// factory.ts —— 适配器工厂（隔离循环依赖）
//
// providers/openai|anthropic|custom 都从 adapter.ts 引入 BaseProvider；
// 若把 createAdapter 也放在 adapter.ts，会让 adapter 在求值期 import providers，
// 导致 Provider 子类 extend 到一个尚未定义的 BaseProvider（TDZ / undefined）。
// 因此工厂单独成文件，仅由调用方（resume-llm / ping / 决策层）引入。
// ============================================================================
import { OpenAIProvider } from './providers/openai';
import { AnthropicProvider } from './providers/anthropic';
import { CustomProvider } from './providers/custom';
import { GeminiProvider } from './providers/gemini';
import type { LLMAdapter, RuntimeLLM } from './adapter';

export function createAdapter(cfg: RuntimeLLM): LLMAdapter {
  switch (cfg.protocol) {
    case 'anthropic':
      return new AnthropicProvider(cfg);
    case 'custom':
      return new CustomProvider(cfg);
    case 'gemini':
      return new GeminiProvider(cfg);
    default:
      return new OpenAIProvider(cfg);
  }
}
