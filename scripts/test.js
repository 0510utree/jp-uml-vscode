'use strict';
// node scripts/test.js — VS Code なしで確かめられる部分のテスト
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');
// require('vscode') を空のものに差しかえる
const origLoad = Module._load;
const vsMock = {};
Module._load = function (req, ...rest) { return req === 'vscode' ? vsMock : origLoad.call(this, req, ...rest); };
const { markdownItPlugin, diagnosticsFor, planTree, treeBlockOf } = require('../src/extension.js');
const { findBlocks, labelOf } = require('../src/blocks.js');
const { standaloneSvg } = require('../src/bake.js');
const engine = require('../engine/jp-uml.js');
const iconOf = require('../src/icons.js').makeIconLookup(require('../media/lucide-icons.json'), engine.iconCandidates);

const md = `# テスト

\`\`\`js
\`\`\`jp_uml
これはコードの中
\`\`\`

\`\`\`jp_uml
フロー
  A --> B
\`\`\`

- 箇条書き
  ~~~~jp_uml
  ---
  title: 構成
  ---
  ツリー
  src/
    main.js
  ~~~~

\`\`\`jp_uml
フロー
  A --> 
  赤: ない
\`\`\`
`;

// 1. ブロックを探す（ほかの言語のブロックの中は無視、~~~ と字下げも読む）
const blocks = findBlocks(md);
assert.strictEqual(blocks.length, 3);
assert.deepStrictEqual(blocks.map((b) => b.fenceLine), [7, 13, 22]);
assert.strictEqual(blocks[1].src.split('\n')[3], 'ツリー');
assert.strictEqual(labelOf(blocks[0].src, 0), '図1');
assert.strictEqual(labelOf(blocks[1].src, 1), '構成');

// 2. markdown-it: jp_uml だけを箱にする
const MarkdownIt = require('markdown-it');
const it = markdownItPlugin(new MarkdownIt());
const html = it.render(md);
assert.strictEqual((html.match(/class="jp-uml-block"/g) || []).length, 3);
assert.ok(html.includes('<pre class="jp-uml-src">フロー\n  A --&gt; B\n</pre>'));
assert.ok(html.includes('<code class="language-js">'));

// 3. 記法の誤りを、ノートの行番号で知らせる
const d = diagnosticsFor(md);
assert.strictEqual(d.length, 1);
assert.strictEqual(d[0].severity, 'error');
assert.strictEqual(d[0].line, 24, JSON.stringify(d));
const d2 = diagnosticsFor('```jp_uml\nフロー\n  A --> B\n  赤: Z\n```\n');
assert.deepStrictEqual(d2.map((x) => [x.line, x.severity]), [[3, 'warning']]);

