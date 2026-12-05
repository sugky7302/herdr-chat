// 小型 Markdown 轉 HTML。先跳脫所有 HTML，再加入有限的格式，所以 agent 輸出的 HTML 不會被執行。
//
// 高亮方案：highlight.js 常用語言子集（core + 手動註冊），而非 shiki。
// 理由：webview CSP 是 `script-src 'nonce-…'`（default-src 'none'），shiki 需要動態 import 文法檔
// （或 WASM oniguruma），在 CSP 下會破；highlight.js 是同步、無動態載入、體積小，可被 esbuild 直接
// bundle 進 webview.js。色票用 VS Code 主題變數（--vscode-terminal-ansi*）套色，明暗主題自動一致。

import hljs from 'highlight.js/lib/core';
import javascript from 'highlight.js/lib/languages/javascript';
import typescript from 'highlight.js/lib/languages/typescript';
import python from 'highlight.js/lib/languages/python';
import bash from 'highlight.js/lib/languages/bash';
import json from 'highlight.js/lib/languages/json';
import markdownLang from 'highlight.js/lib/languages/markdown';
import diffLang from 'highlight.js/lib/languages/diff';
import css from 'highlight.js/lib/languages/css';
import xml from 'highlight.js/lib/languages/xml';

hljs.registerLanguage('javascript', javascript);
hljs.registerLanguage('js', javascript);
hljs.registerLanguage('typescript', typescript);
hljs.registerLanguage('ts', typescript);
hljs.registerLanguage('python', python);
hljs.registerLanguage('py', python);
hljs.registerLanguage('bash', bash);
hljs.registerLanguage('sh', bash);
hljs.registerLanguage('shell', bash);
hljs.registerLanguage('json', json);
hljs.registerLanguage('markdown', markdownLang);
hljs.registerLanguage('md', markdownLang);
hljs.registerLanguage('diff', diffLang);
hljs.registerLanguage('css', css);
hljs.registerLanguage('html', xml);
hljs.registerLanguage('xml', xml);

const AUTO_DETECT_LANGS = ['javascript', 'typescript', 'python', 'bash', 'json', 'markdown', 'css', 'html', 'diff'];
const MAX_AUTO_DETECT_CHARS = 200_000;

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** 判斷是否為 unified diff（```diff 或工具輸出中的 @@ hunk / --- +++ 開頭）。 */
export function isUnifiedDiff(code: string): boolean {
  return /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/m.test(code)
    || /^(--- |\+\+\+ )/.test(code.trimStart());
}

/** 把 unified diff 依 hunk 分色渲染（+/-/context 行，行首符號保留）。 */
export function renderDiffBlock(hunks: string): string {
  const lines = hunks.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  for (const line of lines) {
    if (/^@@ /.test(line)) out.push(`<div class="diff-hunk">${escapeHtml(line)}</div>`);
    else if (line === '+' || (/^\+[^+]/.test(line))) out.push(`<div class="diff-add">${escapeHtml(line)}</div>`);
    else if (line === '-' || (/^-[^-]/.test(line))) out.push(`<div class="diff-del">${escapeHtml(line)}</div>`);
    else out.push(`<div class="diff-context">${escapeHtml(line)}</div>`);
  }
  return `<div class="diff">${out.join('')}</div>`;
}

const LANG_ALIAS: Record<string, string> = {
  js: 'javascript', ts: 'typescript', py: 'python', sh: 'bash', shell: 'bash', zsh: 'bash',
  yml: 'yaml', md: 'markdown', html: 'html', htm: 'html', xhtml: 'html', vue: 'html', svelte: 'html',
};

function normalizeLang(lang: string | undefined): string | null {
  if (!lang) return null;
  const value = lang.toLowerCase().trim();
  if (!value) return null;
  return LANG_ALIAS[value] ?? value;
}

/** 依 fence 語言上色；無語言時自動偵測。diff 內容走 renderDiffBlock。 */
export function renderCodeBlock(lang: string | undefined, code: string): string {
  const norm = normalizeLang(lang);
  if (norm === 'diff' || (!norm && isUnifiedDiff(code))) {
    return renderDiffBlock(code);
  }
  let highlighted: string | null = null;
  if (norm && hljs.getLanguage(norm)) {
    try {
      highlighted = hljs.highlight(code, { language: norm, ignoreIllegals: true }).value;
    } catch {
      highlighted = null;
    }
  }
  if (!highlighted && code.length <= MAX_AUTO_DETECT_CHARS) {
    try {
      highlighted = hljs.highlightAuto(code, AUTO_DETECT_LANGS).value;
    } catch {
      highlighted = null;
    }
  }
  const body = highlighted ?? escapeHtml(code);
  const label = escapeHtml(norm ?? 'auto');
  return `<pre><code class="hljs language-${label}">${body}</code></pre>`;
}

/** 判斷文字是否像檔案路徑，並抽出 path/line。 */
function fileRef(text: string): { path: string; line?: number } | null {
  const lineMatch = /^(.+?):(\d+)$/.exec(text);
  if (lineMatch && /\.[A-Za-z0-9]+$/.test(lineMatch[1])) {
    return { path: lineMatch[1], line: Number(lineMatch[2]) };
  }
  if (/^[^\s:*?"<>|]+\/\S*\.(ts|tsx|js|jsx|mjs|cjs|py|json|md|css|scss|html|go|rs|java|c|cpp|h|hpp|sh|bash|yaml|yml|toml|sql|rb|php|vue|svelte)$/i.test(text)) {
    return { path: text };
  }
  if (/^[^\s:*?"<>|]+\.[A-Za-z0-9]{1,8}$/.test(text)) return { path: text };
  return null;
}

/** 把內聯 code 轉成可點擊的檔案連結（非檔案則維持 <code>）。 */
function renderFileLink(text: string): string {
  const ref = fileRef(text);
  if (!ref) return `<code>${escapeHtml(text)}</code>`;
  const dataLine = ref.line !== undefined ? ` data-line="${ref.line}"` : '';
  return `<span class="file-link" data-path="${escapeHtml(ref.path)}"${dataLine} role="link" tabindex="0">${escapeHtml(text)}</span>`;
}

function inline(text: string): string {
  const codes: string[] = [];
  let html = escapeHtml(text).replace(/`([^`]+)`/g, (_, code) => {
    codes.push(renderFileLink(code));
    return `\u0000${codes.length - 1}\u0000`;
  });
  html = html
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>')
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, href) =>
      /^(https?:|mailto:)/.test(href) ? `<a href="${href}">${label}</a>` : `<span class="path">${label}</span>`,
    );
  return html.replace(/\u0000(\d+)\u0000/g, (_, index) => codes[Number(index)]);
}

