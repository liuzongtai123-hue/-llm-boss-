// ============================================================================
// task-state.test.ts —— 状态机与断点持久化测试
// ============================================================================
import { describe, it, expect } from 'vitest';
import {
  TaskStateMachine,
  MemoryStatePersistence,
  ChromeStorageStatePersistence,
} from './task-state';

describe('TaskStateMachine', () => {
  it('start 进入 running 并持久化', async () => {
    const p = new MemoryStatePersistence();
    const sm = new TaskStateMachine(p);
    await sm.start('t1', 'tagA');
    expect(sm.status).toBe('running');
    expect(sm.currentTag).toBe('tagA');
    const snap = await p.load();
    expect(snap?.status).toBe('running');
    expect(snap?.taskId).toBe('t1');
  });

  it('计数与节点 checkpoint 持久化', async () => {
    const p = new MemoryStatePersistence();
    const sm = new TaskStateMachine(p);
    await sm.start('t1');
    await sm.setNode('N3');
    await sm.recordSent();
    await sm.recordSkipped();
    await sm.recordFailed();
    expect(sm.sent).toBe(1);
    expect(sm.skipped).toBe(1);
    expect(sm.failed).toBe(1);
    expect(sm.processed).toBe(0);
    const snap = await p.load();
    expect(snap?.node).toBe('N3');
    expect(snap?.sent).toBe(1);
  });

  it('pause / resume / terminate / done 状态流转', async () => {
    const p = new MemoryStatePersistence();
    const sm = new TaskStateMachine(p);
    await sm.start('t1');
    await sm.pause('captcha');
    expect(sm.isPaused()).toBe(true);
    expect(sm.pauseReason).toBe('captcha');
    await sm.resume();
    expect(sm.isRunning()).toBe(true);
    await sm.terminate();
    expect(sm.isDone()).toBe(true);
  });

  it('三层去重集合随快照持久化，断点恢复后保留', async () => {
    const p = new MemoryStatePersistence();
    const sm = new TaskStateMachine(p);
    await sm.start('t1');
    sm.seenUrls.add('u1');
    sm.seenHashes.add('h1');
    sm.markCommunicated('jk1');
    await sm.recordSent();

    const sm2 = new TaskStateMachine(p);
    const loaded = await sm2.loadPersisted();
    expect(loaded).toBe(true);
    expect(sm2.seenUrls.has('u1')).toBe(true);
    expect(sm2.seenHashes.has('h1')).toBe(true);
    expect(sm2.communicated.has('jk1')).toBe(true);
    expect(sm2.sent).toBe(1);
    // 切标签（新 start）必须清空去重集合
    await sm2.start('t2', 'tagB');
    expect(sm2.seenUrls.size).toBe(0);
    expect(sm2.communicated.size).toBe(0);
  });

  it('ChromeStorageStatePersistence 在缺 chrome 时抛错（不静默）', async () => {
    const p = new ChromeStorageStatePersistence('k');
    // 测试环境无 chrome.storage，save 应抛（便于上层感知）
    await expect(p.save({ taskId: 'x', status: 'running', startedAt: 0, processed: 0, sent: 0, skipped: 0, failed: 0, seenUrls: [], seenHashes: [], communicated: [], failedKeys: [] })).rejects.toThrow();
  });

  it('阶段11·跨天归零：同日恢复保留 communicated，跨天恢复清空去重集合', async () => {
    const p = new MemoryStatePersistence();
    const sm = new TaskStateMachine(p);
    await sm.start('t1');
    sm.seenUrls.add('u1');
    sm.seenHashes.add('h1');
    await sm.markCommunicated('jk1');
    await sm.recordSent();

    // 同日恢复：快照 date 与今天一致 → 去重集合保留
    const sameDay = new TaskStateMachine(p);
    const loadedSame = await sameDay.loadPersisted();
    expect(loadedSame).toBe(true);
    expect(sameDay.communicated.has('jk1')).toBe(true);
    expect(sameDay.sent).toBe(1);

    // 模拟跨天：把持久化快照的 date 改成昨天
    const snap = (await p.load())!;
    const yesterday = new Date(Date.now() - 24 * 3600 * 1000);
    const yStr = `${yesterday.getFullYear()}-${String(yesterday.getMonth() + 1).padStart(2, '0')}-${String(yesterday.getDate()).padStart(2, '0')}`;
    await p.save({ ...snap, date: yStr, communicated: ['jk1'], seenUrls: ['u1'], seenHashes: ['h1'] });

    const nextDay = new TaskStateMachine(p);
    const loadedNext = await nextDay.loadPersisted();
    expect(loadedNext).toBe(true);
    // 跨天 → 旧的 communicated / seen 全部清空（今日已沟通记录归零）
    expect(nextDay.communicated.size).toBe(0);
    expect(nextDay.seenUrls.size).toBe(0);
    expect(nextDay.seenHashes.size).toBe(0);
    // 且快照被重写为今天的 date + 空集合
    const after = (await p.load())!;
    expect(after.date).not.toBe(yStr);
    expect(after.communicated?.length ?? 0).toBe(0);
  });

  /**
   * 回归测试（2026-08-20）：markCommunicated 必须持久化。
   *
   * 之前实现仅更新内存 Set、SW 一旦休眠/重启 communicated 集合丢失，
   * DISCOVER 拿不到已沟通 key → 同一岗位被反复发现、反复发送（截图里 D2
   * 多次生成同一岗位开场白就是这个原因）。
   * 修复后 markCommunicated 隐式落盘，新 TaskStateMachine 从同一 persistence
   * 加载必须能恢复所有已沟通 key。
   */
  it('markCommunicated 持久化：SW 重启后已沟通集合不丢（防同岗重复投递）', async () => {
    const p = new MemoryStatePersistence();
    const sm = new TaskStateMachine(p);
    await sm.start('t_persist');
    await sm.markCommunicated('jk_a');
    await sm.markCommunicated('jk_b');
    await sm.markCommunicated('jk_c');
    // 同 key 重复调用不应抛错，且仍然只一份
    await sm.markCommunicated('jk_a');

    // 模拟 SW 重启：新建一个 TaskStateMachine 加载同一 persistence
    const reloaded = new TaskStateMachine(p);
    const ok = await reloaded.loadPersisted();
    expect(ok).toBe(true);
    expect(reloaded.communicated.has('jk_a')).toBe(true);
    expect(reloaded.communicated.has('jk_b')).toBe(true);
    expect(reloaded.communicated.has('jk_c')).toBe(true);
    expect(reloaded.communicated.size).toBe(3);
  });

  it('markCommunicated 重复调用是幂等的（不抛、不重复写）', async () => {
    const p = new MemoryStatePersistence();
    const sm = new TaskStateMachine(p);
    await sm.start('t_idem');
    await sm.markCommunicated('k1');
    await sm.markCommunicated('k1');
    await sm.markCommunicated('k1');
    expect(sm.communicated.size).toBe(1);

    // 重启后仍然幂等
    const reloaded = new TaskStateMachine(p);
    await reloaded.loadPersisted();
    expect(reloaded.communicated.size).toBe(1);
  });

  /**
   * 回归测试（2026-08-21）：markFailed 必须持久化。
   *
   * 之前发送失败仅记在 run() 内存（sessionProcessedKeys），SW 休眠/任务重启后
   * 失败集合丢失 → 同一岗位被反复发现、反复 D2、反复失败（用户实测 D2 触发 11 次）。
   * 修复后 markFailed 隐式落盘，且与 communicated 同生命周期（start 清空、跨天归零）。
   */
  it('markFailed 持久化：重启后失败集合不丢（防失败岗位反复被发现）', async () => {
    const p = new MemoryStatePersistence();
    const sm = new TaskStateMachine(p);
    await sm.start('t_fail');
    await sm.markFailed('fk_a');
    await sm.markFailed('fk_b');
    // 幂等
    await sm.markFailed('fk_a');
    expect(sm.failedKeys.size).toBe(2);

    const reloaded = new TaskStateMachine(p);
    const ok = await reloaded.loadPersisted();
    expect(ok).toBe(true);
    expect(reloaded.failedKeys.has('fk_a')).toBe(true);
    expect(reloaded.failedKeys.has('fk_b')).toBe(true);
    expect(reloaded.failedKeys.size).toBe(2);

    // 跨天归零：改快照日期为昨天 → 恢复后失败集合清空（次日可重试）
    const snap = (await p.load())!;
    const yesterday = new Date(Date.now() - 24 * 3600 * 1000);
    const yStr = `${yesterday.getFullYear()}-${String(yesterday.getMonth() + 1).padStart(2, '0')}-${String(yesterday.getDate()).padStart(2, '0')}`;
    await p.save({ ...snap, date: yStr, failedKeys: ['fk_a', 'fk_b'] });
    const nextDay = new TaskStateMachine(p);
    await nextDay.loadPersisted();
    expect(nextDay.failedKeys.size).toBe(0);
  });
});
