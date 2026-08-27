// ============================================================================
// task-state.ts —— 任务状态机 + 断点持久化（阶段 8 核心）
//
// 五态：idle / running / paused / terminated / done
// 每个节点结束（setNode）或每个岗位处理完（record*）都持久化快照到
// chrome.storage.local 的 task_state 键，使 SW 被回收后能读回断点继续。
//
// 三层去重集合（seenUrls / seenHashes / communicated）随快照持久化：
//  - 列表内去重：seenUrls、seenHashes
//  - 跨标签去重：communicated（已投 / 今日已沟通），切标签时不清空
// 编排器直接持有这些 Set 实例并传给 job-discoverer / 写入已投 jobKey。
// ============================================================================
import type { TaskRecord } from '../shared/types';

export type TaskStatus = 'idle' | 'running' | 'paused' | 'terminated' | 'done';

/** 持久化接口可注入：生产走 chrome.storage.local，单测走内存 */
export interface StatePersistence {
  save(snapshot: TaskSnapshot): Promise<void>;
  load(): Promise<TaskSnapshot | null>;
  clear(): Promise<void>;
}

/** 运行期快照（含去重集合，便于断点恢复） */
export interface TaskSnapshot {
  taskId: string;
  status: TaskStatus;
  startedAt: number;
  endedAt?: number;
  processed: number;
  sent: number;
  skipped: number;
  failed: number;
  /** 当前节点（断点恢复用，仅记录定位，不恢复中间态） */
  node?: string;
  /** 当前标签（N11 切标签维护） */
  currentTag?: string;
  /** 运行期去重集合，以数组形式持久化，恢复时重建 Set */
  seenUrls: string[];
  seenHashes: string[];
  communicated: string[];
  /**
   * 本次任务「发送失败」的 jobKey 集合（持久化）。
   * ⚠️ 2026-08-21 新增：失败岗位必须落盘去重——原实现只放 run() 内存
   * （sessionProcessedKeys），SW 休眠/任务续跑后即丢失，失败岗位被反复
   * 发现、反复 D2 生成、反复失败（用户实测同一岗位 D2 被触发 11 次）。
   * 与 communicated 同生命周期：跨天归零（次日可重试）、start() 清空。
   */
  failedKeys: string[];
  /** 暂停原因（D4 pause_and_notify 时记录） */
  pauseReason?: string;
  /** 写入快照的日期（YYYY-MM-DD），用于跨天自动清空「今日已沟通」去重集合 */
  date?: string;
  /** 任务终态生成的最终报告（阶段 10），供导出；仅终态写入 */
  finalReport?: { markdown: string; json: string };
}

