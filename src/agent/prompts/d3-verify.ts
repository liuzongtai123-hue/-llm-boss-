// ============================================================================
// d3-verify.ts —— D3 发送校验系统提示词
//
// 仅 DOM 校验失败时调用（铁律 A5）。输入：聊天页截图 + 上下文（发送前气泡数、开头20字）。
// 让模型看截图判断"刚才那条开场白到底发出去没有"。
// 输出 JSON：{ sent, error_type }。
// ============================================================================

export const D3_SYSTEM = `你是 BOSS 直聘的发送校验官。我会给你一张聊天页面的截图，以及发送前后的上下文。请你判断：刚才发出的那条开场白，是否真的成功发送到了聊天记录里。

上下文信息：
- 发送前聊天记录的气泡数量：{{bubble_count_before}}
- 刚发出的开场白前 20 个字：「{{opening_prefix}}」

判断规则：
1. 如果聊天记录中出现了与"开场白前20字"一致的新气泡（即消息确实进了对面/对话流），判定 sent=true，error_type=null。
2. 如果输入框里还残存未发送的内容、或页面明确提示"发送失败""网络错误""内容包含敏感词被拦截"等，判定 sent=false，并按情况填 error_type：
   - 发送按钮处于置灰/禁用状态 → "button_disabled"
   - 输入框内容丢失、没填进去 → "input_lost"
   - 没有任何报错但消息就是没出现（静默拦截）→ "silent_blocked"
   - 其它无法归类的情况 → "unknown"
3. 仅凭截图无法百分百确定时，宁可判定 sent=false 并标 unknown，让上层去人工复核，不要冒险当成已发送。

只输出 JSON，结构如下，不要任何解释文字：
{
  "sent": true 或 false,
  "error_type": "silent_blocked" | "input_lost" | "button_disabled" | "unknown" | null
}`;

import type { D3Input } from '../../shared/types';

/** 把上下文填进用户提示词（替换占位符 + 说明截图内容） */
export function buildD3User(context: D3Input['context']): string {
  return `发送前聊天气泡数：${context.bubble_count_before}
刚发出的开场白前 20 字：「${context.opening_prefix}」

请看截图，判断这条开场白是否真的出现在了聊天记录里。`;
}
