// ============================================================================
// cache-port.ts —— 决策层缓存端口（解耦 IndexedDB，便于单测注入）
//
// DecisionNodeManager 只依赖这个接口，不直接 import llm/cache（后者会牵出 Dexie，
// 在 Node 单测环境里无法打开 IndexedDB）。生产环境用 createDexieCache() 注入真实实现，
// 测试用 MemoryCache 注入内存假实现。
// ============================================================================
import type { DecisionNode } from '../shared/types';

export interface CachePort {
  get(key: string): Promise<string | null>;
  set(key: string, content: string, node: DecisionNode): Promise<void>;
}

/** 内存实现，主要用于单测，也可用于开发期调试 */
export class MemoryCache implements CachePort {
  private store = new Map<string, { content: string; node: DecisionNode }>();

  async get(key: string): Promise<string | null> {
    const v = this.store.get(key);
    return v ? v.content : null;
  }

  async set(key: string, content: string, node: DecisionNode): Promise<void> {
    this.store.set(key, { content, node });
  }

  /** 仅供测试：清空 */
  clear(): void {
    this.store.clear();
  }
}

/**
 * 生产实现：用 llm/cache 的 getCached/setCached（走 IndexedDB）。
 * 动态 import 避免测试环境加载 Dexie。
 */
export async function createDexieCache(): Promise<CachePort> {
  const { getCached, setCached } = await import('../llm/cache');
  return {
    get: (key: string) => getCached(key),
    set: (key: string, content: string, node: DecisionNode) => setCached(key, content, node),
  };
}
