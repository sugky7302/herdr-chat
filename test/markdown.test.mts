import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isUnifiedDiff, renderCodeBlock, renderDiffBlock, renderMarkdown } from '../webview/markdown.ts';

test('markdown 高亮不崩潰，且跳脫 HTML（agent 輸出的 HTML 不執行）', () => {
  const html = renderMarkdown('```html\n<script>alert("x")</script>\n```');
  assert.ok(html.includes('language-html'), 'html fence 會帶 language class');
  assert.ok(!/<script\b/i.test(html), '<script> 不會成為可執行標籤');
  assert.ok(html.includes('script'), '內容保留但已被跳脫/上色');
  const js = renderCodeBlock('js', 'const x = 1 < 2;');
  assert.ok(js.includes('hljs'), '有高亮 class');
  assert.ok(!/<\s*2;/.test(js) && !js.includes('< 2;'), '比較運算子被跳脫');
});

test('unified diff hunk 分色：hunk/add/del/context 各得其類，且跳脫 HTML', () => {
  const html = renderDiffBlock('@@ -1,2 +1,2 @@\n-<old>\n+<new>\n context');
  assert.ok(html.includes('class="diff-hunk"'));
  assert.ok(html.includes('class="diff-add"'));
  assert.ok(html.includes('class="diff-del"'));
  assert.ok(html.includes('class="diff-context"'));
  assert.ok(html.includes('&lt;old&gt;') && html.includes('&lt;new&gt;'), 'diff 內容跳脫 HTML');
});

test('```diff fence 走 diff 渲染，而非一般高亮', () => {
  const html = renderMarkdown('```diff\n@@ -1 +1 @@\n+added\n-removed\n```');
  assert.ok(html.includes('class="diff-add"'));
  assert.ok(html.includes('class="diff-del"'));
});

test('無語言的 unified diff 內容會被偵測為 diff', () => {
  assert.equal(isUnifiedDiff('@@ -1,2 +1,2 @@\n-x\n+y'), true);
  assert.equal(isUnifiedDiff('--- a/x\n+++ b/x\n-x\n+y'), true);
  assert.equal(isUnifiedDiff('const x = 1;'), false);
  assert.ok(renderCodeBlock(undefined, '--- a/x\n+++ b/x\n-x\n+y').includes('diff-add'));
});

test('內聯 code 的檔案路徑轉成可點擊連結（file:line 與純路徑）', () => {
  const html = renderMarkdown('看 `src/a.ts:12` 與 `README.md` 與 `not_a_file`');
  assert.ok(html.includes('class="file-link" data-path="src/a.ts" data-line="12"'));
  assert.ok(html.includes('class="file-link" data-path="README.md"'));
  assert.ok(html.includes('<code>not_a_file</code>'), '非檔案維持 code');
});
