'use strict';
// Markdown の本文から ```jp_uml ブロックを探す（VS Code に依存しないので Node だけでテストできる）

const OPEN = /^( {0,3})(`{3,}|~{3,})\s*jp_uml(?:\s.*)?$/;

/**
 * @param {string} text Markdown 全体
 * @returns {{ index: number, fenceLine: number, startLine: number, endLine: number, src: string }[]}
 *   fenceLine: ``` の行、startLine〜endLine-1: 図の中身、endLine: 閉じる ``` の行（閉じていなければ最後の行の次）
 */
function findBlocks(text) {
  const lines = String(text).split(/\r\n?|\n/);
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const m = OPEN.exec(lines[i]);
    if (!m) {
      // ほかの言語のコードブロックの中は飛ばす
      const o = /^ {0,3}(`{3,}|~{3,})/.exec(lines[i]);
      if (o) {
        const close = new RegExp(`^ {0,3}${o[1][0] === '`' ? '`' : '~'}{${o[1].length},}\\s*$`);
        let j = i + 1;
        while (j < lines.length && !close.test(lines[j])) j++;
        i = j;
      }
      continue;
    }
    const fence = m[2];
    const close = new RegExp(`^ {0,3}${fence[0] === '`' ? '`' : '~'}{${fence.length},}\\s*$`);
    let j = i + 1;
    while (j < lines.length && !close.test(lines[j])) j++;
    const indent = m[1].length;
    const body = lines.slice(i + 1, j).map((l) => l.replace(new RegExp(`^ {0,${indent}}`), ''));
    out.push({ index: out.length, fenceLine: i, startLine: i + 1, endLine: j, src: body.join('\n') });
    i = j;
  }
  return out;
}

// 保存するファイルの名前に使う部分（Obsidian 版と同じ決め方: front matter の title、なければ「図N」）
function labelOf(src, index) {
  const t = /^\s*---[\s\S]*?^\s*title\s*:\s*(.+?)\s*$[\s\S]*?^\s*---/m.exec(src);
  const label = t ? safeName(t[1].replace(/^(['"])(.*)\1$/, '$2')) : '';
  return label || `図${index + 1}`;
}

function safeName(s) {
  // eslint-disable-next-line no-control-regex
  return String(s).replace(/[\\/:*?"<>|#^[\]\u0000-\u001f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80);
}

module.exports = { findBlocks, labelOf, safeName };
