// ============================================================================
// crypto.ts —— API Key 等敏感字段的 AES-GCM 加解密（C4）
// 密钥派生：固定 salt + 扩展 ID（按需求文档）。
//
// 设计说明：浏览器扩展无法向用户索取主口令，密钥材料由「扩展 ID + 固定 salt」
// 经 PBKDF2 派生。目的是「落盘不明文」（即便 IndexedDB 被导出也读不到明文），
// 而非防御能拿到扩展代码的本地攻击者 —— 这是需求文档明确的设计取舍。
// ============================================================================

const FIXED_SALT = 'boss-zhipin-fixed-salt-v1';
const FIXED_PEPPER = 'boss-zhipin-key-pepper-v1';
const ITERATIONS = 100_000;
const IV_LENGTH = 12;

/** 取扩展 ID；非扩展环境（如 Node 单测）用稳定回退值，保证 encrypt/decrypt 一致性 */
function getExtensionId(): string {
  try {
    const c = (globalThis as unknown as { chrome?: { runtime?: { id?: string } } }).chrome;
    if (c?.runtime?.id) return c.runtime.id;
  } catch {
    /* ignore */
  }
  return 'boss-zhipin-dev';
}

function getCrypto(): Crypto {
  const c = (globalThis as unknown as { crypto?: Crypto }).crypto;
  if (!c?.subtle) {
    throw new Error('Web Crypto (crypto.subtle) 不可用，无法加解密');
  }
  return c;
}

function toBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function fromBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** PBKDF2 派生 AES-GCM 256 密钥 */
async function deriveKey(extId: string): Promise<CryptoKey> {
  const c = getCrypto();
  const enc = new TextEncoder();
  const baseKey = await c.subtle.importKey(
    'raw',
    enc.encode(extId + FIXED_PEPPER),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  return c.subtle.deriveKey(
    { name: 'PBKDF2', salt: enc.encode(FIXED_SALT), iterations: ITERATIONS, hash: 'SHA-256' },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

/**
 * 加密明文，返回 base64 字符串（格式：IV[12字节] + 密文，整体 base64）。
 * extId 可显式传入（测试用）；默认取扩展 ID。
 */
export async function encrypt(plain: string, extId: string = getExtensionId()): Promise<string> {
  const c = getCrypto();
  const enc = new TextEncoder();
  const iv = c.getRandomValues(new Uint8Array(IV_LENGTH));
  const key = await deriveKey(extId);
  const ct = await c.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(plain));
  const out = new Uint8Array(iv.length + ct.byteLength);
  out.set(iv, 0);
  out.set(new Uint8Array(ct), iv.length);
  return toBase64(out);
}

/** 解密 AES-GCM 密文，返回明文。extId 必须与加密时一致。 */
export async function decrypt(cipher: string, extId: string = getExtensionId()): Promise<string> {
  const c = getCrypto();
  const dec = new TextDecoder();
  const data = fromBase64(cipher);
  const iv = data.slice(0, IV_LENGTH);
  const ct = data.slice(IV_LENGTH);
  const key = await deriveKey(extId);
  const pt = await c.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
  return dec.decode(pt);
}
