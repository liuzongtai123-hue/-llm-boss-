// ============================================================================
// resume-parser.ts —— 简历全文 → 结构化字段（本地启发式）
//
// 这是 Options 页「解析」按钮用的便利功能，纯文本抽取，**不是**决策节点，
// 不涉及 LLM 判断（阶段 4 才上 LLM）。所有抽出字段都可在 UI 上手改，
// 且 raw_text 始终完整保留（C1）。解析不准没关系，用户可以自己改。
// ============================================================================
import type { ResumeRecord } from '../shared/types';

const EDU_KEYWORDS = ['博士', '硕士研究生', '硕士', '研究生', '本科', '全日制本科', '大专', '专科', '高中'];
const TECH_TOKENS = [
  'Java', 'Python', 'JavaScript', 'TypeScript', 'React', 'Vue', 'Node', 'Node.js', 'Go',
  'C++', 'C#', 'SQL', 'MySQL', 'PostgreSQL', 'Redis', 'Kafka', 'Docker', 'Kubernetes',
  'K8s', 'Linux', 'HTML', 'CSS', 'Spring', 'Spring Boot', 'Django', 'Flask', 'PyTorch',
  'TensorFlow', 'Excel', 'PPT', 'Word', 'Photoshop', 'Figma', 'Swift', 'Kotlin', 'Rust',
  'Ruby', 'PHP', '前端', '后端', '算法', '数据分析', '机器学习', '深度学习',
];

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function parseResume(raw: string): Partial<ResumeRecord> {
  const text = raw || '';
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  // 姓名：显式标签优先；否则取首行（短且不像标题）
  let name: string | undefined;
  const nameMatch = text.match(/(?:姓名|名字|name)[\s:：]+([^\s,，。；;]{1,12})/i);
  if (nameMatch) name = nameMatch[1].trim();
  else if (lines.length && lines[0].length <= 12 && !/简历|resume|个人/i.test(lines[0])) {
    name = lines[0];
  }

  // 学历
  const education: string[] = [];
  for (const k of EDU_KEYWORDS) {
    if (new RegExp(escapeRegExp(k)).test(text) && !education.includes(k)) education.push(k);
  }

  // 工作年限
  let experience_years: number | undefined;
  const expMatch = text.match(/(\d+)\s*年/);
  if (expMatch) experience_years = parseInt(expMatch[1], 10);

  // 技能：技术词表 + 「技能/熟悉/掌握」行拆分
  const skills: string[] = [];
  for (const t of TECH_TOKENS) {
    if (new RegExp(`\\b${escapeRegExp(t)}\\b`, 'i').test(text) && !skills.includes(t)) skills.push(t);
  }
  const skillLine = text.match(/(?:技能|熟悉|掌握|精通|技术栈)[\s:：]*(.+)/i);
  if (skillLine) {
    const parts = skillLine[1]
      .split(/[、,，;；/\s]+/)
      .map((p) => p.trim())
      .filter(Boolean);
    for (const p of parts) if (p && !skills.includes(p)) skills.push(p);
  }

  // 亮点：项目符号 / 编号条目
  const highlights = lines
    .filter((l) => /^[-•·*]|\d+[.、]|[（(]\d+[）)]/.test(l))
    .slice(0, 10);

  // 摘要（给 LLM 的简介雏形，可手改）
  const summary = [name, education.join('/'), skills.length ? `技能：${skills.join('、')}` : '']
    .filter(Boolean)
    .join('，');

  return {
    name,
    education: education.length ? education : undefined,
    experience_years,
    skills: skills.length ? skills : undefined,
    highlights: highlights.length ? highlights : undefined,
    summary,
  };
}
