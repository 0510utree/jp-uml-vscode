'use strict';
// JP UML Diagrams — VS Code 拡張機能
//   1. Markdown プレビューで ```jp_uml ブロックを図にする（描画はプレビューの中の media/jp-uml-preview.js）
//   2. ブロックの上の「SVG で保存」「SVG をコピー」（CodeLens）とコマンド
//   3. 記法の誤りを「問題」パネルに出す
const vscode = require('vscode');
const path = require('path');
const engine = require('../engine/jp-uml.js');
const { findBlocks, labelOf, safeName } = require('./blocks.js');
const { standaloneSvg } = require('./bake.js');
const { makeIconLookup } = require('./icons.js');
const { completionsAt } = require('./complete.js');
const iconOf = makeIconLookup(require('../media/lucide-icons.json'), engine.iconCandidates);

// ---------------------------------------------------------------- Markdown プレビュー

// ```jp_uml ブロックを、図の元の文字を入れた箱にする。プレビューの中のスクリプトがこれを図に描きかえる
function markdownItPlugin(md) {
  const fence = md.renderer.rules.fence;
  md.renderer.rules.fence = (tokens, idx, options, env, self) => {
    const t = tokens[idx];
    const lang = (t.info || '').trim().split(/\s+/)[0];
    if (lang !== 'jp_uml') return fence(tokens, idx, options, env, self);
    t.attrJoin('class', 'jp-uml-block');
    return `<div${self.renderAttrs(t)}><pre class="jp-uml-src">${md.utils.escapeHtml(t.content)}</pre></div>\n`;
  };
  return md;
}

// ---------------------------------------------------------------- SVG の保存・コピー

function renderBlock(block) {
  const { svg } = engine.render(block.src, { icon: iconOf });
  return standaloneSvg(svg);
}

function errorText(e) {
  return e instanceof engine.JpUmlError ? e.message : `描画に失敗しました（${e && e.message}）`;
}

// 対象のブロックを決める: 引数の番号 → カーソルのあるブロック → 1つだけならそれ → 選んでもらう
async function pickBlock(doc, index, editor) {
  const blocks = findBlocks(doc.getText());
  if (!blocks.length) { vscode.window.showInformationMessage('このファイルに ```jp_uml ブロックはありません'); return null; }
  if (Number.isInteger(index)) return blocks[index] || null;
  return pickBlockFrom(blocks, editor, doc);
}

async function pickBlockFrom(blocks, editor, doc) {
  if (editor && editor.document === doc) {
    const line = editor.selection.active.line;
    const hit = blocks.find((b) => line >= b.fenceLine && line <= b.endLine);
    if (hit) return hit;
  }
  if (blocks.length === 1) return blocks[0];
  const item = await vscode.window.showQuickPick(blocks.map((b) => ({
    label: labelOf(b.src, b.index), description: `${b.fenceLine + 1}行目`, detail: b.src.split('\n').find((l) => l.trim()) || '', block: b,
  })), { placeHolder: 'どの図にしますか？' });
  return item ? item.block : null;
}

function targetDoc(uri) {
  if (uri instanceof vscode.Uri) return vscode.workspace.openTextDocument(uri);
  const ed = vscode.window.activeTextEditor;
  return ed ? Promise.resolve(ed.document) : Promise.resolve(null);
}

// ノートと同じフォルダに「ノート名-図N.svg」（front matter に title があれば「ノート名-タイトル.svg」）。同じ名前があれば上書き
async function svgUri(doc, block) {
  const name = `${safeName(path.basename(doc.fileName).replace(/\.(md|markdown)$/i, '')) || '図'}-${labelOf(block.src, block.index)}.svg`;
  if (doc.isUntitled || doc.uri.scheme === 'untitled') {
    return vscode.window.showSaveDialog({ defaultUri: vscode.Uri.file(name), filters: { SVG: ['svg'] } });
  }
  return vscode.Uri.joinPath(doc.uri, '..', name);
}

async function saveBlock(doc, block) {
  const data = renderBlock(block);
  const uri = await svgUri(doc, block);
  if (!uri) return null;
  await vscode.workspace.fs.writeFile(uri, Buffer.from(data, 'utf8'));
  return uri;
}

const show = (uri) => vscode.workspace.asRelativePath(uri, false);

