// 用 LLM 把简历原文解析成结构化字段（决策节点的"手脚"：只执行，不判断）。
// 失败时调用方应降级为本地启发式 parseResume，不阻断用户。
import { createAdapter } from '../llm/factory';
import { extractJson, type RuntimeLLM } from '../llm/adapter';
import type { ResumeRecord } from '../shared/types';

const SYSTEM_PROMPT = `你是一个简历解析器。请从用户提供的简历原文中提取结构化字段，并以 JSON 返回，字段如下：
- name: 姓名（字符串，无则 null）
- education: 学历数组（如 ["本科","硕士"]，无则 []）
- skills: 技能数组（如 ["Java","React"]，无则 []）
- experience_years: 工作年限（数字，无则 null）
- highlights: 亮点/项目数组（每行一条，无则 []）
- summary: 一句话简历摘要（字符串，无则 ""）
只返回 JSON，不要任何解释或代码块围栏。`;

export async function parseResumeWithLLM(
  rawText: string,
  cfg: RuntimeLLM,
): Promise<Partial<ResumeRecord>> {
  const text = (rawText || '').trim();
  if (!text) throw new Error('简历内容为空');

  const res = await createAdapter(cfg).generate([
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: `简历原文：\n${text}` },
  ]);

  const obj = extractJson(res);
  if (!obj) throw new Error('模型未返回可解析的 JSON');
  const out: Partial<ResumeRecord> = {};
  if (obj.name) out.name = String(obj.name);
  if (Array.isArray(obj.education)) out.education = obj.education.map(String).filter(Boolean);
  if (Array.isArray(obj.skills)) out.skills = obj.skills.map(String).filter(Boolean);
  if (obj.experience_years != null && obj.experience_years !== '') {
    const n = Number(obj.experience_years);
    if (Number.isFinite(n)) out.experience_years = n;
  }
  if (Array.isArray(obj.highlights)) out.highlights = obj.highlights.map(String).filter(Boolean);
  if (obj.summary) out.summary = String(obj.summary);
  if (!out.summary && out.name) out.summary = out.name;
  return out;
}
