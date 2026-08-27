// ============================================================================
// providers.test.ts —— Anthropic / Custom 协议请求体构造与解析（阶段 12 补测）
// ============================================================================
import { describe, it, expect, vi, afterEach } from 'vitest';
import { AnthropicProvider } from './anthropic';
import { CustomProvider } from './custom';
import type { RuntimeLLM, ChatMessage } from '../adapter';

function rt(overrides: Partial<RuntimeLLM> = {}): RuntimeLLM {
  return {
    protocol: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    apiKey: 'k',
    model: 'claude-3',
    supportsVision: true,
    temperature: 0.2,
    maxTokens: 500,
    timeoutMs: 1000,
    ...overrides,
  };
}

/** mock 全局 fetch：捕获请求体，按队列返回响应 */
function mockFetch(responses: Array<{ status: number; body: unknown }>) {
  const calls: Array<{ url: string; headers: Record<string, string>; body: unknown }> = [];
  let i = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body ?? '{}'));
    calls.push({ url, headers: (init.headers as Record<string, string>) ?? {}, body });
    const r = responses[Math.min(i, responses.length - 1)];
    i += 1;
    return {
      ok: r.status < 400,
      status: r.status,
      json: async () => r.body,
      text: async () => JSON.stringify(r.body),
    } as Response;
  }));
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

const MSGS: ChatMessage[] = [
  { role: 'system', content: '你是助手' },
  { role: 'user', content: '你好' },
];

describe('AnthropicProvider', () => {
  it('endpoint：baseUrl 无 /messages 时补 /v1/messages；已含 /messages 不重复', () => {
    const p = new AnthropicProvider(rt());
    expect(p.endpoint()).toBe('https://api.anthropic.com/v1/messages');
    const p2 = new AnthropicProvider(rt({ baseUrl: 'https://a.com/v1' }));
    expect(p2.endpoint()).toBe('https://a.com/v1/messages');
    const p3 = new AnthropicProvider(rt({ baseUrl: 'https://a.com/v1/messages' }));
    expect(p3.endpoint()).toBe('https://a.com/v1/messages');
  });

  it('headers：x-api-key + anthropic-version + 自定义头合并', () => {
    const p = new AnthropicProvider(rt({ customHeaders: { 'X-Extra': '1' } }));
    const h = p.headers();
    expect(h['x-api-key']).toBe('k');
    expect(h['anthropic-version']).toBe('2023-06-01');
    expect(h['X-Extra']).toBe('1');
  });

  it('buildBody：system 拆出 + messages 过滤 + max_tokens/temperature', () => {
    const p = new AnthropicProvider(rt());
    const body = p.buildBody(MSGS, { temperature: 0.2, maxTokens: 500, timeoutMs: 1000 }) as any;
    expect(body.system).toBe('你是助手');
    expect(body.messages).toEqual([{ role: 'user', content: '你好' }]);
    expect(body.max_tokens).toBe(500);
    expect(body.temperature).toBe(0.2);
    expect(body.model).toBe('claude-3');
  });

  it('buildBody 带图：content 数组含 image.source.base64（vision 开启）', () => {
    const p = new AnthropicProvider(rt());
    const body = p.buildBody(MSGS, { temperature: 0, maxTokens: 10, timeoutMs: 100 }, { mime: 'image/jpeg', base64: 'AAA' }) as any;
    const last = body.messages[0].content as any[];
    expect(last[0]).toEqual({ type: 'text', text: '你好' });
    expect(last[1]).toMatchObject({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'AAA' } });
  });

  it('parse：字符串 content / 数组 content / 空', () => {
    const p = new AnthropicProvider(rt());
    expect(p.parse({ content: 'hi' })).toBe('hi');
    expect(p.parse({ content: [{ text: 'a' }, { text: 'b' }] })).toBe('ab');
    expect(p.parse({ content: [{ type: 'image' }] })).toBe('');
    expect(p.parse({})).toBe('');
  });

  it('generate 全链路：fetch 被调用且返回文本', async () => {
    const calls = mockFetch([{ status: 200, body: { content: '你好，候选人' } }]);
    const p = new AnthropicProvider(rt());
    const out = await p.generate(MSGS, { maxTokens: 100 });
    expect(out).toBe('你好，候选人');
    expect(calls[0].url).toBe('https://api.anthropic.com/v1/messages');
    expect((calls[0].body as any).model).toBe('claude-3');
  });

  it('generate 非 2xx → 抛 LLMError 带状态码与脱敏 URL', async () => {
    mockFetch([{ status: 401, body: { error: { message: 'invalid key' } } }]);
    const p = new AnthropicProvider(rt({ apiKey: 'SECRET' }));
    await expect(p.generate(MSGS)).rejects.toMatchObject({ status: 401 });
    await expect(p.generate(MSGS)).rejects.toThrow(/无效|401/);
  });
});

