import { useEffect, useState } from 'react';
import { errMsg } from '../shared/utils';
import { useOptionsStore } from './store';
import { ResumeTab } from './tabs/ResumeTab';
import { ExpectationTab } from './tabs/ExpectationTab';
import { OpeningTab } from './tabs/OpeningTab';
import { LLMTab } from './tabs/LLMTab';
import { AdvancedTab } from './tabs/AdvancedTab';
import { DebugTab } from './tabs/DebugTab';
import { Button } from './ui';

type TabKey = 'resume' | 'expectation' | 'opening' | 'llm' | 'advanced' | 'debug';
const TABS: Array<{ key: TabKey; label: string }> = [
  { key: 'resume', label: '简历' },
  { key: 'expectation', label: '求职期望' },
  { key: 'opening', label: '开场白' },
  { key: 'llm', label: 'LLM' },
  { key: 'advanced', label: '高级' },
  { key: 'debug', label: '调试台' },
];

export default function App() {
  const loaded = useOptionsStore((s) => s.loaded);
  const load = useOptionsStore((s) => s.load);
  const saving = useOptionsStore((s) => s.saving);
  const save = useOptionsStore((s) => s.save);
  const config = useOptionsStore((s) => s.config);

  const [tab, setTab] = useState<TabKey>('resume');
  const [saveOk, setSaveOk] = useState(false);
  const [saveErr, setSaveErr] = useState('');
  const [permNote, setPermNote] = useState('');

  useEffect(() => {
    load();
  }, [load]);

  const onSave = async () => {
    setSaveErr('');
    setPermNote('');
    // 任务 6：保存时动态申请 LLM 域名权限（用户手势内调用）
    const base = config.llm.baseUrl.trim();
    if (base && typeof chrome !== 'undefined' && chrome.permissions?.request) {
      try {
        const origin = new URL(base).origin;
        const granted = await chrome.permissions.request({ origins: [`${origin}/*`] });
        if (!granted) setPermNote('⚠ 域名权限未授予，运行时 fetch 可能被 CORS 拦截（可在扩展管理页手动授予）');
      } catch (e) {
        setPermNote('权限申请异常：' + (errMsg(e)));
      }
    }
    const r = await save();
    if (!r.ok) setSaveErr(r.error || '保存失败');
    else {
      setSaveOk(true);
      setTimeout(() => setSaveOk(false), 2500);
    }
  };

  if (!loaded) {
    return <div className="p-6 text-sm text-gray-500">加载配置中…</div>;
  }

  return (
    <div className="mx-auto flex min-h-screen max-w-4xl flex-col bg-gray-50 text-gray-800">
      <header className="border-b border-gray-200 bg-white px-6 py-4">
        <h1 className="text-lg font-semibold">BOSS 投递助手 · 配置中心</h1>
        <p className="mt-0.5 text-xs text-gray-400">LLM Agent + 固化 Workflow · 所有数据本地存储</p>
      </header>

      {/* Tab 导航 */}
      <nav className="flex gap-1 border-b border-gray-200 bg-white px-6">
        {TABS.map((t) => (
          <button
            key={t.key}
            type="button"
            onClick={() => setTab(t.key)}
            className={
              'border-b-2 px-4 py-3 text-sm font-medium transition ' +
              (tab === t.key
                ? 'border-blue-500 text-blue-600'
                : 'border-transparent text-gray-500 hover:text-gray-700')
            }
          >
            {t.label}
          </button>
        ))}
      </nav>

      {/* Tab 内容 */}
      <main className="flex-1 overflow-auto px-6 py-6">
        {tab === 'resume' && <ResumeTab />}
        {tab === 'expectation' && <ExpectationTab />}
        {tab === 'opening' && <OpeningTab />}
        {tab === 'llm' && <LLMTab />}
        {tab === 'advanced' && <AdvancedTab />}
        {tab === 'debug' && <DebugTab />}
      </main>

      {/* 全局保存栏 */}
      <footer className="sticky bottom-0 flex items-center gap-4 border-t border-gray-200 bg-white px-6 py-3">
        <Button onClick={onSave} disabled={saving}>
          {saving ? '保存中…' : '保存全部配置'}
        </Button>
        {saveOk && <span className="text-sm text-green-600">✓ 已保存</span>}
        {saveErr && <span className="text-sm text-red-600">✗ {saveErr}</span>}
        {permNote && <span className="text-xs text-amber-600">{permNote}</span>}
      </footer>
    </div>
  );
}
