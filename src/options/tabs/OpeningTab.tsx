// 开场白 Tab：默认模板 / 自定义模板 / AI 生成，三选一
import { useEffect, useRef } from 'react';
import { Field, RadioGroup, TextArea } from '../ui';
import { useOptionsStore } from '../store';
import { TEMPLATE_MODE_OPTIONS, DEFAULT_OPENING_TEMPLATE } from '../../shared/constants';

/** 防抖延迟：用户停止输入后多久自动落盘。500ms 既能合并连打，也能即时生效 */
const AUTOSAVE_DEBOUNCE_MS = 500;

export function OpeningTab() {
  const config = useOptionsStore((s) => s.config);
  const patchConfig = useOptionsStore((s) => s.patchConfig);
  const saveOpeningInstruction = useOptionsStore((s) => s.saveOpeningInstruction);
  const openingInstruction = useOptionsStore((s) => s.config.opening_instruction ?? '');

  // 2026-08-24 修复：AI 模式下用户输入自定义提示词后，防抖 500ms 自动落盘到 chrome.storage。
  // 之前用户必须点底部"保存全部配置"才能生效，忘了点就直接跑任务 → 提示词被丢弃。
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    // 仅 AI 模式自动保存（custom 模式的开场白模板走另外的逻辑，不在本任务范围）
    if (config.template_mode !== 'ai') return;
    // 空字符串不触发保存（避免用户全选删除时把空值写进存储，污染已有有效指令）
    if (!openingInstruction.trim()) return;

    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => {
      void saveOpeningInstruction(openingInstruction);
    }, AUTOSAVE_DEBOUNCE_MS);

    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, [openingInstruction, config.template_mode, saveOpeningInstruction]);

  return (
    <div className="max-w-2xl">
      <Field label="开场白模式（三选一）">
        <RadioGroup
          options={TEMPLATE_MODE_OPTIONS}
          value={config.template_mode ?? 'default'}
          onChange={(v) => patchConfig({ template_mode: v })}
        />
      </Field>

      {config.template_mode === 'default' && (
        <Field label="默认模板（预览，运行时由 LLM 生成实际开场白）">
          <div className="rounded-md bg-gray-50 p-3 text-sm text-gray-600">{DEFAULT_OPENING_TEMPLATE}</div>
        </Field>
      )}

      {config.template_mode === 'custom' && (
        <Field label="自定义模板" hint="可用占位符：{job_title} {company} {highlight}。运行时直接发送此模板。">
          <TextArea
            value={config.opening_template ?? ''}
            onChange={(v) => patchConfig({ opening_template: v })}
            rows={6}
            placeholder={DEFAULT_OPENING_TEMPLATE}
          />
        </Field>
      )}

      {config.template_mode === 'ai' && (
        <>
          <Field
            label="AI 生成 · 自定义提示词（可选）"
            hint="告诉 AI 你希望开场白突出什么、避免什么。例如：「突出我做过机器人 AGV 路径规划，语气简洁，不要提期望薪资」。留空则按默认规则生成。"
          >
            <TextArea
              value={config.opening_instruction ?? ''}
              onChange={(v) => patchConfig({ opening_instruction: v })}
              rows={4}
              placeholder="例：突出项目经历与到岗时间，语气真诚不油腻，不提薪资要求"
            />
          </Field>
          <div className="rounded-md bg-blue-50 p-3 text-sm text-blue-700">
            运行时由 LLM 根据 JD、你的简历和上面这条指令生成开场白（≤300 字，含 JD→简历映射）。
          </div>
        </>
      )}
    </div>
  );
}
