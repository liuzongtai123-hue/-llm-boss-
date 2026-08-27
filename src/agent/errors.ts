// ============================================================================
// errors.ts —— 决策层专属错误类型
//
// 与 llm/adapter.ts 的 LLMError / LLMUnavailableError 区分：
//  - LLMParseError：LLM 返回了，但 JSON 解析失败（A6 三级兜底都救不回来）
//  - LLMContractError：JSON 解析成功，但结构不满足契约（如 D1 条数对不上）
// 两者都代表"大脑给出了不可用结论"，编排器应据此暂停任务、提示用户。
// ============================================================================

/** LLM 返回了文本，但无法解析为合法 JSON（三级兜底全部失败） */
export class LLMParseError extends Error {
  /** 原始 LLM 输出，便于排查到底是模型抽风还是提示词问题 */
  raw: string;
  constructor(message: string, raw: string) {
    super(message);
    this.name = 'LLMParseError';
    this.raw = raw;
  }
}

/**
 * JSON 解析成功，但结构与契约不符。
 * 例：D1 期望 4 条结果，模型只回了 3 条；或必填字段缺失。
 * 这是"合约违约"，宁可抛错暂停，也绝不能静默用规则补一条（铁律 A3）。
 */
export class LLMContractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LLMContractError';
  }
}