async function cmdSave(uri, index) {
  const doc = await targetDoc(uri);
  if (!doc) return;
  const block = await pickBlock(doc, index, vscode.window.activeTextEditor);
  if (!block) return;
  try {
    const out = await saveBlock(doc, block);
    if (out) vscode.window.showInformationMessage(`SVG を保存しました: ${show(out)}`);
  } catch (e) { vscode.window.showErrorMessage(`SVG を保存できませんでした: ${errorText(e)}`); }
}

async function cmdSaveAll(uri) {
  const doc = await targetDoc(uri);
  if (!doc) return;
  const blocks = findBlocks(doc.getText());
  if (!blocks.length) { vscode.window.showInformationMessage('このファイルに ```jp_uml ブロックはありません'); return; }
  const saved = []; const failed = [];
  for (const b of blocks) {
    try { const out = await saveBlock(doc, b); if (out) saved.push(show(out)); } catch (e) { failed.push(`${b.fenceLine + 1}行目の図: ${errorText(e)}`); }
  }
  if (saved.length) vscode.window.showInformationMessage(`SVG を ${saved.length} 個保存しました: ${saved.join('、')}`);
  if (failed.length) vscode.window.showErrorMessage(`保存できなかった図があります。${failed.join(' / ')}`);
}

async function cmdCopy(uri, index) {
  const doc = await targetDoc(uri);
  if (!doc) return;
  const block = await pickBlock(doc, index, vscode.window.activeTextEditor);
  if (!block) return;
  try {
    await vscode.env.clipboard.writeText(renderBlock(block));
    vscode.window.showInformationMessage('SVG をコピーしました');
  } catch (e) { vscode.window.showErrorMessage(`SVG をコピーできませんでした: ${errorText(e)}`); }
}

// ---------------------------------------------------------------- PNG で保存
// 拡張機能の本体には画面がないので、見えない小さなパネル（Webview）の中で、SVG を canvas に描いて PNG にする
function svgToPng(svg, scale = 2) {
  const w = parseFloat((/<svg[^>]*\swidth="([\d.]+)"/.exec(svg) || [])[1]) || 800;
  const h = parseFloat((/<svg[^>]*\sheight="([\d.]+)"/.exec(svg) || [])[1]) || 600;
  return new Promise((resolve, reject) => {
    const panel = vscode.window.createWebviewPanel('jpUmlPng', 'JP UML: PNG に変換中…', { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true }, { enableScripts: true });
    const nonce = Math.random().toString(36).slice(2) + Date.now().toString(36);
    let done = false;
    const end = (fn) => { if (done) return; done = true; clearTimeout(timer); panel.dispose(); fn(); };
    const timer = setTimeout(() => end(() => reject(new Error('PNG への変換が時間内に終わりませんでした'))), 20000);
    panel.onDidDispose(() => end(() => reject(new Error('PNG への変換が止められました'))));
    panel.webview.onDidReceiveMessage((m) => {
      if (m && m.ready) { panel.webview.postMessage({ svg, w, h, scale }); return; }
      if (m && m.ok) end(() => resolve(Buffer.from(String(m.data).split(',')[1], 'base64')));
      else end(() => reject(new Error((m && m.error) || 'PNG に変換できませんでした')));
    });
    panel.webview.html = `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; script-src 'nonce-${nonce}';"></head>
<body><p>PNG に変換しています…（すぐに閉じます）</p><script nonce="${nonce}">
const vscode = acquireVsCodeApi();
window.addEventListener('message', (ev) => {
  const { svg, w, h, scale } = ev.data;
  const img = new Image();
  img.onload = () => {
    try {
      const c = document.createElement('canvas'); c.width = Math.ceil(w * scale); c.height = Math.ceil(h * scale);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      vscode.postMessage({ ok: true, data: c.toDataURL('image/png') });
    } catch (e) { vscode.postMessage({ ok: false, error: String(e && e.message) }); }
  };
  img.onerror = () => vscode.postMessage({ ok: false, error: 'SVG を画像として読めませんでした' });
  img.src = 'data:image/svg+xml;base64,' + btoa(unescape(encodeURIComponent(svg)));
});
vscode.postMessage({ ready: true });
</script></body></html>`;
  });
}

async function cmdSavePng(uri, index) {
  const doc = await targetDoc(uri);
  if (!doc) return;
  const block = await pickBlock(doc, index, vscode.window.activeTextEditor);
  if (!block) return;
  try {
    const png = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'PNG に変換しています…' }, () => svgToPng(renderBlock(block)));
    let out = await svgUri(doc, block);
    if (!out) return;
    out = out.with({ path: out.path.replace(/\.svg$/i, '.png') });
    await vscode.workspace.fs.writeFile(out, png);
    vscode.window.showInformationMessage(`PNG を保存しました: ${show(out)}`);
  } catch (e) { vscode.window.showErrorMessage(`PNG を保存できませんでした: ${errorText(e)}`); }
}

