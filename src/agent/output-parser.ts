// ============================================================================
// output-parser.ts —— 结构化输出三级兜底解析（铁律 A6）
//
// LLM 吐 JSON 永远不能假设成功。三级兜底：
//   级别 1：直接 JSON.parse
//   级别 2：markdown ```json 代码块 / ``` 代码块
//   级别 3：抓第一个 { 到最后一个 }（容忍前后有解释文字）
// 三级都失败 → 抛 LLMParseError（携带原始输出）。
//
// 注意：这是决策层解析 LLM 输出的唯一入口，禁止在别处裸 JSON.parse 模型输出。
// ============================================================================
import { LLMParseError } from './errors';

export class OutputParser {
  /** 解析 LLM 文本输出为结构化对象 T；失败抛 LLMParseError */
  parse<T>(response: string): T {
    if (typeof response !== 'string' || response.length === 0) {
      throw new LLMParseError('LLM 返回为空', response ?? '');
    }

    // 级别 1：直接 parse
    try {
      return JSON.parse(response) as T;
    } catch {
      /* 继续降级 */
    }

    // 级别 2：markdown 代码块（```json ... ``` 或 ``` ... ```）
    const fenced = response.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced) {
      try {
        return JSON.parse(fenced[1].trim()) as T;
      } catch {
        /* 继续降级 */
      }
    }

    // 级别 3：抓第一个 { 到最后一个 }（容忍前缀「好的，以下是结果：」之类）
    const first = response.indexOf('{');
    const last = response.lastIndexOf('}');
    if (first !== -1 && last > first) {
      const slice = response.slice(first, last + 1);
      try {
        return JSON.parse(slice) as T;
      } catch {
        /* 继续降级 */
      }
    }

    // 级别 4：多个独立 JSON 对象平铺（如智谱 glm-4v-flash 逐岗位各输出一个
    // {"job_index":...} 对象，没有统一包成 {"results":[...]}）。逐个提取 {} 块解析，
    // 全部成功则：单块 → 直接返回该对象；多块 → 返回对象数组（由决策节点归一化）。
    // 注意：仅在前三级全失败后才走到这里，不会破坏正常单 JSON 的解析。
    const blocks: unknown[] = [];
    const blockRe = /\{[\s\S]*?\}/g;
    let blockMatch: RegExpExecArray | null;
    let blockCount = 0;
    while ((blockMatch = blockRe.exec(response)) !== null) {
      blockCount++;
      try {
        blocks.push(JSON.parse(blockMatch[0]));
      } catch {
        blocks.length = 0;
        break;
      }
    }
    if (blocks.length === 1) {
      return blocks[0] as T;
    }
    if (blocks.length > 1) {
      return blocks as T;
    }

    throw new LLMParseError('无法从 LLM 输出中解析出 JSON（四级兜底均失败）', response);
  }
}