// 4. 保存用 SVG: <style>・class・var() が残らない
const cases = [
  'フロー\n  A[開始] --> B{判断}\n  B --> C[(DB)]\n  B --> D>旗]\n  赤: C\n  濃い青: D',
  'シーケンス\n  U=利用者 A=受付\n  U->>A: 依頼\n  alt 成功\n    A-->>U: 完了\n  end\n  Note over U,A: # 見出し<br>本文\n  alt: 赤',
  'クラス図\n  動物 <|-- 犬\n  動物 : +int 年齢',
  'ツリー\nsrc/   # ソース\n  a.md\n  .md: 紫\n  説明: 青',
  'フロー\n  A[fa:fa-home 家] --> B[fa:fa-user 人]\n  B --> C[lucide:database]\n  赤: B',
  '---\nconfig:\n  theme: dark\n---\nフロー\n  A --> B',
];
const outDir = path.join(__dirname, '../test-out');
fs.mkdirSync(outDir, { recursive: true });
cases.forEach((src, i) => {
  const s = standaloneSvg(engine.render(src, { icon: iconOf }).svg);
  assert.ok(!/<style|class=|var\(|rgba\(/.test(s), `case ${i}: CSS が残っている`);
  assert.ok(!/fill="#[0-9a-f]{8}"/i.test(s), `case ${i}: 8桁の色が残っている`);
  assert.ok(/<rect x="[-\d.]+" y="[-\d.]+" width="[\d.]+" height="[\d.]+" fill="/.test(s), `case ${i}: 背景がない`);
  assert.ok(/<svg[^>]* font-family="/.test(s), `case ${i}: 文字の書体がない`);
  fs.writeFileSync(path.join(outDir, `case${i}.svg`), s);
});
const icon = fs.readFileSync(path.join(outDir, 'case4.svg'), 'utf8');
assert.ok(!/currentColor/.test(icon), 'currentColor が残っている');
assert.ok(/<path d="M15 21v-8a1 1 0 0 0-1-1h-4/.test(icon), 'house のアイコンがない');
const dark = fs.readFileSync(path.join(outDir, 'case5.svg'), 'utf8');
assert.ok(/<rect [^>]*fill="#333333"/.test(dark), 'dark テーマの背景');

// 5. ツリー図から作るものの一覧（実際のフォルダで、すでにあるもの・作れないものを分ける）
const os = require('os');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jpuml-'));
fs.mkdirSync(path.join(tmp, 'my-app'));
fs.writeFileSync(path.join(tmp, 'my-app/README.md'), '');
fs.writeFileSync(path.join(tmp, 'my-app/src'), '');
Object.assign(vsMock, {
  Uri: { joinPath: (u, ...segs) => ({ fsPath: path.join(u.fsPath, ...segs) }) },
  FileType: { File: 1, Directory: 2 },
  workspace: { fs: { stat: async (u) => { const st = fs.statSync(u.fsPath); return { type: st.isDirectory() ? 2 : 1 }; } } },
});
const done = (async () => {
  const plan = await planTree({ fsPath: tmp }, 'ツリー\nmy-app/\n  src/\n    main.ts\n  docs/guide.md\n  .github/\n    ci.yml\n  README.md\n  ...');
  const names = (xs) => xs.map((x) => x.rel + (x.folder ? '/' : '')).join(' ');
  assert.strictEqual(names(plan.create), 'my-app/docs/ my-app/docs/guide.md my-app/.github/ my-app/.github/ci.yml');
  assert.strictEqual(names(plan.exists), 'my-app/ my-app/README.md');
  assert.strictEqual(names(plan.conflict), 'my-app/src/ my-app/src/main.ts');
  assert.throws(() => engine.treePaths('ツリー\na\n  ../x'), /使えません/);
  // 6. フォルダ → ツリー図 → 作るものの一覧 が元のフォルダと同じになる
  vsMock.workspace.fs.readDirectory = async (u) => fs.readdirSync(u.fsPath, { withFileTypes: true }).map((e) => [e.name, e.isDirectory() ? 2 : 1]);
  fs.mkdirSync(path.join(tmp, 'my-app/sub 10/deep'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'my-app/sub 2'));
  fs.writeFileSync(path.join(tmp, 'my-app/x # y.md'), '');
  fs.mkdirSync(path.join(tmp, 'my-app/node_modules'));
  const r = await treeBlockOf({ fsPath: path.join(tmp, 'my-app') }, ['node_modules']);
  assert.strictEqual(r.text, '```jp_uml\nツリー\nmy-app/\n  sub 2/\n  sub 10/\n    deep/\n  README.md\n  src\n  "x # y.md"\n```\n');
  const body = r.text.split('\n').slice(1, -2).join('\n');
  assert.strictEqual(engine.treePaths(body).map((e) => e.path).join(','), 'my-app,my-app/sub 2,my-app/sub 10,my-app/sub 10/deep,my-app/README.md,my-app/src,my-app/x # y.md');
  fs.rmSync(tmp, { recursive: true, force: true });
})();

// 7. 入力補完・Mermaid からの変換・テンプレート
const { completionsAt } = require('../src/complete.js');
assert.ok(completionsAt('', 0, '').some((c) => c.label === '状態遷移図'));
assert.ok(completionsAt('フロー\n  A --> B\n  ', 2, '  B:::').every((c) => c.kind === 'color'));
assert.deepStrictEqual(completionsAt('シーケンス\n U=利用者 A=受付\n U->>A: x\n  ', 3, '  ').filter((c) => c.kind === 'name').map((c) => c.label), ['U', 'A']);
const conv = engine.convertMermaidBlocks('```mermaid\nsequenceDiagram\n  A-->B: x\n```\n```mermaid\njourney\n```\n');
assert.strictEqual(conv.converted, 1); assert.deepStrictEqual(conv.skipped, ['journey']);
assert.ok(conv.text.startsWith('```jp_uml\nsequenceDiagram\n  A-.-B: x\n```'));
for (const t of engine.templates(Date.UTC(2026, 11, 3))) assert.deepStrictEqual(engine.render(t.src).warnings, [], t.id);

done.then(() => console.log('ok: すべてのテストに通りました')).catch((e) => { console.error(e); process.exit(1); });