// ---------------------------------------------------------------- ツリー図からフォルダ・ファイルを作る

const isTreeBlock = (b) => { try { return engine.parse(b.src).type === 'tree'; } catch (_) { return false; } };

// 作るものの一覧: 途中のフォルダも入れ、すでにあるもの・別の種類があって作れないものに分ける
async function planTree(baseUri, src) {
  const list = []; const seen = new Set();
  for (const e of engine.treePaths(src)) {
    const segs = e.path.split('/');
    for (let k = 1; k <= segs.length; k++) {
      const rel = segs.slice(0, k).join('/');
      if (seen.has(rel)) continue;
      seen.add(rel);
      list.push({ rel, uri: vscode.Uri.joinPath(baseUri, ...segs.slice(0, k)), folder: k < segs.length || e.folder });
    }
  }
  const plan = { create: [], exists: [], conflict: [] };
  for (const x of list) {
    if (plan.conflict.some((c) => x.rel.startsWith(`${c.rel}/`))) { plan.conflict.push(x); continue; }
    let st = null;
    try { st = await vscode.workspace.fs.stat(x.uri); } catch (_) { /* ない */ }
    if (!st) plan.create.push(x);
    else if (((st.type & vscode.FileType.Directory) !== 0) === x.folder) plan.exists.push(x);
    else plan.conflict.push(x);
  }
  return plan;
}

const listText = (xs) => xs.slice(0, 30).map((x) => `  ${x.rel}${x.folder ? '/' : ''}`).join('\n') + (xs.length > 30 ? `\n  ほか ${xs.length - 30} 個` : '');

async function cmdCreateTree(uri, index) {
  const doc = await targetDoc(uri);
  if (!doc) return;
  const blocks = findBlocks(doc.getText()).filter(isTreeBlock);
  if (!blocks.length) { vscode.window.showInformationMessage('このファイルにツリー図はありません'); return; }
  let block = Number.isInteger(index) ? blocks.find((b) => b.index === index) : null;
  if (!block) block = await pickBlockFrom(blocks, vscode.window.activeTextEditor, doc);
  if (!block) return;
  try {
    engine.treePaths(block.src);
  } catch (e) { vscode.window.showErrorMessage(`作成できません: ${errorText(e)}`); return; }
  let base = doc.isUntitled ? null : vscode.Uri.joinPath(doc.uri, '..');
  for (;;) {
    if (!base) {
      const picked = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, canSelectMany: false, openLabel: 'ここに作成' });
      if (!picked || !picked.length) return;
      base = picked[0];
    }
    const plan = await planTree(base, block.src);
    if (!plan.create.length && !plan.conflict.length) { vscode.window.showInformationMessage('ツリーのフォルダ・ファイルは、すべてもうあります'); return; }
    const nf = plan.create.filter((x) => x.folder).length;
    const detail = [
      `作成する場所: ${base.fsPath}`,
      `フォルダ ${nf} 個・ファイル ${plan.create.length - nf} 個を作ります（ファイルの中身は空です）。`,
      plan.create.length ? `\n作るもの:\n${listText(plan.create)}` : '',
      plan.exists.length ? `\nすでにあるので、そのままにするもの:\n${listText(plan.exists)}` : '',
      plan.conflict.length ? `\n同じ名前の別の種類（ファイル／フォルダ）があるので作れないもの:\n${listText(plan.conflict)}` : '',
    ].filter(Boolean).join('\n');
    const items = plan.create.length ? ['作成', '場所を選ぶ…'] : ['場所を選ぶ…'];
    const ans = await vscode.window.showWarningMessage('ツリー図からフォルダ・ファイルを作成', { modal: true, detail }, ...items);
    if (ans === '場所を選ぶ…') { base = null; continue; }
    if (ans !== '作成') return;
    let folders = 0; let files = 0;
    try {
      for (const x of plan.create) {
        if (x.folder) { await vscode.workspace.fs.createDirectory(x.uri); folders++; }
        else { await vscode.workspace.fs.writeFile(x.uri, new Uint8Array()); files++; }
      }
      vscode.window.showInformationMessage(`フォルダ ${folders} 個・ファイル ${files} 個を作成しました`);
    } catch (e) { vscode.window.showErrorMessage(`作成の途中で失敗しました（${e && e.message}）。作成済み: フォルダ ${folders} 個・ファイル ${files} 個`); }
    return;
  }
}

