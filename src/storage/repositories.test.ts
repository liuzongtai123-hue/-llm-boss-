// ============================================================================
// repositories.test.ts —— Repository 层 CRUD（阶段 12：Dexie 持久化单测）
// 用 fake-indexeddb 在 Node 环境模拟 IndexedDB，验证 9 张表的基础增删改查。
// ============================================================================
// @vitest-environment node
import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach } from 'vitest';
import {
  resumeRepo,
  configRepo,
  jobRepo,
  matchRepo,
  sentRepo,
  taskRepo,
  templateRepo,
  cacheRepo,
  dailyCommRepo,
  clearOperationalData,
} from './repositories';
import { db } from './database';

beforeEach(async () => {
  await db.delete();
  await db.open();
});

describe('Repository CRUD（阶段 12 单测）', () => {
  it('resumeRepo：save 后 get 回读，默认 id=active，写入 updatedAt', async () => {
    await resumeRepo.save({ id: 'active', raw_text: '简历正文', summary: '简历摘要', updatedAt: 0 });
    const rec = await resumeRepo.get();
    expect(rec?.raw_text).toBe('简历正文');
    expect(rec?.updatedAt).toBeGreaterThan(0);
    expect(rec?.id).toBe('active');
    // 无参 get 也回读 active
    expect((await resumeRepo.get('active'))?.raw_text).toBe('简历正文');
  });

  it('configRepo：save 默认 id=default，save 覆盖更新', async () => {
    await configRepo.save({ id: 'default', job_keywords: ['前端'], target_count: 10 } as never);
    const rec = await configRepo.get();
    expect(rec?.job_keywords).toEqual(['前端']);
    // 覆盖更新
    await configRepo.save({ id: 'default', job_keywords: ['后端'], target_count: 20 } as never);
    expect((await configRepo.get('default'))?.job_keywords).toEqual(['后端']);
  });

  it('jobRepo：put/bulkPut/getByUrl/update/all', async () => {
    await jobRepo.put({
      jobKey: 'k1',
      url: 'http://a/1',
      title: '岗位1',
      company: 'C',
      salary: '15-25K',
      city: '北京',
      bossActive: '活跃',
      jdText: '',
      jdFingerprint: 'f1',
      status: 'discovered',
      discoveredAt: 1,
    });
    // bulkPut 多条
    await jobRepo.bulkPut([
      { jobKey: 'k2', url: 'http://a/2', title: '岗位2', status: 'discovered', city: '', salary: '', bossActive: '', jdText: '', jdFingerprint: 'f2', company: '', discoveredAt: 2 },
      { jobKey: 'k3', url: 'http://a/3', title: '岗位3', status: 'sent', city: '', salary: '', bossActive: '', jdText: '', jdFingerprint: 'f3', company: '', discoveredAt: 3 },
    ]);
    expect((await jobRepo.get('k1'))?.title).toBe('岗位1');
    expect((await jobRepo.getByUrl('http://a/2'))?.jobKey).toBe('k2');
    // update 局部补丁
    await jobRepo.update('k1', { status: 'sent' });
    expect((await jobRepo.get('k1'))?.status).toBe('sent');
    // all 返回全部 3 条
    expect((await jobRepo.all()).length).toBe(3);
  });

  it('matchRepo：put/getByJobKey/all', async () => {
    await matchRepo.put({ id: 'm1', jobKey: 'k1', match: true, reason: 'ok', confidence: 0.9 } as never);
    await matchRepo.put({ id: 'm2', jobKey: 'k1', match: false, reason: 'no', confidence: 0.2 } as never);
    expect((await matchRepo.getByJobKey('k1')).length).toBe(2);
    expect((await matchRepo.get('m1'))?.match).toBe(true);
    expect((await matchRepo.all()).length).toBe(2);
  });

  it('sentRepo：put/getByJobKey/all', async () => {
    await sentRepo.put({ id: 's1', jobKey: 'k1', sentAt: Date.now() } as never);
    await sentRepo.put({ id: 's2', jobKey: 'k2', sentAt: Date.now() } as never);
    expect((await sentRepo.getByJobKey('k1')).length).toBe(1);
    expect((await sentRepo.get('s2'))?.jobKey).toBe('k2');
    expect((await sentRepo.all()).length).toBe(2);
  });

  it('taskRepo：put/get/updateState/updateStats', async () => {
    await taskRepo.put({ id: 't1', status: 'running', processed: 1, sent: 0, skipped: 0, failed: 0, startedAt: Date.now() } as never);
    await taskRepo.updateState('t1', { node: 'N3' });
    expect((await taskRepo.get('t1'))?.state?.node).toBe('N3');
    await taskRepo.updateStats('t1', { sent: 3, status: 'paused' });
    const rec = await taskRepo.get('t1');
    expect(rec?.sent).toBe(3);
    expect(rec?.status).toBe('paused');
  });

  it('templateRepo：put/getByType 按类型取唯一模板', async () => {
    await templateRepo.put({ id: 'tp1', type: 'custom', content: '您好', updatedAt: 1 });
    await templateRepo.put({ id: 'tp2', type: 'ai', content: '请问', updatedAt: 2 });
    expect((await templateRepo.get('tp1'))?.content).toBe('您好');
    expect((await templateRepo.getByType('ai'))?.content).toBe('请问');
    expect((await templateRepo.getByType('custom'))?.content).toBe('您好');
  });

  it('cacheRepo：put/get/getByNode（LLM 缓存表）', async () => {
    await cacheRepo.put({ cacheKey: 'c1', node: 'D2', content: 'xx', createdAt: Date.now() } as never);
    await cacheRepo.put({ cacheKey: 'c2', node: 'D2', content: 'yy', createdAt: Date.now() } as never);
    expect((await cacheRepo.get('c1'))?.content).toBe('xx');
    expect((await cacheRepo.getByNode('D2')).length).toBe(2);
    expect((await cacheRepo.getByNode('D1')).length).toBe(0);
  });

  it('dailyCommRepo：increment 累加 / countToday 汇总 / 跨 jobKey 独立', async () => {
    await dailyCommRepo.increment('k1', '2026-08-20');
    await dailyCommRepo.increment('k1', '2026-08-20');
    await dailyCommRepo.increment('k2', '2026-08-20');
    await dailyCommRepo.increment('k1', '2026-08-21'); // 跨天独立
    expect((await dailyCommRepo.get('k1', '2026-08-20'))?.count).toBe(2);
    expect(await dailyCommRepo.countToday('2026-08-20')).toBe(3);
    expect(await dailyCommRepo.countToday('2026-08-21')).toBe(1);
    expect((await dailyCommRepo.all()).length).toBe(3);
  });

  it('clearOperationalData：清空运行期 6 表，保留简历/配置', async () => {
    await resumeRepo.save({ id: 'active', raw_text: '简历', summary: '摘要', updatedAt: 0 });
    await configRepo.save({ id: 'default', job_keywords: [] } as never);
    await jobRepo.put({ jobKey: 'k1', url: 'u', title: 't', city: '', salary: '', bossActive: '', jdText: '', jdFingerprint: 'f', company: '', status: 'discovered', discoveredAt: 1 });
    await sentRepo.put({ id: 's1', jobKey: 'k1', sentAt: 1, opening_message: '', sent: true } as never);
    await cacheRepo.put({ cacheKey: 'c1', node: 'D2', content: 'x', createdAt: 1 } as never);
    await dailyCommRepo.increment('k1', '2026-08-20');

    await clearOperationalData();

    expect(await jobRepo.all()).toHaveLength(0);
    expect(await sentRepo.all()).toHaveLength(0);
    expect(await cacheRepo.getByNode('D2')).toHaveLength(0);
    expect(await dailyCommRepo.all()).toHaveLength(0);
    // 简历与配置保留
    expect((await resumeRepo.get())?.raw_text).toBe('简历');
    expect((await configRepo.get())?.job_keywords).toEqual([]);
  });
});
