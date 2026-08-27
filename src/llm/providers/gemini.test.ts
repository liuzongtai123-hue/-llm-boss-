import { describe, it, expect } from 'vitest';
import { GeminiProvider, GEMINI_DEFAULT_BASE } from './gemini';
import type { RuntimeLLM } from '../adapter';

function cfg(overrides?: Partial<RuntimeLLM>): RuntimeLLM {
  return {
    protocol: 'gemini',
    baseUrl: GEMINI_DEFAULT_BASE,
    apiKey: 'AQEDFAKEKEY',
    model: 'gemini-2.5-flash',
    supportsVision: true,
    temperature: 0.7,
    maxTokens: 800,
    timeoutMs: 30000,
    ...overrides,
  };
}

describe('GeminiProvider', () => {
  it('endpoint 使用默认官方地址并把 key 放到 query string', () => {
    const p = new GeminiProvider(cfg());
    expect(p.endpoint()).toBe(
      `${GEMINI_DEFAULT_BASE}/models/gemini-2.5-flash:generateContent?key=AQEDFAKEKEY`,
    );
  });

  it('endpoint 支持自定义 baseUrl', () => {
    const p = new GeminiProvider(cfg({ baseUrl: 'https://gemini.example.com/v1beta' }));
    expect(p.endpoint()).toBe(
      'https://gemini.example.com/v1beta/models/gemini-2.5-flash:generateContent?key=AQEDFAKEKEY',
    );
  });

  it('headers 只含 Content-Type，key 不放 header', () => {
    const p = new GeminiProvider(cfg());
    expect(p.headers()).toEqual({ 'Content-Type': 'application/json' });
  });

  it('buildBody 把 system 消息抽出为 systemInstruction', () => {
    const p = new GeminiProvider(cfg());
    const body = p.buildBody(
      [
        { role: 'system', content: '你是筛选助手' },
        { role: 'user', content: 'ping' },
      ],
      { temperature: 0.2, maxTokens: 16, timeoutMs: 30000 },
    ) as any;
    expect(body.systemInstruction.parts[0].text).toBe('你是筛选助手');
    expect(body.contents[0].role).toBe('user');
    expect(body.contents[0].parts[0].text).toBe('ping');
    expect(body.generationConfig.temperature).toBe(0.2);
    expect(body.generationConfig.maxOutputTokens).toBe(16);
  });

  it('buildBody 在视觉开启时把图片作为独立 part  appended 到最后一条 user 消息', () => {
    const p = new GeminiProvider(cfg());
    const body = p.buildBody(
      [{ role: 'user', content: '请判断这张薪资截图' }],
      { temperature: 0.2, maxTokens: 2000, timeoutMs: 30000 },
      { mime: 'image/jpeg', base64: 'BASE64DATA' },
    ) as any;
    const parts = body.contents[0].parts;
    expect(parts[0]).toEqual({ text: '请判断这张薪资截图' });
    expect(parts[1]).toEqual({ inlineData: { mimeType: 'image/jpeg', data: 'BASE64DATA' } });
  });

  it('buildBody 视觉开启但 supportsVision=false 时不传图片', () => {
    const p = new GeminiProvider(cfg({ supportsVision: false }));
    const body = p.buildBody(
      [{ role: 'user', content: '请判断' }],
      { temperature: 0.2, maxTokens: 2000, timeoutMs: 30000 },
      { mime: 'image/jpeg', base64: 'BASE64DATA' },
    ) as any;
    expect(body.contents[0].parts).toHaveLength(1);
  });

  it('parse 从 candidates[0].content.parts[0].text 提取文本', () => {
    const p = new GeminiProvider(cfg());
    const text = p.parse({
      candidates: [
        {
          content: {
            parts: [{ text: '通过' }],
          },
        },
      ],
    });
    expect(text).toBe('通过');
  });

  it('parse 拼接多 parts 文本', () => {
    const p = new GeminiProvider(cfg());
    const text = p.parse({
      candidates: [{ content: { parts: [{ text: 'a' }, { text: 'b' }] } }],
    });
    expect(text).toBe('ab');
  });

  it('parse 对异常返回返回空字符串', () => {
    const p = new GeminiProvider(cfg());
    expect(p.parse(null)).toBe('');
    expect(p.parse({})).toBe('');
    expect(p.parse({ candidates: [] })).toBe('');
  });
});
