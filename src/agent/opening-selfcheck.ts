// ============================================================================
// opening-selfcheck.ts —— 开场白差异化自检（铁律 C3）
//
// 批量生成开场白后，两两计算相似度，任意两条「字符重合 ≥ 80%」判雷同，须回炉。
// 相似度用字符二元组（bigram）Dice 系数，对中文短文本稳健，且对"换几个字"敏感。
// ============================================================================

/** 字符重合相似度：基于字符 bigram 的 Dice 系数，取值 [0,1] */
export function similarity(a: string, b: string): number {
  const s1 = (a || '').trim();
  const s2 = (b || '').trim();
  if (s1 === s2) return 1;
  if (!s1 || !s2) return 0;

  const bigrams = (s: string): Map<string, number> => {
    const m = new Map<string, number>();
    // 单字也计入，保证短文本仍有可比性
    for (let i = 0; i < s.length; i++) {
      m.set(s[i], (m.get(s[i]) ?? 0) + 1);
      if (i < s.length - 1) {
        const bg = s[i] + s[i + 1];
        m.set(bg, (m.get(bg) ?? 0) + 1);
      }
    }
    return m;
  };

  const bg1 = bigrams(s1);
  const bg2 = bigrams(s2);
  let intersection = 0;
  for (const [k, c1] of bg1) {
    const c2 = bg2.get(k);
    if (c2) intersection += Math.min(c1, c2);
  }
  const total = bg1.size + bg2.size;
  return total === 0 ? 0 : (2 * intersection) / total;
}

/** 雷同阈值（铁律 C3：≥80% 判雷同） */
export const DUPLICATE_THRESHOLD = 0.8;

export interface DuplicatePair {
  i: number;
  j: number;
  score: number;
}

/** 找出所有相似度 ≥ 阈值的下标对（i<j） */
export function findDuplicatePairs(openings: string[], threshold = DUPLICATE_THRESHOLD): DuplicatePair[] {
  const pairs: DuplicatePair[] = [];
  for (let i = 0; i < openings.length; i++) {
    for (let j = i + 1; j < openings.length; j++) {
      const score = similarity(openings[i], openings[j]);
      if (score >= threshold) pairs.push({ i, j, score });
    }
  }
  return pairs;
}

/**
 * 批量差异化自检 + 回炉。
 * 对每一对雷同项，调用 regenerate(index) 重新生成对应下标的开场白（回炉），
 * 直到没有雷同对，或达到最大回炉次数。返回去重后的最终数组。
 *
 * @param openings 初始批量开场白
 * @param regenerate 重新生成第 index 条的函数（通常由 DecisionNodeManager 提供，会再调一次 LLM）
 * @param maxRounds 最大回炉轮数，避免极端情况下死循环
 */
export async function enforceOpeningDiversity(
  openings: string[],
  regenerate: (index: number) => Promise<string>,
  maxRounds = 3,
): Promise<{ openings: string[]; rounds: number; duplicatesFound: number }> {
  let current = [...openings];
  let rounds = 0;
  let duplicatesFound = 0;

  for (let r = 0; r < maxRounds; r++) {
    const dups = findDuplicatePairs(current);
    if (dups.length === 0) break;
    if (r === 0) duplicatesFound = dups.length;
    rounds = r + 1;

    // 每一对里回炉下标较大者（保留其一，重生成另一条以求差异化）
    const toRegenerate = new Set<number>();
    for (const d of dups) toRegenerate.add(d.j);

    for (const idx of toRegenerate) {
      current[idx] = await regenerate(idx);
    }
  }

  return { openings: current, rounds, duplicatesFound };
}
