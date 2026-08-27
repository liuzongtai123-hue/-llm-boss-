import { db } from './database';
import type {
  ResumeRecord,
  ConfigRecord,
  JobRecord,
  MatchRecord,
  SentRecord,
  TaskRecord,
  TemplateRecord,
  CacheRecord,
  DailyCommRecord,
} from '../shared/types';

// ============================================================================
// Repository 层 —— 9 张表的 CRUD
// 任务要求的 8 个：resume / config / job / match / sent / task / template / cache
// 外加 daily_communicated_jobs（"今日已沟通"第三重去重 + 跨天归零，C5）
//
// 每个 Repo 只做数据读写，不含任何业务/决策逻辑。
// ============================================================================

export const resumeRepo = {
  async get(id = 'active'): Promise<ResumeRecord | undefined> {
    return db.resumes.get(id);
  },
  async save(rec: ResumeRecord): Promise<void> {
    await db.resumes.put({ ...rec, id: rec.id ?? 'active', updatedAt: Date.now() });
  },
};

export const configRepo = {
  async get(id = 'default'): Promise<ConfigRecord | undefined> {
    return db.configs.get(id);
  },
  async save(rec: ConfigRecord): Promise<void> {
    await db.configs.put({ ...rec, id: rec.id ?? 'default', updatedAt: Date.now() });
  },
};

export const jobRepo = {
  async get(jobKey: string): Promise<JobRecord | undefined> {
    return db.jobs.get(jobKey);
  },
  async put(rec: JobRecord): Promise<void> {
    await db.jobs.put(rec);
  },
  async bulkPut(recs: JobRecord[]): Promise<void> {
    await db.jobs.bulkPut(recs);
  },
  async getByUrl(url: string): Promise<JobRecord | undefined> {
    return db.jobs.where('url').equals(url).first();
  },
  async update(jobKey: string, patch: Partial<JobRecord>): Promise<void> {
    await db.jobs.update(jobKey, patch);
  },
  async all(): Promise<JobRecord[]> {
    return db.jobs.toArray();
  },
};

export const matchRepo = {
  async get(id: string): Promise<MatchRecord | undefined> {
    return db.matches.get(id);
  },
  async put(rec: MatchRecord): Promise<void> {
    await db.matches.put(rec);
  },
  async getByJobKey(jobKey: string): Promise<MatchRecord[]> {
    return db.matches.where('jobKey').equals(jobKey).toArray();
  },
  async all(): Promise<MatchRecord[]> {
    return db.matches.toArray();
  },
};

export const sentRepo = {
  async get(id: string): Promise<SentRecord | undefined> {
    return db.sent_records.get(id);
  },
  async put(rec: SentRecord): Promise<void> {
    await db.sent_records.put(rec);
  },
  async getByJobKey(jobKey: string): Promise<SentRecord[]> {
    return db.sent_records.where('jobKey').equals(jobKey).toArray();
  },
  async all(): Promise<SentRecord[]> {
    return db.sent_records.toArray();
  },
};

export const taskRepo = {
  async get(id: string): Promise<TaskRecord | undefined> {
    return db.tasks.get(id);
  },
  async put(rec: TaskRecord): Promise<void> {
    await db.tasks.put(rec);
  },
  async updateState(id: string, state: Record<string, unknown>): Promise<void> {
    await db.tasks.update(id, { state });
  },
  async updateStats(
    id: string,
    stats: Partial<
      Pick<TaskRecord, 'processed' | 'sent' | 'skipped' | 'failed' | 'current_tag' | 'status' | 'endedAt'>
    >,
  ): Promise<void> {
    await db.tasks.update(id, stats);
  },
};

export const templateRepo = {
  async get(id: string): Promise<TemplateRecord | undefined> {
    return db.templates.get(id);
  },
  async put(rec: TemplateRecord): Promise<void> {
    await db.templates.put(rec);
  },
  async getByType(type: TemplateRecord['type']): Promise<TemplateRecord | undefined> {
    return db.templates.where('type').equals(type).first();
  },
};

export const cacheRepo = {
  async get(cacheKey: string): Promise<CacheRecord | undefined> {
    return db.llm_cache.get(cacheKey);
  },
  async put(rec: CacheRecord): Promise<void> {
    await db.llm_cache.put(rec);
  },
  async getByNode(node: CacheRecord['node']): Promise<CacheRecord[]> {
    return db.llm_cache.where('node').equals(node).toArray();
  },
};

// 去重表（"今日已沟通" 第三重去重 + 跨天归零 C5）
export const dailyCommRepo = {
  async get(jobKey: string, date: string): Promise<DailyCommRecord | undefined> {
    return db.daily_communicated_jobs.get([jobKey, date]);
  },
  async increment(jobKey: string, date: string): Promise<void> {
    const rec = await db.daily_communicated_jobs.get([jobKey, date]);
    if (rec) {
      await db.daily_communicated_jobs.update([jobKey, date], { count: rec.count + 1 });
    } else {
      await db.daily_communicated_jobs.put({ jobKey, date, count: 1 });
    }
  },
  async countToday(date: string): Promise<number> {
    const recs = await db.daily_communicated_jobs.where('date').equals(date).toArray();
    return recs.reduce((sum, r) => sum + r.count, 0);
  },
  async all(): Promise<DailyCommRecord[]> {
    return db.daily_communicated_jobs.toArray();
  },
};

// ============================================================================
// 数据清理（高级 Tab 用）
// 仅清空「运行期数据」，保留简历与配置（这两项用户手填，清空代价高）。
// ============================================================================
export async function clearOperationalData(): Promise<void> {
  await db.transaction(
    'rw',
    [db.jobs, db.matches, db.sent_records, db.tasks, db.llm_cache, db.daily_communicated_jobs],
    async () => {
      await Promise.all([
        db.jobs.clear(),
        db.matches.clear(),
        db.sent_records.clear(),
        db.tasks.clear(),
        db.llm_cache.clear(),
        db.daily_communicated_jobs.clear(),
      ]);
    },
  );
}
