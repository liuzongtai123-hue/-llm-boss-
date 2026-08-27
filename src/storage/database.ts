import Dexie, { type Table } from 'dexie';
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
// Dexie schema —— 9 张表
// resumes / configs / jobs / matches / sent_records /
// tasks / templates / llm_cache / daily_communicated_jobs
// 任务断点状态复用 tasks.state 字段，不另开表。
// ============================================================================
export class BossDB extends Dexie {
  resumes!: Table<ResumeRecord, string>;
  configs!: Table<ConfigRecord, string>;
  jobs!: Table<JobRecord, string>;
  matches!: Table<MatchRecord, string>;
  sent_records!: Table<SentRecord, string>;
  tasks!: Table<TaskRecord, string>;
  templates!: Table<TemplateRecord, string>;
  llm_cache!: Table<CacheRecord, string>;
  daily_communicated_jobs!: Table<DailyCommRecord, [string, string]>;

  constructor() {
    super('boss-zhipin-extension');
    this.version(1).stores({
      resumes: 'id, updatedAt',
      configs: 'id',
      jobs: 'jobKey, url, status, discoveredAt',
      matches: 'id, jobKey, createdAt',
      sent_records: 'id, jobKey, sentAt',
      tasks: 'id, status, createdAt',
      templates: 'id, type',
      llm_cache: 'cacheKey, node, createdAt',
      // 复合主键 [jobKey+date]：同一岗位每天一条记录，支撑"今日已沟通"第三重去重 + 跨天归零（C5）
      daily_communicated_jobs: '[jobKey+date], jobKey, date',
    });
  }
}

export const db = new BossDB();
