// 简历 Tab：上传/粘贴 → LLM 解析填入 → 可手动修改，所有字段允许空置。
import { useRef, useState, type ChangeEvent } from 'react';
import { Field, TextArea, TextInput, NumberInput, Button } from '../ui';
import { useOptionsStore } from '../store';
import { parseResumeWithLLM } from '../resume-llm';
import { readResumeFile } from '../file-read';
import { ensureLlmPermission } from '../../llm/permission';
import type { ResumeRecord } from '../../shared/types';

export function ResumeTab() {
  const resume = useOptionsStore((s) => s.resume);
  const patchResume = useOptionsStore((s) => s.patchResume);
  const llmBaseUrl = useOptionsStore((s) => s.config.llm.baseUrl);
  const apiKeyPlain = useOptionsStore((s) => s.apiKeyPlain);

  const fileRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [parseBusy, setParseBusy] = useState(false);

  const set = <K extends keyof ResumeRecord>(k: K, v: ResumeRecord[K]) =>
    patchResume({ [k]: v } as Partial<ResumeRecord>);

  const onFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    if (!f) return;
    setBusy(true);
    setMsg(null);
    try {
      const text = await readResumeFile(f);
      set('raw_text', text);
      setMsg({ ok: true, text: `已读取「${f.name}」，共 ${text.length} 字` });
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const onParse = async () => {
    if (!resume.raw_text.trim()) {
      setMsg({ ok: false, text: '请先粘贴或上传简历全文' });
      return;
    }
    const llm = useOptionsStore.getState().config.llm;
    if (!llmBaseUrl.trim() || !apiKeyPlain.trim()) {
      setMsg({ ok: false, text: '请先在「LLM」页填写 Base URL 与 API Key 并保存' });
      return;
    }
    const perm = await ensureLlmPermission(llmBaseUrl);
    if (!perm.ok) {
      setMsg({ ok: false, text: perm.message ?? '未获得模型域名权限' });
      return;
    }
    setParseBusy(true);
    setMsg(null);
    try {
      const parsed = await parseResumeWithLLM(resume.raw_text, {
        protocol: llm.protocol,
        baseUrl: llmBaseUrl,
        apiKey: apiKeyPlain,
        model: llm.model,
        supportsVision: llm.supportsVision,
        temperature: 0.2,
        maxTokens: 1200,
        timeoutMs: llm.timeoutMs,
        customHeaders: llm.customHeaders,
      });
      patchResume(parsed);
      setMsg({ ok: true, text: 'LLM 已解析并填入字段，可继续手动微调' });
    } catch (err) {
      const m = err instanceof Error ? err.message : String(err);
      setMsg({ ok: false, text: `LLM 解析失败：${m}（已保留原文，你可手动填写）` });
    } finally {
      setParseBusy(false);
    }
  };

  return (
    <div className="max-w-2xl">
      <Field
        label="简历文件上传"
        hint="支持 .txt / .md / .docx / .pdf。上传后原文进入下方文本框，再由 LLM 解析。"
      >
        <input
          ref={fileRef}
          type="file"
          accept=".txt,.md,.docx,.pdf"
          onChange={onFile}
          className="block w-full text-sm text-gray-600"
        />
        {busy && <p className="mt-1 text-xs text-gray-400">读取中…</p>}
      </Field>

      <Field
        label="简历全文"
        hint="粘贴完整简历。LLM 解析后下方字段自动填充，你可逐项手改；原文始终完整保留。"
      >
        <TextArea
          value={resume.raw_text}
          onChange={(v) => set('raw_text', v)}
          rows={10}
          placeholder="在此粘贴简历全文，或上方上传文件…"
        />
      </Field>

      <Button variant="secondary" onClick={onParse} disabled={parseBusy || !resume.raw_text.trim()}>
        {parseBusy ? 'LLM 解析中…' : 'LLM 解析'}
      </Button>

      {msg && (
        <p className={'mt-2 text-sm ' + (msg.ok ? 'text-green-600' : 'text-red-600')}>
          {msg.ok ? '✓ ' : '✗ '}
          {msg.text}
        </p>
      )}

      <hr className="my-5 border-gray-200" />

      <Field label="姓名（可空）">
        <TextInput
          value={resume.name ?? ''}
          onChange={(v) => set('name', v || undefined)}
          placeholder="留空将由 LLM/你填写"
        />
      </Field>

      <Field label="学历（自由填写，可空）" hint="每行或逗号分隔，如 本科、硕士。">
        <TextArea
          value={(resume.education ?? []).join('\n')}
          onChange={(v) =>
            set(
              'education',
              v.split(/[\n,，、]/).map((x) => x.trim()).filter(Boolean),
            )
          }
          rows={2}
          placeholder="本科"
        />
      </Field>

      <Field label="技能（自由填写，可空）" hint="每行或逗号分隔一个技能，由你自行填写。">
        <TextArea
          value={(resume.skills ?? []).join('\n')}
          onChange={(v) =>
            set(
              'skills',
              v.split(/[\n,，、]/).map((x) => x.trim()).filter(Boolean),
            )
          }
          rows={4}
          placeholder="Java&#10;Python&#10;React"
        />
      </Field>

      <Field label="工作年限（可空）">
        <NumberInput
          value={resume.experience_years ?? 0}
          onChange={(v) => set('experience_years', v)}
          suffix="年"
          min={0}
          max={50}
        />
      </Field>

      <Field label="亮点 / 项目（每行一条，可空）">
        <TextArea
          value={(resume.highlights ?? []).join('\n')}
          onChange={(v) => set('highlights', v.split('\n').map((x) => x.trim()).filter(Boolean))}
          rows={5}
          placeholder="- 主导 XX 项目…"
        />
      </Field>

      <Field label="摘要（给 LLM 的简历简介，可空）">
        <TextArea
          value={resume.summary}
          onChange={(v) => set('summary', v)}
          rows={3}
          placeholder="留空时运行时将用姓名/技能拼接"
        />
      </Field>
    </div>
  );
}
