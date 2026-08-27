import { describe, it, expect, vi } from 'vitest';
import { isUnrecoverable, callWithRetry, LLMError, LLMUnavailableError, parseProbeResult, normalizeBase, maskSensitiveUrl, readableHttpError, extractJson } from './adapter';

describe('isUnrecoverable', () => {
  it('将 400/401/403/404 视为不可恢复', () => {
    expect(isUnrecoverable(new LLMError('x', { status: 400 }))).toBe(true);
    expect(isUnrecoverable(new LLMError('x', { status: 401 }))).toBe(true);
    expect(isUnrecoverable(new LLMError('x', { status: 403 }))).toBe(true);
    expect(isUnrecoverable(new LLMError('x', { status: 404 }))).toBe(true);
  });

  it('将 500/429/无状态码视为可恢复（应重试）', () => {
    expect(isUnrecoverable(new LLMError('x', { status: 500 }))).toBe(false);
    expect(isUnrecoverable(new LLMError('x', { status: 429 }))).toBe(false);
    expect(isUnrecoverable(new LLMError('x'))).toBe(false);
  });

  it('显式 retryable:false 视为不可恢复', () => {
    expect(isUnrecoverable(new LLMError('坏 URL', { retryable: false }))).toBe(true);
  });
});

describe('callWithRetry', () => {
  it('首次成功立即返回，不重试', async () => {
    const fn = vi.fn(async () => 'ok');
    const res = await callWithRetry(fn, { delays: [1, 2, 3], budgetMs: 1000 });
    expect(res).toBe('ok');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('瞬时失败后按退避重试并最终成功', async () => {
    const delays = [5, 10, 20];
    let n = 0;
    const fn = vi.fn(async () => {
      n++;
      if (n < 3) throw new LLMError('transient');
      return 'ok';
    });
    const t0 = Date.now();
    const res = await callWithRetry(fn, { delays, budgetMs: 5000 });
    const elapsed = Date.now() - t0;
    expect(res).toBe('ok');
    expect(fn).toHaveBeenCalledTimes(3);
    // 两次等待：5ms + 10ms = 15ms
    expect(elapsed).toBeGreaterThanOrEqual(15);
  });

  it('耗尽重试后抛 LLMUnavailableError（共 4 次调用：1 初始 + 3 重试）', async () => {
    const fn = vi.fn(async () => {
      throw new LLMError('down');
    });
    await expect(callWithRetry(fn, { delays: [1, 2, 3], budgetMs: 5000 })).rejects.toBeInstanceOf(
      LLMUnavailableError,
    );
    expect(fn).toHaveBeenCalledTimes(4);
  });

  it('不可恢复错误（401）不重试，立即抛出', async () => {
    const fn = vi.fn(async () => {
      throw new LLMError('bad key', { status: 401 });
    });
    await expect(callWithRetry(fn)).rejects.toMatchObject({ status: 401 });
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('预算不足时立即抛 LLMUnavailableError，不再等待', async () => {
    const fn = vi.fn(async () => {
      throw new LLMError('transient');
    });
    const t0 = Date.now();
    await expect(
      callWithRetry(fn, { delays: [5000, 5000, 5000], budgetMs: 10 }),
    ).rejects.toBeInstanceOf(LLMUnavailableError);
    expect(Date.now() - t0).toBeLessThan(1000);
  });
});

describe('parseProbeResult（ping 双链路校验）', () => {
  it('纯 JSON 且 code 匹配 → 通过', () => {
    expect(parseProbeResult('{"code": 7}', 7)).toEqual({ ok: true });
  });

  it('带 ```json 包裹 + 前后多余文字 → 仍能提取通过', () => {
    const raw = '好的，这是结果：\n```json\n{"code": 7}\n```\n以上';
    expect(parseProbeResult(raw, 7).ok).toBe(true);
  });

  it('非视觉模式仅校验 JSON 合法性（不校验 code）', () => {
    expect(parseProbeResult('{"code": 999}', null)).toEqual({ ok: true });
  });

  it('视觉模式 code 识别错误 → 视觉校验失败', () => {
    const r = parseProbeResult('{"code": 3}', 7);
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('视觉校验失败');
  });

  it('完全非 JSON（模型啰嗦）→ 失败', () => {
    const r = parseProbeResult('我认为这个数字应该是七', 7);
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('JSON 校验失败');
  });

  it('空返回 → 失败', () => {
    expect(parseProbeResult('   ', 7).ok).toBe(false);
  });
});

describe('normalizeBase / maskSensitiveUrl / readableHttpError / extractJson（阶段 12 补测）', () => {
  it('normalizeBase 去除首尾空白与尾部斜杠', () => {
    expect(normalizeBase('  https://api.x.com/v1/  ')).toBe('https://api.x.com/v1');
    expect(normalizeBase('')).toBe('');
  });

  it('maskSensitiveUrl 脱敏 key/api_key/apikey/apiKey', () => {
    expect(maskSensitiveUrl('https://a.com/generateContent?key=SECRET')).toBe(
      'https://a.com/generateContent?key=***',
    );
    expect(maskSensitiveUrl('https://a.com/x?api_key=K&foo=1')).toBe('https://a.com/x?api_key=***&foo=1');
    expect(maskSensitiveUrl('https://a.com/x?apikey=K')).toBe('https://a.com/x?apikey=***');
    // 非法 URL 走正则兜底
    expect(maskSensitiveUrl('http://a b?key=S')).toContain('***');
    // 无敏感参数原样返回
    expect(maskSensitiveUrl('https://a.com/x?foo=1')).toBe('https://a.com/x?foo=1');
  });

  it('readableHttpError 常见状态码中文提示 + 未知状态兜底', () => {
    expect(readableHttpError(401, 'bad key')).toContain('API Key 无效');
    expect(readableHttpError(404, 'x')).toContain('接口不存在');
    expect(readableHttpError(429, '')).toContain('请求过于频繁');
    expect(readableHttpError(503, '')).toContain('HTTP 503');
    expect(readableHttpError(400, 'detail')).toContain('detail');
  });

  it('extractJson 提取第一个 JSON 对象（代码块/前后文字容错）', () => {
    expect(extractJson('{"a":1}')).toEqual({ a: 1 });
    expect(extractJson('```json\n{"b":2}\n```')).toEqual({ b: 2 });
    expect(extractJson('前言 {"c":3} 后语')).toEqual({ c: 3 });
    expect(extractJson('无 JSON')).toBeNull();
    expect(extractJson('')).toBeNull();
    expect(extractJson('{invalid')).toBeNull();
  });
});
