// ============================================================================
// providers/anthropic.ts —— Anthropic 协议（含 vision 的 source.base64 格式）
// ============================================================================
import { BaseProvider, normalizeBase, type ChatMessage, type ImageInput, type ResolvedOpts } from '../adapter';

export class AnthropicProvider extends BaseProvider {
  endpoint(): string {
    const base = normalizeBase(this.cfg.baseUrl);
    if (base.includes('/messages')) return base;
    return base.endsWith('/v1') ? `${base}/messages` : `${base}/v1/messages`;
  }

  headers(): Record<string, string> {
    const h: Record<string, string> = {
      'Content-Type': 'application/json',
      'anthropic-version': '2023-06-01',
    };
    h['x-api-key'] = this.cfg.apiKey;
    if (this.cfg.customHeaders) Object.assign(h, this.cfg.customHeaders);
    return h;
  }

  buildBody(messages: ChatMessage[], o: ResolvedOpts, image?: ImageInput): unknown {
    const system = messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n');
    const msgs = messages
      .filter((m) => m.role !== 'system')
      .map((m) => ({ role: m.role, content: m.content }));
    const body: any = {
      model: this.cfg.model,
      max_tokens: o.maxTokens,
      temperature: o.temperature,
      messages: msgs,
    };
    if (system) body.system = system;

    if (image && this.cfg.supportsVision) {
      const last = body.messages[body.messages.length - 1];
      last.content = [
        { type: 'text', text: last.content },
        {
          type: 'image',
          source: {
            type: 'base64',
            media_type: image.mime,
            data: image.base64,
          },
        },
      ];
    }
    return body;
  }

  parse(data: any): string {
    const c = data?.content;
    if (typeof c === 'string') return c;
    if (Array.isArray(c)) return c.map((x: any) => x?.text ?? '').join('');
    return '';
  }
}
