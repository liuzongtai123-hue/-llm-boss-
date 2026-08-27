// ============================================================================
// prompt-manager.ts —— 各决策节点提示词组装（PromptManager）
//
// 公共 JSON_ONLY 前缀：所有"输出必须是 JSON"的节点（D1/D3/D4/D5）都追加它。
// D2 输出是自然语言正文，不加 JSON_ONLY。
// 每个节点的系统/用户提示词独立成文件（src/agent/prompts/*），便于单独调优。
// ============================================================================
import type { D1Input, D2Input, D3Input, D4Input, D5Input, D6Input, D7Input } from '../shared/types';
import { D1_SYSTEM } from './prompts/d1-screen';
import { D2_SYSTEM, buildD2System, identityStrategy, buildD2UserPrompt } from './prompts/d2-opening';
import { D3_SYSTEM, buildD3User } from './prompts/d3-verify';
import { D4_SYSTEM } from './prompts/d4-anomaly';
import { D5_SYSTEM } from './prompts/d5-tag';
import { D7_SYSTEM } from './prompts/d7-locate-section';
import { D6_SYSTEM } from './prompts/d6-page';

/** 公共前缀：强制只输出 JSON（D1/D3/D4/D5 用）。注意末尾换行，拼接在系统提示词后。 */
export const JSON_ONLY =
  '\n你必须只输出合法 JSON，不要输出任何解释、前言、markdown 代码块标记或多余文字。直接以 { 开头。';

export interface BuiltPrompt {
  system: string;
  user: string;
}

export class PromptManager {
  /** D1 岗位筛选（批量，纯文本 + 可选薪资截图视觉通道，只输出 JSON） */
  buildD1(input: D1Input): BuiltPrompt {
    // salary_screenshots 是 base64 图片，不放进 JSON 文本（token 爆炸）；走视觉通道单传
    const { salary_screenshots: _sc, ...rest } = input;
    return {
      system: D1_SYSTEM + JSON_ONLY,
      // 紧凑 JSON 即可，模型解析无压力；jd_text 已含在 jobs 内
      user: JSON.stringify(rest),
    };
  }

  /** D2 开场白（纯文本，自然语言正文，不加 JSON_ONLY）
   *
   * 2026-08-24 二次修复（用户实测首版修复仍无效）：
   * 把 userInstruction 挪到系统提示词**最前面**，并用 buildD2System 函数让 STYLE 规则
   * 在有指令时被剔除（之前只是末尾追加 + 写"优先级最高"注释，LLM 仍偏向遵守更靠前的硬约束）。
   *
   *  @param userInstruction 用户自定义生成指令（配置中心 AI 模式的 opening_instruction），
   *                          非空时 STYLE 规则被剔除（用户指令即 STYLE 源），SAFETY 规则保留
   *  @param lastViolation 上次生成的不合规原因，非空时追加到用户提示词要求本次避免 */
  buildD2(
    job: D2Input['job'],
    resume: D2Input['resume_facts'],
    userInstruction?: string,
    lastViolation?: string,
  ): BuiltPrompt {
    const userInstr = userInstruction?.trim();

    // 系统提示词 = [用户指令（最高优先级）] + [buildD2System（SAFETY + 可选 STYLE）]
    let system = '';
    if (userInstr) {
      // 把用户指令放在**最前面**——LLM 第一眼看到的就是它。
      // 用 🎯 emoji + 明确优先级标注 + "覆盖范围"声明三件套，比注释式的"优先级最高"可靠。
      system +=
        `🎯【用户附加要求——最高优先级，覆盖下方 STYLE 规则（E/F/G/H/I）】\n` +
        `${userInstr}\n` +
        `说明：以上要求覆盖 STYLE 部分；下方 SAFETY 规则（A ≤300字 / B JD 映射 / C 禁编造 / D 禁具体人名）仍须遵守。\n` +
        `---\n`;
    }
    // buildD2System 内部：有 userInstruction 时不输出 STYLE 规则（避免与上方用户指令打架）
    system += buildD2System(resume.identity_type, userInstr);

    return {
      system,
      user: buildD2UserPrompt(job, resume, lastViolation, userInstr),
    };
  }

  /** D3 发送校验（截图 + 上下文文本，只输出 JSON） */
  buildD3(context: D3Input['context']): BuiltPrompt {
    return {
      system: D3_SYSTEM + JSON_ONLY,
      user: buildD3User(context),
    };
  }

  /** D4 异常检测（截图 + 信号文本，只输出 JSON） */
  buildD4(signal: string): BuiltPrompt {
    return {
      system: D4_SYSTEM + JSON_ONLY,
      user: `规则预检信号：${signal}\n请看截图，判断是否为真实风控。`,
    };
  }

  /** D5 标签切换（纯文本，只输出 JSON） */
  buildD5(input: D5Input): BuiltPrompt {
    return {
      system: D5_SYSTEM + JSON_ONLY,
      user: JSON.stringify(input),
    };
  }

  /** D6 页面操作决策（LLM 决定"点哪里、怎么点"，只输出 JSON） */
  buildD6(input: D6Input): BuiltPrompt {
    const snapshotText = input.snapshot
      .map((s) => `[${s.index}] ${s.text}(${s.tag}${s.selected ? ', 已选中' : ''})`)
      .join('\n');
    const user = [
      `当前目标：${input.goal}`,
      `当前步骤：${input.step}/8`,
      `页面可交互元素快照：\n${snapshotText || '（空）'}`,
      `之前几步：${input.history.length ? input.history.join(' → ') : '（无）'}`,
    ].join('\n');
    return {
      system: D6_SYSTEM + JSON_ONLY,
      user,
    };
  }

  /** D7 分区标签视觉定位（截图 + 视觉模型，纯 LLM 决策，只输出 JSON） */
  buildD7(input: D7Input): BuiltPrompt {
    return {
      system: D7_SYSTEM + JSON_ONLY,
      user: JSON.stringify({
        current_tag: input.current_tag ?? null,
        switched_tags: input.switched_tags ?? [],
        confirm_only: input.confirm_only ?? false,
        hint:
          input.hint ??
          '用户的分区标签都是自定义名称（即求职意向里的具体方向，每个用户都不同），页面上没有"推荐职位/期望职位"这类固定按钮——那只是用户对"求职意向分类"的统称。请你看截图认读真实标签文字并给出坐标，代码完全按你的坐标点击，不做任何业务判断。',
      }),
    };
  }
}
