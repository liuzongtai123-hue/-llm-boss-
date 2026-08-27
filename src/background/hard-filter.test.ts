// ============================================================================
// hard-filter.test.ts —— 本地确定性硬校验单测
// ============================================================================
import { describe, it, expect } from 'vitest';
import {
  matchesHardConstraints,
  parseSalaryRange,
  userEduRank,
  extractEduRequirement,
  inferJobType,
  cityMatches,
  keywordMatches,
} from './hard-filter';
import type { ConfigRecord, JobBrief } from '../shared/types';

function makeJob(over: Partial<JobBrief> = {}): JobBrief {
  return {
    job_index: 0,
    job_key: 'k',
    url: 'http://x',
    job_title: '前端开发工程师',
    company_name: 'C',
    salary_range: '15-25K',
    city: '北京·朝阳区',
    boss_active: '',
    jd_text: '负责前端开发，本科及以上学历，有 Vue/React 经验',
    jd_fingerprint: '',
    ...over,
  };
}

function makeConfig(over: Partial<ConfigRecord> = {}): ConfigRecord {
  return {
    id: 'default',
    job_keywords: ['前端'],
    blocked_keywords: [],
    salary_ranges: {},
    experience_years: -1,
    boss_active_filter: [],
    identity_type: 'fulltime',
    education: ['本科'],
    cities: ['北京'],
    target_count: 5,
    daily_limit: 150,
    llm: {} as any,
    updatedAt: 0,
    ...over,
  };
}

describe('matchesHardConstraints', () => {
  it('全部符合配置 → 通过', () => {
    const r = matchesHardConstraints(makeJob(), makeConfig());
    expect(r.ok).toBe(true);
    expect(r.reasons).toEqual([]);
  });

  it('城市不符 → 拦截并给出原因', () => {
    const job = makeJob({ city: '上海·浦东新区' });
    const r = matchesHardConstraints(job, makeConfig());
    expect(r.ok).toBe(false);
    expect(r.reasons.some((s) => s.includes('城市不符'))).toBe(true);
  });

  it('城市配置为空 → 不限城市，不拦截', () => {
    const job = makeJob({ city: '广州' });
    const r = matchesHardConstraints(job, makeConfig({ cities: [] }));
    expect(r.ok).toBe(true);
  });

  it('岗位城市未知（空）→ 不拦截（交给 D1）', () => {
    const job = makeJob({ city: '' });
    const r = matchesHardConstraints(job, makeConfig());
    expect(r.ok).toBe(true);
  });

  it('类型矛盾（配置全职、岗位实习）→ 拦截', () => {
    const job = makeJob({ job_title: '产品实习生', jd_text: '负责产品需求文档，实习岗' });
    const r = matchesHardConstraints(job, makeConfig({ identity_type: 'fulltime' }));
    expect(r.ok).toBe(false);
    expect(r.reasons.some((s) => s.includes('类型不符'))).toBe(true);
  });

  it('类型一致（配置实习、岗位实习）→ 通过', () => {
    const job = makeJob({ job_title: '产品实习生', jd_text: '实习岗，每周4天' });
    const r = matchesHardConstraints(job, makeConfig({ identity_type: 'intern', job_keywords: ['产品'] }));
    expect(r.ok).toBe(true);
  });

  it('岗位未明确类型 → 不因类型拦截', () => {
    const job = makeJob({ job_title: '产品经理', jd_text: '负责产品规划' });
    const r = matchesHardConstraints(job, makeConfig({ identity_type: 'fulltime', job_keywords: ['产品'] }));
    expect(r.ok).toBe(true);
  });

  it('学历不符（岗位要求本科、用户大专）→ 拦截', () => {
    const job = makeJob({ jd_text: '要求本科及以上学历' });
    const r = matchesHardConstraints(job, makeConfig({ education: ['大专'] }));
    expect(r.ok).toBe(false);
    expect(r.reasons.some((s) => s.includes('学历不符'))).toBe(true);
  });

  it('学历达标（岗位要求本科、用户本科）→ 通过', () => {
    const job = makeJob({ jd_text: '要求本科及以上学历' });
    const r = matchesHardConstraints(job, makeConfig({ education: ['本科'] }));
    expect(r.ok).toBe(true);
  });

  it('学历不限（配置含"不限"）→ 不拦截', () => {
    const job = makeJob({ jd_text: '要求硕士学历' });
    const r = matchesHardConstraints(job, makeConfig({ education: ['不限'] }));
    expect(r.ok).toBe(true);
  });

  it('JD 未提及学历 → 不因学历拦截', () => {
    const job = makeJob({ jd_text: '负责前端开发' });
    const r = matchesHardConstraints(job, makeConfig({ education: ['本科'] }));
    expect(r.ok).toBe(true);
  });

  it('关键词不符（标题不含配置关键词）→ 拦截', () => {
    const job = makeJob({ job_title: 'Java后端开发' });
    const r = matchesHardConstraints(job, makeConfig({ job_keywords: ['数据分析'] }));
    expect(r.ok).toBe(false);
    expect(r.reasons.some((s) => s.includes('关键词不符'))).toBe(true);
  });

  it('关键词配置为空 → 不拦截', () => {
    const job = makeJob({ job_title: '随便什么岗' });
    const r = matchesHardConstraints(job, makeConfig({ job_keywords: [] }));
    expect(r.ok).toBe(true);
  });

  it('多重不符 → 返回全部原因', () => {
    const job = makeJob({ job_title: 'Java后端实习生', city: '深圳', jd_text: '实习岗，大专及以上' });
    const r = matchesHardConstraints(
      job,
      makeConfig({ identity_type: 'fulltime', cities: ['北京'], education: ['本科'], job_keywords: ['数据分析'] }),
    );
    expect(r.ok).toBe(false);
    expect(r.reasons.length).toBeGreaterThanOrEqual(3);
  });

  it('薪资可读且高于配置上限 → 硬校验拦截（不依赖 D1）', () => {
    const job = makeJob({ salary_range: '30-50K' });
    const r = matchesHardConstraints(
      job,
      makeConfig({ salary_ranges: { monthly: { min: 15000, max: 25000 } } }),
    );
    expect(r.ok).toBe(false);
    expect(r.reasons.some((s) => s.includes('薪资高于上限'))).toBe(true);
  });

  it('薪资可读但在配置范围内 → 通过', () => {
    const job = makeJob({ salary_range: '15-25K' });
    const r = matchesHardConstraints(
      job,
      makeConfig({ salary_ranges: { monthly: { min: 10000, max: 30000 } } }),
    );
    expect(r.ok).toBe(true);
  });

  it('薪资为乱码/面议 → 无法解析，不拦截（交给 D1 视觉判定）', () => {
    const job = makeJob({ salary_range: '繧ｫ-繧ｫK' });
    const r = matchesHardConstraints(
      job,
      makeConfig({ salary_ranges: { monthly: { min: 10000, max: 15000 } } }),
    );
    expect(r.ok).toBe(true);
  });
});

