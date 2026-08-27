// ============================================================================
// chrome-storage.ts —— chrome.storage.local 的 Promise 封装
//
// 为什么需要这个文件：
//   - options 页面运行在 chrome-extension://<id> origin
//   - Content Script 运行在 https://www.zhipin.com origin
//   - IndexedDB 按 origin 隔离，所以 options 页存的数据 CS 读不到
//   - chrome.storage.local 是扩展所有上下文共享的，因此用它做配置/简历同步
//
// 当前范围：仅同步「配置 + 简历」这两个跨上下文必需的数据。
// 运行期数据（sent_records / daily_communicated_jobs / jobs 等）仍保留在
// IndexedDB，阶段 8 编排器再统一处理跨上下文同步。
// ============================================================================
import type { ConfigRecord, ResumeRecord, SentRecord, DailyCommRecord } from '../shared/types';
import { errMsg } from '../shared/utils';

type ChromeStorageGet = (keys: string | string[] | Record<string, unknown> | null, callback: (items: Record<string, unknown>) => void) => void;
type ChromeStorageSet = (items: Record<string, unknown>, callback?: () => void) => void;
type ChromeStorageRemove = (keys: string | string[], callback?: () => void) => void;

function getStorage() {
  const c = (globalThis as unknown as { chrome?: { storage?: { local?: { get: ChromeStorageGet; set: ChromeStorageSet; remove: ChromeStorageRemove } } } }).chrome;
  if (!c?.storage?.local) {
    // 常见原因：扩展被重新加载后，已打开页面里的旧 Content Script 上下文失效，
    // chrome.storage API 随之不可用。刷新页面即可注入新的有效上下文。
    throw new Error(
      'chrome.storage.local 不可用：扩展上下文已失效。' +
      '请先刷新当前 BOSS 页面（F5），如仍失败请进入 chrome://extensions 重新加载扩展后再刷新页面。',
    );
  }
  return c.storage.local;
}

function promisifyGet(keys: string | string[] | Record<string, unknown> | null): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    try {
      getStorage().get(keys, (items) => {
        // Chrome 回调里如果有 runtime.lastError 表示出错
        const err = (globalThis as unknown as { chrome?: { runtime?: { lastError?: { message: string } } } }).chrome?.runtime?.lastError;
        if (err) reject(new Error(err.message));
        else resolve(items);
      });
    } catch (e) {
      reject(e);
    }
  });
}

function promisifySet(items: Record<string, unknown>): Promise<void> {
  return new Promise((resolve, reject) => {
    try {
      getStorage().set(items, () => {
        const err = (globalThis as unknown as { chrome?: { runtime?: { lastError?: { message: string } } } }).chrome?.runtime?.lastError;
        if (err) reject(new Error(err.message));
        else resolve();
      });
    } catch (e) {
      reject(e);
    }
  });
}

function promisifyRemove(keys: string | string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    try {
      getStorage().remove(keys, () => {
        const err = (globalThis as unknown as { chrome?: { runtime?: { lastError?: { message: string } } } }).chrome?.runtime?.lastError;
        if (err) reject(new Error(err.message));
        else resolve();
      });
    } catch (e) {
      reject(e);
    }
  });
}

const CONFIG_KEY = 'synced_config';
const RESUME_KEY = 'synced_resume';
const SENT_RECORDS_KEY = 'synced_sent_records';
const DAILY_COMM_KEY = 'synced_daily_communicated_jobs';

export async function saveConfigToChromeStorage(config: ConfigRecord): Promise<void> {
  await promisifySet({ [CONFIG_KEY]: config });
}

export async function loadConfigFromChromeStorage(): Promise<ConfigRecord | undefined> {
  const items = await promisifyGet(CONFIG_KEY);
  const raw = items[CONFIG_KEY];
  if (!raw) return undefined;
  return raw as ConfigRecord;
}

export async function saveResumeToChromeStorage(resume: ResumeRecord): Promise<void> {
  await promisifySet({ [RESUME_KEY]: resume });
}

export async function loadResumeFromChromeStorage(): Promise<ResumeRecord | undefined> {
  const items = await promisifyGet(RESUME_KEY);
  const raw = items[RESUME_KEY];
  if (!raw) return undefined;
  return raw as ResumeRecord;
}

export async function clearChromeStorageConfig(): Promise<void> {
  await promisifyRemove([CONFIG_KEY, RESUME_KEY]);
}

/* ---------------------------------------------------------------------------
 * 运行期数据（发送记录 / 今日已沟通）—— 仅用于诊断面板自测
 * 阶段 8 编排器会统一处理跨上下文同步，这里先提供 chrome.storage.local 版本
 * 供 send-test 注入 sender 的 postSendWriter，确保 options 页能读取发送记录。
 * ------------------------------------------------------------------------- */

