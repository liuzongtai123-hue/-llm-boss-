import { describe, it, expect } from 'vitest';
import { OpenAIProvider } from './openai';
import type { RuntimeLLM } from '../adapter';

function cfg(overrides?: Partial<RuntimeLLM>): RuntimeLLM {
  return {
    protocol: 'openai',
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-fake',
    model: 'gpt-4o-mini',
    supportsVision: true,
    temperature: 0.7,
    maxTokens: 800,
    timeoutMs: 30000,
    ...overrides,
  };
}

describe('OpenAIProvider', () => {
  it('endpoint 自动补齐 /chat/completions', () => {
    const p = new OpenAIProvider(cfg());
    expect(p.endpoint()).toBe('https://api.example.com/v1/chat/completions');
  });

  it('endpoint 保留用户已写全的路径', () => {
    const p = new OpenAIProvider(cfg({ baseUrl: 'https://api.example.com/api/v3/chat/completions' }));
    expect(p.endpoint()).toBe('https://api.example.com/api/v3/chat/completions');
  });

  it('headers 携带 Bearer key', () => {
    const p = new OpenAIProvider(cfg());
    expect(p.headers()).toEqual({
      'Content-Type': 'application/json',
      Authorization: 'Bearer sk-fake',
    });
  });

  it('buildBody 生成标准 OpenAI 请求体', () => {
    const p = new OpenAIProvider(cfg());
    const body = p.buildBody(
      [
        { role: 'system', content: '你是筛选助手' },
        { role: 'user', content: 'hello' },
      ],
      { temperature: 0.2, maxTokens: 16, timeoutMs: 30000 },
    ) as any;
    expect(body.model).toBe('gpt-4o-mini');
    expect(body.messages).toEqual([
      { role: 'system', content: '你是筛选助手' },
      { role: 'user', content: 'hello' },
    ]);
    expect(body.temperature).toBe(0.2);
    expect(body.max_tokens).toBe(16);
  });

  it('推理型模型（glm-4.6v-flash）自动注入 thinking disabled，普通模型不注入', () => {
    const reasoning = new OpenAIProvider(cfg({ model: 'glm-4.6v-flash' }));
    const bodyR = reasoning.buildBody(
      [{ role: 'user', content: 'hi' }],
      { temperature: 0.2, maxTokens: 16, timeoutMs: 30000 },
    ) as any;
    expect(bodyR.thinking).toEqual({ type: 'disabled' });

    const normal = new OpenAIProvider(cfg({ model: 'gpt-4o-mini' }));
    const bodyN = normal.buildBody(
      [{ role: 'user', content: 'hi' }],
      { temperature: 0.2, maxTokens: 16, timeoutMs: 30000 },
    ) as any;
    expect(bodyN.thinking).toBeUndefined();
  });

  it('视觉开启时图片放在 content 数组第一位（兼容豆包/Ark 要求）', () => {
    const p = new OpenAIProvider(cfg());
    const body = p.buildBody(
      [{ role: 'user', content: '请判断薪资' }],
      { temperature: 0.2, maxTokens: 2000, timeoutMs: 30000 },
      { mime: 'image/jpeg', base64: 'BASE64DATA' },
    ) as any;
    const content = body.messages[0].content;
    expect(content[0]).toEqual({
      type: 'image_url',
      image_url: { url: 'data:image/jpeg;base64,BASE64DATA' },
    });
    expect(content[1]).toEqual({ type: 'text', text: '请判断薪资' });
  });

  it('视觉开启但 supportsVision=false 时不传图片', () => {
    const p = new OpenAIProvider(cfg({ supportsVision: false }));
    const body = p.buildBody(
      [{ role: 'user', content: '请判断' }],
      { temperature: 0.2, maxTokens: 2000, timeoutMs: 30000 },
      { mime: 'image/jpeg', base64: 'BASE64DATA' },
    ) as any;
    expect(body.messages[0].content).toBe('请判断');
  });

  it('parse 从 choices[0].message.content 提取文本', () => {
    const p = new OpenAIProvider(cfg());
    expect(
      p.parse({
        choices: [{ message: { content: 'ok' } }],
      }),
    ).toBe('ok');
  });

  it('parse 兼容 content 为多模态数组（部分中转网关/代理形态）', () => {
    const p = new OpenAIProvider(cfg());
    expect(
      p.parse({
        choices: [
          {
            message: {
              content: [
                { type: 'text', text: '判断结果：' },
                { type: 'text', text: '{"results":[]}' },
              ],
            },
          },
        ],
      }),
    ).toBe('判断结果：{"results":[]}');
  });

  it('parse content 缺失/为空时兜底取 reasoning_content（防御推理类模型）', () => {
    const p = new OpenAIProvider(cfg());
    expect(
      p.parse({
        choices: [{ message: { content: null, reasoning_content: '{"results":[]}' } }],
      }),
    ).toBe('{"results":[]}');
  });

  it('parse 无 choices/message/content → 返回空字符串', () => {
    const p = new OpenAIProvider(cfg());
    expect(p.parse({})).toBe('');
    expect(p.parse(null)).toBe('');
  });
});
