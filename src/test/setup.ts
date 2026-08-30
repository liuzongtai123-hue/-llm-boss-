// Vitest 全局 setup：每个测试文件跑之前把 LLM 熔断器复位。
//
// 为什么需要：callWithRetry 默认用的是模块级单例 llmCircuitBreaker，
// adapter.test.ts 里那些"故意失败"的用例会把全局熔断器打到跳闸态；
// 若不复位，后续测试文件里任何走真实 callWithRetry 的调用都会被直接短路，
// 报出与被测逻辑无关的「LLM 熔断中」错误，排查起来非常费劲。
import { beforeEach } from 'vitest';
import { llmCircuitBreaker } from '../llm/circuit-breaker';

beforeEach(() => {
  llmCircuitBreaker.reset();
});