function splitTableCells(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) trimmed = trimmed.slice(0, -1);
  const cells: string[] = [];
  let current = '';
  let inCode = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === '`' && trimmed[i - 1] !== '\\') {
      inCode = !inCode;
      current += ch;
    } else if (ch === '\\' && trimmed[i + 1] === '|') {
      current += '|';
      i++;
    } else if (ch === '|' && !inCode) {
      cells.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function parseTableAlignments(line: string | undefined, columnCount: number): ('left' | 'center' | 'right' | null)[] | null {
  if (!line || !line.includes('|')) return null;
  const cells = splitTableCells(line);
  if (cells.length === 0 || cells.length !== columnCount) return null;
  const aligns: ('left' | 'center' | 'right' | null)[] = [];
  for (const cell of cells) {
    if (!/^:?-+:?$/.test(cell)) return null;
    const left = cell.startsWith(':');
    const right = cell.endsWith(':');
    aligns.push(left && right ? 'center' : right ? 'right' : left ? 'left' : null);
  }
  return aligns;
}

export function renderMarkdown(source: string): string {
  const lines = source.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  let paragraph: string[] = [];
  let list: { tag: 'ul' | 'ol'; items: string[] } | null = null;

  const flushParagraph = () => {
    if (paragraph.length) out.push(`<p>${paragraph.map(inline).join('<br>')}</p>`);
    paragraph = [];
  };
  const flushList = () => {
    if (list) out.push(`<${list.tag}>${list.items.map((item) => `<li>${inline(item)}</li>`).join('')}</${list.tag}>`);
    list = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = /^\s*(```|~~~)\s*([\w+-]*)/.exec(line);
    if (fence) {
      flushParagraph();
      flushList();
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trimStart().startsWith(fence[1])) body.push(lines[i++]);
      out.push(renderCodeBlock(fence[2] || undefined, body.join('\n')));
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      flushParagraph();
      flushList();
      const level = Math.min(heading[1].length + 2, 6);
      out.push(`<h${level}>${inline(heading[2])}</h${level}>`);
      continue;
    }
    if (line.includes('|')) {
      const headers = splitTableCells(line);
      const aligns = headers.length > 0 ? parseTableAlignments(lines[i + 1], headers.length) : null;
      if (aligns) {
        flushParagraph();
        flushList();
        const attr = (col: number) => (aligns[col] ? ` style="text-align:${aligns[col]}"` : '');
        const thead = `<thead><tr>${headers.map((cell, col) => `<th${attr(col)}>${inline(cell)}</th>`).join('')}</tr></thead>`;
        const rows: string[] = [];
        i += 2;
        while (i < lines.length && lines[i].trim() && lines[i].includes('|') && !/^\s*(```|~~~)/.test(lines[i])) {
          const cells = splitTableCells(lines[i]);
          const rowCells = headers.map((_, col) => `<td${attr(col)}>${inline(cells[col] ?? '')}</td>`).join('');
          rows.push(`<tr>${rowCells}</tr>`);
          i++;
        }
        i--;
        const tbody = rows.length ? `<tbody>${rows.join('')}</tbody>` : '';
        out.push(`<div class="table-wrap"><table>${thead}${tbody}</table></div>`);
        continue;
      }
    }
    const bullet = /^\s*[-*+]\s+(.*)$/.exec(line);
    const numbered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (bullet || numbered) {
      flushParagraph();
      const tag = bullet ? 'ul' : 'ol';
      if (list && list.tag !== tag) flushList();
      list ??= { tag, items: [] };
      list.items.push((bullet ?? numbered)![1]);
      continue;
    }
    if (/^\s*>\s?/.test(line)) {
      flushParagraph();
      flushList();
      out.push(`<blockquote>${inline(line.replace(/^\s*>\s?/, ''))}</blockquote>`);
      continue;
    }
    if (!line.trim()) {
      flushParagraph();
      flushList();
      continue;
    }
    flushList();
    paragraph.push(line);
  }
  flushParagraph();
  flushList();
  return out.join('');
}
