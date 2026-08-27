import { describe, it, expect } from 'vitest';
import { encrypt, decrypt } from './crypto';

describe('crypto (AES-GCM)', () => {
  it('decrypt(encrypt(x)) === x', async () => {
    const x = 'sk-abc123DEF456ghi789';
    const cipher = await encrypt(x);
    expect(typeof cipher).toBe('string');
    expect(cipher.length).toBeGreaterThan(0);
    expect(cipher).not.toContain(x); // 密文不应泄露明文
    expect(await decrypt(cipher)).toBe(x);
  });

  it('相同明文每次密文不同（随机 IV），但都能解回', async () => {
    const a = await encrypt('hello-world');
    const b = await encrypt('hello-world');
    expect(a).not.toBe(b);
    expect(await decrypt(a)).toBe('hello-world');
    expect(await decrypt(b)).toBe('hello-world');
  });

  it('空字符串可往返', async () => {
    expect(await decrypt(await encrypt(''))).toBe('');
  });

  it('篡改密文后解密应失败', async () => {
    const c = await encrypt('secret-value');
    const bin = atob(c);
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    arr[arr.length - 1] ^= 0xff; // 翻转末位比特
    const tampered = btoa(String.fromCharCode(...arr));
    await expect(decrypt(tampered)).rejects.toBeTruthy();
  });

  it('显式 extId 一致则可解密；不同 extId 派生不同密钥无法解密', async () => {
    const x = 'topsecret';
    const c1 = await encrypt(x, 'ext-A');
    const c2 = await encrypt(x, 'ext-A');
    expect(await decrypt(c1, 'ext-A')).toBe(x);
    expect(await decrypt(c2, 'ext-A')).toBe(x);
    await expect(decrypt(c1, 'ext-B')).rejects.toBeTruthy();
  });
});
