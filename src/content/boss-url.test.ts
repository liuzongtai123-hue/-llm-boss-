// ============================================================================
// boss-url.test.ts —— N2 URL 参数导航编码映射与 URL 构建单测
// ============================================================================
import { describe, it, expect } from 'vitest';
import {
  filtersFromConfig,
  buildJobSearchUrl,
  JOB_TYPE_CODES,
  DEGREE_CODES,
  CITY_CODES,
} from './boss-url';
import type { ConfigRecord } from '../shared/types';

function makeConfig(over: Partial<ConfigRecord> = {}): ConfigRecord {
  return {
    id: 'default',
    job_keywords: [],
    blocked_keywords: [],
    salary_ranges: {},
    experience_years: -1,
    boss_active_filter: [],
    identity_type: 'intern',
    education: ['本科'],
    cities: ['北京'],
    target_count: 5,
    daily_limit: 150,
    llm: { protocol: 'openai', baseUrl: 'x', encryptedApiKey: 'y', model: 'm', supportsVision: true, temperature: 0.7, maxTokens: 500, timeoutMs: 30000 } as any,
    updatedAt: 0,
    ...over,
  };
}

describe('编码映射表', () => {
  it('求职类型编码：全职1901 / 实习1902 / 兼职1903（用户笔误纠正：兼职非1901）', () => {
    expect(JOB_TYPE_CODES.fulltime).toBe('1901');
    expect(JOB_TYPE_CODES.intern).toBe('1902');
    expect(JOB_TYPE_CODES.parttime).toBe('1903');
  });

  it('学历编码：大专202 / 本科203 / 硕士204 / 博士205 / 高中206 / 中专中技208（用户笔误纠正：硕士非206）', () => {
    expect(DEGREE_CODES['大专']).toBe('202');
    expect(DEGREE_CODES['本科']).toBe('203');
    expect(DEGREE_CODES['硕士']).toBe('204');
    expect(DEGREE_CODES['博士']).toBe('205');
    expect(DEGREE_CODES['高中']).toBe('206');
    expect(DEGREE_CODES['中专中技']).toBe('208');
    expect(DEGREE_CODES['中专']).toBe('208');
  });

  it('常用城市编码：北京101010100 / 上海101020100 / 广州101280100 / 深圳101280600', () => {
    expect(CITY_CODES['北京']).toBe('101010100');
    expect(CITY_CODES['上海']).toBe('101020100');
    expect(CITY_CODES['广州']).toBe('101280100');
    expect(CITY_CODES['深圳']).toBe('101280600');
  });
});

describe('filtersFromConfig', () => {
  it('实习 + 本科大专 + 北京 → jobType=1902&degree=203,202&city=101010100', () => {
    const f = filtersFromConfig(
      makeConfig({ identity_type: 'intern', education: ['本科', '大专'], cities: ['北京'] }),
    );
    expect(f).toEqual({ jobType: '1902', degree: '203,202', city: '101010100' });
  });

  it('学历含「不限」时忽略 201（避免与具体学历矛盾）', () => {
    const f = filtersFromConfig(makeConfig({ education: ['本科', '不限'] }));
    expect(f.degree).toBe('203');
  });

  it('未识别城市 → 放弃 city 参数（不阻断）', () => {
    const f = filtersFromConfig(makeConfig({ cities: ['火星'] }));
    expect(f.city).toBeUndefined();
    expect(f.jobType).toBe('1902'); // 其余维度照常
  });

  it('PRD 合规：薪资/经验绝不生成 URL 参数（属 D1 第二层）', () => {
    const f = filtersFromConfig(
      makeConfig({
        salary_ranges: { monthly: { min: 10, max: 20 } },
        experience_years: 3,
      }),
    );
    expect(Object.keys(f)).not.toContain('salary');
    expect(Object.keys(f)).not.toContain('experience');
    // 仍只含第一层三项
    expect(Object.keys(f).sort()).toEqual(['city', 'degree', 'jobType']);
  });

  it('无任何筛选 → 空对象（不导航筛选）', () => {
    const f = filtersFromConfig(
      makeConfig({ identity_type: 'fulltime', education: [], cities: [], salary_ranges: {}, experience_years: -1 }),
    );
    expect(f).toEqual({ jobType: '1901' });
    // fulltime 仍会被识别；再清掉 identity_type 才真正为空
    const f2 = filtersFromConfig(
      makeConfig({ identity_type: undefined as any, education: [], cities: [], salary_ranges: {}, experience_years: -1 }),
    );
    expect(f2).toEqual({});
  });
});

describe('buildJobSearchUrl', () => {
  it('无参数 → 原样返回', () => {
    expect(buildJobSearchUrl('https://www.zhipin.com/web/geek/job', {})).toBe(
      'https://www.zhipin.com/web/geek/job',
    );
  });

  it('组合参数按固定顺序拼接（用户实测格式）', () => {
    const url = buildJobSearchUrl('https://www.zhipin.com/web/geek/job', {
      city: '101010100',
      jobType: '1902',
      degree: '203,202',
    });
    expect(url).toBe(
      'https://www.zhipin.com/web/geek/job?city=101010100&jobType=1902&degree=203%2C202',
    );
  });

  it('端到端：配置 → filters → URL', () => {
    const f = filtersFromConfig(
      makeConfig({ identity_type: 'intern', education: ['本科', '大专'], cities: ['北京'] }),
    );
    const url = buildJobSearchUrl('https://www.zhipin.com/web/geek/job', f);
    expect(url).toContain('city=101010100');
    expect(url).toContain('jobType=1902');
    expect(url).toContain('degree=203%2C202');
  });
});
