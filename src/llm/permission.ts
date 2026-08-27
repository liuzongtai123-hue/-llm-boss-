import { errMsg } from '../shared/utils';
// 动态申请 LLM 域名权限：测试连接 / LLM 解析前调用，确保能访问用户自有模型网关。
// 必须在用户手势（Options 页点击）中调用，否则 chrome.permissions.request 会被拒。
export async function ensureLlmPermission(
  baseUrl: string,
): Promise<{ ok: boolean; message?: string }> {
  try {
    if (!baseUrl || !baseUrl.trim()) return { ok: false, message: '请先填写 Base URL' };
    const origin = new URL(baseUrl).origin;
    const needed = `${origin}/*`;
    const has = await chrome.permissions.contains({ origins: [needed] });
    if (has) return { ok: true };
    const granted = await chrome.permissions.request({ origins: [needed] });
    if (granted) return { ok: true };
    return {
      ok: false,
      message: '未授予该模型域名权限，无法访问接口（可在扩展管理页手动授予）',
    };
  } catch (e) {
    return { ok: false, message: errMsg(e) };
  }
}