// ---------------------------------------------------------------- フォルダの中身からツリー図を作る

const MAX_ITEMS = 500; const MAX_DEPTH = 12;

// フォルダを読んで、ツリー図（```jp_uml ブロック）の文字にする。除くもの: 設定 jpUml.treeExclude（既定は .git・node_modules など）
async function treeBlockOf(folderUri, exclude) {
  const skip = new Set(exclude || []);
  const coll = new Intl.Collator('ja', { numeric: true, sensitivity: 'base' });
  let count = 0; let cut = false;
  const read = async (uri, depth) => {
    let entries;
    try { entries = await vscode.workspace.fs.readDirectory(uri); } catch (_) { return []; }
    const items = entries.filter(([name]) => !skip.has(name))
      .map(([name, type]) => ({ name, folder: (type & vscode.FileType.Directory) !== 0 }));
    if (items.length && depth >= MAX_DEPTH) { cut = true; return [{ more: true }]; }
    items.sort((a, b) => (b.folder ? 1 : 0) - (a.folder ? 1 : 0) || coll.compare(a.name, b.name));
    const kids = [];
    for (const x of items) {
      if (count >= MAX_ITEMS) { cut = true; kids.push({ more: true }); break; }
      count++;
      kids.push({ name: x.name, folder: x.folder, children: x.folder ? await read(vscode.Uri.joinPath(uri, x.name), depth + 1) : [] });
    }
    return kids;
  };
  const name = path.basename(folderUri.fsPath || folderUri.path) || '/';
  const root = { name, folder: true, children: await read(folderUri, 0) };
  return { text: `\`\`\`jp_uml\n${engine.treeSource(root)}\n\`\`\`\n`, count, cut };
}

const excludeSetting = () => vscode.workspace.getConfiguration('jpUml').get('treeExclude', ['.git', 'node_modules', '.DS_Store', '.obsidian', '.trash']);
const cutNote = (r) => (r.cut ? '。多いので一部を「...」で省きました' : '');

// エクスプローラーでフォルダを右クリック →「ツリー図としてコピー」
async function cmdCopyFolderTree(uri) {
  if (!(uri instanceof vscode.Uri)) {
    const picked = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, canSelectMany: false, openLabel: 'ツリー図にする',
      defaultUri: vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0] ? vscode.workspace.workspaceFolders[0].uri : undefined });
    if (!picked || !picked.length) return;
    uri = picked[0];
  }
  const r = await treeBlockOf(uri, excludeSetting());
  await vscode.env.clipboard.writeText(r.text);
  vscode.window.showInformationMessage(`ツリー図をコピーしました（${r.count} 個${cutNote(r)}）`);
}

// コマンド「フォルダからツリー図を挿入」: フォルダを選ぶと、Markdown のカーソルの位置にツリー図を入れる
async function cmdInsertFolderTree() {
  const editor = vscode.window.activeTextEditor;
  if (!editor || editor.document.languageId !== 'markdown') { return cmdCopyFolderTree(); }
  const ws = vscode.workspace.getWorkspaceFolder(editor.document.uri) || (vscode.workspace.workspaceFolders || [])[0];
  const picked = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, canSelectMany: false, openLabel: 'ツリー図にする',
    defaultUri: ws ? ws.uri : (editor.document.isUntitled ? undefined : vscode.Uri.joinPath(editor.document.uri, '..')) });
  if (!picked || !picked.length) return;
  const r = await treeBlockOf(picked[0], excludeSetting());
  const pos = editor.selection.active;
  const line = editor.document.lineAt(pos.line);
  const atEnd = line.text.trim() !== '';
  await editor.edit((eb) => eb.insert(atEnd ? line.range.end : pos, `${atEnd ? '\n' : ''}${r.text}`));
  if (r.cut) vscode.window.showInformationMessage(`フォルダの中身が多いので、一部を「...」で省きました（${r.count} 個まで）`);
}

// ---------------------------------------------------------------- テンプレート・Mermaid からの変換・入力補完