export async function loadSentRecordsFromChromeStorage(): Promise<SentRecord[]> {
  const items = await promisifyGet(SENT_RECORDS_KEY);
  const raw = items[SENT_RECORDS_KEY];
  if (!raw || !Array.isArray(raw)) return [];
  return raw as SentRecord[];
}

export async function loadDailyCommFromChromeStorage(): Promise<DailyCommRecord[]> {
  const items = await promisifyGet(DAILY_COMM_KEY);
  const raw = items[DAILY_COMM_KEY];
  if (!raw || !Array.isArray(raw)) return [];
  return raw as DailyCommRecord[];
}

export async function appendSentRecordToChromeStorage(record: SentRecord): Promise<void> {
  const existing = await loadSentRecordsFromChromeStorage();
  // 去重：同 id 覆盖
  const filtered = existing.filter((r) => r.id !== record.id);
  filtered.push(record);
  await promisifySet({ [SENT_RECORDS_KEY]: filtered });
}

export async function incrementDailyCommInChromeStorage(jobKey: string, date: string): Promise<void> {
  const existing = await loadDailyCommFromChromeStorage();
  const idx = existing.findIndex((r) => r.jobKey === jobKey && r.date === date);
  if (idx >= 0) {
    existing[idx] = { ...existing[idx], count: existing[idx].count + 1 };
  } else {
    existing.push({ jobKey, date, count: 1 });
  }
  await promisifySet({ [DAILY_COMM_KEY]: existing });
}

/**
 * postSendGuard 的 chrome.storage.local 版本。
 * 注意：chrome.storage 不支持真正的事务，这里用"读取-修改-写入"模拟原子性；
 * 并发极低（单扩展单任务），足够自测使用。
 */
export async function postSendWriteToChromeStorage(params: {
  jobKey: string;
  opening: string;
  sent: boolean;
  errorType: string | null;
  round: number;
  date: string;
}): Promise<void> {
  const record: SentRecord = {
    id: `${params.jobKey}:${params.round}`,
    jobKey: params.jobKey,
    opening_message: params.opening,
    sent: params.sent,
    sentAt: Date.now(),
    error_type: params.errorType,
  };

  await appendSentRecordToChromeStorage(record);
  if (params.sent) {
    await incrementDailyCommInChromeStorage(params.jobKey, params.date);
  }
}

export async function clearOperationalChromeStorage(): Promise<void> {
  await promisifyRemove([SENT_RECORDS_KEY, DAILY_COMM_KEY]);
}

/** 诊断：返回 chrome.storage.local 中 config / resume 的摘要文本 */
export async function inspectChromeStorage(): Promise<string> {
  try {
    const items = await promisifyGet([CONFIG_KEY, RESUME_KEY]);
    const config = items[CONFIG_KEY] as ConfigRecord | undefined;
    const resume = items[RESUME_KEY] as ResumeRecord | undefined;

    const lines: string[] = [];
    lines.push('=== chrome.storage.local 配置诊断 ===');
    lines.push('');
    lines.push(`configs 同步记录: ${config ? '存在' : '不存在'}`);
    if (config) {
      lines.push(`  updatedAt: ${config.updatedAt ? new Date(config.updatedAt).toLocaleString('zh-CN') : 'undefined'}`);
      lines.push(`  identity_type: ${config.identity_type ?? 'undefined'}`);
      lines.push(`  target_count: ${config.target_count ?? 'undefined'}`);
      lines.push(`  llm 字段: ${config.llm ? '存在' : '不存在'}`);
      if (config.llm) {
        lines.push(`    protocol: ${config.llm.protocol ?? 'undefined'}`);
        lines.push(`    baseUrl: ${config.llm.baseUrl || '(空)'}`);
        lines.push(`    model: ${config.llm.model || '(空)'}`);
        lines.push(`    encryptedApiKey: ${config.llm.encryptedApiKey ? config.llm.encryptedApiKey.slice(0, 8) + '...' : '(空)'}`);
        lines.push(`    supportsVision: ${config.llm.supportsVision}`);
        lines.push(`    timeoutMs: ${config.llm.timeoutMs}`);
      }
    }
    lines.push('');
    lines.push(`resumes 同步记录: ${resume ? '存在' : '不存在'}`);
    if (resume) {
      lines.push(`  updatedAt: ${resume.updatedAt ? new Date(resume.updatedAt).toLocaleString('zh-CN') : 'undefined'}`);
      lines.push(`  raw_text: ${resume.raw_text ? resume.raw_text.length + ' 字' : '(空)'}`);
      lines.push(`  summary: ${resume.summary ? resume.summary.length + ' 字' : '(空)'}`);
    }
    return lines.join('\n');
  } catch (e) {
    const msg = errMsg(e);
    return '读取 chrome.storage.local 异常：' + msg;
  }
}
