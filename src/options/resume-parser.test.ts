import { describe, it, expect } from 'vitest';
import { parseResume } from './resume-parser';

const SAMPLE = `张三
本科 | 计算机科学
3年工作经验
技能：React、TypeScript、Node.js
- 主导某中台项目
- 优化构建流程`;

describe('parseResume (阶段2 简历解析)', () => {
  it('从显式标签抽出姓名', () => {
    const r = parseResume('姓名：李四\n本科\n技能：Java');
    expect(r.name).toBe('李四');
  });

  it('首行短文本作为姓名', () => {
    const r = parseResume('王五\n硕士\n熟悉 Python');
    expect(r.name).toBe('王五');
  });

  it('识别学历关键词', () => {
    const r = parseResume(SAMPLE);
    expect(r.education).toContain('本科');
  });

  it('从技能行抽出技术词', () => {
    const r = parseResume(SAMPLE);
    expect(r.skills).toContain('React');
    expect(r.skills).toContain('TypeScript');
    expect(r.skills).toContain('Node.js');
  });

  it('抽取工作年限', () => {
    const r = parseResume(SAMPLE);
    expect(r.experience_years).toBe(3);
  });

  it('抽出项目符号作为亮点', () => {
    const r = parseResume(SAMPLE);
    expect(r.highlights?.length).toBeGreaterThanOrEqual(1);
    expect(r.highlights?.some((h) => h.includes('中台'))).toBe(true);
  });

  it('生成含姓名/学历/技能的摘要', () => {
    const r = parseResume(SAMPLE);
    expect(r.summary).toContain('张三');
    expect(r.summary).toContain('本科');
    expect(r.summary).toContain('React');
  });
});
