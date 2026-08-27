// ============================================================================
// model-caps.ts —— 已知模型的接口硬上限速查表（仅装"上限低、要小心"的）
//
// 为什么需要：
//   - 不同 LLM 平台对 max_tokens 的接口硬顶差异巨大（GLM-4V-Flash=1024，
//     Claude Sonnet=8192，o1 偶尔被砍半）。决策节点（D1 视觉调用、D5/6/7）经常
//     自行写死较大的 maxTokens，配置页设的 maxTokens 也可能超过接口上限。
//   - 一旦超过，网关会比对图像更快地先校验 max_tokens，直接返回 400，
//     让用户错以为"模型没收到图片"——其实根本没走到图像解析。
//
// 职责：
//   1. getModelCap(model) → 命中已知名单返回硬上限 + 人类可读备注，否则 null
//   2. clampMaxTokens(requested, model) → 必要时把 maxTokens 压回上限并说明
//
// 不在此处列出的模型视为「无已知上限」，由调用方按自己的 maxTokens 直传。
// ============================================================================

export interface ModelCap {
  /** 服务端硬上限（max_tokens 字段的最大可接受值） */
  max_tokens: number;
  /** 人类可读说明，会被配置页用以提示用户 */
  note: string;
}

/**
 * 按模型名查接口硬上限。
 * - 不区分大小写；
 * - 命中返回 ModelCap；未知返回 null（表示"不裁，由 LLM 自己拒"）。
 *
 * 数据来源：在 GLM/智谱控制台 → API 文档；Claude/OpenAI 在各自文档可查。
 * 新模型上线时补一行即可。
 */
export function getModelCap(modelName: string): ModelCap | null {
  const m = (modelName || '').toLowerCase().trim();
  if (!m) return null;

  // 智谱 GLM-4V 视觉系列（用户在用 glm-4v-flash）
  // 真实名称必须是官方文档列出的字面值；填错（包括末尾少个 x）网关直接 400。
  if (m === 'glm-4v-flash') return { max_tokens: 1024, note: '智谱 GLM-4V-Flash 接口上限 1024 tokens' };
  if (m === 'glm-4v-plus-0111') return { max_tokens: 8192, note: '智谱 GLM-4V-Plus-0111 接口上限 8192 tokens' };
  // 兼容历史别名
  if (m === 'glm-4v-plus' || m === 'glm-4v') return { max_tokens: 1024, note: '智谱 GLM-4V 系列接口上限 1024 tokens' };

  // 智谱 GLM-4.6v 视觉推理系列（128K 上下文，32K 输出，可开关思考模式）
  // 真实存在的免费档，替代之前误推的不存在的 glm-4.1v-thinking-flash。
  if (m === 'glm-4.6v' || m === 'glm-4.6v-flash' || m === 'glm-4.6v-flashx') {
    return { max_tokens: 32768, note: '智谱 GLM-4.6V 系列接口上限 32768 tokens' };
  }

  // 智谱 GLM-4.5v 视觉推理系列（16K 输出）
  if (m === 'glm-4.5v') return { max_tokens: 16384, note: '智谱 GLM-4.5V 接口上限 16384 tokens' };

  // 智谱 GLM-4.1v 思考系列（官方名为 glm-4.1v-thinking-flashx，末尾有 x）
  if (m === 'glm-4.1v-thinking-flashx') {
    return { max_tokens: 16384, note: '智谱 GLM-4.1V-Thinking-FlashX 接口上限 16384 tokens' };
  }
  // 兼容拼写错误：之前误推的 glm-4.1v-thinking-flash 实际不存在，落到这里给出提示，
  // 但仍按 GLM-4.1V-Thinking-FlashX 的上限裁剪，避免请求体被 400 拒。
  if (m === 'glm-4.1v-thinking-flash') {
    return {
      max_tokens: 16384,
      note: '⚠️ glm-4.1v-thinking-flash 不存在，正确名称是 glm-4.1v-thinking-flashx（末尾带 x）；已按正确名上限裁剪，请到配置页修正',
    };
  }

  // 智谱 GLM-4 文本系列（不同模型上限不同）
  if (m === 'glm-4-flash') return { max_tokens: 4096, note: '智谱 GLM-4-Flash 接口上限 4096 tokens' };
  if (m.startsWith('glm-4-')) return { max_tokens: 8192, note: '智谱 GLM-4 系列接口上限 8192 tokens' };

  // 火山方舟 Doubao-Seed 视觉/推理系列 —— 用户机器上**唯一真机验证可完整跑通**的模型
  // （doubao-seed-2-1-turbo-260628，实测 12 岗 / 真实发送成功 1 / 0 失败）。
  // 它是推理型模型：必须配「协议=自定义 + 自定义请求体 {"thinking":{"type":"disabled"}}」
  // 关掉思维链，否则 D1 响应 >50s 触发超时。模型名带日期后缀、大小写敏感，填错即 404。
  if (m === 'doubao-seed-2-1-turbo-260628') {
    return { max_tokens: 8192, note: '火山方舟 Doubao-Seed-2.1 接口上限 8192；需 custom 协议 + thinking disabled，否则超时' };
  }
  // 用户口语写法（漏日期后缀）兼容：提示正确名后仍按 8192 裁剪，避免请求体被 400 拒
  if (m === 'doubao-seed-2.1-turbo' || m === 'doubao-seed-2-1-turbo') {
    return {
      max_tokens: 8192,
      note: '⚠️ 正确模型名是 doubao-seed-2-1-turbo-260628（带日期后缀）；已按 8192 上限裁剪，请到配置页修正',
    };
  }

  // 本地 Ollama 开源视觉模型（qwen2.5vl 系列）—— 唯一「真·永久免费」路径：
  // 模型在本机运行，无商业配额、无到期、无速率上限。需本机安装并运行 Ollama，
  // 插件 Base URL 指向 http://127.0.0.1:11434/v1（自定义/OpenAI 兼容协议）。
  // Ollama 不校验 API Key，填任意占位串即可（如 "ollama"）。
  // 视觉/JSON 能力：Qwen2.5-VL 以严格遵守格式著称，7B 能跑、32B 更稳（需更大显存）。
  if (m.startsWith('qwen2.5vl')) {
    return {
      max_tokens: 8192,
      note: '本地 Ollama Qwen2.5-VL：本机运行、永久免费、无配额；需 Base URL=http://127.0.0.1:11434/v1 且本机 Ollama 已启动；API Key 填任意占位串',
    };
  }

  return null;
}