describe('CustomProvider', () => {
  it('endpoint：无 /chat/completions 时补', () => {
    const p = new CustomProvider(rt({ protocol: 'custom', baseUrl: 'https://g.com/v1' }));
    expect(p.endpoint()).toBe('https://g.com/v1/chat/completions');
    const p2 = new CustomProvider(rt({ protocol: 'custom', baseUrl: 'https://g.com/v1/chat/completions' }));
    expect(p2.endpoint()).toBe('https://g.com/v1/chat/completions');
  });

  it('headers：Bearer + 自定义头', () => {
    const p = new CustomProvider(rt({ protocol: 'custom', customHeaders: { 'X-A': '1' } }));
    expect(p.headers()).toMatchObject({ Authorization: 'Bearer k', 'X-A': '1' });
  });

  it('buildBody：默认 OpenAI 兼容结构', () => {
    const p = new CustomProvider(rt({ protocol: 'custom' }));
    const body = p.buildBody(MSGS, { temperature: 0.1, maxTokens: 200, timeoutMs: 100 }) as any;
    expect(body.model).toBe('claude-3');
    expect(body.messages).toEqual([
      { role: 'system', content: '你是助手' },
      { role: 'user', content: '你好' },
    ]);
    expect(body.max_tokens).toBe(200);
  });

  it('buildBody 带图：image_url 在 content 第一位（豆包/Ark 要求）', () => {
    const p = new CustomProvider(rt({ protocol: 'custom' }));
    const body = p.buildBody(MSGS, { temperature: 0, maxTokens: 10, timeoutMs: 100 }, { mime: 'image/jpeg', base64: 'BBB' }) as any;
    const last = body.messages[1].content as any[];
    expect(last[0]).toEqual({ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,BBB' } });
    expect(last[1]).toEqual({ type: 'text', text: '你好' });
  });

  it('buildBody：customBodyTemplate 深合并覆盖默认字段', () => {
    const p = new CustomProvider(
      rt({ protocol: 'custom', customBodyTemplate: { max_tokens: 999, extra: { a: 1 }, messages: [{ role: 'user', content: 'override' }] } }),
    );
    const body = p.buildBody(MSGS, { temperature: 0, maxTokens: 200, timeoutMs: 100 }) as any;
    expect(body.max_tokens).toBe(999);
    expect(body.extra).toEqual({ a: 1 });
    expect(body.messages).toEqual([{ role: 'user', content: 'override' }]);
  });

  it('推理型模型（glm-4.6v-flash）自动注入 thinking disabled', () => {
    const p = new CustomProvider(rt({ protocol: 'custom', model: 'glm-4.6v-flash' }));
    const body = p.buildBody(MSGS, { temperature: 0.1, maxTokens: 200, timeoutMs: 100 }) as any;
    expect(body.thinking).toEqual({ type: 'disabled' });
  });

  it('用户在 customBodyTemplate 显式设 thinking 时不被自动注入覆盖', () => {
    const p = new CustomProvider(
      rt({ protocol: 'custom', model: 'glm-4.6v-flash', customBodyTemplate: { thinking: { type: 'enabled' } } }),
    );
    const body = p.buildBody(MSGS, { temperature: 0.1, maxTokens: 200, timeoutMs: 100 }) as any;
    expect(body.thinking).toEqual({ type: 'enabled' });
  });

  it('parse：choices/content/text/数组 content 多格式兼容', () => {
    const p = new CustomProvider(rt({ protocol: 'custom' }));
    expect(p.parse({ choices: [{ message: { content: 'x' } }] })).toBe('x');
    expect(p.parse({ content: 'y' })).toBe('y');
    expect(p.parse({ text: 'z' })).toBe('z');
    expect(p.parse({ content: [{ text: 'a' }, { text: 'b' }] })).toBe('ab');
    expect(p.parse({})).toBe('');
  });

  it('generateWithImage 全链路：图片前置 + 返回文本', async () => {
    const calls = mockFetch([{ status: 200, body: { choices: [{ message: { content: 'ok' } }] } }]);
    const p = new CustomProvider(rt({ protocol: 'custom' }));
    const out = await p.generateWithImage(MSGS, { mime: 'image/png', base64: 'CCC' }, { maxTokens: 50 });
    expect(out).toBe('ok');
    const sentBody = calls[0].body as any;
    expect((sentBody.messages[1].content as any[])[0].type).toBe('image_url');
  });
});
