// 读取上传的简历文件为纯文本。支持 .txt/.md/.docx/.pdf。
import mammoth from 'mammoth';
import * as pdfjsLib from 'pdfjs-dist';
// Vite 会把 worker 文件放入 assets/；扩展页面内 import.meta.url 即为 chrome-extension://.../assets/... 形式。
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

async function readPdf(file: File): Promise<string> {
  const buf = await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data: buf }).promise;
  const parts: string[] = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i);
    const textContent = await page.getTextContent();
    const pageText = textContent.items.map((item: any) => item.str).join(' ');
    parts.push(pageText);
  }
  return parts.join('\n').replace(/\s+/g, ' ').trim();
}

export async function readResumeFile(file: File): Promise<string> {
  const name = (file.name || '').toLowerCase();
  if (name.endsWith('.txt') || name.endsWith('.md') || name.endsWith('.text')) {
    return await file.text();
  }
  if (name.endsWith('.docx')) {
    const buf = await file.arrayBuffer();
    const result = await mammoth.extractRawText({ arrayBuffer: buf });
    return result.value || '';
  }
  if (name.endsWith('.pdf')) {
    return await readPdf(file);
  }
  throw new Error(`不支持的文件类型：${file.name}（仅支持 .txt / .md / .docx / .pdf）`);
}
