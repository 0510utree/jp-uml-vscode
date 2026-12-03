'use strict';
// ```jp_uml ブロックの中の入力補完（VS Code に依存しないので Node だけでテストできる）
const engine = require('../engine/jp-uml.js');

const HEADS = [
  ['フロー', 'フローチャート（縦。横向きは「フロー 横」）'], ['シーケンス', 'シーケンス図'], ['クラス図', 'クラス図'], ['状態遷移図', '状態遷移図'],
  ['ER図', 'ER図'], ['ツリー', 'ツリー図（ファイル構成）'], ['マインドマップ', 'マインドマップ'], ['ガント', 'ガントチャート'],
  ['flowchart TD', 'フローチャート'], ['sequenceDiagram', 'シーケンス図'], ['classDiagram', 'クラス図'], ['stateDiagram-v2', '状態遷移図'],
  ['erDiagram', 'ER図'], ['tree', 'ツリー図'], ['mindmap', 'マインドマップ'], ['gantt', 'ガントチャート'],
];
const COLORS = ['赤', '橙', '黄', '緑', '青緑', '青', '紫', 'ピンク', '灰', '水色', '黄緑', '紺', '茶', '金', '黒', '白',
  '濃い赤', '濃い青', '濃い緑', '薄い赤', '薄い青', '薄い緑', '薄い黄'];
const KEYWORDS = {
  flow: ['subgraph', 'end', 'direction LR', 'direction TB', 'classDef', 'class', 'style', 'linkStyle', 'click', 'same'],
  seq: ['participant', 'actor', 'alt', 'else', 'opt', 'loop', 'par', 'and', 'critical', 'break', 'rect', 'end', 'Note over', 'Note right of', 'Note left of', 'activate', 'deactivate', 'autonumber', 'box'],
  class: ['class', 'namespace', 'note for', 'direction LR', 'classDef', 'style', 'link'],
  state: ['state', '[*]', 'note right of', 'note left of', 'end note', 'direction LR', 'classDef', 'class', 'style'],
  er: ['direction LR', 'classDef', 'style'],
  tree: ['フォルダ:', 'ファイル:', '線:', '説明:'],
  mindmap: ['::icon(fa fa-'],
  gantt: ['title', 'dateFormat YYYY-MM-DD', 'excludes weekends', 'section', 'todayMarker off'],
};
const KIND_OF = [
  ['flow', ['flowchart', 'graph', 'flow', 'フロー', 'フローチャート', 'フロー図', '流れ図']],
  ['seq', ['sequenceDiagram', 'seq', 'シーケンス', 'シーケンス図']],
  ['class', ['classDiagram', 'classDiagram-v2', 'クラス図', 'クラス']],
  ['state', ['stateDiagram', 'stateDiagram-v2', '状態', '状態図', '状態遷移図', '状態遷移']],
  ['er', ['erDiagram', 'ER図', 'er図', 'ER']],
  ['tree', ['tree', 'ツリー', 'ツリー図', 'ファイル構成', 'ファイル構成図', 'フォルダ構成', 'フォルダ構成図', 'ディレクトリ構成', 'ディレクトリ構成図']],
  ['mindmap', ['mindmap', 'マインドマップ', 'マインド']],
  ['gantt', ['gantt', 'ガント', 'ガントチャート', '日程表', '工程表']],
];

function kindOf(src) {
  const head = String(src).split('\n').map((l) => l.trim()).find((l) => l && l !== '---' && !/^%%/.test(l)) || '';
  const w = head.split(/[\s;]+/)[0];
  const hit = KIND_OF.find(([, ws]) => ws.includes(w));
  return hit ? hit[0] : null;
}

// 図の中に出てくる名前（ノード・参加者・状態など）
function namesIn(src) {
  const out = new Set();
  try {
    const m = engine.parse(src);
    if (m.nodes instanceof Map) for (const [id, n] of m.nodes) { if (!/^__/.test(id)) out.add(id); void n; }
    if (m.parts instanceof Map) for (const id of m.parts.keys()) out.add(id);
    if (Array.isArray(m.tasks)) for (const t of m.tasks) if (t.id) out.add(t.id);
    return [...out];
  } catch (_) { /* 書いている途中で読めないときは、それらしい言葉を拾う */ }
  const re = /(?:^|[\s>|-])([\p{L}_][\p{L}\p{N}_・]*)(?=\s*(?:[-=.<>o|x]{2,}|[[({:]|$))/gmu;
  let m;
  const lines = String(src).split('\n').slice(1).join('\n');
  while ((m = re.exec(lines))) if (!/^(subgraph|end|participant|actor|class|state|note|section|title)$/.test(m[1])) out.add(m[1]);
  return [...out];
}

/**
 * @param {string} src ブロックの中身（全部）
 * @param {number} line ブロックの中の行（0 から）
 * @param {string} before カーソルより前の、その行の文字
 * @returns {{ label: string, kind: 'keyword'|'color'|'name'|'head', detail?: string, insert?: string }[]}
 */
function completionsAt(src, line, before) {
  const lines = String(src).split('\n');
  const firstLine = lines.findIndex((l) => l.trim() && l.trim() !== '---' && !/^%%/.test(l.trim()));
  if (firstLine < 0 || line <= firstLine) return HEADS.map(([label, detail]) => ({ label, kind: 'head', detail }));
  if (/:::[\p{L}\p{N}_-]*$/u.test(before)) return COLORS.map((label) => ({ label, kind: 'color', detail: '色' }));
  const kind = kindOf(src);
  const out = [];
  const atStart = /^\s*[\p{L}\p{N}_[\]*.:-]*$/u.test(before);
  if (atStart) {
    for (const k of KEYWORDS[kind] || []) out.push({ label: k, kind: 'keyword', detail: 'キーワード' });
    for (const c of COLORS.slice(0, 16)) out.push({ label: `${c}:`, kind: 'color', detail: '色ごとにまとめて書く（赤: A B）' });
  }
  if (kind !== 'tree' && kind !== 'mindmap') for (const n of namesIn(lines.filter((_, i) => i !== line).join('\n'))) out.push({ label: n, kind: 'name', detail: '図の中の名前' });
  return out;
}

module.exports = { completionsAt, kindOf, namesIn };
