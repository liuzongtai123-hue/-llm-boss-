// ============================================================================
// 铁律守卫：把「验收清单」变成 CI 里跑的断言，而不是靠人肉全局搜索。
//
// 覆盖：
//   B1  输入相关代码里搜不到 value / textContent / innerText 的赋值
//   B2  点击序列五个事件齐全且顺序正确（源码级顺序检查）
//   约束 3  CSS 选择器只允许出现在 selectors.ts
// ============================================================================
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const CONTENT_DIR = dirname(fileURLToPath(import.meta.url));

function listSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      out.push(...listSourceFiles(full));
    } else if (name.endsWith('.ts') || name.endsWith('.tsx')) {
      out.push(full);
    }
  }
  return out;
}

const FILES = listSourceFiles(CONTENT_DIR);
const isTest = (f: string) => f.endsWith('.test.ts') || f.endsWith('.test.tsx');
const rel = (f: string) => relative(CONTENT_DIR, f).replace(/\\/g, '/');
/** 纯注释行不参与扫描：注释里举例说明不会被执行 */
const isCommentLine = (line: string) => {
  const s = line.trim();
  return s.startsWith('//') || s.startsWith('*') || s.startsWith('/*');
};

/**
 * 禁写模式。故意用字符串拼接构造正则，
 * 这样「全局搜索 .value =」时也不会搜到这个守卫文件本身。
 */
const BANNED = [
  { label: '.' + 'value =', re: new RegExp('\\.\\s*' + 'value' + '\\s*=(?![=>])') },
  { label: '.' + 'textContent =', re: new RegExp('\\.\\s*' + 'text' + 'Content' + '\\s*=(?![=>])') },
  { label: '.' + 'innerText =', re: new RegExp('\\.\\s*' + 'inner' + 'Text' + '\\s*=(?![=>])') },
];

describe('B1 · 输入相关代码里不存在静默写入', () => {
  it('扫描到源文件', () => {
    expect(FILES.length).toBeGreaterThan(4);
  });

  for (const { label, re } of BANNED) {
    it(`没有任何文件出现 ${label}`, () => {
      const hits: string[] = [];
      for (const file of FILES) {
        const lines = readFileSync(file, 'utf8').split('\n');
        lines.forEach((line, i) => {
          if (isCommentLine(line)) return;
          if (re.test(line)) hits.push(`${rel(file)}:${i + 1}  ${line.trim()}`);
        });
      }
      expect(hits).toEqual([]);
    });
  }

  it('event-utils.ts 确实走的是 execCommand("insertText")', () => {
    const src = readFileSync(join(CONTENT_DIR, 'event-utils.ts'), 'utf8');
    expect(src).toContain(`execCommand('insertText'`);
  });
});

describe('B2 · 点击序列源码顺序正确', () => {
  it('五个事件按 pointerdown→mousedown→pointerup→mouseup→click 出现', () => {
    const src = readFileSync(join(CONTENT_DIR, 'event-utils.ts'), 'utf8');
    const body = src.slice(src.indexOf('export function clickWithPointerEvents'));
    const order = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'];
    const positions = order.map((t) => body.indexOf(`'${t}'`));

    expect(positions.every((p) => p >= 0)).toBe(true);
    for (let i = 1; i < positions.length; i += 1) {
      expect(positions[i]).toBeGreaterThan(positions[i - 1]);
    }
  });
});

describe('约束 3 · CSS 选择器集中在 selectors.ts', () => {
  // 整个字符串就是一条选择器的字面量，例如 '.job-card-wrapper' 或 '#nc_1_wrapper'
  const SELECTOR_LITERAL = /(['"])([.#][a-zA-Z][\w-]*(?:[\s,>+~]+[.#[]?[\w[\]"'*=~^$-]+)*)\1/;

  it('业务代码里不出现裸选择器字面量', () => {
    const hits: string[] = [];
    for (const file of FILES) {
      if (isTest(file) || rel(file) === 'selectors.ts') continue;
      const lines = readFileSync(file, 'utf8').split('\n');
      lines.forEach((line, i) => {
        if (isCommentLine(line)) return;
        if (SELECTOR_LITERAL.test(line)) hits.push(`${rel(file)}:${i + 1}  ${line.trim()}`);
      });
    }
    expect(hits).toEqual([]);
  });
});