/**
 * 判断模型是否为「默认开启深度思考」的推理型模型。
 * GLM-4.6V / GLM-4.5V / GLM-4.1V-thinking / 豆包 Seed 等推理模型默认开启思考链，
 * 会大幅拖慢生成、在 BOSS 这种一张图塞 5 岗 + 严格 JSON 的负载下极易触发插件请求超时
 * （默认 30s），连续 3 次超时即报「LLM 在 3 次重试后仍不可用」。
 * 这些模型支持顶层 `thinking: {"type":"disabled"}` 关闭思考链（智谱/火山方舟 OpenAI 兼容端点均确认）。
 *
 * 注意：本函数只负责「识别该不该关」，注入动作由 provider 的 buildBody 完成；
 * 若用户在 customBodyTemplate 里显式设了 thinking，深合并后用户优先（不会覆盖其选择）。
 */
export function shouldDisableThinking(modelName: string): boolean {
  const m = (modelName || '').toLowerCase().trim();
  if (!m) return false;
  const REASONING = [
    'glm-4.6v',
    'glm-4.6v-flash',
    'glm-4.6v-flashx',
    'glm-4.5v',
    'glm-4.1v-thinking-flashx',
    'glm-4.1v-thinking-flash',
    'doubao-seed-2-1-turbo-260628',
    'doubao-seed-2.1-turbo',
    'doubao-seed-2-1-turbo',
  ];
  return REASONING.includes(m);
}

export interface ClampResult {
  /** 实际可用的 maxTokens（已被服务端接受的合法值） */
  value: number;
  /** 是否被裁剪（true=被改小） */
  capped: boolean;
  /** 被削到的上限值（仅 capped=true 时有效） */
  cap?: number;
  /** 给用户的可读说明（仅 capped=true 时有效） */
  note?: string;
}

/**
 * 把请求侧的 maxTokens 压到该模型的接口硬上限内。
 * 未知模型 / 未超限 → 直传原值，不动分毫。
 */
export function clampMaxTokens(requested: number, modelName: string): ClampResult {
  const cap = getModelCap(modelName);
  if (cap && requested > cap.max_tokens) {
    return { value: cap.max_tokens, capped: true, cap: cap.max_tokens, note: cap.note };
  }
  return { value: requested, capped: false };
}
