// ============================================================================
// cache.test.ts —— LLM 决策缓存读写（阶段 12 补测）
// ============================================================================
// @vitest-environment node
import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach } from 'vitest';
import { getCached, setCached, listCacheByNode } from './cache';
import { db } from '../storage/database';

beforeEach(async () => {
  await db.delete();
  await db.open();
});

describe('llm/cache（决策缓存读写）', () => {
  it('未写入 → 返回 null', async () => {
    expect(await getCached('nope')).toBeNull();
  });

  it('写入后可读回，含 createdAt 落盘', async () => {
    await setCached('k1', 'content-x', 'D2');
    expect(await getCached('k1')).toBe('content-x');
    const rec = await db.llm_cache.get('k1');
    expect(rec?.node).toBe('D2');
    expect(rec?.createdAt).toBeGreaterThan(0);
  });

  it('同 key 覆盖更新', async () => {
    await setCached('k1', 'old', 'D1');
    await setCached('k1', 'new', 'D2');
    expect(await getCached('k1')).toBe('new');
    expect((await db.llm_cache.get('k1'))?.node).toBe('D2');
  });

  it('listCacheByNode 按节点筛选，返回 cacheKey+content', async () => {
    await setCached('a1', 'A', 'D2');
    await setCached('a2', 'B', 'D2');
    await setCached('b1', 'C', 'D1');
    const d2 = await listCacheByNode('D2');
    expect(d2).toHaveLength(2);
    expect(d2.map((r) => r.cacheKey).sort()).toEqual(['a1', 'a2']);
    expect(d2.find((r) => r.cacheKey === 'a1')?.content).toBe('A');
    expect(await listCacheByNode('D3')).toHaveLength(0);
  });
});
