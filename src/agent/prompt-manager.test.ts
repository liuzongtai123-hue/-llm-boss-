import { describe, it, expect } from 'vitest';
import { PromptManager, JSON_ONLY } from './prompt-manager';
import type { D1Input, D2Input, D3Input, D4Input, D5Input, D7Input } from '../shared/types';

const pm = new PromptManager();

describe('PromptManager 组装', () => {
  it('buildD1 系统提示词含 JSON_ONLY 且用户提示词含岗位信息', () => {
    const input: D1Input = {
      user_config: {
        job_keywords: ['前端'],
        salary_ranges: { monthly: { min: 15000, max: 30000 } },
        experience_years: 3,
        boss_active_filter: ['刚刚活跃'],
      },
      resume_summary: '3 年前端',
      jobs: [
        {
          job_index: 0,
          job_key: 'k1',
          url: 'u',
          job_title: '前端工程师',
          company_name: 'A',
          salary_range: '15-25K',
          city: '深圳',
          boss_active: '刚刚活跃',
          jd_text: '要求 React',
          jd_fingerprint: 'fp1',
        },
      ],
    };
    const p = pm.buildD1(input);
    expect(p.system).toContain(JSON_ONLY);
    expect(p.system).toContain('技能契合');
    expect(p.user).toContain('前端工程师');
    expect(p.user).toContain('15-25K');
  });

  it('buildD1 薪资截图 base64 不进入 JSON 文本（避免 token 爆炸，走视觉通道）', () => {
    const input: D1Input = {
      user_config: {
        job_keywords: ['前端'],
        salary_ranges: {},
        experience_years: -1,
        boss_active_filter: [],
      },
      resume_summary: '',
      jobs: [
        {
          job_index: 0,
          job_key: 'k1',
          url: 'u',
          job_title: '前端工程师',
          company_name: 'A',
          salary_range: '乱码薪资',
          city: '深圳',
          boss_active: '',
          jd_text: '要求 React',
          jd_fingerprint: 'fp1',
          salary_rect: { x: 10, y: 20, width: 100, height: 30, vw: 1280, vh: 720 },
        },
      ],
      salary_screenshots: [{ job_index: 0, data_url: 'data:image/jpeg;base64,XXXX' }],
    };
    const p = pm.buildD1(input);
    // base64 不应出现在 user JSON 里
    expect(p.user).not.toContain('data:image/jpeg');
    expect(p.user).not.toContain('XXXX');
    // 但 salary_rect 仍保留（供展示/调试），岗位信息在
    expect(p.user).toContain('前端工程师');
    expect(() => JSON.parse(p.user)).not.toThrow();
  });

  it('buildD1 系统提示词告知 LLM 薪资以截图为准（字体编码乱码）', () => {
    const input: D1Input = {
      user_config: {
        job_keywords: [],
        salary_ranges: { monthly: { min: 5000, max: 20000 } },
        experience_years: -1,
        boss_active_filter: [],
      },
      resume_summary: '',
      jobs: [
        {
          job_index: 0,
          job_key: 'k',
          url: 'u',
          job_title: '岗位',
          company_name: 'A',
          salary_range: '',
          city: '',
          boss_active: '',
          jd_text: 'jd',
          jd_fingerprint: 'fp',
        },
      ],
    };
    const p = pm.buildD1(input);
    expect(p.system).toContain('薪资长图');
    expect(p.system).toContain('截图里渲染出的真实数字');
  });

  it('buildD2 按身份类型追加对应策略，且输出自然语言（无 JSON_ONLY）', () => {
    const base = {
      job: {
        job_index: 0,
        job_key: 'k',
        url: 'u',
        job_title: '前端',
        company_name: 'A',
        salary_range: '15-25K',
        city: '深圳',
        boss_active: '活跃',
        jd_text: '要求 React 与 TypeScript',
        jd_fingerprint: 'fp',
      },
      resume_facts: {
        raw_text: '简历全文',
        identity_type: 'intern' as const,
        summary: '计算机大三，做过 React 课程项目',
        highlights: ['React 课程项目'],
      },
    };

    const intern = pm.buildD2(base.job, { ...base.resume_facts, identity_type: 'intern' });
    const full = pm.buildD2(base.job, { ...base.resume_facts, identity_type: 'fulltime' });
    const part = pm.buildD2(base.job, { ...base.resume_facts, identity_type: 'parttime' });

    expect(intern.system).toContain('实习策略');
    expect(full.system).toContain('全职策略');
    expect(part.system).toContain('兼职策略');
    // D2 不应带 JSON_ONLY（输出是自然语言正文）
    expect(intern.system).not.toContain(JSON_ONLY);
    // 用户提示词应含岗位与简历信息
    expect(intern.user).toContain('要求 React 与 TypeScript');
    expect(intern.user).toContain('计算机大三');
  });

  it('buildD2 用户自定义指令以最高优先级注入系统提示词', () => {
    const job: D2Input['job'] = {
      job_index: 0,
      job_key: 'k',
      url: 'u',
      job_title: '前端',
      company_name: 'A',
      salary_range: '15-25K',
      city: '深圳',
      boss_active: '活跃',
      jd_text: '要求 React',
      jd_fingerprint: 'fp',
    };
    const resume: D2Input['resume_facts'] = {
      raw_text: '',
      identity_type: 'intern',
      summary: '计算机大三',
    };

    const without = pm.buildD2(job, resume);
    expect(without.system).not.toContain('用户附加要求');

    const withInstr = pm.buildD2(job, resume, '突出项目经历与到岗时间，不提薪资');
    expect(withInstr.system).toContain('用户附加要求');
    expect(withInstr.system).toContain('最高优先级');
    expect(withInstr.system).toContain('突出项目经历与到岗时间');
    // 空白指令不注入
    const blank = pm.buildD2(job, resume, '   ');
    expect(blank.system).not.toContain('用户附加要求');
  });

  it('buildD2 用户指令含"以您好为开头"时 STYLE 规则被剔除（仅 SAFETY 保留）（2026-08-24 二次修复）', () => {
    const job: D2Input['job'] = {
      job_index: 0,
      job_key: 'k',
      url: 'u',
      job_title: '前端',
      company_name: 'A',
      salary_range: '15-25K',
      city: '深圳',
      boss_active: '活跃',
      jd_text: '要求 React',
      jd_fingerprint: 'fp',
    };
    const resume: D2Input['resume_facts'] = {
      raw_text: '',
      identity_type: 'fulltime',
      summary: '计算机本科',
    };

    // 用户的合法诉求「以您好为开头」
    const greeting = pm.buildD2(job, resume, '请以"您好"为开头，语气简短');

    // 1) 用户指令必须出现在系统提示词**最前面**（🎯 标记 + 优先级声明）
    expect(greeting.system.startsWith('🎯')).toBe(true);
    expect(greeting.system).toContain('用户附加要求');
    expect(greeting.system).toContain('最高优先级');
    expect(greeting.system).toContain('请以"您好"为开头，语气简短');

    // 2) STYLE 规则（E/F/G/H/I）必须**不存在**于系统提示词中——这是二次修复的核心
    //    用户指令即 STYLE 源；保留 STYLE 规则会和用户指令打架
    expect(greeting.system).not.toMatch(/^E\. /m);
    expect(greeting.system).not.toMatch(/^F\. /m);
    expect(greeting.system).not.toMatch(/^G\. /m);
    expect(greeting.system).not.toMatch(/^H\. /m);
    expect(greeting.system).not.toMatch(/^I\. /m);
    // 不应再含"禁止以"您好""这条旧规则（之前实测就是被这条压制的）
    expect(greeting.system).not.toContain('禁止以"您好""你好""Hi""Hello"等通用问候开头');

    // 3) SAFETY 规则（A ≤300字 / B JD 映射 / C 禁编造 / D 禁具体人名）必须保留
    expect(greeting.system).toContain('≤300 字');
    expect(greeting.system).toContain('JD 技能要求');
    expect(greeting.system).toContain('禁止编造');
    // D 规则：禁具体人名（不可破——给 BOSS 发"张总您好"是真实事故）
    expect(greeting.system).toContain('张总');
    expect(greeting.system).toContain('李经理');

    // 4) 用户提示词也要放宽"禁您好"项（之前 system 放宽但 user 仍硬规则，反向锚定 LLM）
    expect(greeting.user).not.toContain('禁止以"您好""你好""Hi""Hello"');
    expect(greeting.user).toMatch(/遵守上方.*用户附加要求/);
  });

  it('buildD2 无用户指令时 STYLE 规则正常出现（向后兼容）（2026-08-24 二次修复）', () => {
    const job: D2Input['job'] = {
      job_index: 0,
      job_key: 'k',
      url: 'u',
      job_title: '前端',
      company_name: 'A',
      salary_range: '15-25K',
      city: '深圳',
      boss_active: '活跃',
      jd_text: '要求 React',
      jd_fingerprint: 'fp',
    };
    const resume: D2Input['resume_facts'] = {
      raw_text: '',
      identity_type: 'fulltime',
      summary: '计算机本科',
    };

    const noInstr = pm.buildD2(job, resume);
    // 无指令 → 用户附加要求段落不出现
    expect(noInstr.system).not.toContain('🎯');
    expect(noInstr.system).not.toContain('用户附加要求');
    // STYLE 规则（E/F/G/H/I）必须出现（兜底默认行为）
    expect(noInstr.system).toMatch(/^E\. /m);
    expect(noInstr.system).toMatch(/^F\. /m);
    expect(noInstr.system).toMatch(/禁止以["']?您好["']?/);
    // 用户提示词保留"禁您好"硬规则
    expect(noInstr.user).toContain('禁止以"您好""你好""Hi""Hello"');
  });

  it('buildD3 系统提示词含 JSON_ONLY 并引用上下文', () => {
    const ctx: D3Input['context'] = { bubble_count_before: 3, opening_prefix: '你好我是做前端的' };
    const p = pm.buildD3(ctx);
    expect(p.system).toContain(JSON_ONLY);
    expect(p.user).toContain('3');
    expect(p.user).toContain('你好我是做前端的');
  });

  it('buildD4 硬编码误判排除：含「安全提示」H3 与 omnibus-slider，且要求 false_alarm', () => {
    const p = pm.buildD4('suspected_captcha');
    expect(p.system).toContain('安全提示');
    expect(p.system).toContain('omnibus-slider');
    expect(p.system).toContain('false_alarm');
    expect(p.system).toContain(JSON_ONLY);
  });

  it('buildD5 系统提示词含 JSON_ONLY 且用户提示词可序列化', () => {
    const input: D5Input = {
      current_tag: '推荐',
      stats: { scanned: 10, matched: 4, sent: 3, skipped: 6 },
      available_tags: ['前端开发', '附近'],
      user_config: { job_keywords: ['前端'], target_count: 20, total_sent: 3 },
    };
    const p = pm.buildD5(input);
    expect(p.system).toContain(JSON_ONLY);
    expect(() => JSON.parse(p.user)).not.toThrow();
    expect(p.user).toContain('前端开发');
  });

  it('buildD7 透传 current_tag/switched_tags/confirm_only，且系统提示词含 JSON_ONLY', () => {
    const input: D7Input = {
      screenshot: 'data:image/jpeg;base64,xyz',
      current_tag: '推荐',
      switched_tags: ['推荐', '互联网产品'],
      confirm_only: false,
    };
    const p = pm.buildD7(input);
    expect(p.system).toContain(JSON_ONLY);
    expect(() => JSON.parse(p.user)).not.toThrow();
    const u = JSON.parse(p.user);
    expect(u.current_tag).toBe('推荐');
    expect(u.switched_tags).toEqual(['推荐', '互联网产品']);
    expect(u.confirm_only).toBe(false);
    // 提示词强调代码完全按坐标点击、不做业务判断（纯视觉哲学）
    expect(p.user).toContain('代码完全按你的坐标点击');
  });

  it('buildD7 confirm_only=true 时透传确认模式，且用户提示词可序列化', () => {
    const input: D7Input = {
      screenshot: 'data:image/jpeg;base64,xyz',
      switched_tags: ['推荐'],
      confirm_only: true,
    };
    const p = pm.buildD7(input);
    const u = JSON.parse(p.user);
    expect(u.confirm_only).toBe(true);
    expect(u.switched_tags).toEqual(['推荐']);
    expect(u.current_tag).toBeNull();
  });
});
