import { describe, it, expect } from 'vitest';
import { localSalaryVerdict, buildSalaryDetectionResults } from './salary-detect';
import type { ConfigRecord } from '../shared/types';
import type { SalaryDetectJob } from '../shared/messaging';

function makeConfig(overrides: Partial<ConfigRecord> = {}): ConfigRecord {
  return {
    cities: [],
    education: [],
    identity_type: 'fulltime',
    salary_ranges: { monthly: { min: 10000, max: 30000 }, daily: { min: 100, max: 400 } },
    job_keywords: [],
    experience_years: -1,
    boss_active_filter: [],
    ...overrides,
  } as ConfigRecord;
}

const job = (salary_range: string, job_title = '测试岗'): SalaryDetectJob => ({ job_title, salary_range });

describe('localSalaryVerdict（薪资检测·本地硬规则）', () => {
  it('可读薪资完全落在区间内 → decided=true, ok=true', () => {
    const v = localSalaryVerdict(job('15-25K'), makeConfig());
    expect(v.decided).toBe(true);
    expect(v.ok).toBe(true);
  });

  it('可读薪资上限超用户上限 → decided=true, ok=false（薪资高于上限）', () => {
    const v = localSalaryVerdict(job('30-35K'), makeConfig({ salary_ranges: { monthly: { min: 10000, max: 10000 } } }));
    expect(v.decided).toBe(true);
    expect(v.ok).toBe(false);
    expect(v.reason).toContain('薪资高于上限');
  });

  it('可读薪资下限低于用户下限 → decided=true, ok=false（薪资低于下限）', () => {
    const v = localSalaryVerdict(job('80-150元/天'), makeConfig());
    expect(v.decided).toBe(true);
    expect(v.ok).toBe(false);
    expect(v.reason).toContain('薪资低于下限');
  });

  it('乱码薪资（不可解析）→ decided=false，交 LLM 判定', () => {
    const v = localSalaryVerdict(job('繧ｫ-繧ｫK'), makeConfig());
    expect(v.decided).toBe(false);
    expect(v.reason).toBe('');
  });

  it('只卡薪资维度：身份/城市/关键词不符不应影响本地薪资判定', () => {
    const cfg = makeConfig({ identity_type: 'intern', cities: ['上海'], job_keywords: ['不存在关键词'] });
    const v = localSalaryVerdict(job('15-25K'), cfg);
    expect(v.decided).toBe(true);
    expect(v.ok).toBe(true);
  });

  it('配置黑名单不污染薪资结论：标题含黑名单词但薪资符合 → ok=true（2026-08-23 修复）', () => {
    // 回归保护：原实现构造"薪资专用配置"时漏了 blocked_keywords，
    // 标题含黑名单词的岗位会被误报"黑名单命中"，薪资检测被非薪资维度污染。
    const cfg = makeConfig({ blocked_keywords: ['电销', '外包'] });
    const v = localSalaryVerdict(job('15-25K', '销售专员（电销方向）'), cfg);
    expect(v.decided).toBe(true);
    expect(v.ok).toBe(true);
    expect(v.reason).toContain('薪资');
  });
});

describe('buildSalaryDetectionResults（本地 + LLM 混合合并）', () => {
  it('已判定岗用本地结果，忽略 LLM', () => {
    const jobs = [job('15-25K'), job('繧ｫ-繧ｫK')];
    const llm = [{ job_index: 0, match: false, reason: 'LLM 说不投' }, { job_index: 1, match: true, reason: 'LLM 说投' }];
    const out = buildSalaryDetectionResults(jobs, makeConfig(), llm);
    // 岗 0 可读 → 本地通过，忽略 LLM 的 false
    expect(out[0].local.decided).toBe(true);
    expect(out[0].local.ok).toBe(true);
    expect(out[0].llm).toBeTruthy();
    // 岗 1 乱码 → 用 LLM 结果
    expect(out[1].local.decided).toBe(false);
    expect(out[1].llm?.match).toBe(true);
  });

  it('LLM 未返回（截图缺失）→ 乱码岗 llm=null', () => {
    const jobs = [job('繧ｫ-繧ｫK')];
    const out = buildSalaryDetectionResults(jobs, makeConfig(), null);
    expect(out[0].local.decided).toBe(false);
    expect(out[0].llm).toBeNull();
  });

  it('乱码岗 LLM 判不投 → 合并结果标记不投原因', () => {
    const jobs = [job('繧ｫ-繧ｫK')];
    const llm = [{ job_index: 0, match: false, reason: '截图显示薪资 40K，超出预算' }];
    const out = buildSalaryDetectionResults(jobs, makeConfig(), llm);
    expect(out[0].llm?.match).toBe(false);
    expect(out[0].llm?.reason).toContain('40K');
  });
});

