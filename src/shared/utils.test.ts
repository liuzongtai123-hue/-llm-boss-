import { describe, it, expect } from 'vitest';
import { normalize, hashJobKey, jdFingerprint } from './utils';

describe('normalize', () => {
  it('去除空白（含全角空格）', () => {
    expect(normalize(' 腾讯　科技 ')).toBe('腾讯科技');
  });

  it('全角标点/字母/数字 -> 半角', () => {
    expect(normalize('ＡＢＣ１２３！＠')).toBe('abc123!@');
  });

  it('去除括号内的内容（全角与半角）', () => {
    expect(normalize('腾讯（深圳）有限公司')).toBe('腾讯有限公司');
    expect(normalize('阿里(北京)')).toBe('阿里');
  });

  it('转小写', () => {
    expect(normalize('AbC')).toBe('abc');
  });
});

describe('hashJobKey', () => {
  it('同公司同岗位 -> 同键（与 URL 无关，URL 本就不入参）', () => {
    const k1 = hashJobKey('腾讯', '后端工程师');
    const k2 = hashJobKey('腾讯', '后端工程师');
    expect(k1).toBe(k2);
    expect(k1).toMatch(/^[0-9a-f]{8}$/);
  });

  it('不同公司 -> 不同键', () => {
    expect(hashJobKey('腾讯', '后端')).not.toBe(hashJobKey('阿里巴巴', '后端'));
  });

  it('去括号后同一家公司归一为同键', () => {
    // "腾讯（深圳）" 归一为 "腾讯"，因此与 "腾讯" 同键
    expect(hashJobKey('腾讯（深圳）', '后端')).toBe(hashJobKey('腾讯', '后端'));
  });

  it('全角公司名归一为半角后同键', () => {
    expect(hashJobKey('ＡＢＣ科技', '后端')).toBe(hashJobKey('abc科技', '后端'));
  });
});

describe('jdFingerprint', () => {
  it('相同文本 -> 相同指纹', () => {
    expect(jdFingerprint('负责后端开发，使用 Go 与微服务')).toBe(
      jdFingerprint('负责后端开发，使用 Go 与微服务'),
    );
  });

  it('不同文本 -> 不同指纹', () => {
    expect(jdFingerprint('Go 开发')).not.toBe(jdFingerprint('Java 开发'));
  });

  it('长文本取归一化前 500 字，结果稳定', () => {
    const long = '岗位要求'.repeat(300);
    expect(jdFingerprint(long)).toBe(jdFingerprint(long));
    expect(jdFingerprint(long)).toMatch(/^[0-9a-f]{8}$/);
  });
});
