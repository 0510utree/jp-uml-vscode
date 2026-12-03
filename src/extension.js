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
  const { svg } = engine.render(block.src);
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

// ---------------------------------------------------------------- CodeLens（ブロックの上のボタン）

class LensProvider {
  constructor() { this.changed = new vscode.EventEmitter(); this.onDidChangeCodeLenses = this.changed.event; }
  provideCodeLenses(doc) {
    if (!vscode.workspace.getConfiguration('jpUml').get('codeLens', true)) return [];
    return findBlocks(doc.getText()).flatMap((b) => {
      const range = new vscode.Range(b.fenceLine, 0, b.fenceLine, 0);
      return [
        new vscode.CodeLens(range, { title: 'SVG で保存', command: 'jpUml.saveSvg', arguments: [doc.uri, b.index] }),
        new vscode.CodeLens(range, { title: 'SVG をコピー', command: 'jpUml.copySvg', arguments: [doc.uri, b.index] }),
      ];
    });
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
      const { warnings } = engine.render(b.src);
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

module.exports = { activate, deactivate, markdownItPlugin, diagnosticsFor };