// コマンド「テンプレートを挿入」
async function cmdInsertTemplate() {
  const editor = vscode.window.activeTextEditor;
  if (!editor) { vscode.window.showInformationMessage('Markdown ファイルを開いてから使ってください'); return; }
  const pick = await vscode.window.showQuickPick(engine.templates().map((t) => ({ label: t.label, detail: t.src.split('\n')[0], t })), { placeHolder: 'どの図のテンプレートを入れますか？' });
  if (!pick) return;
  const pos = editor.selection.active; const line = editor.document.lineAt(pos.line);
  const atEnd = line.text.trim() !== '';
  await editor.edit((eb) => eb.insert(atEnd ? line.range.end : pos, `${atEnd ? '\n' : ''}\`\`\`jp_uml\n${pick.t.src}\n\`\`\`\n`));
}

// コマンド「Mermaid の図を jp_uml に変換」: 選んだ範囲（選んでいなければファイル全体）
async function cmdConvertMermaid(uri, range) {
  const editor = vscode.window.activeTextEditor;
  const doc = uri instanceof vscode.Uri ? await vscode.workspace.openTextDocument(uri) : editor && editor.document;
  if (!doc) return;
  const sel = range instanceof vscode.Range ? range : editor && editor.document === doc && !editor.selection.isEmpty ? editor.selection : null;
  const whole = new vscode.Range(0, 0, doc.lineCount, 0);
  const target = sel || whole;
  const r = engine.convertMermaidBlocks(doc.getText(target));
  if (r.converted) {
    const we = new vscode.WorkspaceEdit();
    we.replace(doc.uri, target, r.text);
    await vscode.workspace.applyEdit(we);
  }
  const skipped = r.skipped.length ? `（jp_uml で描けない種類の図 ${r.skipped.length} 個はそのままです: ${[...new Set(r.skipped)].join('、')}）` : '';
  vscode.window.showInformationMessage(r.converted || r.skipped.length ? `${r.converted} 個の図を変換しました${skipped}` : '```mermaid のブロックが見つかりません');
}

