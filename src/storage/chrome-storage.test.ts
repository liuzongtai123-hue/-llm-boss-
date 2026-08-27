// ============================================================================
// chrome-storage.test.ts —— chrome.storage.local Promise 封装（阶段 12 补测）
// 用内存 map 模拟 chrome.storage.local 回调式 API，验证读写/去重/增量/清理。
// ============================================================================
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import {
  saveConfigToChromeStorage,
  loadConfigFromChromeStorage,
  saveResumeToChromeStorage,
  loadResumeFromChromeStorage,
  clearChromeStorageConfig,
  loadSentRecordsFromChromeStorage,
  appendSentRecordToChromeStorage,
  incrementDailyCommInChromeStorage,
  postSendWriteToChromeStorage,
  clearOperationalChromeStorage,
  inspectChromeStorage,
} from './chrome-storage';

/** 内存版 chrome.storage.local */
function installMockChromeStorage() {
  const store: Record<string, unknown> = {};
  let lastError: { message: string } | undefined;
  const local = {
    get: vi.fn((keys: unknown, cb: (items: Record<string, unknown>) => void) => {
      if (lastError) return cb({});
      if (keys == null) return cb({ ...store });
      const out: Record<string, unknown> = {};
      const list = Array.isArray(keys) ? keys : typeof keys === 'string' ? [keys] : Object.keys(keys as Record<string, unknown>);
      for (const k of list) if (k in store) out[k] = store[k];
      cb(out);
    }),
    set: vi.fn((items: Record<string, unknown>, cb?: () => void) => {
      if (lastError) return cb?.();
      Object.assign(store, items);
      cb?.();
    }),
    remove: vi.fn((keys: string | string[], cb?: () => void) => {
      if (lastError) return cb?.();
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) delete store[k];
      cb?.();
    }),
  };
  (globalThis as unknown as { chrome: unknown }).chrome = {
    storage: { local },
    runtime: {
      get lastError() {
        return lastError;
      },
    },
  };
  return { store, setLastError: (e?: { message: string }) => { lastError = e; } };
}

beforeEach(() => {
  installMockChromeStorage();
});

afterEach(() => {
  delete (globalThis as unknown as { chrome?: unknown }).chrome;
  vi.restoreAllMocks();
});

describe('chrome-storage（配置/简历/发送记录跨上下文同步）', () => {
  it('config 写入后可读回', async () => {
    await saveConfigToChromeStorage({ id: 'default', job_keywords: ['前端'], target_count: 5 } as never);
    expect((await loadConfigFromChromeStorage())?.job_keywords).toEqual(['前端']);
  });

  it('resume 写入后可读回', async () => {
    await saveResumeToChromeStorage({ id: 'active', raw_text: '简历', updatedAt: 1 } as never);
    expect((await loadResumeFromChromeStorage())?.raw_text).toBe('简历');
  });

  it('无数据时读回 undefined', async () => {
    expect(await loadConfigFromChromeStorage()).toBeUndefined();
    expect(await loadResumeFromChromeStorage()).toBeUndefined();
    expect(await loadSentRecordsFromChromeStorage()).toEqual([]);
  });

  it('clearChromeStorageConfig 清掉 config 与 resume', async () => {
    await saveConfigToChromeStorage({ id: 'default' } as never);
    await saveResumeToChromeStorage({ id: 'active', raw_text: 'x', updatedAt: 1 } as never);
    await clearChromeStorageConfig();
    expect(await loadConfigFromChromeStorage()).toBeUndefined();
    expect(await loadResumeFromChromeStorage()).toBeUndefined();
  });

  it('appendSentRecordToChromeStorage 追加 + 同 id 覆盖去重', async () => {
    await appendSentRecordToChromeStorage({ id: 'a:1', jobKey: 'a', sent: true, sentAt: 1 } as never);
    await appendSentRecordToChromeStorage({ id: 'b:1', jobKey: 'b', sent: false, sentAt: 2 } as never);
    expect((await loadSentRecordsFromChromeStorage()).length).toBe(2);
    // 同 id 覆盖，不重复
    await appendSentRecordToChromeStorage({ id: 'a:1', jobKey: 'a', sent: true, sentAt: 99 } as never);
    const recs = await loadSentRecordsFromChromeStorage();
    expect(recs.length).toBe(2);
    expect(recs.find((r) => r.id === 'a:1')?.sentAt).toBe(99);
  });

  it('incrementDailyCommInChromeStorage 跨岗位累加 + 跨天独立', async () => {
    await incrementDailyCommInChromeStorage('k1', '2026-08-20');
    await incrementDailyCommInChromeStorage('k1', '2026-08-20');
    await incrementDailyCommInChromeStorage('k2', '2026-08-20');
    await incrementDailyCommInChromeStorage('k1', '2026-08-21');
    const { loadDailyCommFromChromeStorage } = await import('./chrome-storage');
    const recs = await loadDailyCommFromChromeStorage();
    expect(recs).toHaveLength(3);
    const k1d20 = recs.find((r) => r.jobKey === 'k1' && r.date === '2026-08-20');
    expect(k1d20?.count).toBe(2);
  });

  it('postSendWriteToChromeStorage：写记录 + sent 时累加今日已沟通', async () => {
    await postSendWriteToChromeStorage({ jobKey: 'k1', opening: '您好', sent: true, errorType: null, round: 1, date: '2026-08-20' });
    const { loadDailyCommFromChromeStorage } = await import('./chrome-storage');
    const recs = await loadDailyCommFromChromeStorage();
    expect(recs.find((r) => r.jobKey === 'k1')?.count).toBe(1);
    // 未 sent 只写记录，不累加
    await postSendWriteToChromeStorage({ jobKey: 'k2', opening: 'x', sent: false, errorType: 'timeout', round: 1, date: '2026-08-20' });
    const recs2 = await loadDailyCommFromChromeStorage();
    expect(recs2.find((r) => r.jobKey === 'k2')).toBeUndefined();
    expect((await loadSentRecordsFromChromeStorage()).length).toBe(2);
  });

  it('clearOperationalChromeStorage 清空运行期数据，保留 config/resume', async () => {
    await saveConfigToChromeStorage({ id: 'default' } as never);
    await appendSentRecordToChromeStorage({ id: 'x', jobKey: 'k', sent: true, sentAt: 1 } as never);
    await incrementDailyCommInChromeStorage('k1', '2026-08-20');
    await clearOperationalChromeStorage();
    expect(await loadSentRecordsFromChromeStorage()).toEqual([]);
    expect(await loadConfigFromChromeStorage()).toBeTruthy();
  });

  it('inspectChromeStorage 返回可读摘要（含异常兜底）', async () => {
    await saveConfigToChromeStorage({ id: 'default', job_keywords: ['前端'], target_count: 5, identity_type: 'intern' } as never);
    await saveResumeToChromeStorage({ id: 'active', raw_text: '你好世界', updatedAt: 1700000000000 } as never);
    const out = await inspectChromeStorage();
    expect(out).toContain('configs 同步记录: 存在');
    expect(out).toContain('resumes 同步记录: 存在');
    expect(out).toContain('raw_text: 4 字'); // 只显示字数，不输出原文
  });

  it('chrome.storage 不可用 → 抛可读错误（提示刷新页面）', async () => {
    delete (globalThis as unknown as { chrome?: unknown }).chrome;
    await expect(saveConfigToChromeStorage({ id: 'default' } as never)).rejects.toThrow(/刷新/);
  });
});
