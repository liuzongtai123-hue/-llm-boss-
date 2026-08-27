// ============================================================================
// providers/custom.ts —— 自定义协议
//
// 设计：默认按 OpenAI 兼容结构构造请求体（model / messages / max_tokens / temperature），
// 若用户在配置中提供了 customBodyTemplate（JSON 对象），则将其与默认体做**深合并**，
// 模板字段优先级更高——这样既兼容绝大多数网关，又允许用户完全自定义请求体
// （如替换字段名、追加自定义参数、改用不同 messages 结构）。
//
// 视觉：默认采用 OpenAI 兼容的 image_url 格式（多数自定义网关也是 OpenAI 兼容）。
// ============================================================================
import { BaseProvider, normalizeBase, type ChatMessage, type ImageInput, type ResolvedOpts } from '../adapter';
import { shouldDisableThinking } from '../model-caps';

/** 深合并：以 dest 为基底，src 的字段覆盖 dest（src 优先）。数组按叶子处理。 */
function deepMerge(dest: any, src: any): any {
  if (!src || typeof src !== 'object' || Array.isArray(src)) return src;
  const out = Array.isArray(dest) ? [...dest] : { ...dest };
  for (const k of Object.keys(src)) {
    const sv = src[k];
    const dv = out[k];
    if (
      sv &&
      typeof sv === 'object' &&
      !Array.isArray(sv) &&
      dv &&
      typeof dv === 'object' &&
      !Array.isArray(dv)
    ) {
      out[k] = deepMerge(dv, sv);
    } else {
      out[k] = sv;
    }
  }
  return out;
}

export class CustomProvider extends BaseProvider {
  endpoint(): string {
    const base = normalizeBase(this.cfg.baseUrl);
    if (base.includes('/chat/completions')) return base;
    return `${base}/chat/completions`;
  }

  headers(): Record<string, string> {
    const h: Record<string, string> = { 'Content-Type': 'application/json' };
    h['Authorization'] = `Bearer ${this.cfg.apiKey}`;
    if (this.cfg.customHeaders) Object.assign(h, this.cfg.customHeaders);
    return h;
  }

  buildBody(messages: ChatMessage[], o: ResolvedOpts, image?: ImageInput): unknown {
    const base: any = {
      model: this.cfg.model,
      messages: messages.map((m) => ({ role: m.role, content: m.content })),
      max_tokens: o.maxTokens,
      temperature: o.temperature,
    };
    if (image && this.cfg.supportsVision) {
      const msgs = base.messages as any[];
      const last = msgs[msgs.length - 1];
      // 图片放在 content 数组第一位：豆包/Ark 视觉模型要求图片在文本之前，否则可能超时/忽略图片。
      last.content = [
        { type: 'image_url', image_url: { url: `data:${image.mime};base64,${image.base64}` } },
        { type: 'text', text: last.content },
      ];
    }

    // 推理型模型（GLM-4.6V 系列/豆包等）默认开启深度思考，会拖慢生成、易触发请求超时。
    // 这里注入到底层 base；若用户在 customBodyTemplate 显式设了 thinking，深合并后用户优先。
    if (shouldDisableThinking(this.cfg.model) && !base.thinking) {
      base.thinking = { type: 'disabled' };
    }

    const tpl = this.cfg.customBodyTemplate;
    if (tpl && typeof tpl === 'object' && !Array.isArray(tpl)) {
      return deepMerge(base, tpl); // 模板覆盖默认 OpenAI 兼容字段
    }
    return base;
  }

  parse(data: any): string {
    // 自定义网关返回结构各异，尽力兼容常见格式
    if (data?.choices?.[0]?.message?.content) return data.choices[0].message.content;
    if (typeof data?.content === 'string') return data.content;
    if (typeof data?.text === 'string') return data.text;
    if (Array.isArray(data?.content)) return data.content.map((x: any) => x?.text ?? '').join('');
    return '';
  }
}
