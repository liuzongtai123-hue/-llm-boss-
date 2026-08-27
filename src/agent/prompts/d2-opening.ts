// ============================================================================
// d2-opening.ts —— D2 开场白系统提示词 + 身份策略 + 用户提示词组装
//
// 纯文本、带缓存（命中走缓存，不调 LLM）。
// 约束：≤300 字 / 含 1-2 个 JD技能→简历经历 映射 / 禁编造 / 禁模板化 /
//       不以 BOSS 姓名开头 / 结尾引导回复。三种身份策略分别成段。
// 输出是自然语言正文，不加 JSON_ONLY 前缀。
// ============================================================================
import type { IdentityType, JobBrief, ResumeFacts } from '../../shared/types';

/**
 * 2026-08-24 二次修复（用户实测仍不生效）：把 D2_SYSTEM 从常量改成函数。
 *
 * 之前把"用户附加要求"追加到 D2_SYSTEM 末尾、附"优先级最高"注释——LLM 仍然偏向遵守
 * 更靠前的"硬性约束"（D2_SYSTEM 第 5 条「禁您好/你好/Hi/Hello」）。用户实测：
 * 提示词「以您好为开头」 → 输出「看到岗位要求…」开头。
 *
 * 二次修复策略：
 * 1. 把 STYLE 规则（禁问候/禁模板套话）和 SAFETY 规则（禁编造/必含 JD 映射/禁具体人名）拆分
 * 2. 有 userInstruction 时：**不输出** STYLE 规则（用户指令即 STYLE 源）
 * 3. 无 userInstruction 时：输出完整 STYLE 规则兜底
 * 4. SAFETY 规则始终输出（不可破：禁止给 BOSS 发"张总您好"是真实事故）
 */
export function buildD2System(
  identity: IdentityType,
  userInstruction?: string,
): string {
  const hasUser = !!(userInstruction && userInstruction.trim());

  // SAFETY + 内容质量规则——始终输出，不可被用户指令覆盖
  const safetyRules = `你是 BOSS 直聘的开场白撰写官。候选人要在聊天框里直接给用人 BOSS 发一句话（不是邮件、不是简历），目的是引起对方兴趣、获得回复。

硬性约束（违反任意一条都算失败，且不可被用户自定义指令覆盖）：
A. 正文 ≤300 字（中文按字符数计，含标点）。
B. 必须包含 1-2 个「JD 技能要求 → 简历对应经历」的具体映射。例子："看到岗位要求 React，我上份工作用 React 做过 XX 项目，对组件化和状态管理比较熟"。
C. 禁止编造简历里没有的技能、经历、公司或数据。只基于给定简历事实发挥。
D. 禁止以"张总""李经理""王哥"等具体人名/职务称呼开头——你不知道 BOSS 叫什么，写错会出事故。`;

  // STYLE 规则——无用户指令时输出，有指令时由用户指令替代
  // 拆出来是有意为之：避免"硬性约束"措辞压制用户偏好
  const styleRules = hasUser
    ? ''
    : `
STYLE 规则（用户未自定义时遵循）：
E. 禁止以"您好""你好""Hi""Hello"等通用问候开头——直接以自我介绍或岗位/价值切入作为第一句。
F. 禁止模板化套话：不要"贵公司""尊敬的""期待您的回复""祝您工作顺利"这类空洞表达，也不要整段排比。
G. 语气自然、像真人，不卑不亢。
H. 差异化（PRD 5.8）：具体引用本岗位 JD 与简历中的独特信息，避免任何可能与他人雷同的通用句式。同一批岗位之间，开场白必须各有侧重，不得两两雷同。
I. 结尾用一句自然的话引导对方回复，例如"方便的话想聊聊这个岗位~""您这边对这个方向有要求吗？"。`;

  return safetyRules + styleRules + identityStrategy(identity);
}

/**
 * 向后兼容的常量：默认身份 + 无用户指令时的完整 D2_SYSTEM。
 * 保留这个常量供历史调用方使用（如果将来有），新代码请用 buildD2System。
 */
export const D2_SYSTEM = buildD2System('fulltime');

/** 三种身份策略，按身份类型追加到系统提示词末尾 */
export function identityStrategy(identity: IdentityType): string {
  switch (identity) {
    case 'fulltime':
      return `\n【全职策略】突出稳定的职业经历与目标岗位的匹配度，强调"来了能直接上手、少培养成本"。可点明相关年限或代表项目，语气偏专业、稳重。`;
    case 'parttime':
      return `\n【兼职策略】突出时间灵活、可兼顾，主动说明可投入的时段或强度（如"周末/晚间可投入""每周可保证 X 小时"）。强调交付靠谱，不影响主业。`;
    case 'intern':
      return `\n【实习策略】突出学习意愿、相关课程/项目经历、可尽快到岗。语气可稍活泼、真诚，强调"愿意学、上手快"，不必强行装资深。`;
    default:
      return '';
  }
}

const IDENTITY_LABEL: Record<IdentityType, string> = {
  fulltime: '全职',
  parttime: '兼职',
  intern: '实习',
};

/** 组装发给模型的用户提示词（自然语言，含岗位与候选人信息）
 *  @param userInstruction 用户自定义指令；非空时禁止称呼规则放宽（仅禁"张总/李经理"具体人名）
 */
export function buildD2UserPrompt(
  job: JobBrief,
  resume: ResumeFacts,
  lastViolation?: string,
  userInstruction?: string,
): string {
  const label = IDENTITY_LABEL[resume.identity_type] ?? resume.identity_type;
  const highlights =
    resume.highlights && resume.highlights.length
      ? `亮点：\n${resume.highlights.map((h) => `- ${h}`).join('\n')}\n`
      : '';
  const fixHint = lastViolation
    ? `\n【上次生成的问题，本次必须避免】${lastViolation}\n`
    : '';

  // 2026-08-24：用户自定义指令存在时，把"禁止以您好开头"这条放宽。
  // 用户指令注入了 system 提示词，但 LLM 在 user 提示词里仍被这条死规则反向锚定——两个地方都
  // 写才能彻底解绑。注意保留"张总/李经理"具体人名的禁止（这是 SAFETY 不可破）。
  const hasUser = !!(userInstruction && userInstruction.trim());
  const openerRule = hasUser
    ? '- 直接输出开场白正文，遵守上方「用户附加要求」。仅禁止以"张总""李经理""王哥"等具体人名/职务称呼开头。'
    : '- 严格不超过 300 字，禁止以"您好""你好""Hi""Hello""张总""李经理"等任何称呼开头，结尾引导回复。';

  return `请为以下候选人给这个岗位写一段开场白。

【岗位】
职位：${job.job_title}
公司：${job.company_name}
薪资：${job.salary_range}
城市：${job.city}
JD 描述：${job.jd_text}

【候选人（身份：${label}）】
简历摘要：${resume.summary}
${highlights}${fixHint}
【要求】
- 直接输出开场白正文本身，不要任何解释、不要外层引号、不要 JSON。
- 必须包含 1-2 个「JD 技能 → 简历经历」的具体映射，禁止编造。
${openerRule}`;
}