describe('工具函数', () => {
  it('userEduRank：取最高等级，空/不限返回 null', () => {
    expect(userEduRank(['本科'])).toBe(2);
    expect(userEduRank(['大专', '本科'])).toBe(2);
    expect(userEduRank([])).toBe(null);
    expect(userEduRank(['不限'])).toBe(null);
    expect(userEduRank(undefined)).toBe(null);
  });

  it('extractEduRequirement：取最严格要求，学历不限为 0，未提及为 null', () => {
    expect(extractEduRequirement('本科及以上学历')).toBe(2);
    expect(extractEduRequirement('大专及以上，本科优先')).toBe(2);
    expect(extractEduRequirement('学历不限')).toBe(0);
    expect(extractEduRequirement('负责日常事务')).toBe(null);
  });

  it('inferJobType：只认明确实习/兼职', () => {
    expect(inferJobType('产品实习生')).toBe('intern');
    expect(inferJobType('周末兼职客服')).toBe('parttime');
    expect(inferJobType('前端开发工程师')).toBe(null);
  });

  it('cityMatches：互相包含即通过', () => {
    expect(cityMatches('北京·朝阳区', ['北京'])).toBe(true);
    expect(cityMatches('上海·浦东', ['北京'])).toBe(false);
    expect(cityMatches('北京', ['北京·朝阳'])).toBe(true);
    expect(cityMatches('', ['北京'])).toBe(true);
  });

  it('keywordMatches：子串大小写不敏感', () => {
    expect(keywordMatches('前端开发工程师', ['前端'])).toBe(true);
    expect(keywordMatches('AI产品经理', ['ai'])).toBe(true);
    expect(keywordMatches('Java后端', ['数据分析'])).toBe(false);
  });

  it('parseSalaryRange：月薪/日薪/时薪/年薪格式', () => {
    expect(parseSalaryRange('15-25K')).toEqual({ min: 15000, max: 25000, unit: 'monthly' });
    expect(parseSalaryRange('30K')).toEqual({ min: 30000, max: 30000, unit: 'monthly' });
    expect(parseSalaryRange('200-300元/天')).toEqual({ min: 200, max: 300, unit: 'daily' });
    expect(parseSalaryRange('50元/时')).toEqual({ min: 50, max: 50, unit: 'hourly' });
    expect(parseSalaryRange('24-36万/年')).toEqual({ min: 20000, max: 30000, unit: 'monthly' });
    expect(parseSalaryRange('面议')).toBeNull();
    expect(parseSalaryRange('繧ｫ-繧ｫK')).toBeNull();
    // 用户反馈的失败案例
    expect(parseSalaryRange('18-25K')).toEqual({ min: 18000, max: 25000, unit: 'monthly' });
    expect(parseSalaryRange('350-600元/天')).toEqual({ min: 350, max: 600, unit: 'daily' });
    expect(parseSalaryRange('300-600元/天')).toEqual({ min: 300, max: 600, unit: 'daily' });
  });

  it('parseSalaryRange：全角破折号/波浪号/连字符归一化（150—200元/天 不被误读成单值）', () => {
    expect(parseSalaryRange('150—200元/天')).toEqual({ min: 150, max: 200, unit: 'daily' });
    expect(parseSalaryRange('150～200元/天')).toEqual({ min: 150, max: 200, unit: 'daily' });
    expect(parseSalaryRange('150－200元/天')).toEqual({ min: 150, max: 200, unit: 'daily' });
    expect(parseSalaryRange('15–25K')).toEqual({ min: 15000, max: 25000, unit: 'monthly' });
    expect(parseSalaryRange('50−80元/时')).toEqual({ min: 50, max: 80, unit: 'hourly' });
    expect(parseSalaryRange('10～15K')).toEqual({ min: 10000, max: 15000, unit: 'monthly' });
    // 全角单值不受影响
    expect(parseSalaryRange('200元/天')).toEqual({ min: 200, max: 200, unit: 'daily' });
  });

  it('parseSalaryRange：阿拉伯数字元/月、元/年格式（2026-08-23 补充）', () => {
    expect(parseSalaryRange('25000-30000元/月')).toEqual({ min: 25000, max: 30000, unit: 'monthly' });
    expect(parseSalaryRange('25000元/月')).toEqual({ min: 25000, max: 25000, unit: 'monthly' });
    // 年薪除以 12 转月薪：200000/12≈16667，300000/12=25000
    expect(parseSalaryRange('200000-300000元/年')).toEqual({ min: 16667, max: 25000, unit: 'monthly' });
    expect(parseSalaryRange('250000元/年')).toEqual({ min: 20833, max: 20833, unit: 'monthly' });
  });

  it('薪资可读（元/月格式）且高于上限 → 硬校验拦截', () => {
    const job = makeJob({ salary_range: '25000-30000元/月' });
    const r = matchesHardConstraints(
      job,
      makeConfig({ salary_ranges: { monthly: { min: 10000, max: 20000 } } }),
    );
    expect(r.ok).toBe(false);
    expect(r.reasons.some((s) => s.includes('薪资高于上限'))).toBe(true);
  });

  it('薪资可读（元/年格式）且低于下限 → 硬校验拦截', () => {
    const job = makeJob({ salary_range: '120000-150000元/年' }); // 10000-12500/月
    const r = matchesHardConstraints(
      job,
      makeConfig({ salary_ranges: { monthly: { min: 15000, max: 30000 } } }),
    );
    expect(r.ok).toBe(false);
    expect(r.reasons.some((s) => s.includes('薪资低于下限'))).toBe(true);
  });

  it('薪资可读且上限超配：18-25K vs 月薪上限10000 → 拦截', () => {
    const job = makeJob({ salary_range: '18-25K', job_title: 'AI产品经理' });
    const r = matchesHardConstraints(
      job,
      makeConfig({
        salary_ranges: { monthly: { min: 1000, max: 10000 } },
        job_keywords: ['产品'],
        identity_type: 'fulltime',
      }),
    );
    expect(r.ok).toBe(false);
    expect(r.reasons.some((s) => s.includes('薪资高于上限'))).toBe(true);
  });

  it('薪资可读且上限超配：350-600元/天 vs 日薪上限400 → 拦截', () => {
    const job = makeJob({ salary_range: '350-600元/天', job_title: '产品实习生' });
    const r = matchesHardConstraints(
      job,
      makeConfig({
        salary_ranges: { daily: { min: 100, max: 400 } },
        job_keywords: ['产品'],
        identity_type: 'intern',
      }),
    );
    expect(r.ok).toBe(false);
    expect(r.reasons.some((s) => s.includes('薪资高于上限'))).toBe(true);
  });

  it('薪资可读且完全在区间内：300-400元/天 vs 日薪100-400 → 通过', () => {
    const job = makeJob({ salary_range: '300-400元/天', job_title: '产品实习生' });
    const r = matchesHardConstraints(
      job,
      makeConfig({
        salary_ranges: { daily: { min: 100, max: 400 } },
        job_keywords: ['产品'],
        identity_type: 'intern',
      }),
    );
    expect(r.ok).toBe(true);
  });

  it('薪资闭区间边界：下限恰等于用户下限 100-150元/天 vs 日薪100-400 → 通过（100 包含）', () => {
    const job = makeJob({ salary_range: '100-150元/天', job_title: '产品实习生' });
    const r = matchesHardConstraints(
      job,
      makeConfig({
        salary_ranges: { daily: { min: 100, max: 400 } },
        job_keywords: ['产品'],
        identity_type: 'intern',
      }),
    );
    expect(r.ok).toBe(true);
  });

  it('薪资闭区间边界：上限恰等于用户上限 360-400元/天 vs 日薪100-400 → 通过（400 包含）', () => {
    const job = makeJob({ salary_range: '360-400元/天', job_title: '产品实习生' });
    const r = matchesHardConstraints(
      job,
      makeConfig({
        salary_ranges: { daily: { min: 100, max: 400 } },
        job_keywords: ['产品'],
        identity_type: 'intern',
      }),
    );
    expect(r.ok).toBe(true);
  });

  it('薪资可读且下限低于期望：80-150元/天 vs 日薪100-400 → 拦截', () => {
    const job = makeJob({ salary_range: '80-150元/天', job_title: '产品实习生' });
    const r = matchesHardConstraints(
      job,
      makeConfig({
        salary_ranges: { daily: { min: 100, max: 400 } },
        job_keywords: ['产品'],
        identity_type: 'intern',
      }),
    );
    expect(r.ok).toBe(false);
    expect(r.reasons.some((s) => s.includes('薪资低于下限'))).toBe(true);
  });

  it('黑名单命中：标题包含任一黑名单词 → 一律拒投（即使白名单关键词命中）', () => {
    const job = makeJob({ job_title: '销售专员（电销方向）' });
    const r = matchesHardConstraints(
      job,
      makeConfig({ job_keywords: ['销售'], blocked_keywords: ['电销', '客服', '外包'] }),
    );
    expect(r.ok).toBe(false);
    expect(r.reasons.some((s) => s.includes('黑名单命中'))).toBe(true);
  });

  it('黑名单不命中：标题不含黑名单词 → 不因黑名单拦截', () => {
    const job = makeJob({ job_title: '产品实习生' });
    const r = matchesHardConstraints(
      job,
      makeConfig({ job_keywords: ['产品'], blocked_keywords: ['电销', '客服', '外包'], identity_type: 'intern' }),
    );
    expect(r.ok).toBe(true);
  });

  it('黑名单空数组/未配置 → 不拦截任何岗位', () => {
    const job = makeJob({ job_title: '产品实习生' });
    const r = matchesHardConstraints(
      job,
      makeConfig({ job_keywords: ['产品'], blocked_keywords: [], identity_type: 'intern' }),
    );
    expect(r.ok).toBe(true);
    expect(
      matchesHardConstraints(job, makeConfig({ job_keywords: ['产品'], identity_type: 'intern' })).ok,
    ).toBe(true);
  });

  it('黑名单大小写不敏感：SALES vs sales', () => {
    const job = makeJob({ job_title: 'Sales 代表' });
    const r = matchesHardConstraints(
      job,
      makeConfig({ job_keywords: ['Sales'], blocked_keywords: ['sales'] }),
    );
    expect(r.ok).toBe(false);
    expect(r.reasons.some((s) => s.includes('黑名单命中'))).toBe(true);
  });
});
