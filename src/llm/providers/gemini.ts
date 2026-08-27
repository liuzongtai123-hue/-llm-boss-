// ============================================================================
// providers/gemini.ts —— Google Gemini 原生协议（generateContent）
//
// 与 OpenAI 兼容层不同，这里直接调用 Gemini 原生端点：
//   POST https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent?key={key}
// 视觉输入使用 inlineData（base64）。
// ============================================================================
import { BaseProvider, normalizeBase, type ChatMessage, type ImageInput, type ResolvedOpts } from '../adapter';

export const GEMINI_DEFAULT_BASE = 'https://generativelanguage.googleapis.com/v1beta';

export class GeminiProvider extends BaseProvider {
  endpoint(): string {
    const base = normalizeBase(this.cfg.baseUrl) || GEMINI_DEFAULT_BASE;
    // 支持用户自定义 base（如地区化 endpoint），但默认走官方地址
    const model = encodeURIComponent(this.cfg.model);
    return `${base}/models/${model}:generateContent?key=${encodeURIComponent(this.cfg.apiKey)}`;
  }

  headers(): Record<string, string> {
    const h: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.cfg.customHeaders) Object.assign(h, this.cfg.customHeaders);
    return h;
  }

  buildBody(messages: ChatMessage[], o: ResolvedOpts, image?: ImageInput): unknown {
    const systemText = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
    const userParts: any[] = messages
      .filter((m) => m.role === 'user')
      .map((m) => ({ text: m.content }));

    // Gemini 的 contents[0] 就是用户输入；image 放在最后一条 user 消息里
    const contents: any[] = [];
    if (userParts.length > 0) {
      const lastParts = [...userParts];
      if (image && this.cfg.supportsVision) {
        lastParts.push({
          inlineData: {
            mimeType: image.mime,
            data: image.base64,
          },
        });
      }
      contents.push({ role: 'user', parts: lastParts });
    }

    const body: any = {
      contents,
      generationConfig: {
        maxOutputTokens: o.maxTokens,
        temperature: o.temperature,
      },
    };
    if (systemText) {
      body.systemInstruction = { parts: [{ text: systemText }] };
    }
    return body;
  }

  parse(data: any): string {
    const parts = data?.candidates?.[0]?.content?.parts;
    if (!Array.isArray(parts)) return '';
    return parts.map((p: any) => (typeof p.text === 'string' ? p.text : '')).join('');
  }
}
