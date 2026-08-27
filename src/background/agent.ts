// ============================================================================
// agent.ts —— 编排器用的决策层工厂（阶段 8）
//
// 从 ConfigRecord 构建 DecisionNodeManager：
//   1. 解密 apiKey（AES-GCM，C4）
//   2. createAdapter 组装 LLM 传输层（OpenAI 兼容 / Anthropic / 自定义）
//   3. new DecisionNodeManager(adapter, PromptManager, OutputParser, CachePort)
//
// 注意：本文件仅由 Service Worker 调用。Service Worker 没有 window 对象，
// Dexie/IndexedDB 在 import 阶段会访问 window 导致 "window is not defined"。
// 因此这里使用 MemoryCache（内存实现）；缓存跨 SW 生命周期持久化可后续换用
// chrome.storage.local 实现。
//
// 仅在生产接线（background/index.ts）调用；单测用假 DecisionAgent 注入编排器。
// ============================================================================
import type { ConfigRecord } from '../shared/types';
import { errMsg } from '../shared/utils';
import { DecisionNodeManager } from '../agent/decision-nodes';
import { PromptManager } from '../agent/prompt-manager';
import { OutputParser } from '../agent/output-parser';
import { MemoryCache } from '../agent/cache-port';
import { createAdapter } from '../llm/factory';
import { decrypt } from '../storage/crypto';
import type { RuntimeLLM } from '../llm/adapter';

/** 从持久化配置构建运行时决策管理器（apiKey 解密后仅存在于内存） */
export async function buildDecisionManager(config: ConfigRecord): Promise<DecisionNodeManager> {
  const llm = config.llm;
  if (!llm) {
    throw new Error('配置缺少 LLM 设置，请先在配置中心填写模型与 API Key');
  }

  let apiKey = '';
  try {
    apiKey = await decrypt(llm.encryptedApiKey);
  } catch (e) {
    throw new Error(
      `API Key 解密失败，请重新在配置中心保存：${errMsg(e)}`,
    );
  }

  const runtime: RuntimeLLM = {
    protocol: llm.protocol,
    baseUrl: llm.baseUrl,
    apiKey,
    model: llm.model,
    supportsVision: llm.supportsVision,
    temperature: llm.temperature,
    maxTokens: llm.maxTokens,
    timeoutMs: llm.timeoutMs,
    customHeaders: llm.customHeaders,
    customBodyTemplate: llm.customBodyTemplate,
  };

  const adapter = createAdapter(runtime);
  // Service Worker 禁用 Dexie，使用内存缓存（CachePort 接口兼容）
  const cache = new MemoryCache();
  return new DecisionNodeManager(adapter, new PromptManager(), new OutputParser(), cache);
}
