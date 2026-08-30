import { describe, it, expect, beforeEach } from 'vitest';
import { LlmCircuitBreaker } from './circuit-breaker';
import { callWithRetry, LLMUnavailableError, LLMError } from './adapter';

/** 可控时钟，避免单测真的 sleep */
function makeBreaker(over: { failureThreshold?: number; cooldownMs?: number } = {}) {
  let t = 0;
  const now = () => t;
  const breaker = new LlmCircuitBreaker({ ...over, now });
  return { breaker, advance: (ms: number) => (t += ms), now };
}

describe('LlmCircuitBreaker', () => {
  let b: LlmCircuitBreaker;
  let advance: (ms: number) => void;

  beforeEach(() => {
    const made = makeBreaker({ failureThreshold: 3, cooldownMs: 60_000 });
    b = made.breaker;
    advance = made.advance;
  });

  it('未达阈值前一直放行，连续失败到阈值才跳闸', () => {
    b.recordFailure();
    b.recordFailure();
    expect(b.state()).toBe('closed');
    expect(b.tryAcquire()).toBe(true);

    b.recordFailure();
    expect(b.state()).toBe('open');
    expect(b.tryAcquire()).toBe(false);
  });

  it('跳闸期间调用被拦，冷却过后放行一次半开探测', () => {
    for (let i = 0; i < 3; i++) b.recordFailure();
    expect(b.tryAcquire()).toBe(false);

    advance(60_000);
    expect(b.state()).toBe('half-open');
    expect(b.tryAcquire()).toBe(true);
    // 同一冷却期内第二次探测不放行，避免一恢复就被请求轰挂
    expect(b.tryAcquire()).toBe(false);
  });

  it('半开探测成功 → 合闸复位；探测失败 → 重新跳闸且冷却翻倍', () => {
    for (let i = 0; i < 3; i++) b.recordFailure();
    advance(60_000);
    b.tryAcquire();

    b.recordFailure(); // 探测失败
    expect(b.state()).toBe('open');
    expect(b.msUntilProbe()).toBe(120_000); // 冷却翻倍

    advance(120_000);
    b.tryAcquire();
    b.recordSuccess();
    expect(b.state()).toBe('closed');
    expect(b.msUntilProbe()).toBe(0);
    expect(b.snapshot().trips).toBe(2);
  });

  it('成功会清零连续失败计数，抖动一次不会误跳闸', () => {
    b.recordFailure();
    b.recordFailure();
    b.recordSuccess();
    b.recordFailure();
    b.recordFailure();
    expect(b.state()).toBe('closed');
  });

  it('冷却时长有上限，不会无限翻倍', () => {
    const made = makeBreaker({ failureThreshold: 1, cooldownMs: 60_000 });
    const bb = made.breaker;
    for (let i = 0; i < 8; i++) {
      bb.recordFailure();
      made.advance(bb.msUntilProbe() + 1);
      bb.tryAcquire();
    }
    bb.recordFailure();
    expect(bb.msUntilProbe()).toBeLessThanOrEqual(300_000);
  });

  it('被拦下的调用只计数不重复跳闸', () => {
    for (let i = 0; i < 3; i++) b.recordFailure();
    b.recordFailure({ shortCircuited: true });
    b.recordFailure({ shortCircuited: true });
    expect(b.snapshot().shortCircuited).toBe(2);
    expect(b.snapshot().trips).toBe(1);
  });
});

describe('callWithRetry × 熔断器', () => {
  it('熔断打开时立即快速失败，不打网络也不退避 sleep', async () => {
    let now = 0;
    const breaker = new LlmCircuitBreaker({ failureThreshold: 1, cooldownMs: 60_000, now: () => now });
    let calls = 0;
    const fn = async () => {
      calls += 1;
      throw new Error('boom');
    };

    // 第一次失败 → 重试一次（fn 共 2 次）→ 达到阈值（1）→ 跳闸
    await expect(callWithRetry(fn, { delays: [2000], budgetMs: 50_000, breaker })).rejects.toBeInstanceOf(
      LLMUnavailableError,
    );
    expect(breaker.state()).toBe('open');
    expect(calls).toBe(2); // 首次调用本身照常重试，之后才轮到熔断生效

    // 跳闸期间：函数一次都不会被再调用（calls 不增）
    const t0 = Date.now();
    await expect(callWithRetry(fn, { delays: [2000], budgetMs: 50_000, breaker })).rejects.toBeInstanceOf(
      LLMUnavailableError,
    );
    expect(calls).toBe(2);
    // 快速失败：几乎 0 耗时（远小于 2s 退避）
    expect(Date.now() - t0).toBeLessThan(500);
    expect(breaker.snapshot().shortCircuited).toBe(1);
  });

  it('冷却结束后自动放一次探测，成功即合闸', async () => {
    let now = 0;
    const breaker = new LlmCircuitBreaker({ failureThreshold: 1, cooldownMs: 1_000, now: () => now });
    let fail = true;
    const fn = async () => {
      if (fail) throw new Error('boom');
      return 'ok';
    };

    await expect(callWithRetry(fn, { delays: [10], budgetMs: 500, breaker })).rejects.toBeInstanceOf(
      LLMUnavailableError,
    );
    expect(breaker.state()).toBe('open');

    fail = false;
    now += 1_000; // 冷却结束
    await expect(callWithRetry(fn, { delays: [10], budgetMs: 500, breaker })).resolves.toBe('ok');
    expect(breaker.state()).toBe('closed');
  });

  it('不可恢复错误（401）不触发跳闸，用户改完配置立即生效', async () => {
    const breaker = new LlmCircuitBreaker({ failureThreshold: 1 });
    const e401 = new LLMError('401 unauthorized', { status: 401 });
    const fn = async () => {
      throw e401;
    };
    await expect(callWithRetry(fn, { delays: [10], budgetMs: 500, breaker })).rejects.toMatchObject({
      status: 401,
    });
    expect(breaker.state()).toBe('closed');
    expect(breaker.snapshot().trips).toBe(0);
  });

  it('skipBreaker 可绕过熔断（ping / 测试连接专用）', async () => {
    const breaker = new LlmCircuitBreaker({ failureThreshold: 1 });
    const fn = async () => {
      throw new Error('boom');
    };
    await expect(callWithRetry(fn, { delays: [10], budgetMs: 500, breaker })).rejects.toBeInstanceOf(
      LLMUnavailableError,
    );
    expect(breaker.state()).toBe('open');

    let calls = 0;
    await expect(
      callWithRetry(
        async () => {
          calls += 1;
          return 'pong';
        },
        { delays: [10], budgetMs: 500, breaker, skipBreaker: true },
      ),
    ).resolves.toBe('pong');
    expect(calls).toBe(1);
    expect(breaker.state()).toBe('closed'); // 真实探测成功即合闸
  });
});
