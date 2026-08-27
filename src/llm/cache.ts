// ============================================================================
// cache.ts —— LLM 决策缓存读写（按 cache_key 读写 llm_cache 表）
//
// 用途（阶段 4 决策层会用到）：
//   - D2 开场白按「JD 指纹 + 简历指纹」算 cache_key，命中则直接复用、不再调 LLM
//   - 所有决策节点的产物都按 cache_key 落盘，跨会话复用，省 token、降频控
// 这里只负责「按 key 读写」，命中后的关联校验（C2）放在决策层做。
// ============================================================================
import { cacheRepo } from '../storage/repositories';
import type { DecisionNode } from '../shared/types';

/** 读取缓存正文；未命中返回 null */
export async function getCached(cacheKey: string): Promise<string | null> {
  const rec = await cacheRepo.get(cacheKey);
  return rec ? rec.content : null;
}

/** 写入一条缓存 */
export async function setCached(cacheKey: string, content: string, node: DecisionNode): Promise<void> {
  await cacheRepo.put({ cacheKey, node, content, createdAt: Date.now() });
}

/** 按决策节点列出所有缓存（用于排查 / 清理） */
export async function listCacheByNode(
  node: DecisionNode,
): Promise<Array<{ cacheKey: string; content: string }>> {
  const recs = await cacheRepo.getByNode(node);
  return recs.map((r) => ({ cacheKey: r.cacheKey, content: r.content }));
}