// ```mermaid ブロックの範囲（jp_uml で描ける種類だけ。CodeLens「jp_uml に変換」用）
function mermaidBlocks(text) {
  const lines = String(text).split(/\r\n?|\n/); const out = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^( {0,3})(`{3,}|~{3,})\s*mermaid\s*$/.exec(lines[i]);
    if (!m) continue;
    const close = new RegExp(`^ {0,3}${m[2][0] === '`' ? '`' : '~'}{${m[2].length},}\\s*$`);
    let j = i + 1;
    while (j < lines.length && !close.test(lines[j])) j++;
    if (engine.fromMermaid(lines.slice(i + 1, j).join('\n')).supported) out.push({ start: i, end: Math.min(j, lines.length - 1) });
    i = j;
  }
  return out;
}

// 入力補完: ```jp_uml ブロックの中だけ
const COMPLETION_KIND = () => ({ head: vscode.CompletionItemKind.Class, keyword: vscode.CompletionItemKind.Keyword, color: vscode.CompletionItemKind.Color, name: vscode.CompletionItemKind.Variable });
const completionProvider = {
  provideCompletionItems(doc, pos) {
    if (!vscode.workspace.getConfiguration('jpUml').get('completion', true)) return [];
    const b = findBlocks(doc.getText()).find((x) => pos.line >= x.startLine && pos.line < x.endLine);
    if (!b) return [];
    const before = doc.lineAt(pos.line).text.slice(0, pos.character);
    const K = COMPLETION_KIND();
    return completionsAt(b.src, pos.line - b.startLine, before).map((c, i) => {
      const it = new vscode.CompletionItem(c.label, K[c.kind]);
      it.detail = c.detail; it.sortText = String(i).padStart(4, '0');
      return it;
    });
  },
};

// ---------------------------------------------------------------- CodeLens（ブロックの上のボタン）

class LensProvider {
  constructor() { this.changed = new vscode.EventEmitter(); this.onDidChangeCodeLenses = this.changed.event; }
  provideCodeLenses(doc) {
    if (!vscode.workspace.getConfiguration('jpUml').get('codeLens', true)) return [];
    const mer = mermaidBlocks(doc.getText()).map((x) => new vscode.CodeLens(new vscode.Range(x.start, 0, x.start, 0),
      { title: 'jp_uml に変換', command: 'jpUml.convertMermaid', arguments: [doc.uri, new vscode.Range(x.start, 0, x.end + 1, 0)] }));
    return mer.concat(findBlocks(doc.getText()).flatMap((b) => {
      const range = new vscode.Range(b.fenceLine, 0, b.fenceLine, 0);
      return [
        new vscode.CodeLens(range, { title: 'SVG で保存', command: 'jpUml.saveSvg', arguments: [doc.uri, b.index] }),
        new vscode.CodeLens(range, { title: 'PNG で保存', command: 'jpUml.savePng', arguments: [doc.uri, b.index] }),
        new vscode.CodeLens(range, { title: 'SVG をコピー', command: 'jpUml.copySvg', arguments: [doc.uri, b.index] }),
        ...(isTreeBlock(b) ? [new vscode.CodeLens(range, { title: 'フォルダ・ファイルを作成', command: 'jpUml.createTree', arguments: [doc.uri, b.index] })] : []),
      ];
    }));
  }
}

// ---------------------------------------------------------------- 記法の誤り（問題パネル）

// エンジンの「N行目: …」を、ブロックの中の行番号として読む
function diagnosticsFor(text) {
  const out = [];
  const lineOf = (b, n) => Math.min(b.startLine + Math.max(n, 1) - 1, Math.max(b.endLine - 1, b.startLine));
  for (const b of findBlocks(text)) {
    if (!b.src.trim()) continue;
    try {
      const { warnings } = engine.render(b.src, { icon: iconOf });
      for (const w of warnings) {
        const m = /^(\d+)行目: ([\s\S]*)$/.exec(w);
        out.push({ line: m ? lineOf(b, +m[1]) : b.fenceLine, message: m ? m[2] : w, severity: 'warning' });
      }
    } catch (e) {
      if (e instanceof engine.JpUmlError) out.push({ line: e.line ? lineOf(b, e.line) : b.fenceLine, message: e.detail, severity: 'error' });
      else out.push({ line: b.fenceLine, message: `描画に失敗しました（${e && e.message}）`, severity: 'error' });
    }
  }
  return out;
}

function activate(context) {
  const lens = new LensProvider();
  const diags = vscode.languages.createDiagnosticCollection('jp_uml');
  const timers = new Map();

  const check = (doc) => {
    if (doc.languageId !== 'markdown') return;
    if (!vscode.workspace.getConfiguration('jpUml').get('diagnostics', true)) { diags.delete(doc.uri); return; }
    const list = diagnosticsFor(doc.getText()).map((d) => {
      const line = doc.lineAt(Math.min(d.line, doc.lineCount - 1));
      const r = new vscode.Range(line.lineNumber, line.firstNonWhitespaceCharacterIndex, line.lineNumber, line.text.length);
      const x = new vscode.Diagnostic(r, d.message, d.severity === 'error' ? vscode.DiagnosticSeverity.Error : vscode.DiagnosticSeverity.Warning);
      x.source = 'jp_uml';
      return x;
    });
    diags.set(doc.uri, list);
  };
  const later = (doc) => {
    clearTimeout(timers.get(doc.uri.toString()));
    timers.set(doc.uri.toString(), setTimeout(() => { timers.delete(doc.uri.toString()); check(doc); }, 400));
  };

  context.subscriptions.push(
    diags,
    vscode.commands.registerCommand('jpUml.saveSvg', cmdSave),
    vscode.commands.registerCommand('jpUml.saveAll', cmdSaveAll),
    vscode.commands.registerCommand('jpUml.copySvg', cmdCopy),
    vscode.commands.registerCommand('jpUml.savePng', cmdSavePng),
    vscode.commands.registerCommand('jpUml.createTree', cmdCreateTree),
    vscode.commands.registerCommand('jpUml.insertFolderTree', cmdInsertFolderTree),
    vscode.commands.registerCommand('jpUml.insertTemplate', cmdInsertTemplate),
    vscode.commands.registerCommand('jpUml.convertMermaid', cmdConvertMermaid),
    vscode.languages.registerCompletionItemProvider({ language: 'markdown' }, completionProvider, ':'),
    vscode.commands.registerCommand('jpUml.copyFolderTree', cmdCopyFolderTree),
    vscode.languages.registerCodeLensProvider({ language: 'markdown' }, lens),
    vscode.workspace.onDidOpenTextDocument(check),
    vscode.workspace.onDidChangeTextDocument((e) => later(e.document)),
    vscode.workspace.onDidCloseTextDocument((doc) => diags.delete(doc.uri)),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration('jpUml')) return;
      lens.changed.fire();
      vscode.workspace.textDocuments.forEach(check);
    }),
  );
  vscode.workspace.textDocuments.forEach(check);

  return { extendMarkdownIt: (md) => markdownItPlugin(md) };
}

function deactivate() {}

module.exports = { activate, deactivate, markdownItPlugin, diagnosticsFor, planTree, treeBlockOf, mermaidBlocks };
