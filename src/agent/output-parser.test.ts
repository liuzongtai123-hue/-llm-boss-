import { describe, it, expect } from 'vitest';
import { OutputParser } from './output-parser';
import { LLMParseError } from './errors';

describe('OutputParser 三级兜底解析', () => {
  const parser = new OutputParser();

  it('级别1：裸 JSON 直接解析', () => {
    const out = parser.parse<{ a: number }>('{"a":1}');
    expect(out).toEqual({ a: 1 });
  });

  it('级别2：```json 包裹的代码块', () => {
    const raw = '好的，结果如下：\n```json\n{"sent":true,"error_type":null}\n```';
    const out = parser.parse<{ sent: boolean }>(raw);
    expect(out).toEqual({ sent: true, error_type: null });
  });

  it('级别2：无语言标记的 ``` 代码块也能解析', () => {
    const raw = '```\n{"next_tag":null,"reason":"刷完"}\n```';
    const out = parser.parse<{ next_tag: null; reason: string }>(raw);
    expect(out.next_tag).toBeNull();
    expect(out.reason).toBe('刷完');
  });

  it('级别3：带前言解释的 JSON（抓首个 { 到末个 }）', () => {
    const raw = '以下是判断结果：\n{"is_risk":false,"type":"false_alarm","action":"continue"}\n希望对你有帮助';
    const out = parser.parse<{ is_risk: boolean; type: string }>(raw);
    expect(out.is_risk).toBe(false);
    expect(out.type).toBe('false_alarm');
  });

  it('级别3：JSON 嵌在更大段文字中间也能捞出', () => {
    const raw = '巴拉巴拉 {"match":true,"reason":"对口","confidence":0.9} 更多废话';
    const out = parser.parse<{ match: boolean }>(raw);
    expect(out.match).toBe(true);
  });

  it('三级都失败 → 抛 LLMParseError 并携带原始输出', () => {
    const raw = '这不是 JSON，就是一段普通文字，没有大括号';
    expect(() => parser.parse(raw)).toThrow(LLMParseError);
    try {
      parser.parse(raw);
    } catch (e) {
      expect(e).toBeInstanceOf(LLMParseError);
      expect((e as LLMParseError).raw).toBe(raw);
    }
  });

  it('空字符串 → 抛 LLMParseError', () => {
    expect(() => parser.parse('')).toThrow(LLMParseError);
  });

  it('级别4：多个独立 JSON 对象平铺（智谱 glm-4v-flash 逐岗输出）→ 返回数组', () => {
    const raw =
      '岗位1：{"job_index":0,"match":true,"reason":"薪资对口","confidence":0.9}\n' +
      '岗位2：{"job_index":1,"match":false,"reason":"薪资过低","confidence":0.7}';
    const out = parser.parse<Array<{ job_index: number; match: boolean }>>(raw);
    expect(Array.isArray(out)).toBe(true);
    expect(out).toHaveLength(2);
    expect(out[0].job_index).toBe(0);
    expect(out[1].match).toBe(false);
  });

  it('级别4：只有一个 JSON 对象被前后噪声包裹 → 直接返回该对象', () => {
    const raw = '说明文字开头 {"job_index":0,"match":true,"reason":"ok","confidence":0.9} 结尾说明';
    const out = parser.parse<{ job_index: number; match: boolean }>(raw);
    expect(out).toEqual({ job_index: 0, match: true, reason: 'ok', confidence: 0.9 });
  });
});