/** 今天日期（本地时区，YYYY-MM-DD）；与 index.ts 的 todayStr 保持一致 */
function todayStr(): string {
  const d = new Date();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${day}`;
}

/** chrome.storage.local 持久化（跨上下文 + SW 重启可用） */
export class ChromeStorageStatePersistence implements StatePersistence {
  constructor(private readonly key: string = 'task_state') {}

  private get storage() {
    const c = (globalThis as unknown as { chrome?: { storage?: { local?: any } } }).chrome;
    if (!c?.storage?.local) {
      throw new Error('chrome.storage.local 不可用：扩展上下文已失效，请刷新 BOSS 页面或重载扩展');
    }
    return c.storage.local;
  }

  private getAsync(keys: string): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      this.storage.get(keys, (items: Record<string, unknown>) => {
        const err = (globalThis as unknown as { chrome?: { runtime?: { lastError?: { message: string } } } }).chrome?.runtime?.lastError;
        if (err) reject(new Error(err.message));
        else resolve(items ?? {});
      });
    });
  }

  private setAsync(items: Record<string, unknown>): Promise<void> {
    return new Promise((resolve, reject) => {
      this.storage.set(items, () => {
        const err = (globalThis as unknown as { chrome?: { runtime?: { lastError?: { message: string } } } }).chrome?.runtime?.lastError;
        if (err) reject(new Error(err.message));
        else resolve();
      });
    });
  }

  private removeAsync(keys: string | string[]): Promise<void> {
    return new Promise((resolve, reject) => {
      this.storage.remove(keys, () => {
        const err = (globalThis as unknown as { chrome?: { runtime?: { lastError?: { message: string } } } }).chrome?.runtime?.lastError;
        if (err) reject(new Error(err.message));
        else resolve();
      });
    });
  }

  async save(snapshot: TaskSnapshot): Promise<void> {
    await this.setAsync({ [this.key]: snapshot });
  }

  async load(): Promise<TaskSnapshot | null> {
    const items = await this.getAsync(this.key);
    const raw = items[this.key];
    if (!raw || typeof raw !== 'object') return null;
    return raw as TaskSnapshot;
  }

  async clear(): Promise<void> {
    await this.removeAsync(this.key);
  }
}

/** 内存持久化（单测用，不依赖浏览器 API） */
export class MemoryStatePersistence implements StatePersistence {
  private store: TaskSnapshot | null = null;
  async save(snapshot: TaskSnapshot): Promise<void> {
    this.store = JSON.parse(JSON.stringify(snapshot));
  }
  async load(): Promise<TaskSnapshot | null> {
    return this.store ? JSON.parse(JSON.stringify(this.store)) : null;
  }
  async clear(): Promise<void> {
    this.store = null;
  }
}

/**
 * 任务状态机。
 * 去重集合（seenUrls / seenHashes / communicated）以 Set 形式对外暴露，
 * 编排器直接读写；每次 checkpoint（setNode / record*）会把它们序列化进快照持久化。
 */
export class TaskStateMachine {
  taskId = '';
  status: TaskStatus = 'idle';
  startedAt = 0;
  endedAt?: number;
  processed = 0;
  sent = 0;
  skipped = 0;
  failed = 0;
  node?: string;
  currentTag?: string;
  pauseReason?: string;
  /** 任务终态生成的最终报告（阶段 10），供导出；仅终态写入 */
  finalReport?: { markdown: string; json: string };

  /** 三层去重集合（跨标签不清空） */
  readonly seenUrls = new Set<string>();
  readonly seenHashes = new Set<string>();
  readonly communicated = new Set<string>();
  /** 发送失败去重集合（持久化，跨 run/续跑不清空，跨天归零） */
  readonly failedKeys = new Set<string>();

  constructor(private persistence: StatePersistence) {}

  // ---------------------------------------------------------------------------
  // 生命周期
  // ---------------------------------------------------------------------------
  async start(taskId: string, currentTag?: string): Promise<void> {
    this.taskId = taskId;
    this.status = 'running';
    this.startedAt = Date.now();
    this.endedAt = undefined;
    this.processed = 0;
    this.sent = 0;
    this.skipped = 0;
    this.failed = 0;
    this.node = 'N0';
    this.currentTag = currentTag;
    this.pauseReason = undefined;
    this.seenUrls.clear();
    this.seenHashes.clear();
    this.communicated.clear();
    this.failedKeys.clear();
    await this.checkpoint();
  }

  /** 从持久化快照恢复（SW 重启后调用）。
   *  跨天归零：若快照日期与今天不一致，清空「今日已沟通/已见」去重集合（每日去重），
   * 并立即重写快照（date=today、集合清空），保证 GET_STATE / 续跑都拿到归零后的状态。
   * 进度计数（processed/sent/skipped/failed）与状态照常保留。 */
  async loadPersisted(): Promise<boolean> {
    const snap = await this.persistence.load();
    if (!snap) return false;
    this.taskId = snap.taskId;
    this.status = snap.status;
    this.startedAt = snap.startedAt;
    this.endedAt = snap.endedAt;
    this.processed = snap.processed;
    this.sent = snap.sent;
    this.skipped = snap.skipped;
    this.failed = snap.failed;
    this.node = snap.node;
    this.currentTag = snap.currentTag;
    this.pauseReason = snap.pauseReason;
    this.finalReport = snap.finalReport;
    this.seenUrls.clear();
    this.seenHashes.clear();
    this.communicated.clear();
    this.failedKeys.clear();
    const rolled = !!snap.date && snap.date !== todayStr();
    if (rolled) {
      // 跨天：不恢复旧的去重集合，避免把"昨天已沟通"的岗位今天继续跳过
      console.info('[BOSS SW] 检测到跨天，清空今日已沟通去重集合');
    } else {
      for (const u of snap.seenUrls ?? []) this.seenUrls.add(u);
      for (const h of snap.seenHashes ?? []) this.seenHashes.add(h);
      for (const c of snap.communicated ?? []) this.communicated.add(c);
      for (const f of snap.failedKeys ?? []) this.failedKeys.add(f);
    }
    if (rolled) {
      // 重写快照：date=今天 + 去重集合归零，确保持久层与内存一致
      await this.persistence.save(this.getSnapshot());
    }
    return true;
  }

  isDone(): boolean {
    return this.status === 'done' || this.status === 'terminated';
  }
  isPaused(): boolean {
    return this.status === 'paused';
  }
  isRunning(): boolean {
    return this.status === 'running';
  }

  // ---------------------------------------------------------------------------
  // 节点 checkpoint：每节点结束持久化（断点恢复依据）
  // ---------------------------------------------------------------------------
  async setNode(node: string): Promise<void> {
    this.node = node;
    await this.checkpoint();
  }

  // ---------------------------------------------------------------------------
  // 计数 + 持久化
  // ---------------------------------------------------------------------------
  async recordProcessed(): Promise<void> {
    this.processed += 1;
    await this.checkpoint();
  }
  async recordSent(): Promise<void> {
    this.sent += 1;
    await this.checkpoint();
  }
  async recordSkipped(): Promise<void> {
    this.skipped += 1;
    await this.checkpoint();
  }
  async recordFailed(): Promise<void> {
    this.failed += 1;
    await this.checkpoint();
  }

  /**
   * 记录已沟通/已投 jobKey（进入 communicated 集合，跨标签去重）。
   *
   * ⚠ 关键：必须同步落盘，否则 SW 休眠/重启后 communicated Set 丢失，
   * DISCOVER_JOBS 拿不到任何已沟通 key → 同一岗位被反复发现、反复发送。
   * 落盘代价小（只追加一个 string），换来跨 SW 重启的去重健壮性。
   */
  async markCommunicated(jobKey: string): Promise<void> {
    if (this.communicated.has(jobKey)) return; // 已记录则跳过，避免无谓持久化
    this.communicated.add(jobKey);
    await this.checkpoint();
  }

  /**
   * 记录发送失败的 jobKey（进入 failedKeys 集合，持久化、跨 run 生效）。
   *
   * ⚠️ 2026-08-21 新增：失败岗位同样必须落盘——否则 SW 休眠/续跑后失败集合丢失，
   * 同一岗位被反复发现、反复生成开场白、反复发送失败（用户实测 D2 被同一岗位触发 11 次）。
   * 与 communicated 的区别：failedKeys 不消耗「今日已沟通」配额语义，跨天归零后可重试；
   * 与 communicated 一致：同步落盘，幂等。
   */
  async markFailed(jobKey: string): Promise<void> {
    if (this.failedKeys.has(jobKey)) return;
    this.failedKeys.add(jobKey);
    await this.checkpoint();
  }

  /** 暂停（D4 pause_and_notify 或 UI PAUSE_TASK） */
  async pause(reason?: string): Promise<void> {
    this.status = 'paused';
    this.pauseReason = reason;
    this.endedAt = undefined;
    await this.checkpoint();
  }

  /** 写入任务终态的最终报告（阶段 10），随快照持久化，供 UI 经 GET_STATE 导出 */
  setFinalReport(report: { markdown: string; json: string }): void {
    this.finalReport = report;
    // 立即持久化，确保即便 SW 随后被回收，报告仍可经 GET_STATE 读出
    void this.checkpoint();
  }

  /** 恢复（UI RESUME_TASK） */
  async resume(): Promise<void> {
    if (this.status !== 'paused') return;
    this.status = 'running';
    this.pauseReason = undefined;
    await this.checkpoint();
  }

  /** 终止（D4 terminate 或 UI TERMINATE_TASK） */
  async terminate(): Promise<void> {
    this.status = 'terminated';
    this.endedAt = Date.now();
    await this.checkpoint();
  }

  /** 正常完成（N12 FINALIZE） */
  async done(): Promise<void> {
    this.status = 'done';
    this.endedAt = Date.now();
    await this.checkpoint();
  }

  /**
   * 重置工作记录（手动「重置」按钮触发）：清零所有计数与三层去重集合，状态置 idle，
   * 并立即持久化清空后的快照（等价于删除 task_state）。
   * ⚠️ 仅用户主动点击才调用；关闭插件/浏览器/重启电脑都不会自动调用，工作记录本就持久化在 chrome.storage。
   */
  async reset(): Promise<void> {
    this.taskId = '';
    this.status = 'idle';
    this.startedAt = 0;
    this.endedAt = undefined;
    this.processed = 0;
    this.sent = 0;
    this.skipped = 0;
    this.failed = 0;
    this.node = undefined;
    this.currentTag = undefined;
    this.pauseReason = undefined;
    this.finalReport = undefined;
    this.seenUrls.clear();
    this.seenHashes.clear();
    this.communicated.clear();
    this.failedKeys.clear();
    await this.checkpoint();
  }

  // ---------------------------------------------------------------------------
  // 快照
  // ---------------------------------------------------------------------------
  getSnapshot(): TaskSnapshot {
    return {
      taskId: this.taskId,
      status: this.status,
      startedAt: this.startedAt,
      endedAt: this.endedAt,
      processed: this.processed,
      sent: this.sent,
      skipped: this.skipped,
      failed: this.failed,
      node: this.node,
      currentTag: this.currentTag,
      pauseReason: this.pauseReason,
      seenUrls: Array.from(this.seenUrls),
      seenHashes: Array.from(this.seenHashes),
      communicated: Array.from(this.communicated),
      failedKeys: Array.from(this.failedKeys),
      date: todayStr(),
      finalReport: this.finalReport,
    };
  }

  /** 导出为 TaskRecord（供报告 / UI 展示） */
  toTaskRecord(): TaskRecord {
    return {
      id: this.taskId,
      status: this.status,
      startedAt: this.startedAt,
      endedAt: this.endedAt,
      processed: this.processed,
      sent: this.sent,
      skipped: this.skipped,
      failed: this.failed,
      current_tag: this.currentTag,
      pause_reason: this.pauseReason,
      final_report: this.finalReport,
    };
  }

  private async checkpoint(): Promise<void> {
    try {
      await this.persistence.save(this.getSnapshot());
    } catch (e) {
      // 持久化失败不应阻断主流程；仅记录
      console.warn('[BOSS SW] task_state 持久化失败', e);
    }
  }
}