describe('buildSalaryDetectionResults 新增 systemVerdict（系统确定性裁决·2026-08-23）', () => {
  it('LLM 读出 15-25K 在用户月薪 10000-30000 内 → systemOk=true, userRangeText 含区间', () => {
    const jobs = [job('繧ｫ-繧ｫK')];
    const llm = [{ job_index: 0, match: true, reason: 'ok', salary_text: '15-25K' }];
    const out = buildSalaryDetectionResults(jobs, makeConfig(), llm);
    expect(out[0].systemVerdict).toBeDefined();
    expect(out[0].systemVerdict?.systemOk).toBe(true);
    expect(out[0].systemVerdict?.userRangeText).toBe('10000-30000元/月');
    expect(out[0].systemVerdict?.systemReason).toContain('10000-30000元/月');
  });

  it('LLM 读出 40-70K·15薪（折月薪 40-70K）超用户上限 30000 → systemOk=false', () => {
    const jobs = [job('繧ｫ-繧ｫK')];
    const llm = [{ job_index: 0, match: false, reason: 'x', salary_text: '40-70K·15薪' }];
    const out = buildSalaryDetectionResults(jobs, makeConfig(), llm);
    expect(out[0].systemVerdict?.systemOk).toBe(false);
    expect(out[0].systemVerdict?.systemReason).toContain('高于用户期望上限');
    expect(out[0].systemVerdict?.userRangeText).toBe('10000-30000元/月');
  });

  it('LLM 读出 80-150元/天（低于下限 100）→ systemOk=false', () => {
    const jobs = [job('繧ｫ-繧ｫK')];
    const llm = [{ job_index: 0, match: false, reason: 'x', salary_text: '80-150元/天' }];
    const out = buildSalaryDetectionResults(jobs, makeConfig(), llm);
    expect(out[0].systemVerdict?.systemOk).toBe(false);
    expect(out[0].systemVerdict?.systemReason).toContain('低于用户期望下限');
    expect(out[0].systemVerdict?.userRangeText).toBe('100-400元/天');
  });

  it('LLM 读出 150-200元/天 在用户日薪 100-400 内 → systemOk=true', () => {
    const jobs = [job('繧ｫ-繧ｫK')];
    const llm = [{ job_index: 0, match: true, reason: 'ok', salary_text: '150-200元/天' }];
    const out = buildSalaryDetectionResults(jobs, makeConfig(), llm);
    expect(out[0].systemVerdict?.systemOk).toBe(true);
    expect(out[0].systemVerdict?.userRangeText).toBe('100-400元/天');
  });

  it('单位未启用（LLM 读出 50-80元/时，用户只配月薪）→ systemVerdict=undefined', () => {
    const jobs = [job('繧ｫ-繧ｫK')];
    const llm = [{ job_index: 0, match: true, reason: 'ok', salary_text: '50-80元/时' }];
    const out = buildSalaryDetectionResults(
      jobs,
      makeConfig({ salary_ranges: { monthly: { min: 1000, max: 10000 } } }),
      llm,
    );
    expect(out[0].systemVerdict).toBeUndefined();
  });

  it('LLM 缺 + 乱码 + 解析失败（面议/乱码）→ systemVerdict=undefined', () => {
    const jobs = [job('面议')];
    const out = buildSalaryDetectionResults(jobs, makeConfig(), null);
    expect(out[0].systemVerdict).toBeUndefined();
  });

  it('LLM 缺 + job.salary_range 可读（本地可读岗）→ 兜底用本地解析算 systemVerdict', () => {
    // 2026-08-23 改：buildSystemVerdict 现在对所有岗都算，可读岗也产出 sv
    const jobs = [job('15-25K')]; // 15000-25000 在 10000-30000 内
    const out = buildSalaryDetectionResults(jobs, makeConfig(), null);
    expect(out[0].systemVerdict).toBeDefined();
    expect(out[0].systemVerdict?.systemOk).toBe(true);
    expect(out[0].systemVerdict?.userRangeText).toBe('10000-30000元/月');
  });

  it('LLM 缺 + job.salary_range 越界（30-50K 超 30000）→ 兜底算 systemOk=false', () => {
    const jobs = [job('30-50K')];
    const out = buildSalaryDetectionResults(jobs, makeConfig(), null);
    expect(out[0].systemVerdict?.systemOk).toBe(false);
    expect(out[0].systemVerdict?.systemReason).toContain('高于用户期望上限');
  });
});
