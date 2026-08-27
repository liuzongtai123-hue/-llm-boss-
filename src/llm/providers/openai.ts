// ============================================================================
// providers/openai.ts —— OpenAI 兼容协议（含 vision 的 image_url 格式）
// 绝大多数国内/海外网关（DeepSeek / OpenAI / 通义 /  moonshot 等）都兼容此协议。
// ============================================================================
import { BaseProvider, normalizeBase, type ChatMessage, type ImageInput, type ResolvedOpts } from '../adapter';
import { shouldDisableThinking } from '../model-caps';

export class OpenAIProvider extends BaseProvider {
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
    const msgs: any[] = messages.map((m) => ({ role: m.role, content: m.content }));
    if (image && this.cfg.supportsVision) {
      const last = msgs[msgs.length - 1];
      // 图片放在 content 数组第一位：豆包/Ark 视觉模型要求图片在文本之前，否则可能超时/忽略图片。
      // OpenAI 兼容网关通常不强制顺序，因此统一前置是安全且兼容性更好的做法。
      last.content = [
        { type: 'image_url', image_url: { url: `data:${image.mime};base64,${image.base64}` } },
        { type: 'text', text: typeof last.content === 'string' ? last.content : '' },
      ];
    }
    const body: any = {
      model: this.cfg.model,
      messages: msgs,
      max_tokens: o.maxTokens,
      temperature: o.temperature,
    };
    // 推理型模型（GLM-4.6V 系列/豆包等）默认开启深度思考，会拖慢生成、易触发请求超时。
    // 这些模型支持顶层 thinking={"type":"disabled"} 关闭思考链，直接注入；
    // 若用户已在配置里显式设置则不覆盖。
    if (shouldDisableThinking(this.cfg.model) && !body.thinking) {
      body.thinking = { type: 'disabled' };
    }
    return body;
  }

  parse(data: any): string {
    // 智谱 glm-4v-flash 等 OpenAI 兼容网关：choices[].message.content 恒为字符串。
    // 但部分中转网关 / 代理会把 content 返回成多模态数组，或完全缺失，
    // 这里统一提取为纯文本，保证下游（OutputParser / 决策节点）拿到的始终是字符串。
    const msg = data?.choices?.[0]?.message;
    if (!msg) return '';
    const c = msg.content;
    if (typeof c === 'string') return c;
    if (Array.isArray(c)) {
      // 多模态 content 块：如 [{type:'image_url',...},{type:'text',text:'...'}]
      const parts = c
        .map((x: unknown) => {
          if (typeof x === 'string') return x;
          const o = x as { text?: unknown };
          return typeof o?.text === 'string' ? o.text : '';
        })
        .join('');
      if (parts.trim()) return parts;
    }
    // content 缺失/为空：兜底取 reasoning_content（部分 OpenAI 兼容模型把正文放这里）
    if (typeof msg.reasoning_content === 'string' && msg.reasoning_content.trim()) {
      return msg.reasoning_content;
    }
    return '';
  }
}
