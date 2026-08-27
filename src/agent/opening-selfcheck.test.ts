import { describe, it, expect } from 'vitest';
import {
  similarity,
  findDuplicatePairs,
  enforceOpeningDiversity,
  DUPLICATE_THRESHOLD,
} from './opening-selfcheck';

describe('similarity 字符重合', () => {
  it('完全相同 → 1', () => {
    expect(similarity('你好世界', '你好世界')).toBe(1);
  });
  it('完全不同 → 接近 0', () => {
    const s = similarity('React 前端开发经验丰富', '厨师擅长川菜料理');
    expect(s).toBeLessThan(0.2);
  });
  it('近相同的两条（仅末尾 2 字不同）→ 相似度很高，会被判雷同（符合预期）', () => {
    const a = '我是前端工程师，熟悉 React 和 TypeScript，做过电商项目';
    const b = '我是前端工程师，熟悉 React 和 TypeScript，做过社交项目';
    const s = similarity(a, b);
    expect(s).toBeGreaterThanOrEqual(DUPLICATE_THRESHOLD);
  });

  it('不同岗位/不同人 → 相似度低，不会误判雷同', () => {
    const a = '我是前端工程师，熟悉 React，做过电商，方便聊聊这个岗位';
    const b = '我是后端，Go 与微服务经验丰富，搞过支付系统，期待和您交流';
    const s = similarity(a, b);
    expect(s).toBeLessThan(DUPLICATE_THRESHOLD);
  });
});

describe('findDuplicatePairs 雷同检测', () => {
  it('两条几乎一模一样 → 命中雷同对', () => {
    const openings = [
      '我是前端工程师，熟悉 React，做过电商项目，方便聊聊这个岗位~',
      '我是前端工程师，熟悉 React，做过电商项目，方便聊聊这个岗位~',
      '我是后端工程师，熟悉 Go，做过支付系统，期待您的回复',
    ];
    const dups = findDuplicatePairs(openings);
    expect(dups.length).toBe(1);
    expect(dups[0]).toMatchObject({ i: 0, j: 1 });
    expect(dups[0].score).toBeGreaterThanOrEqual(DUPLICATE_THRESHOLD);
  });

  it('十条差异化开场白 → 无雷同对', () => {
    const openings = [
      '我是前端，React 熟，做过电商，想聊聊岗位',
      '后端 Go 经验，搞过支付，希望进一步沟通',
      '测试开发，自动化用例写得多，期待交流',
      '算法岗，NLP 方向，发过论文，想了解团队',
      '产品助理，需求文档能力强，方便聊聊吗',
      'UI 设计，Figma 熟练，作品集丰富，求沟通',
      '数据分析，SQL 和 Python 都用得溜，想加您',
      '运营实习生，社群玩得转，希望跟您学习',
      '安卓开发，Kotlin 写得好，做过 IM 应用',
      '运维，K8s 和 CI/CD 都搭过，想探讨机会',
    ];
    expect(findDuplicatePairs(openings).length).toBe(0);
  });
});

describe('enforceOpeningDiversity 回炉', () => {
  it('存在雷同对时调用 regenerate 重生成，直至去重', async () => {
    const openings = [
      '我是前端工程师，熟悉 React，做过电商项目，方便聊聊这个岗位~',
      '我是前端工程师，熟悉 React，做过电商项目，方便聊聊这个岗位~',
    ];
    // 每次 regenerate 返回一条全新的差异化文本
    let calls = 0;
    const fresh = [
      '我是前端，Vue 也用过，做过可视化大屏，想了解贵团队',
      '前端三年，组件库维护经验，期待和您交流',
    ];
    const result = await enforceOpeningDiversity(openings, async () => {
      const t = fresh[calls++];
      return t;
    });
    expect(calls).toBeGreaterThanOrEqual(1);
    expect(findDuplicatePairs(result.openings).length).toBe(0);
    expect(result.duplicatesFound).toBe(1);
  });

  it('regenerate 仍返回雷同 → 达到最大轮数后停止（不死循环）', async () => {
    const openings = ['完全相同的文本', '完全相同的文本'];
    let calls = 0;
    const result = await enforceOpeningDiversity(
      openings,
      async () => {
        calls++;
        return '完全相同的文本'; // 永远雷同
      },
      3,
    );
    expect(calls).toBe(3);
    expect(result.rounds).toBe(3);
  });
});
