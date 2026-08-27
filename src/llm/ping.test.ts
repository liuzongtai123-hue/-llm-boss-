// ============================================================================
// ping.test.ts —— 配置中心「测试连接」（阶段 12 补测）
// ============================================================================
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { testConnection, type PingConfig } from './ping';

function cfg(overrides: Partial<PingConfig> = {}): PingConfig {
  return {
    protocol: 'openai',
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'k',
    model: 'm',
    supportsVision: true,
    timeoutMs: 1000,
    ...overrides,
  };
}

describe('llm/ping（测试连接）', () => {
  it('Base URL 为空 → 可读提示，不发请求', async () => {
    const res = await testConnection(cfg({ baseUrl: '' }));
    expect(res.ok).toBe(false);
    expect(res.message).toContain('Base URL');
  });
  it('API Key 为空 → 可读提示', async () => {
    const res = await testConnection(cfg({ apiKey: '' }));
    expect(res.ok).toBe(false);
    expect(res.message).toContain('API Key');
  });
  it('模型名为空 → 可读提示', async () => {
    const res = await testConnection(cfg({ model: '' }));
    expect(res.ok).toBe(false);
    expect(res.message).toContain('模型名');
  });

  it('ping 成功 + 视觉 → 成功信息含视觉/JSON 说明', async () => {
    // mock createAdapter 返回的 ping：直接 stub factory
    vi.doMock('./factory', () => ({
      createAdapter: () => ({
        ping: async () => true,
        generate: async () => '{}',
        generateWithImage: async () => '{}',
        supportsVision: true,
      }),
    }));
    const { testConnection: tc } = await import('./ping');
    const res = await tc(cfg());
    expect(res.ok).toBe(true);
    expect(res.message).toContain('视觉');
    expect(res.requestedUrl).toContain('/chat/completions');
  });

  it('ping 抛 LLMError → 失败并携带可读信息与请求地址', async () => {
    vi.doMock('./factory', () => ({
      createAdapter: () => ({
        ping: async () => {
          throw new (class extends Error {
            requestedUrl = 'https://api.example.com/v1/chat/completions';
          })('接口不存在（404）');
        },
        supportsVision: true,
      }),
    }));
    const { testConnection: tc } = await import('./ping');
    const res = await tc(cfg());
    expect(res.ok).toBe(false);
    expect(res.message).toContain('404');
    expect(res.requestedUrl).toContain('/chat/completions');
  });

  it('非视觉模式成功 → 信息标注未验证看图', async () => {
    vi.doMock('./factory', () => ({
      createAdapter: () => ({
        ping: async () => true,
        supportsVision: false,
      }),
    }));
    const { testConnection: tc } = await import('./ping');
    const res = await tc(cfg({ supportsVision: false }));
    expect(res.ok).toBe(true);
    expect(res.message).toContain('未验证看图');
  });

  afterEach(() => {
    vi.resetModules();
    vi.unmock('./factory');
  });
});
