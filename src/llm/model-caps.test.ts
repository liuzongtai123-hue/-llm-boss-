import { describe, it, expect } from 'vitest';
import { getModelCap, clampMaxTokens, shouldDisableThinking } from './model-caps';

describe('getModelCap', () => {
  it('命中 glm-4v-flash 返 1024', () => {
    expect(getModelCap('glm-4v-flash')).toEqual({
      max_tokens: 1024,
      note: expect.stringContaining('GLM-4V-Flash'),
    });
  });

  it('大小写无关：GLM-4V-FLASH 与 glm-4v-flash 等价', () => {
    expect(getModelCap('GLM-4V-FLASH')?.max_tokens).toBe(1024);
    expect(getModelCap('glm-4v-Flash')?.max_tokens).toBe(1024);
  });

  it('glm-4v-plus / glm-4v 命中 1024，glm-4v-anything 未知返回 null（避免误匹配）', () => {
    expect(getModelCap('glm-4v-plus')?.max_tokens).toBe(1024);
    expect(getModelCap('glm-4v')?.max_tokens).toBe(1024);
    expect(getModelCap('glm-4v-anything')).toBeNull(); // 仅命中字面值；避免 glm-4v-foo 误以为是 GLM-4V 系列
  });

  it('glm-4v-plus-0111 命中 8192（官方正确模型名）', () => {
    expect(getModelCap('glm-4v-plus-0111')?.max_tokens).toBe(8192);
  });

  it('glm-4.6v / glm-4.6v-flash / glm-4.6v-flashx 命中 32768', () => {
    expect(getModelCap('glm-4.6v')?.max_tokens).toBe(32768);
    expect(getModelCap('glm-4.6v-flash')?.max_tokens).toBe(32768);
    expect(getModelCap('glm-4.6v-flashx')?.max_tokens).toBe(32768);
  });

  it('glm-4.5v 命中 16384', () => {
    expect(getModelCap('glm-4.5v')?.max_tokens).toBe(16384);
  });

  it('glm-4.1v-thinking-flashx 命中 16384（官方正确名，末尾有 x）', () => {
    expect(getModelCap('glm-4.1v-thinking-flashx')?.max_tokens).toBe(16384);
  });

  it('glm-4.1v-thinking-flash（拼写错误）仍命中且 note 给出提示', () => {
    const cap = getModelCap('glm-4.1v-thinking-flash');
    expect(cap?.max_tokens).toBe(16384);
    expect(cap?.note).toMatch(/不存在.*glm-4.1v-thinking-flashx/);
  });

  it('glm-4-air 等 glm-4-* 子型号命中 8192', () => {
    expect(getModelCap('glm-4-airx')?.max_tokens).toBe(8192);
    expect(getModelCap('glm-4-plus')?.max_tokens).toBe(8192);
  });

  describe('shouldDisableThinking', () => {
    it('GLM-4.6V 系列（含用户用的 glm-4.6v-flash）命中 true', () => {
      expect(shouldDisableThinking('glm-4.6v')).toBe(true);
      expect(shouldDisableThinking('glm-4.6v-flash')).toBe(true);
      expect(shouldDisableThinking('glm-4.6v-flashx')).toBe(true);
    });

    it('GLM-4.5V / GLM-4.1V-thinking 系列命中 true', () => {
      expect(shouldDisableThinking('glm-4.5v')).toBe(true);
      expect(shouldDisableThinking('glm-4.1v-thinking-flashx')).toBe(true);
      expect(shouldDisableThinking('glm-4.1v-thinking-flash')).toBe(true);
    });

    it('豆包 Seed 推理模型命中 true', () => {
      expect(shouldDisableThinking('doubao-seed-2-1-turbo-260628')).toBe(true);
      expect(shouldDisableThinking('doubao-seed-2.1-turbo')).toBe(true);
    });

    it('非推理模型（glm-4v-flash / gpt-4o / 通义）返回 false', () => {
      expect(shouldDisableThinking('glm-4v-flash')).toBe(false);
      expect(shouldDisableThinking('gpt-4o-mini')).toBe(false);
      expect(shouldDisableThinking('qwen-vl-plus')).toBe(false);
      expect(shouldDisableThinking('')).toBe(false);
    });
  });


  it('空串 / 未知名返回 null，不报错', () => {
    expect(getModelCap('')).toBeNull();
    expect(getModelCap('gpt-4o')).toBeNull();
    expect(getModelCap('claude-3-5-sonnet-20241022')).toBeNull();
    expect(getModelCap('deepseek-chat')).toBeNull();
  });
});

describe('clampMaxTokens', () => {
  it('超过 cap 时压回并标注 capped=true', () => {
    const r = clampMaxTokens(2000, 'glm-4v-flash');
    expect(r.value).toBe(1024);
    expect(r.capped).toBe(true);
    expect(r.cap).toBe(1024);
    expect(r.note).toContain('GLM-4V-Flash');
  });

  it('未超 cap 时原样返回，capped=false', () => {
    const r = clampMaxTokens(800, 'glm-4v-flash');
    expect(r.value).toBe(800);
    expect(r.capped).toBe(false);
    expect(r.cap).toBeUndefined();
  });

  it('未知名模型 → 全量直传，不裁', () => {
    const r = clampMaxTokens(20000, 'some-unknown-model');
    expect(r.value).toBe(20000);
    expect(r.capped).toBe(false);
  });

  it('capped 值为 1024 时不会再裁', () => {
    const r = clampMaxTokens(1024, 'glm-4v-flash');
    expect(r.value).toBe(1024);
    expect(r.capped).toBe(false);
  });
});
