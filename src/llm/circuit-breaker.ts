// ============================================================================
// circuit-breaker.ts —— LLM 熔断器（2026-08-30 性能优化）
//
// 背景：模型一不稳定，callWithRetry 的指数退避（2s→5s→10s，429 时 5s/10s/20s）
// 会在**每一个**岗位上重跑一整套重试。30 个岗位就是 30 × 17s ≈ 8.5 分钟纯等待，
// 429 场景更是 30 × 35s ≈ 17 分钟——任务看起来"在跑"，实际全卡在退避 sleep 上。
//
// 解法：连续失败到阈值就"跳闸"。跳闸期间调用不再打网络、不再退避，直接快速失败，
// 单个岗位从最坏 17s~35s 降到 0ms；冷却结束后放一次探测（半开），成功立刻恢复正常。
//
// 三态：
//   closed   —— 正常，每次调用照常重试
//   open     —— 跳闸中，调用直接快速失败（不等、不重试）
//   half-open—— 冷却已过，放行**一次**真实调用做探测；成功→closed，失败→重新 open
//               且冷却时长翻倍（上限 maxCooldownMs），避免持续抖动时反复白等。
//
// 为什么做成模块级单例：Service Worker 单实例，熔断状态需要跨 D1/D2/D5/D7 节点共享，
// 也需要在同一次 run() 的多个岗位之间连续累计。
// ============================================================================

export interface CircuitBreakerOptions {
  /** 连续失败多少次后跳闸，默认 3 */
  failureThreshold?: number;
  /** 首次冷却时长，默认 60s */
  cooldownMs?: number;
  /** 冷却时长上限（每次探测失败翻倍，但不超过它），默认 5 分钟 */
  maxCooldownMs?: number;
  /** 注入时钟，便于单测（生产用 Date.now） */
  now?: () => number;
}

export type CircuitState = 'closed' | 'open' | 'half-open';

export interface CircuitSnapshot {
  state: CircuitState;
  /** 当前连续失败次数（成功即清零） */
  failures: number;
  /** 跳闸累计次数 */
  trips: number;
  /** 因跳闸被快速失败（没打网络）的调用次数 */
  shortCircuited: number;
  /** 距下次可探测还剩多少毫秒；0 = 现在就能探测 */
  msUntilProbe: number;
}

const DEFAULTS = {
  failureThreshold: 3,
  cooldownMs: 60_000,
  maxCooldownMs: 300_000,
};

export class LlmCircuitBreaker {
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly maxCooldownMs: number;
  private readonly now: () => number;

  private consecutiveFailures = 0;
  private trips = 0;
  private shortCircuited = 0;
  /**
   * 是否处于跳闸态。
   * ⚠️ 必须用独立布尔量而不是「openedAt !== 0」判断：注入时钟的 now() 可能返回 0
   * （单测起点），用时间戳当哨兵会直接把跳闸态误判成"没跳过闸"。
   */
  private open = false;
  /** 跳闸时刻（配合 open 使用） */
  private openedAt = 0;
  /** 当前冷却时长（跳闸失败会翻倍） */
  private currentCooldown: number;
  /** 半开探测是否已放行过（本次冷却期内只允许一次） */
  private probeIssued = false;

  constructor(opts: CircuitBreakerOptions = {}) {
    this.failureThreshold = opts.failureThreshold ?? DEFAULTS.failureThreshold;
    this.cooldownMs = opts.cooldownMs ?? DEFAULTS.cooldownMs;
    this.maxCooldownMs = opts.maxCooldownMs ?? DEFAULTS.maxCooldownMs;
    this.now = opts.now ?? (() => Date.now());
    this.currentCooldown = this.cooldownMs;
  }

  /**
   * 只读查询：当前是否处在"跳闸且冷却未过"状态（true = 调用会被拦）。
   * 与 tryAcquire 的区别：本方法无副作用，可安全用于展示/日志；
   * 真正决定"这次调用发不发得出去"请用 tryAcquire。
   */
  isOpen(): boolean {
    if (!this.open) return false;
    if (this.now() - this.openedAt < this.currentCooldown) return true;
    // 冷却已过 → 半开，但探测名额已用掉的话仍视为拦住
    return this.probeIssued;
  }

  /**
   * 调用前置检查：本次调用要不要真的发出去。
   * @returns true = 可以发起真实调用；false = 应快速失败（不打网络、不退避）。
   *
   * 半开态下会自动占用探测名额（同一冷却期只放行一次），
   * 避免"冷却一到就把一堆请求同时轰到模型上"反而把刚恢复的模型又打挂。
   */
  tryAcquire(): boolean {
    if (!this.open) return true;
    if (this.now() - this.openedAt < this.currentCooldown) return false;
    if (this.probeIssued) return false;
    this.probeIssued = true; // 半开：放行这一次探测
    return true;
  }

  /** 记录一次成功：清零失败计数、彻底合闸（含半开探测成功） */
  recordSuccess(): void {
    this.consecutiveFailures = 0;
    this.open = false;
    this.openedAt = 0;
    this.probeIssued = false;
    this.currentCooldown = this.cooldownMs;
  }

  /**
   * 记录一次失败。
   * @param opts.shortCircuited 本次是被熔断器拦下来的（没真打网络）——
   *        只计数用于统计，不重复触发跳闸逻辑。
   */
  recordFailure(opts: { shortCircuited?: boolean } = {}): void {
    if (opts.shortCircuited) {
      this.shortCircuited += 1;
      return;
    }
    this.consecutiveFailures += 1;
    // 半开探测失败 → 无条件立刻重新跳闸（探测只有一次机会，再攒阈值就失去探测意义）
    const wasHalfOpen = this.open && this.now() - this.openedAt >= this.currentCooldown;
    if (!wasHalfOpen && this.consecutiveFailures < this.failureThreshold) return;

    // 达到阈值 → 跳闸；半开探测失败时冷却翻倍，避免持续抖动时反复白等
    if (wasHalfOpen) {
      this.currentCooldown = Math.min(this.currentCooldown * 2, this.maxCooldownMs);
    } else {
      this.currentCooldown = this.cooldownMs;
    }
    this.open = true;
    this.openedAt = this.now();
    this.probeIssued = false;
    this.trips += 1;
    this.consecutiveFailures = 0;
  }

  /** 距下次可探测还剩多少毫秒；未跳闸返回 0 */
  msUntilProbe(): number {
    if (!this.open) return 0;
    const left = this.currentCooldown - (this.now() - this.openedAt);
    return left > 0 ? left : 0;
  }

  /** 当前状态（closed / open / half-open），供日志与报告展示 */
  state(): CircuitState {
    if (!this.open) return 'closed';
    if (this.now() - this.openedAt >= this.currentCooldown) return 'half-open';
    return 'open';
  }

  snapshot(): CircuitSnapshot {
    return {
      state: this.state(),
      failures: this.consecutiveFailures,
      trips: this.trips,
      shortCircuited: this.shortCircuited,
      msUntilProbe: this.msUntilProbe(),
    };
  }

  /** 完全复位（任务开始/结束时调用，避免跨任务累计） */
  reset(): void {
    this.consecutiveFailures = 0;
    this.trips = 0;
    this.shortCircuited = 0;
    this.open = false;
    this.openedAt = 0;
    this.probeIssued = false;
    this.currentCooldown = this.cooldownMs;
  }
}

/**
 * 全局单例（SW 内共享）。
 * 单测里请 new 一个实例并注入 adapter，避免相互污染。
 */
export const llmCircuitBreaker = new LlmCircuitBreaker();
