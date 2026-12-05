/* JP UML Diagrams — Markdown プレビュー用（scripts/build.js が作るファイル。直接書きかえない） */
(function () {
'use strict';
const engine = (function () {
  const module = { exports: {} };
  const require = () => { throw new Error('no require'); };
/*
 * jp_uml — Mermaid ベースの、日本語で書きやすい作図ツール
 *
 * 記法は Mermaid（flowchart / sequenceDiagram）がベース。そのうえで
 *   - 矢印はどの図でもフローチャートと同じ意味（シーケンス図の --> も矢印）
 *   - 色の名前（赤 青 緑…）をクラス名として使える、ラベルの自動折り返し、same によるそろえ
 * を足している。
 *
 * 依存パッケージなし。このファイル1つで「記法の解析 → 自動レイアウト → SVG 描画」を行う。
 * Obsidian ではプラグインとして ```jp_uml ブロックを図にする。
 * Node から require すると描画エンジン { render, parse } だけを返す。
 */
let obsidian = null;
try { obsidian = require('obsidian'); } catch (_) { /* Node から使うとき */ }

const VERSION = '1.5.0';
const FS = 14;                   // 文字サイズ(px)
const LH = Math.round(FS * 1.4); // 行の高さ

class JpUmlError extends Error {
  constructor(line, detail) {
    super(line ? `${line}行目: ${detail}` : detail);
    this.line = line; this.detail = detail;
  }
}

// ================================================================ 文字まわり

const QUOTES = { '"': '"', '「': '」' };
const isColon = (c) => c === ':' || c === '：';
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const f1 = (n) => Math.round(n * 10) / 10;
const skipWs = (s, i) => { while (i < s.length && /\s/.test(s[i])) i++; return i; };

// Mermaid の文字参照  #quot;  #35;  など
function decodeEntities(s) {
  return s.replace(/#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/#(quot|amp|lt|gt|nbsp);/g, (_, k) => ({ quot: '"', amp: '&', lt: '<', gt: '>', nbsp: ' ' })[k]);
}

// ラベルの中の書式は、画面に出ない私用領域の文字で印を付けて持つ。
//   太字 …  斜体 …  下線 …  取り消し線 …  アイコン 名前
const MK = { b1: '', b0: '', i1: '', i0: '', u1: '', u0: '', s1: '', s0: '', ic1: '', ic0: '' };
const MK_SPLIT = /([^]*|[-])/;
const isMark = (p) => p.length === 1 && p >= '' && p <= '';
const plainText = (s) => s.replace(/[^]*/g, '').replace(/[-]/g, '');

// Markdown 文字列（"`…`"）の書式: **太字** __太字__ *斜体* _斜体_ ~~取り消し線~~
function markdownInline(s) {
  return s.replace(/\*\*(.+?)\*\*|__(.+?)__/g, (_, a, b) => MK.b1 + (a ?? b) + MK.b0)
    .replace(/(^|[^\w*])\*(?!\s)(.+?)\*(?!\w)|(^|[^\w])_(?!\s)(.+?)_(?!\w)/g, (_, p1, a, p2, b) => (p1 ?? p2 ?? '') + MK.i1 + (a ?? b) + MK.i0)
    .replace(/~~(.+?)~~/g, (_, a) => MK.s1 + a + MK.s0);
}
// HTML のタグ: <b> <strong> <i> <em> <u> <s> <del> は書式に、それ以外のタグは外す
function htmlInline(s) {
  return s.replace(/<\s*(\/?)\s*(b|strong|i|em|u|s|del|strike)\s*>/gi, (_, close, tag) => {
    const t = tag.toLowerCase();
    const k = t === 'b' || t === 'strong' ? 'b' : t === 'i' || t === 'em' ? 'i' : t === 'u' ? 'u' : 's';
    return MK[k + (close ? '0' : '1')];
  }).replace(/<\/?[a-zA-Z][^<>]*>/g, '');
}

// ラベルの文字列: 引用符を外し、<br> と \n を改行に。Markdown 文字列・HTML の書式・fa:fa-アイコン を印に変える
function labelText(raw) {
  let s = raw.trim();
  const q = QUOTES[s[0]];
  if (q && s.length >= 2 && s.endsWith(q)) s = s.slice(1, -1);
  let md = false;
  if (s.length >= 2 && s.startsWith('`') && s.endsWith('`')) { s = s.slice(1, -1); md = true; }
  s = s.replace(/<br\s*\/?>/gi, '\n').replace(/\\n/g, '\n');
  if (md) s = markdownInline(s.split('\n').map((l) => l.trim()).join('\n')); // Markdown 文字列は、書いた改行がそのまま改行になる
  else s = s.replace(/\n[ \t]+/g, '\n');
  s = htmlInline(s).replace(/\b(fa[bsrlk]?|fak):fa-([\w-]+)/g, (_, p, n) => `${MK.ic1}fa:${n}${MK.ic0}`);
  return decodeEntities(s);
}

// 全角スペースを半角に。%% から行末はコメント（引用符の中は除く）
function cleanLine(raw) {
  const s = raw.replace(/　/g, ' ');
  if (/^\s*%%/.test(s)) return '';
  let q = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === q) q = null; continue; }
    if (QUOTES[c]) { q = QUOTES[c]; continue; }
    if (c === '%' && s[i + 1] === '%') return s.slice(0, i).trimEnd();
  }
  return s.trimEnd();
}

// ブラウザ外（Node）用の文字幅の見積もり。Obsidian では canvas で実測した値を使う
function estimateWidth(text) {
  let w = 0;
  for (const ch of text) {
    const c = ch.codePointAt(0);
    if (c < 0x80) w += ch === ' ' ? 0.3 : /[il.,:;'|!]/.test(ch) ? 0.3 : /[A-Z0-9mwMW@%&]/.test(ch) ? 0.66 : 0.55;
    else if (c >= 0xff61 && c <= 0xff9f) w += 0.5; // 半角カナ
    else w += 1;
  }
  return w * FS;
}

// 印付きの文字列の幅（印は幅0、太字は少し広く、アイコンは1文字強）
function richMeasure(measure, scale = 1) {
  return (s) => {
    let w = 0; let bold = false;
    for (const p of s.split(MK_SPLIT)) {
      if (!p) continue;
      if (p === MK.b1) bold = true;
      else if (p === MK.b0) bold = false;
      else if (p[0] === MK.ic1) w += FS * 1.15;
      else if (!isMark(p)) w += measure(p) * (bold ? 1.06 : 1);
    }
    return w * scale;
  };
}

// 折り返し。英単語の途中では切らず、行頭禁則・行末禁則を簡単に守る
const NO_START = '、。，．,.)）]］}｝」』】〉》〕・ー～…‥!！?？:：;；ぁぃぅぇぉっゃゅょゎァィゥェォッャュョヮヵヶ々';
const NO_END = '(（[［{｛「『【〈《〔';
function wrapText(text, maxW, measure) {
  const out = [];
  for (const para of text.split('\n')) {
    if (measure(para) <= maxW) { out.push(para); continue; }
    const toks = para.match(/[^]*|[\x21-\x7e]+|\s+|./gu) || [];
    let line = '';
    for (const t of toks) {
      if (!line && /^\s+$/.test(t)) continue;
      if (plainText(line) && measure((line + t).trimEnd()) > maxW && !NO_START.includes(t[0]) && !isMark(t)) {
        let carry = '';
        while (line && NO_END.includes(line[line.length - 1])) { carry = line.slice(-1) + carry; line = line.slice(0, -1); }
        if (line.trimEnd()) out.push(line.trimEnd());
        line = (carry + t).trimStart();
      } else line += t;
    }
    if (line.trimEnd()) out.push(line.trimEnd());
  }
  return out.length ? out : [''];
}

// 文字の塊。fs は文字サイズ(px)
function textBlock(text, maxW, measure, fs = FS) {
  const m = richMeasure(measure, fs / FS);
  const lines = wrapText(text, maxW, m);
  const lh = LH * fs / FS;
  return { lines, w: Math.max(0, ...lines.map(m)), h: lines.length * lh, lh, fs };
}

// 描画中の情報（文字幅の測り方・アイコンの取り出し・見つからなかったアイコン）
const CTX = { measure: estimateWidth, icon: null, missing: new Set() };

function iconSvg(name, x, y, size, color) {
  let inner = CTX.icon ? CTX.icon(name) : null;
  // 見つからないアイコンは、点線の四角に「?」を出して気づけるようにする
  if (!inner) { CTX.missing.add(name); inner = '<rect x="3" y="3" width="18" height="18" rx="3" stroke-dasharray="3 3"/><path d="M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .8-1 1.5M12 17h.01"/>'; }
  return `<svg class="jp-uml-icon" x="${f1(x)}" y="${f1(y)}" width="${f1(size)}" height="${f1(size)}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"${color ? ` style="color:${esc(color)}"` : ''}>${inner}</svg>`;
}

// 複数行テキスト。(cx, cy) を中心に置く。style: { text 色, bold, italic, fontSize, font, deco }
// dominant-baseline は描画エンジンごとに効き方が違うため、ベースラインを数値で下げる
const BASE = FS * 0.36;
function textSvg(lines, cx, cy, style, anchor = 'middle') {
  style = style || {};
  const fs = style.fontSize || FS; const k = fs / FS; const lh = LH * k;
  const css = [style.text && `fill:${esc(style.text)}`, style.bold && 'font-weight:bold', style.italic && 'font-style:italic',
    style.fontSize && `font-size:${f1(fs)}px`, style.font && `font-family:${esc(style.font)}`, style.deco && `text-decoration:${esc(style.deco)}`].filter(Boolean).join(';');
  const st = css ? ` style="${css}"` : '';
  const y0 = cy - ((lines.length - 1) * lh) / 2 + BASE * k;
  const state = { b: false, i: false, u: false, s: false };
  const runCss = () => [state.b && 'font-weight:bold', state.i && 'font-style:italic',
    (state.u || state.s) && `text-decoration:${[state.u && 'underline', state.s && 'line-through'].filter(Boolean).join(' ')}`].filter(Boolean).join(';');
  const spans = []; const extra = [];
  lines.forEach((line, li) => {
    const y = y0 + li * lh;
    const runs = [];
    for (const p of line.split(MK_SPLIT)) {
      if (!p) continue;
      if (isMark(p)) { const n = p.charCodeAt(0) - 0xe000; state['bius'[n >> 1]] = n % 2 === 0; continue; }
      if (p[0] === MK.ic1) runs.push({ icon: p.slice(1, -1) });
      else runs.push({ t: p, css: runCss(), b: state.b });
    }
    if (!runs.some((r) => r.icon)) {
      spans.push(`<tspan x="${f1(cx)}" y="${f1(y)}">${runs.map((r) => (r.css ? `<tspan style="${r.css}">${esc(r.t)}</tspan>` : esc(r.t))).join('')}</tspan>`);
      return;
    }
    // アイコンのある行: 1つずつ幅を測って左から並べる
    const ws = runs.map((r) => (r.icon ? FS * 1.15 : CTX.measure(r.t) * (r.b ? 1.06 : 1)) * k);
    const total = ws.reduce((a, b) => a + b, 0);
    let x = anchor === 'middle' ? cx - total / 2 : anchor === 'end' ? cx - total : cx;
    runs.forEach((r, j) => {
      if (r.icon) extra.push(iconSvg(r.icon, x + 0.1 * FS * k, y - BASE * k - FS * 0.5 * k, FS * 0.95 * k, style.text));
      else extra.push(`<text class="jp-uml-text" text-anchor="start" x="${f1(x)}" y="${f1(y)}"${r.css || css ? ` style="${[css, r.css].filter(Boolean).join(';')}"` : ''}>${esc(r.t)}</text>`);
      x += ws[j];
    });
  });
  return `<text class="jp-uml-text" text-anchor="${anchor}"${st}>${spans.join('')}</text>${extra.join('')}`;
}

// ================================================================ 色・スタイル（classDef / style / linkStyle）

const PALETTE = {
  red: '#e5484d', orange: '#f76b15', yellow: '#d29e00', green: '#30a46c', teal: '#12a594',
  blue: '#3b82f6', purple: '#8e4ec6', pink: '#e93d82', gray: '#8b8d98',
  sky: '#0ea5e9', lime: '#65a30d', navy: '#1e3a8a', brown: '#a0663c', gold: '#c99400', black: '#1f2328', white: '#ffffff',
};
const COLOR_ALIAS = {
  赤: 'red', 橙: 'orange', オレンジ: 'orange', 黄: 'yellow', 黄色: 'yellow', 緑: 'green', 青緑: 'teal',
  青: 'blue', 紫: 'purple', 桃: 'pink', ピンク: 'pink', 灰: 'gray', 灰色: 'gray', グレー: 'gray', grey: 'gray',
  水色: 'sky', 水: 'sky', 空色: 'sky', cyan: 'sky', lightblue: 'sky', 黄緑: 'lime', 紺: 'navy', 茶: 'brown', 茶色: 'brown',
  金: 'gold', 金色: 'gold', 黒: 'black', 白: 'white',
};
// 辞書は自前のキーだけを見る（toString などの組み込みを拾わないように）
const ownKey = (o, k) => (Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined);
// 色の名前を読む: 「赤」「赤色」「濃い赤」「薄い青」「dark-red」「light-blue」→ { p: 基本色, tone: '' | 'dark' | 'light' }
const toneOf = (w) => {
  w = String(w || '').trim();
  let tone = ''; let m;
  if ((m = /^(?:濃い|濃|こい|dark-?)(.+)$/i.exec(w))) { tone = 'dark'; w = m[1]; } else if ((m = /^(?:薄い|薄|うすい|淡い|light-?)(.+)$/i.exec(w))) { tone = 'light'; w = m[1]; }
  const base = (x) => (ownKey(PALETTE, x.toLowerCase()) ? x.toLowerCase() : ownKey(COLOR_ALIAS, x) || ownKey(COLOR_ALIAS, x.toLowerCase()) || null);
  let p = base(w);
  if (!p && /色$/.test(w)) p = base(w.slice(0, -1));
  if (!p && tone === 'light' && w.toLowerCase() === 'blue') p = 'sky';
  return p ? { p, tone } : null;
};
const presetOf = (w) => { const t = toneOf(w); return t ? t.p : null; };
// 色の名前は、そのまま組み込みのクラスとして使える（A:::赤  class A 赤  赤: A B）
const presetClass = (name) => {
  const t = toneOf(name); if (!t) return null;
  const c = PALETTE[t.p];
  if (t.p === 'white') return t.tone === 'dark' ? { stroke: '#8b8d98', fill: '#f4f4f5' } : { stroke: '#8b8d98', fill: '#ffffff', text: '#1f2328' };
  if (t.tone === 'dark') return { stroke: c, fill: c, text: '#ffffff' };
  if (t.tone === 'light') return { stroke: `${c}99`, fill: `${c}14` };
  return { stroke: c, fill: `${c}2e` };
};

function colorValue(v, key, ln) {
  const t = toneOf(v);
  if (t) {
    const pc = presetClass(v); const c = PALETTE[t.p];
    if (key === 'fill') return pc.fill;
    if (key === 'text') return t.tone === 'light' ? `${c}cc` : c;
    return t.tone === 'light' ? pc.stroke : c;
  }
  if (!/^[#\w(),.%\s-]+$/.test(v)) throw new JpUmlError(ln, `色「${v}」が読めません`);
  return v;
}

// カンマ・セミコロンで分ける（rgba(…) の中と \, は除く）
function splitCss(s) {
  const parts = []; let depth = 0; let cur = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\\' && s[i + 1] === ',') { cur += ','; i++; continue; }
    if (c === '(') depth++;
    if (c === ')') depth--;
    if ((c === ',' || c === ';') && depth <= 0) { parts.push(cur); cur = ''; } else cur += c;
  }
  parts.push(cur);
  return parts;
}

// fill:#f9f,stroke:#333,stroke-width:4px,color:#fff,stroke-dasharray:5 5
// 「名前:値」のないかけら（stroke-dasharray: 9,5 の 5 など）は、前の値の続きとして扱う
function parseCss(str, ln) {
  const st = {};
  const pieces = [];
  for (const part of splitCss(str)) {
    const p = part.trim();
    if (!p) continue;
    if (!p.includes(':') && pieces.length && /^[\d.\s]+(px)?$/.test(p) && pieces[pieces.length - 1].includes(':')) pieces[pieces.length - 1] += `,${p}`;
    else pieces.push(p);
  }
  for (const p of pieces) {
    const m = /^([\w-]+)\s*:\s*(.+)$/.exec(p);
    if (!m) {
      const pc = presetClass(p);
      if (pc) { Object.assign(st, pc); continue; }
      throw new JpUmlError(ln, `「${p}」が読めません（fill:#f9f のように「名前:値」で書きます）`);
    }
    const key = m[1].toLowerCase(); const val = m[2].trim().replace(/\s*!important$/, '');
    const num = parseFloat(val);
    if (key === 'fill') st.fill = colorValue(val, 'fill', ln);
    else if (key === 'stroke') st.stroke = colorValue(val, 'stroke', ln);
    else if (key === 'color') st.text = colorValue(val, 'text', ln);
    else if (key === 'stroke-width') { if (num > 0) st.width = Math.min(num, 20); }
    else if (key === 'stroke-dasharray') st.dash = /^[\d.\s,]+$/.test(val) ? val : '6 4';
    else if (key === 'stroke-dashoffset') { if (!Number.isNaN(num)) st.dashOffset = num; }
    else if (key === 'font-weight') st.bold = /bold|[6-9]00/.test(val);
    else if (key === 'font-style') st.italic = /italic|oblique/.test(val);
    else if (key === 'font-size') { if (num > 0) st.fontSize = Math.min(Math.max(num, 6), 72); }
    else if (key === 'font-family') { if (/^[\w\s,'"-]+$/.test(val)) st.font = val.replace(/"/g, "'"); }
    else if (key === 'text-decoration') { if (/^[\w\s-]+$/.test(val)) st.deco = val; }
    else if (key === 'opacity') { if (!Number.isNaN(num)) st.opacity = Math.min(Math.max(num, 0), 1); }
    else if (key === 'animation') { if (/^[\w\s.,%-]+$/.test(val)) st.animation = val; }
    // それ以外の CSS は無視
  }
  return st;
}

const dashOf = (st, dflt) => (st.dash ? (st.dash === true ? dflt : st.dash) : null);

function styleAttr(props) {
  const s = Object.entries(props).filter(([, v]) => v != null && v !== '').map(([k, v]) => `${k}:${esc(v)}`).join(';');
  return s ? ` style="${s}"` : '';
}

// ================================================================ 矢印（どの図でも共通の意味）
//
//   -->  矢印      ---  線         -.->  点線矢印   -.-  点線      ==>  太線矢印   ===  太線
//   --o  丸        --x  バツ       <-->  双方向     o--o / x--x   ~~~  見えない線（配置だけ）
//   ->>  矢印      -->> 点線矢印   ->    線        -x   バツ      -)   非同期     --)  点線の非同期
//   <<->>  <<-->>  双方向
//   -/= の数を増やすと長くなる（---> は2段分）。-- ラベル -->  -. ラベル .->  == ラベル ==>  も可
function parseArrowAt(s, i, allowText) {
  let tail = 'none';
  if (s.startsWith('<<', i) && /[-=.]/.test(s[i + 2] || '')) { tail = 'arrow'; i += 2; }
  else if (s[i] === '<' && /[-=.]/.test(s[i + 1] || '')) { tail = 'arrow'; i++; }
  else if ((s[i] === 'o' || s[i] === 'x') && /[-=]/.test(s[i + 1] || '') && /[-=.]/.test(s[i + 2] || '')) { tail = s[i]; i++; }
  const c = s[i];
  let line = 'solid'; let head = 'none'; let len = 1; let text = null;
  const endHead = (ch) => (ch === '>' ? 'arrow' : ch === 'x' || ch === 'o' ? ch : 'none');

  if (c === '~') {
    let n = 0; while (s[i] === '~') { n++; i++; }
    if (n < 3) return null;
    return { end: i, invisible: true, line, head, tail: 'none', len: n - 2, text: null };
  }
  if (c === '=') {
    let n = 0; while (s[i] === '=') { n++; i++; }
    if (n < 2) return null;
    line = 'thick';
    if (/[>xo]/.test(s[i] || '')) { head = endHead(s[i]); i++; len = n - 1; }
    else if (n >= 3) len = n - 2;
    else if (allowText && /\s/.test(s[i] || '')) {
      const m = /^\s*(.+?)\s*(={2,})([>xo]?)/.exec(s.slice(i));
      if (!m || (!m[3] && m[2].length < 3)) return null;
      text = m[1]; head = endHead(m[3]); len = m[3] ? m[2].length - 1 : m[2].length - 2; i += m[0].length;
    } else return null;
  } else if (c === '-') {
    if (s[i + 1] === '.') {
      i++; let dots = 0; while (s[i] === '.') { dots++; i++; }
      line = 'dotted';
      if (s[i] === '-') {
        i++; len = dots;
        if (/[>xo]/.test(s[i] || '')) { head = endHead(s[i]); i++; }
      } else if (allowText && dots === 1 && /\s/.test(s[i] || '')) {
        const m = /^\s*(.+?)\s*\.(\.*)-([>xo]?)/.exec(s.slice(i));
        if (!m) return null;
        text = m[1]; len = 1 + m[2].length; head = endHead(m[3]); i += m[0].length;
      } else return null;
    } else {
      let n = 0; while (s[i] === '-') { n++; i++; }
      const nx = s[i];
      if (nx === '>') {
        i++;
        if (s[i] === '>') { i++; head = 'arrow'; line = n >= 2 ? 'dotted' : 'solid'; } // ->>  -->>
        else if (n === 1) head = 'none';                                              // ->
        else { head = 'arrow'; len = n - 1; }                                         // -->  --->
      } else if (nx === 'x' || nx === 'o') { i++; head = nx; len = Math.max(1, n - 1); }
      else if (nx === ')') { i++; head = 'open'; line = n >= 2 ? 'dotted' : 'solid'; }
      else if (n >= 3) len = n - 2;                                                   // ---
      else if (n === 2 && allowText && /\s/.test(nx || '')) {                         // -- ラベル -->
        const m = /^\s*(.+?)\s*(-{2,})([>xo]?)(?!-)/.exec(s.slice(i));
        if (!m || (!m[3] && m[2].length < 3)) return null;
        text = m[1]; head = endHead(m[3]); len = m[3] ? m[2].length - 1 : m[2].length - 2; i += m[0].length;
      } else return null;
    }
  } else return null;
  return { end: i, invisible: false, line, head, tail, len: Math.max(1, len), text };
}

// ================================================================ 解析: 共通

const DIRS = {
  tb: 'TB', td: 'TB', bt: 'BT', lr: 'LR', rl: 'RL',
  down: 'TB', '↓': 'TB', 下: 'TB', right: 'LR', '→': 'LR', 右: 'LR', up: 'BT', '↑': 'BT', 上: 'BT', left: 'RL', '←': 'RL', 左: 'RL',
  // 日本語の向き:「縦」「横」と「上から下」など
  縦: 'TB', 縦向き: 'TB', 横: 'LR', 横向き: 'LR', 上から下: 'TB', 左から右: 'LR', 下から上: 'BT', 右から左: 'RL',
};
const FLOW_WORDS = ['flowchart', 'graph', 'flow', 'フロー', 'フローチャート', 'フロー図', '流れ図'];
const SEQ_WORDS = ['sequenceDiagram', 'seq', 'シーケンス', 'シーケンス図'];
const ID_RE = /[\p{L}\p{N}_・]+/uy;

function readId(s, i, ln, what) {
  i = skipWs(s, i);
  const q = QUOTES[s[i]];
  if (q) {
    const j = s.indexOf(q, i + 1);
    if (j < 0) throw new JpUmlError(ln, '引用符が閉じていません');
    return { id: s.slice(i + 1, j).trim(), quoted: true, end: j + 1 };
  }
  ID_RE.lastIndex = i;
  const m = ID_RE.exec(s);
  if (!m) throw new JpUmlError(ln, `${what}が必要です（「${s.slice(i, i + 10) || '行末'}」の位置）`);
  return { id: m[0], quoted: false, end: i + m[0].length };
}

// front matter 用の、ごく簡単な YAML（「キー: 値」と、字下げした入れ子だけ）
function parseYaml(lines) {
  const root = {}; const stack = [{ ind: -1, obj: root }];
  for (const raw of lines) {
    if (!raw.trim() || /^\s*#/.test(raw)) continue;
    const ind = raw.search(/\S/);
    const m = /^\s*([\w-]+)\s*:\s*(.*?)\s*$/.exec(raw);
    if (!m) continue;
    while (stack.length > 1 && stack[stack.length - 1].ind >= ind) stack.pop();
    const parent = stack[stack.length - 1].obj;
    if (m[2] === '') { const o = {}; parent[m[1]] = o; stack.push({ ind, obj: o }); } else parent[m[1]] = yamlScalar(m[2]);
  }
  return root;
}
function yamlScalar(v) {
  if (/^(['"]).*\1$/.test(v)) return v.slice(1, -1);
  v = v.replace(/\s+#.*$/, '');
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);
  return v;
}
// %%{init: { 'theme': 'forest' } }%% の中身（JSON に近い書き方）を読む
function parseDirective(body, ln, warnings) {
  const m = /^\s*(init|initialize|config)\s*:\s*([\s\S]*)$/.exec(body);
  if (!m) return null; // wrap など、フローチャートに関係のない指示
  const json = m[2].trim()
    .replace(/'((?:[^'\\]|\\.)*)'/g, (_, x) => JSON.stringify(x))
    .replace(/([{,]\s*)([A-Za-z_$][\w$-]*)\s*:/g, '$1"$2":')
    .replace(/,\s*([}\]])/g, '$1');
  try { return JSON.parse(json); } catch (_) { warnings.push(`${ln}行目: %%{init: …}%% の中身が読めません（無視しました）`); return null; }
}
function deepMerge(a, b) {
  for (const [k, v] of Object.entries(b || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v)) a[k] = deepMerge(a[k] && typeof a[k] === 'object' ? a[k] : {}, v);
    else a[k] = v;
  }
  return a;
}
const findKey = (o, key) => {
  if (!o || typeof o !== 'object') return undefined;
  if (Object.prototype.hasOwnProperty.call(o, key)) return o[key];
  for (const v of Object.values(o)) { const r = findKey(v, key); if (r !== undefined) return r; }
  return undefined;
};

function parse(src) {
  const raw = String(src).split(/\r\n?|\n/);
  const warnings = [];
  const fm = { cfg: {} };
  let k = 0;
  while (k < raw.length && !raw[k].trim()) k++;
  // front matter（--- で囲んだ部分）: title と config
  if (raw[k] && raw[k].trim() === '---') {
    let j = k + 1;
    for (; j < raw.length && raw[j].trim() !== '---'; j++);
    if (j >= raw.length) throw new JpUmlError(k + 1, 'front matter（---）が閉じていません');
    const y = parseYaml(raw.slice(k + 1, j));
    if (y.title != null) fm.title = labelText(String(y.title));
    fm.cfg = deepMerge({}, y.config || {});
    // 以前の書き方（キーをどこに書いてもよい）も受け付ける
    for (const key of ['nodeSpacing', 'rankSpacing', 'wrappingWidth']) {
      const v = findKey(y, key);
      if (v !== undefined && (!fm.cfg.flowchart || fm.cfg.flowchart[key] === undefined)) { fm.cfg.flowchart = fm.cfg.flowchart || {}; fm.cfg.flowchart[key] = v; }
    }
    for (let x = k; x <= j; x++) raw[x] = '';
  }
  // %%{init: …}%%（複数行にまたがってもよい）
  for (let i = 0; i < raw.length; i++) {
    const s = raw[i].indexOf('%%{');
    if (s < 0 || raw[i].slice(0, s).trim()) continue;
    let body = raw[i].slice(s + 3); let j = i;
    while (!body.includes('}%%') && j + 1 < raw.length) { j++; body += `\n${raw[j]}`; }
    const end = body.indexOf('}%%');
    const d = parseDirective(end >= 0 ? body.slice(0, end) : body, i + 1, warnings);
    if (d) deepMerge(fm.cfg, d);
    for (let x = i; x <= j; x++) raw[x] = '';
    i = j;
  }
  const lines = raw.map((l) => cleanLine(l));
  // accTitle: … / accDescr: … / accDescr { … }（読み上げ用の説明）
  const acc = {};
  for (let i = 0; i < lines.length; i++) {
    let m;
    if ((m = /^\s*accTitle\s*:\s*(.*)$/.exec(lines[i]))) { acc.title = m[1].trim(); lines[i] = ''; }
    else if ((m = /^\s*accDescr\s*:\s*(.*)$/.exec(lines[i]))) { acc.descr = m[1].trim(); lines[i] = ''; }
    else if ((m = /^\s*accDescr\s*\{(.*)$/.exec(lines[i]))) {
      const buf = []; let rest = m[1]; let j = i;
      while (!rest.includes('}') && j + 1 < lines.length) { buf.push(rest); lines[j] = ''; j++; rest = lines[j]; }
      buf.push(rest.slice(0, rest.indexOf('}') >= 0 ? rest.indexOf('}') : rest.length));
      lines[j] = '';
      acc.descr = buf.map((x) => x.trim()).filter(Boolean).join('\n');
      i = j;
    }
  }
  fm.view = viewOf(fm.cfg, acc, warnings);
  const h = lines.findIndex((l) => l.trim());
  if (h < 0) throw new JpUmlError(0, '図が空です。最初の行に図の種類（フロー / シーケンス、または flowchart / sequenceDiagram）を書いてください');
  const headParts = lines[h].trim().split(';');
  const [word, dirWord] = headParts[0].trim().split(/\s+/);
  const restOfHead = headParts.slice(1).join(';');
  if (FLOW_WORDS.includes(word)) {
    const dir = dirWord ? ownKey(DIRS, dirWord.toLowerCase()) || ownKey(DIRS, dirWord) : 'TB';
    if (!dir) throw new JpUmlError(h + 1, `向き「${dirWord}」が読めません（縦 / 横、または TD / LR / BT / RL）`);
    lines[h] = restOfHead;
    braceGroups(lines, h);
    return Object.assign(parseFlow(lines, h, dir, fm, warnings), { view: fm.view });
  }
  if (CLASS_WORDS.includes(word)) {
    const dir = dirWord ? ownKey(DIRS, dirWord.toLowerCase()) || ownKey(DIRS, dirWord) : 'TB';
    if (!dir) throw new JpUmlError(h + 1, `向き「${dirWord}」が読めません（縦 / 横、または TD / LR / BT / RL）`);
    lines[h] = restOfHead;
    return Object.assign(parseClass(lines, h, dir, fm, warnings), { view: fm.view });
  }
  if (TREE_WORDS.includes(word)) return Object.assign(parseTree(lines, h, fm, warnings), { view: fm.view });
  if (MIND_WORDS.includes(word)) return Object.assign(parseMindmap(lines, h, fm, warnings), { view: fm.view });
  if (GANTT_WORDS.includes(word)) return Object.assign(parseGantt(lines, h, fm, warnings), { view: fm.view });
  if (PIE_WORDS.includes(word)) return Object.assign(parsePie(lines, h, fm, warnings, headParts[0].trim().slice(word.length)), { view: fm.view });
  if (TIMELINE_WORDS.includes(word)) return Object.assign(parseTimeline(lines, h, fm, warnings, headParts[0].trim().slice(word.length)), { view: fm.view });
  if (STATE_WORDS.includes(word) || ER_WORDS.includes(word)) {
    const dir = dirWord ? ownKey(DIRS, dirWord.toLowerCase()) || ownKey(DIRS, dirWord) : 'TB';
    if (!dir) throw new JpUmlError(h + 1, `向き「${dirWord}」が読めません（縦 / 横、または TD / LR / BT / RL）`);
    lines[h] = restOfHead;
    const m = STATE_WORDS.includes(word) ? parseState(lines, h, dir, fm, warnings) : parseER(lines, h, dir, fm, warnings);
    return Object.assign(m, { view: fm.view });
  }
  if (SEQ_WORDS.includes(word)) { lines[h] = restOfHead; return Object.assign(parseSeq(lines, h, fm, warnings), { view: fm.view }); }
  throw new JpUmlError(h + 1, `最初の行には図の種類（フロー / シーケンス / クラス図 / 状態遷移図 / ER図 / ツリー / マインドマップ / ガント / 円グラフ / タイムライン、または flowchart / sequenceDiagram / classDiagram / stateDiagram / erDiagram / tree / mindmap / gantt / pie / timeline）を書いてください（「${lines[h].trim()}」）`);
}

// { } で囲んだグループ（jp_uml の拡張）を subgraph … end に直す。行番号が変わらないよう、1行の中で書き換える
//   受付 {            → subgraph 受付
//   受付[受付窓口] 横 { → subgraph 受付 [受付窓口]; direction LR
//   対応 { 調査 --> 回答 }  （1行でも書ける）
//   }                 → end
const GROUP_HEAD = /^([\p{L}\p{N}_・-]+)\s*(?:\[\s*("[^"]*"|[^\]]*)\s*\])?(?:\s+(\S+))?\s+\{/u;
function braceGroups(lines, h) {
  let depth = 0;
  const head = (m, ln) => {
    let out = `subgraph ${m[1]}${m[2] != null ? ` [${m[2]}]` : ''}`;
    if (m[3]) {
      const d = ownKey(DIRS, m[3].toLowerCase()) || ownKey(DIRS, m[3]);
      if (!d) throw new JpUmlError(ln, `グループ「${m[1]}」の向き「${m[3]}」が読めません（縦 / 横、または TB / LR / BT / RL）`);
      out += `; direction ${d}`;
    }
    return out;
  };
  for (let i = h + 1; i < lines.length; i++) {
    const t = lines[i].trim(); const ln = i + 1;
    if (!t) continue;
    if (t === '}') {
      if (!depth) throw new JpUmlError(ln, '対応する「グループ名 {」がない } です');
      depth--; lines[i] = 'end'; continue;
    }
    const m = GROUP_HEAD.exec(t);
    if (!m) continue;
    const after = t.slice(m[0].length).trim();
    if (!after) { lines[i] = head(m, ln); depth++; continue; }
    // 1行で書いたグループ: 中身に矢印や ; があるときだけ（B {確認} のようなひし形と区別する）
    const one = /^(.*)\}$/.exec(after);
    const balanced = (x) => { let d = 0; for (const ch of x) { if (ch === '{') d++; else if (ch === '}' && --d < 0) return false; } return d === 0; };
    if (one && balanced(one[1]) && /(-->|---|-\.|==|~~~|;|&|-[ox]\b)/.test(one[1])) lines[i] = `${head(m, ln)}; ${one[1].trim()}; end`;
  }
  if (depth) throw new JpUmlError(lines.length, `「グループ名 {」が ${depth} 個閉じていません（} で閉じてください）`);
}

// ================================================================ クラス図（classDiagram）
// クラスは「名前・属性・操作」の3段の箱、関係は UML の印（白抜き三角・ひし形など）で描く。
// 配置と線の引き方はフローチャートと同じ仕組みを使う

const CLASS_WORDS = ['classDiagram', 'classDiagram-v2', 'クラス図', 'クラス'];
const genericText = (s) => String(s).replace(/~([^~]*)~/g, '<$1>');
// 属性・操作の1行を読む。( があれば操作。末尾（または ) の直後）の $ は静的（下線）、* は抽象（斜体）
function parseMember(raw) {
  let t = raw.trim(); let underline = false; let italic = false;
  const cls = (c) => { if (c === '$') underline = true; else italic = true; };
  let m;
  if ((m = /^(.*\))([$*])(.*)$/.exec(t))) { cls(m[2]); t = m[1] + m[3]; }
  if ((m = /^(.*?)\s*([$*])$/.exec(t))) { cls(m[2]); t = m[1]; }
  const method = t.includes('(');
  if (method) {
    const mm = /^(.*?\))\s*(.*)$/.exec(t);
    if (mm && mm[2]) t = `${mm[1]} : ${mm[2]}`;
  }
  return { text: genericText(t.trim()), underline, italic, method };
}
// クラスの箱の大きさと中身
function classLayout(nd, measure) {
  const c = nd.cls; const W = (s, k = 1) => measure(String(s)) * k;
  const name = genericText(plainText(nd.label)) + (c.generic ? `<${genericText(c.generic)}>` : '');
  const annot = c.annot.map((a) => `«${a}»`);
  const abstract = c.annot.some((a) => /^abstract$/i.test(a));
  const alh = LH * 0.85;
  let w = W(name, 1.08);
  for (const a of annot) w = Math.max(w, W(a, (FS - 2) / FS));
  const sec = (list) => (list.length ? { items: list, h: list.length * LH + 10 } : null);
  if (c.er) {
    // ER図の箱: 名前と、属性の表（型・名前・キー・説明の列）
    const ncol = 4; const colW = new Array(ncol).fill(0);
    for (const a of c.attrs) a.cells.forEach((x, i) => { colW[i] = Math.max(colW[i], x ? W(x, i === 1 && a.key ? 1.08 : 1) : 0); });
    const gaps = colW.map((cw, i) => (cw && i < ncol - 1 && colW.slice(i + 1).some(Boolean) ? 14 : 0));
    const tw = colW.reduce((x, y) => x + y, 0) + gaps.reduce((x, y) => x + y, 0);
    const hH0 = 8 + LH + 8;
    const A = c.attrs.length ? { items: c.attrs, h: c.attrs.length * LH + 10, colW, gaps } : null;
    return { w: Math.max(Math.max(w, tw) + 24, 90), h: hH0 + (A ? A.h : 0), hH: hH0, name, annot: [], alh, abstract: false, attrs: A, methods: null };
  }
  const attrs = sec(c.attrs); const methods = sec(c.methods);
  for (const m of [...c.attrs, ...c.methods]) w = Math.max(w, W(m.text) + 4);
  const hH = 8 + annot.length * alh + LH + 8;
  // 属性も操作もないときは名前だけの箱。どちらかがあれば、空の段も細く描く（UML の形）
  const any = attrs || methods;
  const A = any ? attrs || { items: [], h: 10 } : null; const M = any ? methods || { items: [], h: 10 } : null;
  return { w: Math.max(w + 24, 80), h: hH + (A ? A.h : 0) + (M ? M.h : 0), hH, name, annot, alh, abstract, attrs: A, methods: M };
}

function parseClass(lines, h, dir, fm, warnings) {
  const fc = fm.cfg.class || fm.cfg.flowchart || {};
  const num = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : undefined);
  const model = {
    type: 'flow', kind: 'class', dir, title: fm.title, warnings,
    opt: { gap: num(fc.nodeSpacing) || 48, rankGap: num(fc.rankSpacing) || 64, curve: curveOf(fc.curve || fm.cfg.curve, 0, warnings), yesNo: false },
    nodes: new Map(), edges: [], clusters: new Map(), classDefs: {}, classAssign: [], styles: [], linkStyles: [], sames: [], links: [], metaStmts: [],
  };
  const ns = [];
  const ID = '[\\p{L}\\p{N}_]+';
  const cls = (id, ln) => {
    let n = model.nodes.get(id);
    if (!n) {
      n = { id, label: id, shape: 'classbox', classes: [], cluster: ns.length ? ns[ns.length - 1] : null, declared: true, line: ln, cls: { annot: [], attrs: [], methods: [], generic: null } };
      model.nodes.set(id, n);
    }
    return n;
  };
  const addMember = (n, text) => {
    const t = text.trim();
    if (!t) return;
    let m;
    if ((m = /^<<\s*(.+?)\s*>>$/.exec(t))) { n.cls.annot.push(m[1]); return; }
    const mem = parseMember(t);
    (mem.method ? n.cls.methods : n.cls.attrs).push(mem);
  };
  const REL = new RegExp(`^(${ID})(~[^~]*~)?\\s*(?:"([^"]*)")?\\s*(<\\||\\*|o|<|\\(\\))?(--|\\.\\.)(\\|>|\\*|o|>|\\(\\))?\\s*(?:"([^"]*)")?\\s*(${ID})(~[^~]*~)?\\s*(?::\\s*(.*))?$`, 'u');
  const MARK = { '<|': 'tri', '|>': 'tri', '*': 'diamf', o: 'diam', '<': 'arrow', '>': 'arrow', '()': 'lolli' };
  let block = null; let noteN = 0;
  for (let idx = h; idx < lines.length; idx++) {
    const ln = idx + 1;
    const t = lines[idx].trim().replace(/;\s*$/, '');
    if (!t) continue;
    let m;
    if (block) {
      if (t === '}') { block = null; continue; }
      if (t.endsWith('}')) { addMember(block, t.slice(0, -1)); block = null; continue; }
      addMember(block, t); continue;
    }
    const word = t.split(/\s+/)[0];
    if (word === 'direction' || word === '向き') {
      const d = t.split(/\s+/)[1] || ''; const dd = ownKey(DIRS, d.toLowerCase()) || ownKey(DIRS, d);
      if (!dd) throw new JpUmlError(ln, `向き「${d}」が読めません（縦 / 横、または TB / LR / BT / RL）`);
      model.dir = dd;
    } else if ((m = new RegExp(`^namespace\\s+(${ID}|"[^"]+")\\s*\\{?$`, 'u').exec(t))) {
      const id = m[1].replace(/^"|"$/g, '');
      model.clusters.set(id, { id, title: id, parent: ns[ns.length - 1] || null, classes: [], style: {}, line: ln, dir: null });
      ns.push(id);
    } else if (t === '}') {
      if (!ns.length) throw new JpUmlError(ln, '対応する { がない } です');
      ns.pop();
    } else if ((m = new RegExp(`^class\\s+(${ID})(~[^~]*~)?(?:\\s*\\[\\s*"([^"]*)"\\s*\\])?(?::::(\\S+?))?\\s*(\\{\\s*(.*))?$`, 'u').exec(t))) {
      const n = cls(m[1], ln);
      if (m[2]) n.cls.generic = m[2].slice(1, -1);
      if (m[3] != null) n.label = labelText(m[3]);
      if (m[4]) n.classes.push(m[4]);
      if (m[5] != null) {
        const rest = m[6].trim();
        if (rest.endsWith('}')) rest.slice(0, -1).split(';').forEach((x) => addMember(n, x));
        else { if (rest) addMember(n, rest); block = n; }
      }
    } else if ((m = new RegExp(`^<<\\s*(.+?)\\s*>>\\s*(${ID})$`, 'u').exec(t))) {
      cls(m[2], ln).cls.annot.push(m[1]);
    } else if ((m = new RegExp(`^note\\s+for\\s+(${ID})\\s+"([\\s\\S]*)"$`, 'u').exec(t)) || (m = /^note\s+()"([\s\S]*)"$/.exec(t))) {
      const id = `__note${++noteN}`;
      model.nodes.set(id, { id, label: labelText(m[2].replace(/\\n/g, '\n')), shape: 'note', classes: [], cluster: ns.length ? ns[ns.length - 1] : null, declared: true, explicitLabel: true, line: ln });
      if (m[1]) { cls(m[1], ln); model.edges.push({ from: id, to: m[1], line: 'dotted', head: 'none', tail: 'none', len: 1, invisible: false, label: null, id: null, classes: [], style: {}, lineNo: ln, meta: { curve: 'linear' } }); }
    } else if ((m = REL.exec(t))) {
      let [, a, ga, la, lm, ll, rm, lb, b, gb, text] = m;
      const A = cls(a, ln); const B = cls(b, ln);
      if (ga) A.cls.generic = ga.slice(1, -1);
      if (gb) B.cls.generic = gb.slice(1, -1);
      let tail = lm ? MARK[lm] : 'none'; let head = rm ? MARK[rm] : 'none';
      let from = a; let to = b;
      // 継承・集約・コンポジションの印が右側だけにあるときは、向きを入れ替えて、印の付いた側（親・全体）を上に置く
      if (tail === 'none' && (head === 'tri' || head === 'diam' || head === 'diamf')) { [from, to, tail, head, la, lb] = [b, a, head, 'none', lb, la]; }
      model.edges.push({ from, to, line: ll === '..' ? 'dotted' : 'normal', head, tail, len: 1, invisible: false, label: text ? labelText(text.trim()) : null, id: null, classes: [], style: {}, lineNo: ln, meta: {}, startLabel: la || null, endLabel: lb || null });
    } else if ((m = /^cssClass\s+"([^"]+)"\s+(\S+)$/.exec(t))) {
      model.classAssign.push({ targets: m[1].split(',').map((x) => x.trim()).filter(Boolean), cls: m[2], ln });
    } else if ((m = new RegExp(`^(?:link|click)\\s+(${ID})\\s+(.*)$`, 'u').exec(t))) {
      const toks = m[2].match(/"[^"]*"|\S+/g) || [];
      const link = { id: m[1], ln }; let j = 0;
      const quoted = (x) => x && x[0] === '"';
      if (toks[j] === 'href') j++;
      if (quoted(toks[j])) {
        link.url = toks[j++].slice(1, -1);
        if (quoted(toks[j])) link.tip = toks[j++].slice(1, -1);
        if (/^_(blank|self|parent|top)$/.test(toks[j] || '')) link.target = toks[j];
        if (!safeUrl(link.url)) { warnings.push(`${ln}行目: このリンク先は安全のため使えません`); delete link.url; }
      } else warnings.push(`${ln}行目: コールバック（callback）は安全のため実行しません。リンク（link A "URL"）は使えます`);
      model.links.push(link);
    } else if (word === 'callback') {
      warnings.push(`${ln}行目: コールバック（callback）は安全のため実行しません`);
    } else if (/^(classDef|style)\b/.test(word) && parseStyleLine(t, ln, model)) {
      // classDef / style はフローチャートと同じ
    } else if ((m = COLOR_LINE.exec(t)) && (presetOf(m[1]) || ownKey(model.classDefs, m[1]))) {
      parseStyleLine(t, ln, model); // 「赤: A B」
    } else if ((m = new RegExp(`^(${ID})\\s*:\\s*(.+)$`, 'u').exec(t))) {
      addMember(cls(m[1], ln), m[2]); // A : +int age
    } else if ((m = new RegExp(`^(${ID})(~[^~]*~)?$`, 'u').exec(t))) {
      const n = cls(m[1], ln); if (m[2]) n.cls.generic = m[2].slice(1, -1);
    } else {
      throw new JpUmlError(ln, `「${t}」が読めません（クラスは class A、関係は A <|-- B、属性は A : +int x の形で書きます）`);
    }
  }
  if (block) throw new JpUmlError(lines.length, `クラス「${block.id}」の { が閉じていません（} で閉じてください）`);
  if (ns.length) throw new JpUmlError(lines.length, `namespace「${ns[ns.length - 1]}」の { が閉じていません`);
  for (const a of model.classAssign) for (const t of a.targets) { const n = model.nodes.get(t); if (n) n.classes.push(a.cls); else warnings.push(`${a.ln}行目: クラス「${t}」が見つかりません`); }
  model.classAssign = [];
  for (const st of model.styles) { const n = model.nodes.get(st.target); if (n) n.style = Object.assign(n.style || {}, st.st); else warnings.push(`${st.ln}行目: style の対象「${st.target}」が見つかりません`); }
  model.styles = [];
  return model;
}

// ================================================================ 解析: 状態遷移図（Mermaid の stateDiagram）
//
// 書き方を、同じ行のままフローチャートの文に置きかえて、フローチャートとして描く（行番号はそのまま）
//   [*] --> 待機          開始（黒丸）から
//   待機 --> 処理中 : 開始  ラベル付きの遷移
//   処理中 --> [*]        終了（二重丸）へ
//   state "長い名前" as A   表示名     A : 説明   名前の下に説明
//   state 処理中 { … }    入れ子の状態（枠）     state 分岐 <<choice>>  <<fork>>  <<join>>
//   note right of A : メモ（note … end note で複数行）
const STATE_WORDS = ['stateDiagram', 'stateDiagram-v2', '状態', '状態図', '状態遷移図', '状態遷移'];
function parseState(lines, h, dir, fm, warnings) {
  const ID = '[\\p{L}\\p{N}_・]+';
  const q = (s) => `"${String(s).replace(/"/g, '#quot;')}"`;
  const scopes = ['']; // 入れ子の状態の名前（[*] は入れ子ごとに別の黒丸）
  const declared = new Set(); const info = new Map(); const kinds = new Map();
  const notes = []; let noteBuf = null;
  const isStyleName = (w) => !!presetOf(w) || /^(classDef|class|style)$/.test(w);
  const pseudo = (side) => {
    const sc = scopes[scopes.length - 1];
    const id = `__${side}${sc ? `_${sc}` : ''}`;
    if (declared.has(id)) return id;
    declared.add(id);
    return `${id}@{ shape: ${side === 'start' ? 'sm-circ' : 'fr-circ'} }`;
  };
  // 状態を1つ使う。はじめて出てきたときは、角の丸い四角として書く
  const use = (id) => {
    if (declared.has(id) || kinds.get(id) === 'composite') return id; // 入れ子の状態は枠（subgraph）として描く
    declared.add(id);
    const k = kinds.get(id);
    if (k === 'choice') return `${id}@{ shape: diam, label: " " }`;
    if (k === 'fork') return `${id}@{ shape: fork }`;
    const inf = info.get(id) || {};
    return `${id}(${q([inf.label || id, ...(inf.desc || [])].join('<br>'))})`;
  };
  const relabel = (id) => { const inf = info.get(id) || {}; return `${id}(${q([inf.label || id, ...(inf.desc || [])].join('<br>'))})`; };
  // 先に、表示名・説明・種類を集めておく（後ろで書かれていても、最初に出てきたところで使えるように）
  for (let i = h + 1; i < lines.length; i++) {
    const t = lines[i].trim(); let m;
    if ((m = new RegExp(`^state\\s+"([^"]*)"\\s+as\\s+(${ID})`, 'u').exec(t))) { const inf = info.get(m[2]) || {}; inf.label = m[1]; info.set(m[2], inf); }
    else if ((m = new RegExp(`^state\\s+(${ID})\\s*<<\\s*(choice|fork|join)\\s*>>`, 'u').exec(t))) kinds.set(m[1], m[2] === 'choice' ? 'choice' : 'fork');
    else if ((m = new RegExp(`^state\\s+(?:"[^"]*"\\s+as\\s+)?(${ID})\\s*\\{`, 'u').exec(t))) kinds.set(m[1], 'composite');
    else if ((m = new RegExp(`^(${ID})\\s*[:：]\\s*(.+)$`, 'u').exec(t)) && !isStyleName(m[1]) && !/-->/.test(t)) {
      const inf = info.get(m[1]) || {}; (inf.desc = inf.desc || []).push(m[2].trim()); info.set(m[1], inf);
    }
  }
  const out = lines.slice();
  out[h] = '';
  for (let i = h + 1; i < lines.length; i++) {
    const ln = i + 1; const raw = lines[i]; const t = raw.trim().replace(/;\s*$/, '');
    let m;
    if (noteBuf) {
      if (/^end\s*note$/i.test(t)) { notes.push({ ...noteBuf, text: noteBuf.buf.join('\n') }); noteBuf = null; } else noteBuf.buf.push(t);
      out[i] = ''; continue;
    }
    if (!t || /^%%/.test(t)) { out[i] = ''; continue; }
    if (/^(direction|向き)\s/.test(t) || /^(classDef|class|style|linkStyle)\b/.test(t)) { out[i] = t; continue; }
    if ((m = /^(?:note|メモ)\s+(right|left|over|右|左)\s+of\s+(\S+)\s*(?:[:：]\s*(.*))?$/.exec(t))) {
      const side = /left|左/.test(m[1]) ? 'left' : 'right';
      if (m[3] != null) notes.push({ target: m[2], side, text: m[3], ln }); else noteBuf = { target: m[2], side, buf: [], ln };
      out[i] = ''; continue;
    }
    if ((m = new RegExp(`^state\\s+(?:"([^"]*)"\\s+as\\s+)?(${ID})\\s*(?:<<[^>]*>>)?\\s*(\\{)?\\s*$`, 'u').exec(t))) {
      const id = m[2];
      if (m[3]) {
        const inf = info.get(id) || {};
        out[i] = `subgraph ${id} [${q([inf.label || id, ...(inf.desc || [])].join('<br>'))}]`;
        declared.add(id); scopes.push(id);
      } else out[i] = declared.has(id) ? '' : use(id);
      continue;
    }
    if (t === '}') {
      if (scopes.length <= 1) throw new JpUmlError(ln, '対応する { がない } です');
      scopes.pop(); out[i] = 'end'; continue;
    }
    if (t === '--') { out[i] = ''; continue; } // 並行する領域の区切り（区切り線は描かない）
    if ((m = new RegExp(`^(\\[\\*\\]|${ID})(:::[\\p{L}\\p{N}_-]+)?\\s*(-->|->)\\s*(\\[\\*\\]|${ID})(:::[\\p{L}\\p{N}_-]+)?\\s*(?:[:：]\\s*(.*))?$`, 'u').exec(t))) {
      const a = m[1] === '[*]' ? pseudo('start') : use(m[1]);
      const b = m[4] === '[*]' ? pseudo('end') : use(m[4]);
      out[i] = `${a}${m[2] || ''} -->${m[6] ? `|${q(m[6].trim())}|` : ''} ${b}${m[5] || ''}`;
      continue;
    }
    if ((m = new RegExp(`^(${ID})\\s*[:：]\\s*(.+)$`, 'u').exec(t)) && !isStyleName(m[1])) {
      // 説明（先に集めてある）。まだ出てきていなければ、ここで状態として書く
      out[i] = declared.has(m[1]) ? relabel(m[1]) : use(m[1]); continue;
    }
    if ((m = new RegExp(`^(${ID})(:::[\\p{L}\\p{N}_-]+)?$`, 'u').exec(t))) { out[i] = `${declared.has(m[1]) ? m[1] : use(m[1])}${m[2] || ''}`; continue; }
    // 色の行（赤: A B）などは、フローチャートと同じ
    out[i] = t;
  }
  if (scopes.length > 1) throw new JpUmlError(lines.length, `状態「${scopes[scopes.length - 1]}」の { が閉じていません（} で閉じてください）`);
  if (noteBuf) throw new JpUmlError(noteBuf.ln, 'note が閉じていません（end note で閉じてください）');
  const model = parseFlow(out, h, dir, fm, warnings);
  model.kind = 'state';
  model.opt.yesNo = false;
  for (const e of model.edges) if (e.label) e.label = e.label; // ラベルはそのまま
  // メモ: 状態の横に、点線でつないだメモ
  notes.forEach((n, k) => {
    if (!model.nodes.has(n.target)) { warnings.push(`${n.ln}行目: メモの相手「${n.target}」が見つかりません`); return; }
    const id = `__statenote${k}`;
    const target = model.nodes.get(n.target);
    model.nodes.set(id, { id, label: labelText(n.text.replace(/\\n/g, '\n')), shape: 'note', classes: [], cluster: target.cluster || null, declared: true, explicitLabel: true, line: n.ln });
    const e = { from: id, to: n.target, line: 'dotted', head: 'none', tail: 'none', len: 1, invisible: false, label: null, id: null, classes: [], style: {}, lineNo: n.ln, meta: { curve: 'linear' } };
    if (n.side === 'right') Object.assign(e, { from: n.target, to: id });
    model.edges.push(e);
  });
  return model;
}

// ================================================================ 解析: ER図（Mermaid の erDiagram）
//
//   ER図
//   顧客 ||--o{ 注文 : する          関係（左右の印は、その側の数）
//   顧客 {                          属性: 型 名前 [PK, FK, UK] ["説明"]
//     string 名前 PK
//     string メール UK "連絡先"
//   }
//   印: ||  ちょうど1   |o / o|  0か1   }| / |{  1以上   }o / o{  0以上。 -- は実線（識別）、.. は点線（非識別）
const ER_WORDS = ['erDiagram', 'ER図', 'er図', 'ER', 'ＥＲ図'];
const ER_LEFT = { '||': 'er-one', '|o': 'er-zone', '}|': 'er-many1', '}o': 'er-many0' };
const ER_RIGHT = { '||': 'er-one', 'o|': 'er-zone', '|{': 'er-many1', 'o{': 'er-many0' };
function parseER(lines, h, dir, fm, warnings) {
  const fc = fm.cfg.er || fm.cfg.flowchart || {};
  const num = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : undefined);
  const model = {
    type: 'flow', kind: 'er', dir, title: fm.title, warnings,
    opt: { gap: num(fc.nodeSpacing) || 56, rankGap: num(fc.rankSpacing) || 72, curve: curveOf(fc.curve || fm.cfg.curve, 0, warnings), yesNo: false },
    nodes: new Map(), edges: [], clusters: new Map(), classDefs: {}, classAssign: [], styles: [], linkStyles: [], sames: [], links: [], metaStmts: [],
  };
  const ID = '[\\p{L}\\p{N}_・-]+';
  const ent = (id, ln) => {
    let n = model.nodes.get(id);
    if (!n) {
      n = { id, label: id, shape: 'classbox', classes: [], cluster: null, declared: true, line: ln, cls: { annot: [], attrs: [], methods: [], generic: null, er: true } };
      model.nodes.set(id, n);
    }
    return n;
  };
  const attr = (n, t, ln) => {
    const m = /^(\S+)\s+(\S+)((?:\s+(?:PK|FK|UK)(?:\s*,\s*(?:PK|FK|UK))*)?)\s*(?:"([^"]*)")?$/.exec(t);
    if (!m) throw new JpUmlError(ln, `属性「${t}」が読めません（型 名前 [PK/FK/UK] ["説明"] の形で書きます）`);
    n.cls.attrs.push({ cells: [genericText(m[1]), m[2], m[3].replace(/\s+/g, '').replace(/,/g, ', '), m[4] || ''], key: /PK/.test(m[3]), text: '' });
  };
  const REL = new RegExp(`^(${ID})\\s*(\\|\\||\\|o|\\}\\||\\}o)(--|\\.\\.)(\\|\\||o\\||\\|\\{|o\\{)\\s*(${ID})\\s*(?:[:：]\\s*(.*))?$`, 'u');
  let block = null;
  for (let idx = h; idx < lines.length; idx++) {
    const ln = idx + 1;
    const t = lines[idx].trim().replace(/;\s*$/, '');
    if (!t) continue;
    let m;
    if (block) {
      if (t === '}') { block = null; continue; }
      attr(block, t, ln); continue;
    }
    const word = t.split(/\s+/)[0];
    if (word === 'direction' || word === '向き') {
      const d = t.split(/\s+/)[1] || ''; const dd = ownKey(DIRS, d.toLowerCase()) || ownKey(DIRS, d);
      if (!dd) throw new JpUmlError(ln, `向き「${d}」が読めません（縦 / 横、または TB / LR / BT / RL）`);
      model.dir = dd;
    } else if ((m = new RegExp(`^(${ID})(?:\\s*\\[\\s*"?([^"\\]]*)"?\\s*\\])?(?::::(\\S+))?\\s*\\{\\s*(.*)$`, 'u').exec(t))) {
      const n = ent(m[1], ln);
      if (m[2]) n.label = labelText(m[2]);
      if (m[3]) n.classes.push(m[3]);
      const rest = m[4].trim();
      if (rest.endsWith('}')) { const body = rest.slice(0, -1).trim(); if (body) attr(n, body, ln); } else { if (rest) attr(n, rest, ln); block = n; }
    } else if ((m = REL.exec(t))) {
      const [, a, lm, ll, rm, b, text] = m;
      ent(a, ln); ent(b, ln);
      const label = text ? labelText(text.trim()) : null;
      model.edges.push({ from: a, to: b, line: ll === '..' ? 'dotted' : 'normal', head: ER_RIGHT[rm], tail: ER_LEFT[lm], len: 1, invisible: false, label, id: null, classes: [], style: {}, lineNo: ln, meta: { curve: 'linear' } });
    } else if ((/^(classDef|class|style)\b/.test(word) || COLOR_LINE.test(t)) && parseStyleLine(t, ln, model)) {
      // 色はフローチャートと同じ
    } else if ((m = new RegExp(`^(${ID})(?:\\s*\\[\\s*"?([^"\\]]*)"?\\s*\\])?(?::::(\\S+))?$`, 'u').exec(t))) {
      const n = ent(m[1], ln); if (m[2]) n.label = labelText(m[2]); if (m[3]) n.classes.push(m[3]);
    } else {
      throw new JpUmlError(ln, `「${t}」が読めません（関係は 顧客 ||--o{ 注文 : する、属性は 顧客 { string 名前 PK } の形で書きます）`);
    }
  }
  if (block) throw new JpUmlError(lines.length, `「${block.id}」の { が閉じていません（} で閉じてください）`);
  for (const a of model.classAssign) for (const t of a.targets) { const n = model.nodes.get(t); if (n) n.classes.push(a.cls); else warnings.push(`${a.ln}行目: 「${t}」が見つかりません`); }
  model.classAssign = [];
  for (const st of model.styles) { const n = model.nodes.get(st.target); if (n) n.style = Object.assign(n.style || {}, st.st); else warnings.push(`${st.ln}行目: style の対象「${st.target}」が見つかりません`); }
  model.styles = [];
  return model;
}

// ================================================================ マインドマップ（Mermaid の mindmap）
//
//   マインドマップ
//   旅行の計画          ← 最初の行が中心
//     行き先            ← 字下げで枝
//       京都
//       大阪 :::赤
//     持ち物
//   形: [四角] (角丸) ((丸)) {{六角形}} ))爆発(( )雲(  名前を付けるときは id[文字]。::icon(fa fa-book) で前の行にアイコン
//   色: 行末の :::赤、または下に「赤: 行き先」（枝の名前で指定。その枝の先も同じ色になる）
const MIND_WORDS = ['mindmap', 'マインドマップ', 'マインド'];
const MIND_SHAPES = [['((', '))', 'circle'], ['))', '((', 'bang'], ['{{', '}}', 'hexagon'], ['(', ')', 'round'], [')', '(', 'cloud'], ['[', ']', 'box']];
const MIND_COLORS = ['blue', 'orange', 'green', 'purple', 'pink', 'teal', 'red', 'gold', 'sky', 'brown'];
function parseMindmap(lines, h, fm, warnings) {
  const model = { type: 'mindmap', title: fm.title, root: null, nodes: [], classDefs: {}, classAssign: [], styles: [], warnings };
  const stack = [];
  for (let i = h + 1; i < lines.length; i++) {
    const raw = lines[i]; const t = raw.trim(); const ln = i + 1;
    if (!t) continue;
    let m;
    if (/^(classDef|class|style)\s/.test(t) && parseStyleLine(t, ln, model)) continue;
    if ((m = /^([\p{L}\p{N}_-]+)\s*[:：]\s*(.+)$/u.exec(t)) && (presetOf(m[1]) || ownKey(model.classDefs, m[1])) && raw.search(/\S/) <= (model.nodes[0] ? model.nodes[0].col : 0)) {
      for (const x of m[2].split(/[\s,、，]+/).filter(Boolean)) model.classAssign.push({ targets: [x], cls: m[1], ln });
      continue;
    }
    if ((m = /^::icon\((.*)\)$/.exec(t))) {
      const last = model.nodes[model.nodes.length - 1];
      if (!last) throw new JpUmlError(ln, '::icon の前に項目を書いてください');
      const nm = m[1].trim().split(/\s+/).pop().replace(/^(?:fa[bsrlk]?\s+)?fa-/, '');
      last.icon = /:/.test(m[1]) ? m[1].trim() : `fa:${nm}`;
      continue;
    }
    if (/^:::/.test(t)) { const last = model.nodes[model.nodes.length - 1]; if (last) last.classes.push(...t.slice(3).trim().split(/\s+/)); continue; }
    let col = 0; for (const c of raw.slice(0, raw.search(/\S/))) col += c === '\t' ? 4 : 1;
    let s = t; const classes = [];
    s = s.replace(/\s*:::([\p{L}\p{N}_ -]+)$/u, (_, c) => { classes.push(...c.trim().split(/\s+/)); return ''; });
    let id = null; let shape = null; let text = s;
    for (const [a, b, sh] of MIND_SHAPES) {
      const k = s.indexOf(a);
      if (k >= 0 && s.endsWith(b) && s.length >= k + a.length + b.length && /^[\p{L}\p{N}_-]*$/u.test(s.slice(0, k))) {
        id = s.slice(0, k) || null; shape = sh; text = s.slice(k + a.length, s.length - b.length); break;
      }
    }
    const label = labelText(text);
    while (stack.length && stack[stack.length - 1].col >= col) stack.pop();
    const parent = stack.length ? stack[stack.length - 1] : null;
    if (!parent && model.root) throw new JpUmlError(ln, `中心は1つだけです（「${t}」は、中心「${plainText(model.root.label)}」より右に字下げしてください）`);
    const nd = { id: id || plainText(label), label, shape, classes, col, parent, children: [], depth: parent ? parent.depth + 1 : 0, ln, icon: null };
    if (parent) parent.children.push(nd); else model.root = nd;
    model.nodes.push(nd); stack.push(nd);
  }
  if (!model.root) throw new JpUmlError(h + 1, '中心になる項目がありません（2行目に中心、その下に字下げして枝を書きます）');
  for (const a of model.classAssign) for (const t of a.targets) {
    const hit = model.nodes.filter((n) => n.id === t || plainText(n.label) === t);
    if (hit.length) hit.forEach((n) => n.named = (n.named || []).concat(a.cls)); else warnings.push(`${a.ln}行目: 「${t}」が見つかりません`);
  }
  for (const st of model.styles) {
    const hit = model.nodes.filter((n) => n.id === st.target || plainText(n.label) === st.target);
    if (hit.length) hit.forEach((n) => { n.own = Object.assign(n.own || {}, st.st); }); else warnings.push(`${st.ln}行目: style の対象「${st.target}」が見つかりません`);
  }
  model.classAssign = []; model.styles = [];
  return model;
}

function renderMindmap(model, measure) {
  const HG = 44; const VG = 10; const MAXW = 200;
  const root = model.root;
  // 色: 1段目の枝ごとに色を変え、その先も同じ色。名前で指定した色は、その項目から先に効く
  const colorOf = (cls) => { for (let k = cls.length - 1; k >= 0; k--) { const t = toneOf(cls[k]); if (t) return PALETTE[t.p]; } return null; };
  root.children.forEach((c, k) => { c.branch = PALETTE[MIND_COLORS[k % MIND_COLORS.length]]; });
  const walk = (n, inherited) => {
    const cls = [...(n.named || []), ...n.classes];
    n.st = resolveStyle(model, cls, n.own, n.ln, model.warnings);
    n.color = colorOf(cls) || (n.own && n.own.stroke) || n.branch || inherited || null;
    n.children.forEach((c) => walk(c, n.color && n.depth > 0 ? n.color : c.branch));
  };
  walk(root, null);
  // 大きさ
  for (const n of model.nodes) {
    const fs = n.depth === 0 ? FS + 4 : n.depth === 1 ? FS + 1 : FS;
    const tb = textBlock(n.label, MAXW, measure, fs);
    const iconW = n.icon ? fs * 1.2 + 4 : 0;
    n.fs = fs; n.lines = tb.lines;
    const padX = n.depth === 0 ? 22 : n.depth === 1 || n.shape ? 14 : 4;
    const padY = n.depth === 0 ? 14 : n.depth === 1 || n.shape ? 8 : 4;
    n.tw = tb.w + iconW; n.w = n.tw + padX * 2; n.h = tb.h + padY * 2;
    if (n.shape === 'circle' || n.depth === 0 && n.shape === 'circle') { const d = Math.max(n.w, n.h); n.w = d; n.h = d; }
    if (n.shape === 'hexagon') n.w += n.h * 0.4;
    if (n.shape === 'cloud' || n.shape === 'bang') { n.w += 16; n.h += 10; }
  }
  // 左右に分ける: 葉の数が半分ずつになるように、前から右へ、残りを左へ
  const leaves = (n) => (n.children.length ? n.children.reduce((a, c) => a + leaves(c), 0) : 1);
  const total = root.children.reduce((a, c) => a + leaves(c), 0);
  let acc = 0;
  root.children.forEach((c) => { const l = leaves(c); c.side = root.children.length < 3 || acc + l / 2 <= total / 2 ? 1 : -1; if (root.children.length === 2 && c === root.children[1]) c.side = -1; acc += l; });
  const setSide = (n, sd) => { n.side = sd; n.children.forEach((c) => setSide(c, sd)); };
  root.children.forEach((c) => setSide(c, c.side));
  // 高さ（子の高さの合計）と、上下の位置
  const span = (n) => { n.span = n.children.length ? Math.max(n.h, n.children.reduce((a, c) => a + span(c), 0) + VG * (n.children.length - 1)) : n.h; return n.span; };
  const place = (kids, x0, top, sd) => {
    let y = top;
    for (const c of kids) {
      c.cx = sd > 0 ? x0 + c.w / 2 : x0 - c.w / 2;
      c.cy = y + c.span / 2;
      const inner = c.children.reduce((a, k) => a + k.span, 0) + VG * Math.max(0, c.children.length - 1);
      place(c.children, sd > 0 ? c.cx + c.w / 2 + HG : c.cx - c.w / 2 - HG, c.cy - inner / 2, sd);
      y += c.span + VG;
    }
  };
  root.cx = 0; root.cy = 0;
  for (const sd of [1, -1]) {
    const kids = root.children.filter((c) => c.side === sd);
    kids.forEach(span);
    const tot = kids.reduce((a, c) => a + c.span, 0) + VG * Math.max(0, kids.length - 1);
    place(kids, sd * (root.w / 2 + HG * 1.4), -tot / 2, sd);
  }
  // 描く
  const edges = []; const shapes = [];
  const box = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
  for (const n of model.nodes) {
    box.x0 = Math.min(box.x0, n.cx - n.w / 2); box.x1 = Math.max(box.x1, n.cx + n.w / 2);
    box.y0 = Math.min(box.y0, n.cy - n.h / 2); box.y1 = Math.max(box.y1, n.cy + n.h / 2);
    if (n.parent) {
      const p = n.parent; const sd = n.side;
      const sx = p.depth === 0 ? p.cx + sd * p.w / 2 * 0.85 : p.cx + sd * p.w / 2; const sy = p.depth === 0 || p.shape || p.depth === 1 ? p.cy : p.cy + p.h / 2 - 2;
      const ex = n.cx - sd * n.w / 2; const ey = n.depth === 1 || n.shape ? n.cy : n.cy + n.h / 2 - 2;
      const mx = (sx + ex) / 2;
      const wdt = n.depth === 1 ? 3.2 : n.depth === 2 ? 2 : 1.4;
      edges.push(`<path class="jp-uml-mind-edge" d="M${f1(sx)},${f1(sy)} C${f1(mx)},${f1(sy)} ${f1(mx)},${f1(ey)} ${f1(ex)},${f1(ey)}"${styleAttr({ stroke: n.color, 'stroke-width': wdt })}/>`);
    }
    const st = n.st || {};
    const c = n.color; const l = n.cx - n.w / 2; const r = n.cx + n.w / 2; const t = n.cy - n.h / 2; const b = n.cy + n.h / 2;
    const fill = st.fill || (n.depth === 0 ? null : c ? `${c}24` : null); const stroke = st.stroke || c;
    const sa = styleAttr({ fill, stroke, 'stroke-width': st.width || (n.depth === 0 ? 2 : 1.5) });
    const shape = n.shape || (n.depth === 0 ? 'round' : n.depth === 1 ? 'pill' : 'under');
    let svg = '';
    if (shape === 'circle') svg = `<circle class="jp-uml-node" cx="${f1(n.cx)}" cy="${f1(n.cy)}" r="${f1(n.w / 2)}"${sa}/>`;
    else if (shape === 'hexagon') { const k = n.h / 2 * 0.8; svg = `<polygon class="jp-uml-node" points="${[[l + k, t], [r - k, t], [r, n.cy], [r - k, b], [l + k, b], [l, n.cy]].map((p) => p.map(f1).join(',')).join(' ')}"${sa}/>`; }
    else if (shape === 'cloud') {
      const bumps = Math.max(3, Math.round(n.w / 26)); let d = `M${f1(l + 8)},${f1(b - 4)}`;
      const step = (n.w - 16) / bumps;
      for (let k = 0; k < bumps; k++) d += ` q${f1(step / 2)},${f1(10)} ${f1(step)},0`;
      d += ` q12,0 8,${f1(-(n.h - 8) / 2)} q4,${f1(-(n.h - 8) / 2)} -8,${f1(-(n.h - 8) / 2)}`;
      for (let k = 0; k < bumps; k++) d += ` q${f1(-step / 2)},-10 ${f1(-step)},0`;
      d += ` q-12,0 -8,${f1((n.h - 8) / 2)} q-4,${f1((n.h - 8) / 2)} 8,${f1((n.h - 8) / 2)} Z`;
      svg = `<path class="jp-uml-node" d="${d}"${sa}/>`;
    } else if (shape === 'bang') {
      const pts = []; const N = 16;
      for (let k = 0; k < N; k++) { const a = (k / N) * Math.PI * 2; const rr = k % 2 ? 0.78 : 1; pts.push([n.cx + Math.cos(a) * n.w / 2 * rr, n.cy + Math.sin(a) * n.h / 2 * rr]); }
      svg = `<polygon class="jp-uml-node" points="${pts.map((p) => p.map(f1).join(',')).join(' ')}"${sa}/>`;
    } else if (shape === 'under') {
      svg = `<path class="jp-uml-mind-edge" d="M${f1(l)},${f1(b - 2)} H${f1(r)}"${styleAttr({ stroke: c, 'stroke-width': n.depth === 2 ? 2 : 1.4 })}/>`;
    } else {
      const rx = shape === 'box' ? 3 : shape === 'pill' ? n.h / 2 : 10;
      svg = `<rect class="jp-uml-node${n.depth === 0 ? ' jp-uml-mind-root' : ''}" x="${f1(l)}" y="${f1(t)}" width="${f1(n.w)}" height="${f1(n.h)}" rx="${f1(rx)}"${sa}/>`;
    }
    const textSt = { text: st.text || (n.depth >= 2 && !n.shape && c ? null : null), bold: n.depth <= 1 || st.bold, italic: st.italic, fontSize: n.fs !== FS ? n.fs : null };
    let tx = n.cx;
    if (n.icon) {
      const isz = n.fs * 1.1; const startX = n.cx - n.tw / 2;
      svg += iconSvg(n.icon, startX, n.cy - isz / 2, isz, c);
      tx = n.cx + (n.fs * 1.2 + 4) / 2;
    }
    svg += textSvg(n.lines, tx, n.depth >= 2 && !n.shape ? n.cy - 1 : n.cy, textSt);
    shapes.push(svg);
  }
  return wrapSvg(edges.join('') + shapes.join(''), box, model);
}

// ================================================================ ガントチャート（Mermaid の gantt）
//
//   ガント
//   title 開発の日程
//   dateFormat YYYY-MM-DD        日付の書き方（省略時は YYYY-MM-DD。2026/12/1 や 12/1 も読める）
//   excludes weekends            土日を数えない（除外日: 2026-12-25 のように日付も書ける）
//   section 設計                  まとまり（「## 設計」でもよい）
//   要件定義 :done, a1, 2026-12-01, 5d     状態, ID, 開始, 期間（5d / 5日 / 2w / 2週）または終了日
//   画面設計 :active, a2, after a1, 3d     after ID で前の作業のあと
//   レビュー :milestone, m1, after a2, 0d  マイルストーン（◆）
//   実装 : 12/10〜12/20                     「開始〜終了」でも書ける
//   状態: done 完了 / active 進行中 / crit 重要（赤） / milestone マイルストーン
const GANTT_WORDS = ['gantt', 'ガント', 'ガントチャート', '日程表', '工程表'];
const GANTT_TAGS = { done: 'done', 完了: 'done', 済: 'done', active: 'active', 進行中: 'active', 作業中: 'active', crit: 'crit', 重要: 'crit', milestone: 'milestone', マイルストーン: 'milestone', 節目: 'milestone' };
const DAY = 86400000;
function parseGantt(lines, h, fm, warnings) {
  const model = { type: 'gantt', title: fm.title, sections: [], tasks: [], excludes: { weekends: false, days: new Set() }, classDefs: {}, classAssign: [], styles: [], warnings, today: true };
  let fmt = 'YYYY-MM-DD'; let section = null; let lastEnd = null; let lastYear = null;
  const byId = new Map();
  // 年を省いた日付（12/1）は、前に出てきた日付と同じ年。前の日付より3か月以上前に戻るときは、年をまたいだとみなして翌年にする（12/20 の次の 1/5 は翌年）
  let lastDate = null;
  const remember = (t) => { lastDate = t; lastYear = new Date(t).getUTCFullYear(); return t; };
  const parseDate = (s, ln) => {
    s = s.trim();
    let m;
    if ((m = /^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?$/.exec(s))) return remember(Date.UTC(+m[1], +m[2] - 1, +m[3]));
    if ((m = /^(\d{1,2})[-/月](\d{1,2})日?$/.exec(s))) {
      let y = lastYear || new Date().getFullYear();
      let t = Date.UTC(y, +m[1] - 1, +m[2]);
      if (lastDate != null && t < lastDate - 90 * DAY) { y++; t = Date.UTC(y, +m[1] - 1, +m[2]); }
      return remember(t);
    }
    if (fmt !== 'YYYY-MM-DD' && (m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(s))) {
      return remember(/^DD/.test(fmt) ? Date.UTC(+m[3], +m[2] - 1, +m[1]) : Date.UTC(+m[3], +m[1] - 1, +m[2]));
    }
    throw new JpUmlError(ln, `日付「${s}」が読めません（2026-12-01、2026/12/1、12/1 のように書きます）`);
  };
  const isOff = (t) => { const d = new Date(t).getUTCDay(); return model.excludes.weekends && (d === 0 || d === 6) || model.excludes.days.has(t); };
  // 期間（日数）を足す。土日などを除くときは、作業する日だけを数える
  const addDays = (start, n) => {
    if (!model.excludes.weekends && !model.excludes.days.size) return start + n * DAY;
    let t = start; let left = n;
    while (left > 0) { if (!isOff(t)) left--; t += DAY; }
    return t;
  };
  const duration = (s) => {
    const m = /^(\d+(?:\.\d+)?)\s*(d|日|w|週|週間|h|時間)?$/.exec(s.trim());
    if (!m) return null;
    const n = +m[1]; const u = m[2] || 'd';
    return /^(w|週|週間)$/.test(u) ? n * 7 : /^(h|時間)$/.test(u) ? n / 24 : n;
  };
  for (let i = h + 1; i < lines.length; i++) {
    const t = lines[i].trim(); const ln = i + 1;
    if (!t) continue;
    let m;
    if ((m = /^(?:title|タイトル)\s*[:：]?\s+(.+)$/.exec(t))) { model.title = labelText(m[1]); continue; }
    if ((m = /^dateFormat\s+(\S+)/.exec(t))) { fmt = m[1]; continue; }
    if (/^(axisFormat|tickInterval|weekday|todayMarker|displayMode|inclusiveEndDates|topAxis)\b/.test(t)) {
      if (/^todayMarker\s+off/.test(t)) model.today = false;
      continue;
    }
    if ((m = /^(?:excludes|除外|休み)\s*[:：]?\s+(.+)$/.exec(t))) {
      for (const x of m[1].split(/[\s,、]+/).filter(Boolean)) {
        if (/^(weekends?|土日|週末)$/i.test(x)) model.excludes.weekends = true;
        else if (/^\d/.test(x)) model.excludes.days.add(parseDate(x, ln));
      }
      continue;
    }
    if ((m = /^(?:section|セクション|##)\s+(.+)$/.exec(t))) { section = { name: labelText(m[1]), tasks: [] }; model.sections.push(section); continue; }
    if (/^(classDef|class|style)\s/.test(t) && parseStyleLine(t, ln, model)) continue;
    if ((m = /^([\p{L}\p{N}_-]+)\s*[:：]\s*(.+)$/u.exec(t)) && (presetOf(m[1]) || ownKey(model.classDefs, m[1])) && !/\d/.test(m[2])) {
      for (const x of m[2].split(/[\s,、，]+/).filter(Boolean)) model.classAssign.push({ targets: [x], cls: m[1], ln });
      continue;
    }
    // 作業の行: 名前 : 項目, 項目, …
    const c = t.search(/\s[:：]\s?|[:：]\s/);
    const ci = c >= 0 ? c : t.search(/[:：]/);
    if (ci < 0) throw new JpUmlError(ln, `「${t}」が読めません（作業は「名前 : 開始, 期間」、まとまりは「section 名前」の形で書きます）`);
    let name = t.slice(0, ci).trim(); let rest = t.slice(ci).replace(/^\s*[:：]\s*/, '');
    const classes = [];
    rest = rest.replace(/\s*:::([\p{L}\p{N}_-]+)\s*$/u, (_, x) => { classes.push(x); return ''; });
    const task = { name: labelText(name), tags: new Set(), id: null, start: null, end: null, after: [], until: null, ln, classes, section };
    let parts = rest.split(/\s*[,、，]\s*/).filter((x) => x !== '');
    // 「開始〜終了」
    const range = parts.length && /[〜~]|\s-\s/.test(parts[parts.length - 1]) ? parts.pop().split(/\s*(?:[〜~]|\s-\s)\s*/) : null;
    while (parts.length && ownKey(GANTT_TAGS, parts[0])) task.tags.add(GANTT_TAGS[parts.shift()]);
    // 項目の数で決める（Mermaid と同じ）: ID, 開始, 期間 ／ 開始, 期間 ／ 期間（前の作業のあと）。「開始〜終了」のときは ID だけ前に書ける
    let startPart = null; let endPart = null;
    if (range) { if (parts.length) task.id = parts.shift(); [startPart, endPart] = range; }
    else if (parts.length >= 3) { task.id = parts.shift(); [startPart, endPart] = parts; }
    else if (parts.length === 2) [startPart, endPart] = parts;
    else if (parts.length === 1) [endPart] = parts;
    const resolveStart = (sp) => {
      if (!sp) return lastEnd;
      let mm;
      if ((mm = /^after\s+(.+)$/.exec(sp))) {
        const ids = mm[1].trim().split(/\s+/);
        let mx = null;
        for (const id of ids) { const o = byId.get(id); if (!o) throw new JpUmlError(ln, `after の「${id}」が見つかりません（その作業に ID を付けてください: 名前 :${id}, 12/1, 3d）`); mx = mx == null ? o.end : Math.max(mx, o.end); }
        return mx;
      }
      return parseDate(sp, ln);
    };
    task.start = resolveStart(startPart);
    if (task.start == null) throw new JpUmlError(ln, `「${plainText(task.name)}」の開始日がありません（最初の作業は 開始日 を書いてください）`);
    // 土日などから始まるときは、次の作業日にずらす
    if (model.excludes.weekends || model.excludes.days.size) while (isOff(task.start)) task.start += DAY;
    if (endPart == null) throw new JpUmlError(ln, `「${plainText(task.name)}」の期間か終了日がありません（例: 3d、5日、2w、12/20）`);
    const dur = duration(endPart);
    if (dur != null) { task.end = dur === 0 ? task.start : addDays(task.start, dur); task.days = dur; }
    else if (/^until\s+(\S+)/.test(endPart)) { const o = byId.get(endPart.split(/\s+/)[1]); if (!o) throw new JpUmlError(ln, `until の「${endPart.split(/\s+/)[1]}」が見つかりません`); task.end = o.start; }
    else task.end = parseDate(endPart, ln) + (range ? DAY : 0); // 「〜12/20」は 12/20 も含める
    if (task.end < task.start) throw new JpUmlError(ln, `「${plainText(task.name)}」の終了日が開始日より前です`);
    if (dur === 0) task.tags.add('milestone');
    if (task.id) byId.set(task.id, task);
    lastEnd = task.end;
    if (!section) { section = { name: null, tasks: [] }; model.sections.push(section); }
    section.tasks.push(task); model.tasks.push(task);
  }
  if (!model.tasks.length) throw new JpUmlError(h + 1, '作業が1つもありません（例: 設計 : 2026-12-01, 5d）');
  for (const a of model.classAssign) for (const tg of a.targets) {
    const hit = model.tasks.filter((x) => x.id === tg || plainText(x.name) === tg);
    if (hit.length) hit.forEach((x) => x.classes.unshift(a.cls)); else warnings.push(`${a.ln}行目: 「${tg}」が見つかりません`);
  }
  for (const tk of model.tasks) tk.st = resolveStyle(model, tk.classes, null, tk.ln, warnings);
  return model;
}

function renderGantt(model, measure, now = Date.now()) {
  const ROW = 28; const BAR = 18; const HEAD = 44; const SECW = 10;
  const t0 = Math.min(...model.tasks.map((t) => t.start)); const t1 = Math.max(...model.tasks.map((t) => Math.max(t.end, t.start + DAY)));
  const days = Math.max(1, Math.round((t1 - t0) / DAY));
  const dayW = days <= 21 ? 30 : days <= 45 ? 20 : days <= 120 ? 10 : days <= 400 ? 3.5 : 1.2;
  const nameW = Math.max(80, ...model.tasks.map((t) => measure(plainText(t.name)))) + 16;
  const secW = Math.max(0, ...model.sections.map((s) => (s.name ? measure(plainText(s.name)) * 1.06 : 0)));
  const L = (secW ? secW + 24 : 0) + nameW;
  const X = (t) => L + ((t - t0) / DAY) * dayW;
  const W = days * dayW;
  const out = []; const bg = []; const grid = [];
  // 行の位置
  let y = HEAD; const rows = [];
  model.sections.forEach((s, si) => {
    const y0 = y;
    for (const t of s.tasks) { rows.push({ t, y }); y += ROW; }
    if (si % 2 === 1) bg.push(`<rect class="jp-uml-gantt-band" x="0" y="${f1(y0)}" width="${f1(L + W)}" height="${f1(y - y0)}"/>`);
    if (s.name) out.push(textSvg([plainText(s.name)], 8, y0 + (y - y0) / 2, { bold: true }, 'start'));
    if (si) grid.push(`<path class="jp-uml-gantt-sep" d="M0,${f1(y0)} H${f1(L + W)}"/>`);
  });
  const H = y;
  // 休みの日（土日・除外日）
  for (let d = t0; d < t1; d += DAY) {
    const wd = new Date(d).getUTCDay();
    const off = model.excludes.weekends && (wd === 0 || wd === 6) || model.excludes.days.has(d) || dayW >= 10 && (wd === 0 || wd === 6);
    if (off) bg.push(`<rect class="jp-uml-gantt-off" x="${f1(X(d))}" y="${HEAD - 6}" width="${f1(dayW)}" height="${f1(H - HEAD + 6)}"/>`);
  }
  // 目盛り: 日（狭ければ週・月）と、上の段に月
  const ticks = []; const months = [];
  const step = dayW >= 18 ? 1 : dayW >= 8 ? 7 : dayW >= 2 ? 0 : -1; // 0: 月ごと, -1: 四半期
  for (let d = t0; d <= t1; d += DAY) {
    const dt = new Date(d); const md = dt.getUTCDate(); const wd = dt.getUTCDay();
    if (md === 1 || d === t0) months.push({ d, label: `${dt.getUTCFullYear()}年${dt.getUTCMonth() + 1}月` });
    const on = step === 1 || step === 7 && wd === 1 || step === 0 && md === 1 || step === -1 && md === 1 && dt.getUTCMonth() % 3 === 0;
    if (on && d < t1 && step !== 0 && step !== -1 || on && d < t1 && d !== t0 && md === 1) {
      grid.push(`<path class="jp-uml-gantt-grid" d="M${f1(X(d))},${HEAD - 6} V${f1(H)}"/>`);
      const lab = step === 1 ? `${md}` : step === 7 ? `${dt.getUTCMonth() + 1}/${md}` : `${dt.getUTCMonth() + 1}月`;
      if (step === 0 || step === -1) continue; // 月ごとの目盛りは、上の段の月の名前で足りる
      ticks.push(`<text class="jp-uml-text jp-uml-gantt-tick${step === 1 && (wd === 0 || wd === 6) ? ' jp-uml-gantt-we' : ''}" x="${f1(step === 1 ? X(d) + dayW / 2 : X(d) + 3)}" y="${HEAD - 12}" text-anchor="${step === 1 ? 'middle' : 'start'}">${esc(lab)}</text>`);
    }
  }
  let labelEnd = 0;
  months.forEach((mo, k) => {
    const next = months[k + 1] ? months[k + 1].d : t1;
    if ((next - mo.d) / DAY * dayW < 40 && k) return;
    labelEnd = Math.max(labelEnd, X(mo.d) + 3 + measure(mo.label) * 12 / FS * 1.06);
    out.push(`<text class="jp-uml-text jp-uml-gantt-month" x="${f1(X(mo.d) + 3)}" y="${HEAD - 30}">${esc(mo.label)}</text>`);
    if (k) grid.push(`<path class="jp-uml-gantt-sep" d="M${f1(X(mo.d))},${HEAD - 40} V${f1(H)}"/>`);
  });
  // 作業
  for (const { t, y: ry } of rows) {
    const st = t.st || {};
    const cy = ry + ROW / 2;
    out.push(textSvg([plainText(t.name)], L - 10, cy, { text: st.text, bold: st.bold }, 'end'));
    const kind = t.tags.has('crit') ? 'crit' : t.tags.has('done') ? 'done' : t.tags.has('active') ? 'active' : 'todo';
    const sa = styleAttr({ fill: st.fill, stroke: st.stroke });
    if (t.tags.has('milestone')) {
      const x = X(t.start); const r = BAR / 2 + 1;
      out.push(`<polygon class="jp-uml-gantt-bar jp-uml-gantt-${kind} jp-uml-gantt-ms" points="${f1(x)},${f1(cy - r)} ${f1(x + r)},${f1(cy)} ${f1(x)},${f1(cy + r)} ${f1(x - r)},${f1(cy)}"${sa}/>`);
    } else {
      const x0 = X(t.start); const x1 = Math.max(X(t.end), x0 + 3);
      out.push(`<rect class="jp-uml-gantt-bar jp-uml-gantt-${kind}" x="${f1(x0)}" y="${f1(cy - BAR / 2)}" width="${f1(x1 - x0)}" height="${BAR}" rx="3"${sa}/>`);
      // 日数（入るときだけバーの中に）
      // 日数: 期間で書いたときはその日数（土日を除くときは作業日の数）、日付で書いたときは日数を数える
      let n = t.days != null ? t.days : 0;
      if (t.days == null) for (let d = t.start; d < t.end; d += DAY) { const wd = new Date(d).getUTCDay(); if (!(model.excludes.weekends && (wd === 0 || wd === 6) || model.excludes.days.has(d))) n++; }
      n = Math.round(n * 10) / 10;
      const lab = `${n}日`;
      if (x1 - x0 > measure(lab) * 0.85 + 8) out.push(`<text class="jp-uml-text jp-uml-gantt-in jp-uml-gantt-in-${kind}" x="${f1((x0 + x1) / 2)}" y="${f1(cy + FS * 0.32)}" text-anchor="middle">${esc(lab)}</text>`);
    }
  }
  // 今日の線（範囲の中にあるときだけ）
  const today = Date.UTC(new Date(now).getFullYear(), new Date(now).getMonth(), new Date(now).getDate());
  if (model.today && today >= t0 && today <= t1) {
    out.push(`<path class="jp-uml-gantt-today" d="M${f1(X(today))},${HEAD - 8} V${f1(H)}"/><text class="jp-uml-text jp-uml-gantt-today-t" x="${f1(X(today))}" y="${f1(H + 14)}" text-anchor="middle">今日</text>`);
  }
  grid.push(`<path class="jp-uml-gantt-axis" d="M${f1(L)},${HEAD - 6} H${f1(L + W)} M${f1(L)},${HEAD - 6} V${f1(H)}"/>`);
  const box = { x0: 0, y0: HEAD - 44, x1: Math.max(L + W, labelEnd), y1: H + (model.today ? 18 : 4) };
  return wrapSvg(bg.join('') + grid.join('') + ticks.join('') + out.join(''), box, model);
}

// ================================================================ 円グラフ（Mermaid の pie）・タイムライン（Mermaid の timeline）
//
//   円グラフ 売上の内訳           （pie title 売上の内訳 も可。showData で値も表示）
//   "東京" : 42
//   "大阪" : 28
//   名古屋 : 12                  引用符はなくてもよい
//   色: 行末の :::赤、または下に「赤: 東京」
const PIE_WORDS = ['pie', '円グラフ', 'パイ', 'パイチャート'];
const PIE_COLORS = ['blue', 'orange', 'green', 'purple', 'pink', 'teal', 'gold', 'red', 'sky', 'brown', 'lime', 'navy'];
function parsePie(lines, h, fm, warnings, restOfHead) {
  const model = { type: 'pie', title: fm.title, showData: false, slices: [], classDefs: {}, classAssign: [], styles: [], warnings };
  let head = restOfHead.trim();
  if (/^showData\b/.test(head)) { model.showData = true; head = head.replace(/^showData\s*/, ''); }
  if (head) model.title = labelText(head.replace(/^title\s+/, ''));
  for (let i = h + 1; i < lines.length; i++) {
    const t = lines[i].trim(); const ln = i + 1;
    if (!t) continue;
    let m;
    if ((m = /^(?:title|タイトル)\s*[:：]?\s+(.+)$/.exec(t))) { model.title = labelText(m[1]); continue; }
    if (/^(showData|値を表示)$/.test(t)) { model.showData = true; continue; }
    if (/^(classDef|class|style)\s/.test(t) && parseStyleLine(t, ln, model)) continue;
    if ((m = /^([\p{L}\p{N}_-]+)\s*[:：]\s*([^"\d].*)$/u.exec(t)) && (presetOf(m[1]) || ownKey(model.classDefs, m[1])) && !/^[\d.\s]+$/.test(m[2])) {
      for (const x of m[2].split(/[\s,、，]+/).filter(Boolean)) model.classAssign.push({ targets: [x.replace(/^"|"$/g, '')], cls: m[1], ln });
      continue;
    }
    if ((m = /^("([^"]*)"|[^:：]+?)\s*[:：]\s*([\d.]+)\s*(?::::([\p{L}\p{N}_-]+))?$/u.exec(t))) {
      const v = parseFloat(m[3]);
      if (!(v >= 0)) throw new JpUmlError(ln, `値「${m[3]}」が読めません（0 以上の数で書きます）`);
      model.slices.push({ label: labelText(m[2] != null ? m[2] : m[1]), value: v, classes: m[4] ? [m[4]] : [], ln });
      continue;
    }
    throw new JpUmlError(ln, `「${t}」が読めません（"名前" : 数 の形で書きます）`);
  }
  if (!model.slices.length) throw new JpUmlError(h + 1, '項目が1つもありません（例: "東京" : 42）');
  if (!model.slices.some((x) => x.value > 0)) throw new JpUmlError(h + 1, '値がすべて 0 です');
  for (const a of model.classAssign) for (const tg of a.targets) {
    const hit = model.slices.filter((x) => plainText(x.label) === tg);
    if (hit.length) hit.forEach((x) => x.classes.unshift(a.cls)); else warnings.push(`${a.ln}行目: 「${tg}」が見つかりません`);
  }
  model.slices.forEach((x, k) => {
    const st = resolveStyle(model, x.classes, null, x.ln, warnings);
    const t = x.classes.length ? toneOf(x.classes[x.classes.length - 1]) : null;
    x.color = st.fill && !/[0-9a-f]{8}$/i.test(st.fill) ? st.fill : t ? PALETTE[t.p] : st.stroke || PALETTE[PIE_COLORS[k % PIE_COLORS.length]];
  });
  return model;
}

function renderPie(model, measure) {
  const R = 120; const cx = 0; const cy = 0;
  const total = model.slices.reduce((a, x) => a + x.value, 0);
  const out = []; const labels = [];
  let a0 = -Math.PI / 2;
  const fmt = (v) => (Math.round(v * 10) / 10).toString();
  model.slices.forEach((x) => {
    const frac = x.value / total; const a1 = a0 + frac * Math.PI * 2;
    if (frac >= 0.9999) out.push(`<circle class="jp-uml-pie" cx="${cx}" cy="${cy}" r="${R}"${styleAttr({ fill: x.color })}/>`);
    else if (frac > 0) {
      const large = a1 - a0 > Math.PI ? 1 : 0;
      out.push(`<path class="jp-uml-pie" d="M${cx},${cy} L${f1(cx + R * Math.cos(a0))},${f1(cy + R * Math.sin(a0))} A${R},${R} 0 ${large} 1 ${f1(cx + R * Math.cos(a1))},${f1(cy + R * Math.sin(a1))} Z"${styleAttr({ fill: x.color })}/>`);
    }
    // 割合（大きい扇形だけ中に書く）
    const am = (a0 + a1) / 2;
    if (frac >= 0.05) labels.push(`<text class="jp-uml-pie-pct" x="${f1(cx + R * 0.64 * Math.cos(am))}" y="${f1(cy + R * 0.64 * Math.sin(am) + 5)}" text-anchor="middle">${Math.round(frac * 100)}%</text>`);
    a0 = a1;
  });
  // 凡例
  const LX = R + 36; const LH2 = 26;
  const top = -(model.slices.length * LH2) / 2;
  let maxW = 0;
  model.slices.forEach((x, k) => {
    const y = top + k * LH2 + LH2 / 2;
    const text = `${plainText(x.label)}${model.showData ? `  ${fmt(x.value)}` : ''}  (${fmt(x.value / total * 100)}%)`;
    maxW = Math.max(maxW, measure(text));
    labels.push(`<rect x="${LX}" y="${f1(y - 8)}" width="16" height="16" rx="3"${styleAttr({ fill: x.color })}/>`);
    labels.push(textSvg([text], LX + 24, y, null, 'start'));
  });
  const box = { x0: -R - 4, y0: Math.min(-R - 4, top - 4), x1: LX + 24 + maxW, y1: Math.max(R + 4, -top + 4) };
  return wrapSvg(out.join('') + labels.join(''), box, model);
}

//   タイムライン
//   title 会社のあゆみ
//   section 創業期              まとまり（色が変わる）
//   2020 : 創業
//   2021 : 1号店 : 2号店         「:」で区切って、同じ時期に複数の出来事
//        : 通販を開始             行頭の「:」は前の時期の続き
const TIMELINE_WORDS = ['timeline', 'タイムライン', '年表'];
function parseTimeline(lines, h, fm, warnings, restOfHead) {
  const model = { type: 'timeline', title: fm.title, periods: [], sections: [], warnings };
  if (restOfHead.trim()) model.title = labelText(restOfHead.trim().replace(/^title\s+/, ''));
  let section = null; let last = null;
  for (let i = h + 1; i < lines.length; i++) {
    const t = lines[i].trim(); const ln = i + 1;
    if (!t) continue;
    let m;
    if ((m = /^(?:title|タイトル)\s*[:：]?\s+(.+)$/.exec(t))) { model.title = labelText(m[1]); continue; }
    if ((m = /^(?:section|セクション|##)\s+(.+)$/.exec(t))) { section = { name: labelText(m[1]), index: model.sections.length }; model.sections.push(section); continue; }
    const parts = t.split(/\s*[:：]\s*/);
    if (/^[:：]/.test(t)) {
      if (!last) throw new JpUmlError(ln, '行頭の「:」の前に、時期の行を書いてください（例: 2020 : 創業）');
      last.events.push(...parts.slice(1).filter(Boolean).map(labelText));
      continue;
    }
    last = { name: labelText(parts[0]), events: parts.slice(1).filter(Boolean).map(labelText), section, ln };
    model.periods.push(last);
  }
  if (!model.periods.length) throw new JpUmlError(h + 1, '時期が1つもありません（例: 2020 : 創業）');
  return model;
}

function renderTimeline(model, measure) {
  const COLW = 150; const GAP = 16; const PH = 40; const EH = 8;
  const n = model.periods.length;
  const out = []; const lines = [];
  const colorOf = (p, k) => PALETTE[PIE_COLORS[(p.section ? p.section.index : k) % PIE_COLORS.length]];
  const SECH = model.sections.length ? 34 : 0;
  const axisY = SECH + PH + 26;
  let maxY = axisY;
  // まとまりの帯
  model.sections.forEach((s) => {
    const idx = model.periods.map((p, k) => (p.section === s ? k : -1)).filter((k) => k >= 0);
    if (!idx.length) return;
    const x0 = idx[0] * (COLW + GAP); const x1 = idx[idx.length - 1] * (COLW + GAP) + COLW;
    const c = colorOf(idx.map((k) => model.periods[k])[0], 0);
    out.push(`<rect x="${f1(x0)}" y="0" width="${f1(x1 - x0)}" height="${SECH - 8}" rx="6"${styleAttr({ fill: c, 'fill-opacity': 0.16, stroke: c })}/>`);
    out.push(textSvg([plainText(s.name)], (x0 + x1) / 2, (SECH - 8) / 2, { text: c, bold: true }));
  });
  model.periods.forEach((p, k) => {
    const x = k * (COLW + GAP); const c = colorOf(p, k);
    const tb = textBlock(p.name, COLW - 16, measure);
    out.push(`<rect class="jp-uml-tl-period" x="${f1(x)}" y="${SECH}" width="${COLW}" height="${PH}" rx="8"${styleAttr({ fill: c, stroke: c })}/>`);
    out.push(textSvg(tb.lines, x + COLW / 2, SECH + PH / 2, { text: '#ffffff', bold: true }));
    lines.push(`<path class="jp-uml-tl-stem" d="M${f1(x + COLW / 2)},${SECH + PH} V${axisY}"${styleAttr({ stroke: c })}/>`);
    out.push(`<circle cx="${f1(x + COLW / 2)}" cy="${axisY}" r="6"${styleAttr({ fill: '#ffffff', stroke: c, 'stroke-width': 3 })}/>`);
    let y = axisY + 18; let prev = axisY + 6;
    for (const ev of p.events) {
      const eb = textBlock(ev, COLW - 20, measure);
      const hh = eb.h + EH * 2;
      // 軸（または上の出来事）から、この出来事までを点線でつなぐ
      lines.push(`<path class="jp-uml-tl-stem" d="M${f1(x + COLW / 2)},${f1(prev)} V${f1(y)}"${styleAttr({ stroke: c, 'stroke-dasharray': '3 3' })}/>`);
      out.push(`<rect class="jp-uml-tl-event" x="${f1(x)}" y="${f1(y)}" width="${COLW}" height="${f1(hh)}" rx="6"${styleAttr({ fill: `${c}1f`, stroke: c })}/>`);
      out.push(textSvg(eb.lines, x + COLW / 2, y + hh / 2));
      prev = y + hh;
      y += hh + 10;
    }
    maxY = Math.max(maxY, y);
  });
  const W = n * (COLW + GAP) - GAP;
  lines.unshift(`<path class="jp-uml-tl-axis" d="M-12,${axisY} H${f1(W + 12)}"/>`);
  return wrapSvg(lines.join('') + out.join(''), { x0: -14, y0: 0, x1: W + 14, y1: maxY }, model);
}

// ================================================================ 解析: ツリー図（ファイル構成図）
//
//   ツリー
//   my-app/
//     src/            # ソース
//       main.js :::赤
//     README.md       ← 説明
//
// 字下げで親子を表す（字下げの幅は自由）。tree コマンドの出力（├── └── │）や「- 」の箇条書きもそのまま貼れる。
// 末尾が / の行と、子のある行はフォルダ。# / // / ← のあとは説明。:::色 で行ごとの色。
// 下部にまとめて書く色:「赤: src main.js」「src: 赤」「フォルダ: 青」「ファイル: 灰」「.md: 紫」「線: 赤」「説明: 緑」
const TREE_WORDS = ['tree', 'ツリー', 'ツリー図', 'ファイル構成', 'ファイル構成図', 'フォルダ構成', 'フォルダ構成図', 'ディレクトリ構成', 'ディレクトリ構成図'];
const TREE_KINDS = {
  フォルダ: 'folder', フォルダー: 'folder', ディレクトリ: 'folder', folder: 'folder', folders: 'folder', dir: 'folder', dirs: 'folder',
  ファイル: 'file', file: 'file', files: 'file', 線: 'line', 枝: 'line', line: 'line', lines: 'line',
  説明: 'note', コメント: 'note', comment: 'note', comments: 'note', note: 'note',
};
const TREE_PREFIX = /^[\s│├└─┃┣┗━┠┨┝┕┖┬┼|`+\\-]*/;
const TREE_MORE = new Set(['...', '…', '⋮', '...', '・・・']);
function parseTree(lines, h, fm, warnings) {
  const model = { type: 'tree', title: fm.title, items: [], classDefs: {}, classAssign: [], styles: [], kindClasses: {}, extClasses: {}, warnings };
  const isColor = (w) => !!(presetOf(w) || ownKey(model.classDefs, w));
  const kindOf = (w) => ownKey(TREE_KINDS, w) || ownKey(TREE_KINDS, w.toLowerCase());
  const extOf = (w) => (/^\*?\.[\p{L}\p{N}_-]+$/u.test(w) ? w.replace(/^\*/, '').toLowerCase() : null);
  // 対象（種類・拡張子・名前）に色を付ける
  const assign = (target, cls, ln) => {
    const k = kindOf(target); const ext = extOf(target);
    if (k) (model.kindClasses[k] = model.kindClasses[k] || []).push(cls);
    else if (ext) (model.extClasses[ext] = model.extClasses[ext] || []).push(cls);
    else model.classAssign.push({ targets: [target], cls, ln });
  };
  const stack = [];
  for (let i = h + 1; i < lines.length; i++) {
    const raw = lines[i]; const t = raw.trim(); const ln = i + 1;
    if (!t) continue;
    let m;
    // スタイルの行
    if (/^(classDef|class|style)\s/.test(t) && parseStyleLine(t, ln, model)) continue;
    if ((m = /^([^\s:：]+)\s*[:：]\s*([\p{L}\p{N}_-]+)$/u.exec(t)) && !isColor(m[1]) && isColor(m[2])) { assign(m[1], m[2], ln); continue; } // src: 赤
    if ((m = /^([\p{L}\p{N}_-]+)\s*[:：]\s*(.+)$/u.exec(t)) && isColor(m[1])) { // 赤: src main.js
      for (const x of m[2].split(/[\s,、，]+/).filter(Boolean)) assign(x, m[1], ln);
      continue;
    }
    // 項目の行
    const pre = TREE_PREFIX.exec(raw)[0];
    let col = 0; for (const c of pre) col += c === '\t' ? 4 : 1;
    let s = raw.slice(pre.length);
    const bullet = /^[*•・]\s+/.exec(s); if (bullet) { col += bullet[0].length; s = s.slice(bullet[0].length); }
    const classes = [];
    // 引用符で囲んだ名前（"a # b" のように、記号を含む名前）。閉じた後ろの / はフォルダの印
    let quoted = null;
    const q0 = QUOTES[s[0]];
    if (q0) { const e = s.indexOf(q0, 1); if (e > 0) { quoted = s.slice(1, e); s = s.slice(e + 1); } }
    s = s.replace(/\s*:::([\p{L}\p{N}_-]+)/gu, (_, c) => { classes.push(c); return ''; });
    let comment = null;
    const cm = /(?:\s+(?:#|\/\/|<--?)|\s*←)\s*(.*)$/.exec(s);
    if (cm) { comment = cm[1].trim() || null; s = s.slice(0, cm.index); }
    let name = quoted != null ? quoted : s.trim();
    let folder = false;
    if (quoted != null) folder = /^\s*[/\\]/.test(s);
    else if (name.length > 1 && /[/\\]$/.test(name)) { folder = true; name = name.slice(0, -1); }
    if (!name) { if (comment) throw new JpUmlError(ln, '説明の前に、ファイル名かフォルダ名を書いてください'); continue; }
    while (stack.length && stack[stack.length - 1].col >= col) stack.pop();
    const parent = stack.length ? stack[stack.length - 1].item : null;
    const item = { name, folder, comment, classes, ln, parent, depth: parent ? parent.depth + 1 : 0, children: [], more: quoted == null && TREE_MORE.has(name) };
    if (parent) parent.children.push(item);
    model.items.push(item);
    stack.push({ col, item });
  }
  if (!model.items.length) throw new JpUmlError(h + 1, 'ファイルやフォルダが1つもありません（2行目から、字下げで親子を表して書いてください）');
  const pathOf = (it) => (it.parent ? `${pathOf(it.parent)}/${it.name}` : it.name);
  for (const it of model.items) { if (it.children.length && !it.more) it.folder = true; it.path = pathOf(it); it.own = {}; }
  const find = (target) => {
    const t = target.replace(/[/\\]$/, '');
    return model.items.filter((it) => !it.more && (it.name === t || it.path === t || it.path.endsWith(`/${t}`) && t.includes('/')));
  };
  for (const a of model.classAssign) for (const t of a.targets) {
    const hit = find(t);
    if (hit.length) for (const it of hit) it.named = (it.named || []).concat(a.cls);
    else warnings.push(`${a.ln}行目: 「${t}」が見つかりません`);
  }
  for (const st of model.styles) {
    const hit = find(st.target);
    if (hit.length) for (const it of hit) Object.assign(it.own, st.st);
    else warnings.push(`${st.ln}行目: style の対象「${st.target}」が見つかりません`);
  }
  // 色の優先順位: 種類（フォルダ / ファイル） < 拡張子 < 名前でまとめて指定 < 行に直接書いた :::色 < style
  for (const it of model.items) {
    const ext = !it.folder && /(\.[^.]+)$/.exec(it.name);
    const cls = [...(model.kindClasses[it.folder ? 'folder' : 'file'] || []), ...(ext && model.extClasses[ext[1].toLowerCase()] || []), ...(it.named || []), ...it.classes];
    it.st = it.more ? {} : resolveStyle(model, cls, it.own, it.ln, warnings);
  }
  model.lineSt = resolveStyle(model, model.kindClasses.line || [], null, 0, warnings);
  model.noteSt = resolveStyle(model, model.kindClasses.note || [], null, 0, warnings);
  model.classAssign = []; model.styles = [];
  return model;
}

// ツリー図を、実際に作るフォルダ・ファイルの一覧にする（ツリー図の書き起こし用）
// 返す path は「/」区切りの相対パス。「.」は飛ばし、「..」や使えない文字のある名前は誤りにする。「...」の行は作らない
const BAD_NAME = /[<>:"|?*\u0000-\u001f]/;
function treePaths(src) {
  const model = typeof src === 'string' ? parse(src) : src;
  if (model.type !== 'tree') throw new JpUmlError(0, 'ツリー図ではありません');
  const out = []; const seen = new Map();
  for (const it of model.items) {
    if (it.more) continue;
    let hidden = false;
    for (let p = it.parent; p; p = p.parent) if (p.more) hidden = true;
    if (hidden) continue;
    const parts = [];
    for (let p = it; p; p = p.parent) parts.unshift(...p.name.split(/[\\/]+/));
    const segs = parts.map((x) => x.trim()).filter((x) => x && x !== '.');
    for (const x of segs) {
      if (x === '..' || BAD_NAME.test(x) || /[. ]$/.test(x)) throw new JpUmlError(it.ln, `「${it.name}」はフォルダ名・ファイル名に使えません`);
    }
    if (!segs.length) continue;
    const path = segs.join('/');
    const prev = seen.get(path);
    if (prev) { if (prev.folder !== it.folder) throw new JpUmlError(it.ln, `「${path}」がフォルダとファイルの両方で書かれています`); continue; }
    const e = { path, folder: it.folder, ln: it.ln };
    seen.set(path, e); out.push(e);
  }
  // ファイルの途中のフォルダとして使われている名前が、ファイルとしても書かれていないか
  for (const e of out) {
    const segs = e.path.split('/');
    for (let k = 1; k < segs.length; k++) {
      const up = seen.get(segs.slice(0, k).join('/'));
      if (up && !up.folder) throw new JpUmlError(up.ln, `「${up.path}」はファイルですが、その中に「${segs[k]}」があります（フォルダなら末尾に / を付けてください）`);
    }
  }
  return out;
}

// フォルダの中身をツリー図の文字にする（フォルダ → ツリー図）
//   root: { name, folder: true, children: [{ name, folder, children }, …] }。more: true の子は「...」（多すぎて省いた印）
//   フォルダが先、ファイルが後。名前は数字を数として比べる順（2 < 10）
const TREE_RISKY = /^[\s│├└─┃┣┗━┠┨┝┕┖┬┼|`+\\*•・"「-]|\s$|\s(?:#|\/\/)|<-|←|:::|[:：]|[/\\]$|^(?:classDef|class|style)\s/;
function treeSource(root, opt = {}) {
  const head = opt.head || 'ツリー';
  const coll = typeof Intl !== 'undefined' && Intl.Collator ? new Intl.Collator('ja', { numeric: true, sensitivity: 'base' }) : null;
  const cmp = (a, b) => (b.folder ? 1 : 0) - (a.folder ? 1 : 0) || (coll ? coll.compare(a.name, b.name) : a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  const quote = (n) => {
    if (!TREE_RISKY.test(n) && !TREE_MORE.has(n)) return n;
    if (!n.includes('"')) return `"${n}"`;
    if (!n.includes('」')) return `「${n}」`;
    return n;
  };
  const lines = [head];
  const walk = (node, depth) => {
    const pad = '  '.repeat(depth);
    if (node.more) { lines.push(`${pad}...`); return; }
    lines.push(`${pad}${quote(node.name)}${node.folder ? '/' : ''}`);
    const kids = (node.children || []).filter((c) => !c.more).sort(cmp);
    kids.forEach((c) => walk(c, depth + 1));
    if ((node.children || []).some((c) => c.more)) lines.push(`${'  '.repeat(depth + 1)}...`);
  };
  walk(root, 0);
  return lines.join('\n');
}

// ================================================================ 書くのを助ける: テンプレートと Mermaid からの変換

// 図の書き出し（コマンド「テンプレートを挿入」で使う）。ガントチャートは今日の日付から始める
function templates(now = Date.now()) {
  const d = new Date(now); const p2 = (n) => String(n).padStart(2, '0');
  const ymd = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
  return [
    { id: 'flow', label: 'フローチャート', src: 'フロー\n  開始([開始]) --> 入力[/データを入力/]\n  入力 --> 判断{正しい？}\n  判断 --> 保存[(保存)]\n  判断 --> 入力\n  保存 --> 終了([終了])' },
    { id: 'seq', label: 'シーケンス図', src: 'シーケンス\n  U=利用者 A=受付 D=DB\n  U->>A: 申し込み\n  A->>D: 登録\n  alt 成功\n    D-->>A: OK\n    A-->>U: 完了\n  else 失敗\n    A-->>U: エラー\n  end' },
    { id: 'class', label: 'クラス図', src: 'クラス図\n  動物 <|-- 犬\n  動物 <|-- 猫\n  動物 : +String 名前\n  動物 : +鳴く()\n  飼い主 "1" --> "*" 動物 : 飼う' },
    { id: 'state', label: '状態遷移図', src: '状態遷移図\n  [*] --> 待機\n  待機 --> 処理中 : 開始\n  処理中 --> 待機 : 中断\n  処理中 --> 完了 : 終了\n  完了 --> [*]' },
    { id: 'er', label: 'ER図', src: 'ER図\n  顧客 ||--o{ 注文 : する\n  注文 ||--|{ 明細 : 含む\n  顧客 {\n    int ID PK\n    string 名前\n  }\n  注文 {\n    int ID PK\n    int 顧客ID FK\n    date 日付\n  }' },
    { id: 'tree', label: 'ツリー図（ファイル構成）', src: 'ツリー\nmy-app/\n  src/          # ソースコード\n    main.ts     ← 入口\n  package.json\n  README.md' },
    { id: 'mindmap', label: 'マインドマップ', src: 'マインドマップ\n  テーマ\n    アイデア1\n      詳しく\n    アイデア2\n    アイデア3' },
    { id: 'pie', label: '円グラフ', src: '円グラフ 内訳\n  "A" : 45\n  "B" : 30\n  "C" : 25' },
    { id: 'timeline', label: 'タイムライン', src: 'タイムライン\n  title あゆみ\n  2024 : 始める\n  2025 : 広げる : 続ける\n  2026 : まとめる' },
    { id: 'gantt', label: 'ガントチャート', src: `ガント\n  title 日程\n  excludes weekends\n  section 準備\n  調査 :done, a1, ${ymd}, 3d\n  計画 :active, a2, after a1, 2d\n  section 作業\n  作業 :b1, after a2, 5d\n  確認 :milestone, after b1, 0d` },
  ];
}

// Mermaid の図を jp_uml の書き方にする。ほぼそのまま使えるが、シーケンス図の矢印の意味だけ違うので書きかえる
//   Mermaid の  -->（先端なしの点線）→ -.-     --x（点線＋バツ）→ -.-x
// @returns {{ src: string, kind: string|null, supported: boolean, changed: number }}
const MERMAID_KINDS = [
  [/^(flowchart|graph)\b/, 'flow'], [/^sequenceDiagram\b/, 'seq'], [/^classDiagram(-v2)?\b/, 'class'], [/^stateDiagram(-v2)?\b/, 'state'],
  [/^erDiagram\b/, 'er'], [/^mindmap\b/, 'mindmap'], [/^gantt\b/, 'gantt'], [/^pie\b/, 'pie'], [/^timeline\b/, 'timeline'],
];
function fromMermaid(src) {
  const lines = String(src).split(/\r\n?|\n/);
  let k = 0; let inFm = false;
  for (; k < lines.length; k++) {
    const t = lines[k].trim();
    if (k === 0 && t === '---') { inFm = true; continue; }
    if (inFm) { if (t === '---') inFm = false; continue; }
    if (!t || /^%%/.test(t)) continue;
    break;
  }
  const head = (lines[k] || '').trim();
  const hit = MERMAID_KINDS.find(([re]) => re.test(head));
  if (!hit) return { src: String(src), kind: head.split(/\s+/)[0] || null, supported: false, changed: 0 };
  let changed = 0;
  if (hit[1] === 'seq') {
    for (let i = k + 1; i < lines.length; i++) {
      // メッセージの行（A-->B: …）だけ。-->> や <<--> は変えない
      const m = /^(\s*[^\s:%<-](?:[^:]*?[^<\-\s])?\s*)(-->|--x)(?![>x])([+-]?\s*[^:]+?\s*:.*)$/.exec(lines[i]);
      if (!m) continue;
      lines[i] = `${m[1]}${m[2] === '-->' ? '-.-' : '-.-x'}${m[3]}`;
      changed++;
    }
  }
  return { src: lines.join('\n'), kind: hit[1], supported: true, changed };
}


// ノート（Markdown）の中の ```mermaid ブロックを、まとめて ```jp_uml にする。jp_uml で描けない種類の図はそのまま
// @returns {{ text: string, converted: number, skipped: string[] }}
function convertMermaidBlocks(markdown) {
  const lines = String(markdown).split('\n');
  let converted = 0; const skipped = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s{0,3})(`{3,}|~{3,})\s*mermaid\s*$/.exec(lines[i].replace(/\r$/, ''));
    if (!m) continue;
    const close = new RegExp(`^\\s{0,3}${m[2][0] === '`' ? '`' : '~'}{${m[2].length},}\\s*$`);
    let j = i + 1;
    while (j < lines.length && !close.test(lines[j].replace(/\r$/, ''))) j++;
    const body = lines.slice(i + 1, j).join('\n');
    const r = fromMermaid(body);
    if (r.supported) {
      lines[i] = lines[i].replace(/mermaid(\s*\r?)$/, 'jp_uml$1');
      const out = r.src.split('\n');
      lines.splice(i + 1, j - i - 1, ...out);
      j = i + 1 + out.length;
      converted++;
    } else skipped.push(r.kind || '（種類なし）');
    i = j;
  }
  return { text: lines.join('\n'), converted, skipped };
}

// ================================================================ 入力補完（Obsidian 版・VS Code 版で共通）

const COMPLETE_HEADS = [
  ['フロー', 'フローチャート（縦。横向きは「フロー 横」）'], ['シーケンス', 'シーケンス図'], ['クラス図', 'クラス図'], ['状態遷移図', '状態遷移図'],
  ['ER図', 'ER図'], ['ツリー', 'ツリー図（ファイル構成）'], ['マインドマップ', 'マインドマップ'], ['ガント', 'ガントチャート'],
  ['円グラフ', '円グラフ'], ['タイムライン', 'タイムライン'],
  ['flowchart TD', 'フローチャート'], ['sequenceDiagram', 'シーケンス図'], ['classDiagram', 'クラス図'], ['stateDiagram-v2', '状態遷移図'],
  ['erDiagram', 'ER図'], ['tree', 'ツリー図'], ['mindmap', 'マインドマップ'], ['gantt', 'ガントチャート'], ['pie', '円グラフ'], ['timeline', 'タイムライン'],
];
const COMPLETE_COLORS = ['赤', '橙', '黄', '緑', '青緑', '青', '紫', 'ピンク', '灰', '水色', '黄緑', '紺', '茶', '金', '黒', '白',
  '濃い赤', '濃い青', '濃い緑', '薄い赤', '薄い青', '薄い緑', '薄い黄'];
const COMPLETE_KEYWORDS = {
  flow: ['subgraph', 'end', 'direction LR', 'direction TB', 'classDef', 'class', 'style', 'linkStyle', 'click', 'same'],
  seq: ['participant', 'actor', 'create participant', 'destroy', 'alt', 'else', 'opt', 'loop', 'par', 'and', 'critical', 'break', 'rect', 'end', 'Note over', 'Note right of', 'Note left of', 'activate', 'deactivate', 'autonumber', 'box'],
  class: ['class', 'namespace', 'note for', 'direction LR', 'classDef', 'style', 'link'],
  state: ['state', '[*]', 'note right of', 'note left of', 'end note', 'direction LR', 'classDef', 'class', 'style'],
  er: ['direction LR', 'classDef', 'style'],
  tree: ['フォルダ:', 'ファイル:', '線:', '説明:'],
  mindmap: ['::icon(fa fa-'],
  gantt: ['title', 'dateFormat YYYY-MM-DD', 'excludes weekends', 'section', 'todayMarker off'],
  pie: ['title', 'showData'],
  timeline: ['title', 'section'],
};
function diagramKind(src) {
  const head = String(src).split('\n').map((l) => l.trim()).find((l) => l && l !== '---' && !/^%%/.test(l)) || '';
  const w = head.split(/[\s;]+/)[0];
  if (FLOW_WORDS.includes(w)) return 'flow';
  if (SEQ_WORDS.includes(w)) return 'seq';
  if (CLASS_WORDS.includes(w)) return 'class';
  if (STATE_WORDS.includes(w)) return 'state';
  if (ER_WORDS.includes(w)) return 'er';
  if (TREE_WORDS.includes(w)) return 'tree';
  if (MIND_WORDS.includes(w)) return 'mindmap';
  if (GANTT_WORDS.includes(w)) return 'gantt';
  if (PIE_WORDS.includes(w)) return 'pie';
  if (TIMELINE_WORDS.includes(w)) return 'timeline';
  return null;
}
// 図の中に出てくる名前（ノード・参加者・状態・作業の ID）
function namesIn(src) {
  const out = new Set();
  try {
    const m = parse(src);
    if (m.nodes instanceof Map) for (const id of m.nodes.keys()) { if (!/^__/.test(id)) out.add(id); }
    if (m.parts instanceof Map) for (const id of m.parts.keys()) out.add(id);
    if (Array.isArray(m.tasks)) for (const t of m.tasks) if (t.id) out.add(t.id);
    return [...out];
  } catch (_) { /* 書いている途中で読めないときは、それらしい言葉を拾う */ }
  const re = /(?:^|[\s>|-])([\p{L}_][\p{L}\p{N}_・]*)(?=\s*(?:[-=.<>o|x]{2,}|[[({:]|$))/gmu;
  const body = String(src).split('\n').slice(1).join('\n');
  let m;
  while ((m = re.exec(body))) if (!/^(subgraph|end|participant|actor|class|state|note|section|title)$/.test(m[1])) out.add(m[1]);
  return [...out];
}
/**
 * ```jp_uml ブロックの中での補完の候補
 * @param {string} src ブロックの中身（全部）  @param {number} line ブロックの中の行（0 から）  @param {string} before カーソルより前の、その行の文字
 * @returns {{ label: string, kind: 'head'|'keyword'|'color'|'name', detail?: string }[]}
 */
function completionsAt(src, line, before) {
  const lines = String(src).split('\n');
  const first = lines.findIndex((l) => l.trim() && l.trim() !== '---' && !/^%%/.test(l.trim()));
  if (first < 0 || line <= first) return COMPLETE_HEADS.map(([label, detail]) => ({ label, kind: 'head', detail }));
  if (/:::[\p{L}\p{N}_-]*$/u.test(before)) return COMPLETE_COLORS.map((label) => ({ label, kind: 'color', detail: '色' }));
  const kind = diagramKind(src);
  const out = [];
  if (/^\s*[\p{L}\p{N}_[\]*.:-]*$/u.test(before)) {
    for (const k of COMPLETE_KEYWORDS[kind] || []) out.push({ label: k, kind: 'keyword', detail: 'キーワード' });
    for (const c of COMPLETE_COLORS.slice(0, 16)) out.push({ label: `${c}:`, kind: 'color', detail: '色ごとにまとめて書く（赤: A B）' });
  }
  if (!['tree', 'mindmap', 'pie', 'timeline'].includes(kind)) for (const n of namesIn(lines.filter((_, i) => i !== line).join('\n'))) out.push({ label: n, kind: 'name', detail: '図の中の名前' });
  return out;
}

// 見た目の設定（テーマ・手書き風・文字の大きさ・余白・読み上げ用の説明）
const THEMES = {
  neutral: { node: '#eeeeee', nodeStroke: '#999999', text: '#333333', edge: '#666666', clusterFill: '#f6f6f6', clusterStroke: '#aaaaaa', bg: '#ffffff' },
  forest: { node: '#cde498', nodeStroke: '#13540c', text: '#000000', edge: '#008000', clusterFill: '#cdffb2', clusterStroke: '#6eaa49', bg: '#ffffff' },
  dark: { node: '#1f2020', nodeStroke: '#cccccc', text: '#e0dfdf', edge: '#d3d3d3', clusterFill: '#474949', clusterStroke: '#888888', bg: '#333333' },
  base: { node: '#fff4dd', nodeStroke: '#c7b07a', text: '#333333', edge: '#555555', clusterFill: '#fffaee', clusterStroke: '#c7b07a', bg: '#ffffff' },
  mermaid: { node: '#ececff', nodeStroke: '#9370db', text: '#333333', edge: '#333333', clusterFill: '#ffffde', clusterStroke: '#aaaa33', bg: '#ffffff' },
};
const THEME_VARS = [
  ['node', '--jp-uml-node-fill', ['primaryColor', 'mainBkg']], ['nodeStroke', '--jp-uml-node-stroke', ['primaryBorderColor', 'nodeBorder']],
  ['text', '--jp-uml-text', ['primaryTextColor', 'nodeTextColor', 'textColor']], ['edge', '--jp-uml-edge', ['lineColor', 'defaultLinkColor']],
  ['clusterFill', '--jp-uml-cluster-fill', ['clusterBkg']], ['clusterStroke', '--jp-uml-cluster-stroke', ['clusterBorder']],
  ['labelBg', '--jp-uml-label-bg', ['edgeLabelBackground']], ['bg', '--jp-uml-bg', ['background']],
  ['life', '--jp-uml-life', ['actorLineColor']], ['noteFill', '--jp-uml-note-fill', ['noteBkgColor']], ['noteStroke', '--jp-uml-note-stroke', ['noteBorderColor']],
];
function viewOf(cfg, acc, warnings) {
  const vars = {}; const tv = cfg.themeVariables || {};
  const theme = cfg.theme && cfg.theme !== 'default' ? cfg.theme : null;
  if (theme && !ownKey(THEMES, theme)) warnings.push(`テーマ「${theme}」はありません（default / neutral / forest / dark / base / mermaid）`);
  const base = theme ? ownKey(THEMES, theme) || {} : {};
  for (const [key, cssVar, names] of THEME_VARS) {
    let v = base[key];
    for (const n of names) if (tv[n] != null) { v = String(tv[n]); break; }
    if (v != null && /^[#\w(),.%\s-]+$/.test(v)) vars[cssVar] = v;
  }
  const font = tv.fontFamily || cfg.fontFamily;
  if (font && /^[\w\s,'"-]+$/.test(font)) vars['--jp-uml-font'] = String(font).replace(/"/g, "'");
  const fsz = parseFloat(tv.fontSize || cfg.fontSize);
  const fc = cfg.flowchart || {};
  return {
    vars, bg: theme ? vars['--jp-uml-bg'] : null, look: cfg.look === 'handDrawn' ? 'handDrawn' : 'classic',
    scale: fsz > 0 ? Math.min(Math.max(fsz / FS, 0.5), 3) : 1,
    padding: Number.isFinite(Number(fc.diagramPadding)) ? Number(fc.diagramPadding) : null,
    titleMargin: Number.isFinite(Number(fc.titleTopMargin)) ? Number(fc.titleTopMargin) : null,
    acc,
  };
}

// シーケンス図で、全部の縦線（生存線）をまとめて指す名前
const LIFE_WORDS = ['縦線', '生存線', 'ライフライン', 'lifeline', 'lifelines'];
// シーケンス図で、全部の囲み（alt・loop などの枠）をまとめて指す名前
const BLOCK_WORDS = ['枠', '囲み', 'ブロック', 'block', 'blocks'];
// メモの見出し（# の数）ごとの色:「赤: #」「青: ##」
const HEAD_COLOR_LINE = /^([\p{L}\p{N}_-]+)\s*[:：]\s*(#{1,6})$/u;
// 「赤: A B C」のように、色（またはクラス名）ごとにまとめて書く行
const COLOR_LINE = /^(?!(?:title|accTitle|accDescr)\s*[:：])([\p{L}\p{N}_-]+)\s*[:：]\s*([\p{L}\p{N}_.\-\s,、，]+)$/u;
// クラス・style の割り当て（両方の図で共通）
function parseStyleLine(t, ln, model) {
  let m;
  if ((m = /^classDef\s+(\S+)\s+(.+)$/.exec(t))) {
    const css = parseCss(m[2], ln);
    for (const name of m[1].split(',')) model.classDefs[name.trim()] = css;
    return true;
  }
  if (/^classDef\b/.test(t)) throw new JpUmlError(ln, 'classDef は「classDef 名前 fill:#f9f,stroke:#333」の形で書きます');
  if ((m = /^class\s+(.+?)\s+([\p{L}\p{N}_-]+)$/u.exec(t))) {
    model.classAssign.push({ targets: m[1].split(',').map((x) => x.trim()).filter(Boolean), cls: m[2], ln });
    return true;
  }
  if (/^class\b/.test(t)) throw new JpUmlError(ln, 'class は「class A,B クラス名」の形で書きます');
  // 色ごとにまとめて書く:「赤: A B C」「濃い青：A、B」（classDef で作ったクラス名も使える）
  if ((m = COLOR_LINE.exec(t))) {
    const targets = m[2].split(/[\s,、，]+/).filter(Boolean);
    if (targets.length && targets.every((x) => /^[\p{L}\p{N}_.-]+$/u.test(x))) { model.classAssign.push({ targets, cls: m[1], ln }); return true; }
  }
  if ((m = /^style\s+(\S+)\s+(.+)$/.exec(t))) { model.styles.push({ target: m[1], st: parseCss(m[2], ln), ln }); return true; }
  if (/^style\b/.test(t)) throw new JpUmlError(ln, 'style は「style A fill:#f9f」の形で書きます');
  return false;
}

function resolveStyle(model, classes, own, ln, warnings, base) {
  const st = Object.assign({}, base || {});
  for (const c of classes) {
    const def = ownKey(model.classDefs, c) || presetClass(c);
    if (def) Object.assign(st, def);
    else warnings.push(`${ln ? `${ln}行目: ` : ''}クラス「${c}」は classDef で定義されていません`);
  }
  return Object.assign(st, own || {});
}

// ================================================================ 解析: フローチャート

// ノードの形（Mermaid と同じ）
const FLOW_SHAPES = [
  ['(((', ')))', 'dblcircle'], ['((', '))', 'circle'], ['([', '])', 'stadium'], ['[[', ']]', 'subroutine'],
  ['[(', ')]', 'cylinder'], ['{{', '}}', 'hexagon'], ['[/', null, 'slash'], ['[\\', null, 'backslash'],
  ['[', ']', 'box'], ['(', ')', 'round'], ['{', '}', 'diamond'], ['>', ']', 'asym'],
];
// A@{ shape: … } の形の名前（Mermaid v11 の名前と別名）→ jp_uml の中での名前
const META_SHAPES = {};
[
  ['box', 'rect proc process rectangle'], ['round', 'rounded event'], ['stadium', 'stadium pill terminal'],
  ['subroutine', 'fr-rect framed-rectangle subproc subprocess subroutine fr_rect'], ['cylinder', 'cyl cylinder database db'],
  ['circle', 'circle circ'], ['dblcircle', 'dbl-circ double-circle'], ['diamond', 'diam diamond decision question'],
  ['hexagon', 'hex hexagon prepare'], ['leanR', 'lean-r lean-right in-out'], ['leanL', 'lean-l lean-left out-in'],
  ['trap', 'trap-b trapezoid trapezoid-bottom priority'], ['trapAlt', 'trap-t inv-trapezoid trapezoid-top manual'], ['asym', 'odd'],
  ['card', 'notch-rect card notched-rectangle'], ['hourglass', 'hourglass collate'], ['bolt', 'bolt com-link lightning-bolt'],
  ['braceL', 'brace brace-l comment'], ['braceR', 'brace-r'], ['braces', 'braces'], ['delay', 'delay half-rounded-rectangle'],
  ['hcyl', 'h-cyl das horizontal-cylinder'], ['lincyl', 'lin-cyl disk lined-cylinder'], ['curvtrap', 'curv-trap curved-trapezoid display'],
  ['divrect', 'div-rect div-proc divided-process divided-rectangle'], ['doc', 'doc document'], ['tri', 'tri extract triangle'],
  ['fork', 'fork join'], ['winpane', 'win-pane internal-storage window-pane'], ['fcirc', 'f-circ filled-circle junction'],
  ['lindoc', 'lin-doc lined-document'], ['linrect', 'lin-rect lin-proc lined-process lined-rectangle shaded-process'],
  ['notchpent', 'notch-pent loop-limit notched-pentagon'], ['fliptri', 'flip-tri flipped-triangle manual-file'],
  ['slrect', 'sl-rect manual-input sloped-rectangle'], ['docs', 'docs documents st-doc stacked-document'],
  ['strect', 'st-rect processes procs stacked-rectangle'], ['flag', 'flag paper-tape'], ['smcirc', 'sm-circ small-circle start'],
  ['frcirc', 'fr-circ framed-circle stop'], ['bowrect', 'bow-rect bow-tie-rectangle stored-data'],
  ['crosscirc', 'cross-circ crossed-circle summary'], ['tagdoc', 'tag-doc tagged-document'],
  ['tagrect', 'tag-rect tag-proc tagged-process tagged-rectangle'], ['text', 'text'],
].forEach(([shape, names]) => names.split(' ').forEach((n) => { META_SHAPES[n] = shape; }));

// 対応する } の位置（引用符の中の } は数えない）
function closeBrace(s, i) {
  let q = null; let depth = 0;
  for (let j = i; j < s.length; j++) {
    const c = s[j];
    if (q) { if (c === q) q = null; continue; }
    if (c === '"' || c === "'") q = c;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return j;
  }
  return -1;
}
// @{ shape: rect, label: "…", icon: "fa:user", h: 48 } の中身
function parseMeta(body) {
  const o = {}; const re = /([\w-]+)\s*:\s*("(?:[^"\\]|\\.)*"|'[^']*'|[^,\n]+)/g; let m;
  while ((m = re.exec(body))) {
    let v = m[2].trim();
    if (/^["']/.test(v)) v = v.slice(1, -1).replace(/\\"/g, '"');
    o[m[1]] = v;
  }
  return o;
}

function readFlowNode(s, i, ln) {
  const r = readId(s, i, ln, 'ノード名');
  const id = r.id; i = r.end;
  let label = r.quoted ? id : null; let shape = null; let meta = null;
  if (s.startsWith('@{', i)) {
    const j = closeBrace(s, i + 1);
    if (j < 0) throw new JpUmlError(ln, '「@{」が「}」で閉じていません');
    meta = parseMeta(s.slice(i + 2, j));
    if (meta.shape) {
      shape = ownKey(META_SHAPES, meta.shape);
      if (!shape) throw new JpUmlError(ln, `形「${meta.shape}」には対応していません（rect / rounded / diamond / doc / cyl など）`);
    }
    if (meta.icon) shape = 'icon';
    if (meta.img) shape = 'image';
    if (meta.label != null) label = labelText(meta.label);
    i = j + 1;
  } else {
    for (const [open, close, sh] of FLOW_SHAPES) {
      if (!s.startsWith(open, i)) continue;
      let k = skipWs(s, i + open.length);
      if (s[k] === '"') { const e = s.indexOf('"', k + 1); if (e < 0) throw new JpUmlError(ln, '引用符が閉じていません'); k = e + 1; }
      let j; let cl = close; let kind = sh;
      if (close) j = s.indexOf(close, k);
      else {
        // [/ … /]  [/ … \]  [\ … \]  [\ … /]
        const a = s.indexOf('/]', k); const b = s.indexOf('\\]', k);
        j = a >= 0 && (b < 0 || a < b) ? a : b; cl = j === a ? '/]' : '\\]';
        kind = sh === 'slash' ? (cl === '/]' ? 'leanR' : 'trap') : (cl === '\\]' ? 'leanL' : 'trapAlt');
      }
      if (j < 0) throw new JpUmlError(ln, `「${open}」が閉じていません`);
      label = labelText(s.slice(i + open.length, j));
      shape = kind; i = j + cl.length;
      break;
    }
  }
  const classes = [];
  while (s.startsWith(':::', i)) {
    const m = /^:::([\p{L}\p{N}_]+(?:-[\p{L}\p{N}_]+)*)/u.exec(s.slice(i)); // my-class --> B の - は矢印側
    if (!m) throw new JpUmlError(ln, '「:::」の後にクラス名が必要です');
    classes.push(m[1]); i += m[0].length;
  }
  return { id, label, shape, meta, classes, end: i };
}

// 1行に ; で複数の文を書ける（引用符・括弧・|…| の中は除く）
function splitStatements(s) {
  const out = []; let depth = 0; let q = null; let pipe = false; let cur = '';
  for (const c of s) {
    if (q) { cur += c; if (c === q) q = null; continue; }
    if (QUOTES[c]) { q = QUOTES[c]; cur += c; continue; }
    if (c === '|') pipe = !pipe;
    if ('[({'.includes(c)) depth++;
    if ('])}'.includes(c)) depth--;
    if (c === ';' && depth <= 0 && !pipe) { out.push(cur); cur = ''; continue; }
    cur += c;
  }
  out.push(cur);
  return out;
}

function parseFlowStatement(st, ln) {
  let i = 0;
  const groups = []; const links = [];
  const readGroup = () => {
    const g = [];
    for (;;) {
      const nd = readFlowNode(st, i, ln);
      g.push(nd); i = skipWs(st, nd.end);
      if (st[i] === '&') { i++; continue; }
      return g;
    }
  };
  groups.push(readGroup());
  while (i < st.length) {
    let edgeId = null;
    const idm = /^([\p{L}\p{N}_]+)@(?=[-=.~<ox])/u.exec(st.slice(i));
    if (idm) { edgeId = idm[1]; i += idm[0].length; }
    const a = parseArrowAt(st, i, true);
    if (!a) throw new JpUmlError(ln, `「${st.slice(i, i + 14)}」が読めません（矢印は --> -.-> ==> --- など）`);
    i = skipWs(st, a.end);
    let label = a.text;
    if (st[i] === '|') {
      const j = st.indexOf('|', i + 1);
      if (j < 0) throw new JpUmlError(ln, '「|」が閉じていません（-->|ラベル| の形）');
      label = st.slice(i + 1, j); i = skipWs(st, j + 1);
    }
    if (i >= st.length) throw new JpUmlError(ln, '矢印の先のノードがありません');
    links.push({ ...a, label: label != null ? labelText(label) : null, edgeId });
    groups.push(readGroup());
  }
  return { groups, links };
}

const CURVES = ['basis', 'bumpX', 'bumpY', 'cardinal', 'catmullRom', 'linear', 'monotoneX', 'monotoneY', 'natural', 'step', 'stepAfter', 'stepBefore'];
const curveOf = (v, ln, warnings) => {
  if (v == null) return null;
  const c = CURVES.find((x) => x.toLowerCase() === String(v).toLowerCase());
  if (!c) warnings.push(`${ln ? `${ln}行目: ` : ''}線の形（curve）「${v}」はありません（${CURVES.join(' / ')}）`);
  return c || null;
};
const safeUrl = (u) => !/^\s*(javascript|data|vbscript):/i.test(u);

function parseFlow(lines, h, dir, fm, warnings) {
  const fc = fm.cfg.flowchart || {};
  const num = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : undefined);
  const model = {
    type: 'flow', dir, title: fm.title, warnings,
    opt: {
      gap: num(fc.nodeSpacing), rankGap: num(fc.rankSpacing), wrap: fc.markdownAutoWrap === false ? Infinity : num(fc.wrappingWidth),
      pad: num(fc.padding), curve: curveOf(fc.curve || fm.cfg.curve, 0, warnings),
      yesNo: fc.autoYesNo !== undefined ? fc.autoYesNo : fm.cfg.autoYesNo,
    },
    nodes: new Map(), edges: [], clusters: new Map(), classDefs: {}, classAssign: [], styles: [], linkStyles: [], sames: [], links: [], metaStmts: [],
  };
  // 引用符や @{ … } が閉じないまま次の行へ続くときは、行をつなげて読む
  for (let i = h; i < lines.length; i++) {
    const open = () => {
      const l = lines[i];
      if ((l.match(/"/g) || []).length % 2) return true;
      const at = l.lastIndexOf('@{');
      return at >= 0 && closeBrace(l, at + 1) < 0;
    };
    let j = i;
    while (open() && j + 1 < lines.length) { j++; lines[i] += `\n${lines[j]}`; lines[j] = ''; }
  }
  const stack = [];
  const touch = (nd, ln, metaOnly) => {
    let n = model.nodes.get(nd.id);
    if (!n) { n = { id: nd.id, label: nd.id, shape: 'box', classes: [], cluster: null, declared: false, line: ln, onlyMeta: !!metaOnly }; model.nodes.set(nd.id, n); }
    else if (!metaOnly) n.onlyMeta = false;
    if (!metaOnly) n.onlyMeta = false;
    if (nd.label != null) { n.label = nd.label; n.declared = true; n.explicitLabel = true; }
    if (nd.shape) { n.shape = nd.shape; n.declared = true; }
    if (nd.meta) n.meta = Object.assign(n.meta || {}, nd.meta);
    n.classes.push(...nd.classes);
    // 今いる subgraph に入れる。ただし、すでに内側の subgraph にいるノードを外側（親）で書いたときは動かさない
    if (stack.length) { const cur = stack[stack.length - 1]; if (!(n.cluster && n.cluster !== cur && isInside(model, n.cluster, cur))) n.cluster = cur; }
    return n;
  };

  for (let idx = h; idx < lines.length; idx++) {
    const ln = idx + 1;
    const line = lines[idx].trim();
    if (!line) continue;
    const isStyle = /^(classDef|class|style|linkStyle)\b/.test(line) || COLOR_LINE.test(line.trim().replace(/;\s*$/, ''));
    const stmts = isStyle ? [line.replace(/;\s*$/, '')] : splitStatements(line);
    for (const s0 of stmts) {
      const t = s0.trim();
      if (!t) continue;
      const word = t.split(/\s+/)[0];
      let m;
      if (word === 'subgraph') {
        const rest = t.slice(8).trim();
        let id; let title;
        if ((m = /^([\p{L}\p{N}_-]+)\s*\[(.*)\]$/u.exec(rest))) { id = m[1]; title = labelText(m[2]); }
        else if (rest) { title = labelText(rest); id = /^[\p{L}\p{N}_・-]+$/u.test(rest) ? rest : plainText(title); }
        else { id = `subgraph${model.clusters.size + 1}`; title = ''; }
        model.clusters.set(id, { id, title, parent: stack[stack.length - 1] || null, classes: [], style: {}, line: ln, dir: null });
        stack.push(id);
      } else if (word === 'end' && t === 'end') {
        if (!stack.length) throw new JpUmlError(ln, '対応する subgraph がない end です');
        stack.pop();
      } else if (word === 'direction' || word === '向き') {
        const d = (t.split(/\s+/)[1] || '');
        const dd = ownKey(DIRS, d.toLowerCase()) || ownKey(DIRS, d);
        if (!dd) throw new JpUmlError(ln, `向き「${d}」が読めません（縦 / 横、または TB / LR / BT / RL）`);
        if (stack.length) model.clusters.get(stack[stack.length - 1]).dir = dd;
        else model.dir = dd;
      } else if (word === 'linkStyle') {
        if (!(m = /^linkStyle\s+(default|[\d\s,]+?)\s+(\S.*)$/.exec(t))) throw new JpUmlError(ln, 'linkStyle は「linkStyle 0,1 stroke:#f00」の形で書きます');
        const which = m[1] === 'default' ? 'default' : m[1].split(/[\s,]+/).filter(Boolean).map(Number);
        let css = m[2]; let curve = null;
        const im = /^interpolate\s+(\w+)\s*(.*)$/.exec(css);
        if (im) { curve = curveOf(im[1], ln, warnings); css = im[2]; }
        model.linkStyles.push({ which, st: parseCss(css, ln), curve, ln });
      } else if (isStyle && parseStyleLine(t, ln, model)) {
        // classDef / class / style
      } else if (word === 'click') {
        if (!(m = /^click\s+(\S+)\s+(.+)$/.exec(t))) throw new JpUmlError(ln, 'click は「click A "https://…" "説明"」の形で書きます');
        const toks = m[2].match(/"[^"]*"|\S+/g) || [];
        const link = { id: m[1], ln }; let j = 0;
        const quoted = (x) => x && x[0] === '"';
        if (toks[j] === 'href') j++;
        if (quoted(toks[j])) {
          link.url = toks[j++].slice(1, -1);
          if (quoted(toks[j])) link.tip = toks[j++].slice(1, -1);
          if (/^_(blank|self|parent|top)$/.test(toks[j] || '')) link.target = toks[j];
          if (!safeUrl(link.url)) { warnings.push(`${ln}行目: この click のリンク先は安全のため使えません`); delete link.url; }
        } else {
          warnings.push(`${ln}行目: click のコールバック（${toks[j] === 'call' ? toks[j + 1] : toks[j]}）は安全のため実行しません。リンク（click A "URL"）は使えます`);
          j += toks[j] === 'call' ? 2 : 1;
          if (quoted(toks[j])) link.tip = toks[j].slice(1, -1);
        }
        model.links.push(link);
      } else if (word === 'same') {
        const ids = t.slice(4).split(/[\s,、]+/).filter(Boolean).map((x) => labelText(x));
        if (ids.length < 2) throw new JpUmlError(ln, 'same には2つ以上のノードを書きます（same A B）');
        model.sames.push({ ids, line: ln });
      } else {
        const ch = parseFlowStatement(t, ln);
        const metaOnly = !ch.links.length && ch.groups[0].length === 1 && ch.groups[0][0].meta && !ch.groups[0][0].shape;
        if (metaOnly) model.metaStmts.push({ id: ch.groups[0][0].id, meta: ch.groups[0][0].meta });
        ch.groups.forEach((g) => g.forEach((nd) => touch(nd, ln, metaOnly)));
        ch.links.forEach((a, k) => {
          for (const x of ch.groups[k]) {
            for (const y of ch.groups[k + 1]) {
              model.edges.push({ from: x.id, to: y.id, line: a.line, head: a.head, tail: a.tail, len: a.len, invisible: a.invisible, label: a.label, id: a.edgeId, classes: [], style: {}, lineNo: ln, meta: {} });
            }
          }
        });
      }
    }
  }
  if (stack.length) throw new JpUmlError(0, `subgraph「${stack[stack.length - 1]}」を閉じる end がありません`);

  // 矢印の ID に付けた設定  e1@{ animate: true, curve: linear }
  const edgeById = new Map(model.edges.filter((e) => e.id).map((e) => [e.id, e]));
  for (const sm of model.metaStmts) {
    const e = edgeById.get(sm.id); const n = model.nodes.get(sm.id);
    if (e && n && n.onlyMeta) { Object.assign(e.meta, sm.meta); model.nodes.delete(sm.id); }
  }
  // subgraph への矢印: 配置は中のノード（入るときは最初、出るときは最後）で決め、線は枠で止める
  for (const c of model.clusters.values()) {
    const n = model.nodes.get(c.id);
    const members = [...model.nodes.values()].filter((x) => x.cluster === c.id || isInside(model, x.cluster, c.id));
    if (n && !n.declared && members.length && n.cluster !== c.id) {
      model.nodes.delete(c.id);
      for (const e of model.edges) {
        if (e.from === c.id) { e.from = members[members.length - 1].id; e.fromCl = c.id; }
        if (e.to === c.id) { e.to = members[0].id; e.toCl = c.id; }
      }
    }
  }
  // class / style / linkStyle を当てる
  for (const a of model.classAssign) {
    for (const t of a.targets) {
      if (model.nodes.has(t)) model.nodes.get(t).classes.push(a.cls);
      else if (edgeById.has(t)) edgeById.get(t).classes.push(a.cls);
      else if (model.clusters.has(t)) model.clusters.get(t).classes.push(a.cls);
      else warnings.push(`${a.ln}行目: class の対象「${t}」が見つかりません`);
    }
  }
  for (const s of model.styles) {
    const target = model.nodes.get(s.target) || model.clusters.get(s.target);
    if (target) target.style = Object.assign(target.style || {}, s.st);
    else warnings.push(`${s.ln}行目: style の対象「${s.target}」が見つかりません`);
  }
  for (const l of model.links) if (!model.nodes.has(l.id)) warnings.push(`${l.ln}行目: click の対象「${l.id}」が見つかりません`);
  for (const g of model.sames) {
    for (const id of g.ids) if (!model.nodes.has(id)) throw new JpUmlError(g.line, `same のノード「${id}」がどこにも出てきません`);
  }
  return model;
}

function isInside(model, cid, ancestor) {
  for (let c = cid; c; c = model.clusters.get(c) && model.clusters.get(c).parent) if (c === ancestor) return true;
  return false;
}
function clusterPath(model, cid) {
  const path = [];
  for (let c = cid; c; c = model.clusters.get(c).parent) path.unshift(c);
  return path;
}

// ================================================================ 解析: シーケンス図

const BLOCK_START = ['loop', 'alt', 'opt', 'par', 'critical', 'break', 'rect'];
const BLOCK_ELSE = { else: 'alt', and: 'par', option: 'critical' };
const CSS_COLORS = new Set(('aqua black blue fuchsia gray grey green lime maroon navy olive orange purple red silver teal white yellow pink brown gold '
  + 'transparent lightblue lightgreen lightgray lightgrey lightyellow lightpink lavender beige ivory khaki coral salmon tomato violet indigo cyan magenta').split(' '));

// 「短い名前 = 表示名」を1つ以上並べた行（表示名に空白を入れるときは "…" で囲む）
const ALIAS_ONE = /([\p{L}\p{N}_.-]+)\s*[=＝](?![=>])\s*(?:"([^"]*)"|([^\s"=＝,、]+))/gu;
const ALIAS_LINE = /^(?:[\p{L}\p{N}_.-]+\s*[=＝](?![=>])\s*(?:"[^"]*"|[^\s"=＝,、]+)[\s,、]*)+$/u;
function parseSeq(lines, h, fm, warnings) {
  const model = { type: 'seq', title: fm.title, warnings, parts: new Map(), events: [], number: false, boxes: [], classDefs: {}, classAssign: [], styles: [], headClasses: {} };
  const stack = [];
  let curBox = null;
  const touch = (id, ln) => {
    let p = model.parts.get(id);
    if (!p) {
      p = { id, label: id, kind: 'box', classes: [], style: {}, line: ln };
      model.parts.set(id, p);
      if (curBox) curBox.members.push(id);
    }
    return p;
  };

  for (let idx = h; idx < lines.length; idx++) {
    const ln = idx + 1;
    const t = lines[idx].trim().replace(/;\s*$/, '');
    if (!t) continue;
    const word = t.split(/\s+/)[0];
    const rest = t.slice(word.length).trim();
    let m;
    if (word === 'participant' || word === 'actor' || (word === 'create' && /^(participant|actor)\b/.test(rest))) {
      const body = word === 'create' ? rest : t;
      const kw = body.split(/\s+/)[0];
      // participant A as 表示名 / participant A = 表示名（= は jp_uml の拡張。全角の ＝ も可）
      m = /^(\S+?|"[^"]+")(?:@\{([^}]*)\})?(?:(?:\s+as\s+|\s*[=＝]\s*)(.+))?$/.exec(body.slice(kw.length).trim());
      if (!m) throw new JpUmlError(ln, `${kw} は「${kw} A = 表示名」（または「${kw} A as 表示名」）の形で書きます`);
      if (m[3]) m[3] = m[3].trim().replace(/^"(.*)"$/, '$1');
      const p = touch(labelText(m[1]), ln);
      p.kind = kw === 'actor' ? 'actor' : 'box';
      if (m[2]) { const tm = /"?type"?\s*:\s*"?(\w+)"?/.exec(m[2]); if (tm) p.kind = tm[1] === 'database' ? 'cylinder' : tm[1] === 'actor' ? 'actor' : 'box'; }
      if (m[3]) p.label = labelText(m[3]);
      // create participant X: 次に X へ届くメッセージの高さで、参加者の箱を描く（途中から現れる）
      if (word === 'create') model.events.push({ type: 'create', who: p.id, line: ln });
    } else if (word === 'destroy') {
      // destroy X: 次に X が関わるメッセージのところで、縦線を終わらせて × を付ける
      if (!rest) throw new JpUmlError(ln, 'destroy は「destroy 参加者」の形で書きます');
      const id = labelText(rest); touch(id, ln);
      model.events.push({ type: 'destroy', who: id, line: ln });
    } else if (word === 'box') {
      if (curBox) throw new JpUmlError(ln, 'box の中に box は書けません');
      m = /^(rgba?\([^)]*\)|#[0-9a-fA-F]{3,8}|\S+)?\s*(.*)$/.exec(rest);
      let color = null; let label = rest;
      if (m[1] && (/^(rgb|#)/.test(m[1]) || CSS_COLORS.has(m[1].toLowerCase()) || presetOf(m[1]))) { color = m[1]; label = m[2]; }
      curBox = { label: labelText(label), color: color && color.toLowerCase() !== 'transparent' ? colorValue(color, 'stroke', ln) : null, members: [] };
      model.boxes.push(curBox); stack.push({ type: 'box' });
    } else if (word === 'end' && !rest) {
      const top = stack.pop();
      if (!top) throw new JpUmlError(ln, '対応する loop / alt / box などがない end です');
      if (top.type === 'box') curBox = null; else model.events.push({ type: 'end', line: ln });
    } else if (word === 'autonumber') {
      model.number = true;
    } else if (word === 'title' || /^title[:：]/.test(word)) {
      model.title = labelText(t.replace(/^title\s*[:：]?\s*/, ''));
    } else if (word === 'activate' || word === 'deactivate') {
      const id = labelText(rest);
      touch(id, ln);
      model.events.push({ type: word, who: id, line: ln });
    } else if (/^note$/i.test(word)) {
      m = /^(left of|right of|over)\s+(.+?)\s*[:：](.*)$/i.exec(rest);
      if (!m) throw new JpUmlError(ln, 'Note は「Note right of A: 内容」「Note over A,B: 内容」の形で書きます');
      const who = m[2].split(',').map((x) => labelText(x)).filter(Boolean);
      who.forEach((id) => touch(id, ln));
      let text = m[3]; const classes = [];
      const cm = /\s*:::([\p{L}\p{N}_-]+)\s*$/u.exec(text);
      if (cm) { classes.push(cm[1]); text = text.slice(0, cm.index); }
      // 行頭の # は見出し（Markdown と同じ。# の数が見出しの大きさ）
      const nlines = labelText(text).split('\n'); const levels = [];
      const body = nlines.map((l) => { const hm = /^\s*(#{1,6})\s+(.*)$/.exec(l); levels.push(hm ? hm[1].length : 0); return hm ? hm[2] : l; });
      model.events.push({ type: 'note', pos: m[1].toLowerCase().split(' ')[0], who, text: body.join('\n'), levels, classes, line: ln });
    } else if (BLOCK_START.includes(word)) {
      stack.push({ type: 'block', kind: word });
      // 行末の :::赤 で、その囲みの枠に色を付ける（jp_uml の拡張）
      let brest = rest; const bclasses = [];
      const bm = word === 'rect' ? null : /\s*:::([\p{L}\p{N}_-]+)\s*$/u.exec(brest);
      if (bm) { bclasses.push(bm[1]); brest = brest.slice(0, bm.index); }
      model.events.push({ type: 'start', kind: word, text: word === 'rect' ? '' : labelText(brest), classes: bclasses, color: word === 'rect' ? colorValue(rest || 'gray', 'fill', ln) : null, line: ln });
    } else if (ownKey(BLOCK_ELSE, word)) {
      const top = stack[stack.length - 1];
      if (!top || top.kind !== BLOCK_ELSE[word]) throw new JpUmlError(ln, `${word} は ${BLOCK_ELSE[word]} の中でだけ使えます`);
      model.events.push({ type: 'else', text: labelText(rest), line: ln });
    } else if (ALIAS_LINE.test(t)) {
      // 「U = 利用者」「U=利用者 A=受付」: 短い名前と表示名を = で結んで参加者を宣言する（jp_uml の拡張）
      for (const a of t.matchAll(ALIAS_ONE)) touch(a[1], ln).label = labelText(a[2] != null ? a[2] : a[3]);
    } else if ((m = /^(\S+?)\s*[:：]\s*([\p{L}\p{N}_-]+)$/u.exec(t)) && !model.parts.has(m[1])
      && ((BLOCK_START.includes(m[1]) && m[1] !== 'rect') || BLOCK_WORDS.includes(m[1]) || LIFE_WORDS.includes(m[1]) || /^#{1,6}$/.test(m[1]))) {
      // 「alt: 赤」「枠: 赤」「#: 赤」のように、対象を先に書く書き方（「赤: alt」と同じ意味）
      if (m[1][0] === '#') (model.headClasses[m[1].length] = model.headClasses[m[1].length] || []).push(m[2]);
      else model.classAssign.push({ targets: [m[1]], cls: m[2], ln });
    } else if ((m = HEAD_COLOR_LINE.exec(t))) {
      // 「赤: #」: 見出しが # のメモを赤に（# の数ごとに指定できる）
      const lv = m[2].length; (model.headClasses[lv] = model.headClasses[lv] || []).push(m[1]);
    } else if ((/^(classDef|class|style)\b/.test(word) || COLOR_LINE.test(t) && !/^[\p{L}\p{N}_]+-{1,2}[x)>o]/u.test(t)) && parseStyleLine(t, ln, model)) {
      // 拡張: シーケンス図でも classDef / class / style で色を付けられる
    } else {
      const msg = parseMessage(t, ln);
      touch(msg.from, ln); touch(msg.to, ln);
      model.events.push({ type: 'msg', ...msg, lineNo: ln });
    }
  }
  if (stack.length) throw new JpUmlError(0, `${stack[stack.length - 1].kind || 'box'} を閉じる end がありません`);
  // 「縦線」は全部の縦線（生存線）をまとめて指す名前（同じ名前の参加者がいればそちらを優先）
  const isLife = (t) => LIFE_WORDS.includes(t) && !model.parts.has(t);
  const isBlock = (t) => BLOCK_WORDS.includes(t) && !model.parts.has(t);
  const isKind = (t) => BLOCK_START.includes(t) && t !== 'rect' && !model.parts.has(t);
  model.kindClasses = {}; model.kindOwn = {};
  const lifeClasses = []; let lifeOwn = null; let lifeLn = 0;
  model.blockClasses = []; model.blockOwn = null;
  for (const a of model.classAssign) {
    for (const t of a.targets) {
      if (isLife(t)) { lifeClasses.push(a.cls); lifeLn = a.ln; } else if (isBlock(t)) model.blockClasses.push(a.cls);
      else if (isKind(t)) (model.kindClasses[t] = model.kindClasses[t] || []).push(a.cls); else if (model.parts.has(t)) model.parts.get(t).classes.push(a.cls);
      else warnings.push(`${a.ln}行目: class の対象「${t}」が見つかりません`);
    }
  }
  for (const s of model.styles) {
    if (isLife(s.target)) { lifeOwn = Object.assign(lifeOwn || {}, s.st); lifeLn = s.ln; continue; }
    if (isBlock(s.target)) { model.blockOwn = Object.assign(model.blockOwn || {}, s.st); continue; }
    if (isKind(s.target)) { model.kindOwn[s.target] = Object.assign(model.kindOwn[s.target] || {}, s.st); continue; }
    const p = model.parts.get(s.target);
    if (p) Object.assign(p.style, s.st); else warnings.push(`${s.ln}行目: style の対象「${s.target}」が見つかりません`);
  }
  if (lifeClasses.length || lifeOwn) model.life = resolveStyle(model, lifeClasses, lifeOwn, lifeLn, warnings);
  return model;
}

// A->>+B: 内容 :::クラス
function parseMessage(s, ln) {
  const r1 = readId(s, 0, ln, '参加者の名前');
  let i = skipWs(s, r1.end);
  const a = parseArrowAt(s, i, false);
  if (!a || a.invisible) throw new JpUmlError(ln, `「${s}」が読めません（メッセージは A->>B: 内容 の形です）`);
  i = skipWs(s, a.end);
  let act = null;
  if (s[i] === '+' || s[i] === '-') { act = s[i]; i = skipWs(s, i + 1); }
  const r2 = readId(s, i, ln, '矢印の先の参加者');
  i = skipWs(s, r2.end);
  let text = '';
  if (isColon(s[i])) text = s.slice(i + 1);
  else if (i < s.length) throw new JpUmlError(ln, `「${s.slice(i)}」が読めません（メッセージは A->>B: 内容 の形です）`);
  const classes = [];
  const cm = /\s*:::([\p{L}\p{N}_-]+)\s*$/u.exec(text);
  if (cm) { classes.push(cm[1]); text = text.slice(0, cm.index); }
  return { from: r1.id, to: r2.id, line: a.line, head: a.head, tail: a.tail, act, label: labelText(text), classes };
}

// ================================================================ 矢印の描画（共通）

function norm(x, y) { const l = Math.hypot(x, y) || 1; return { x: x / l, y: y / l }; }

// 先端を描き、線をどれだけ手前で止めるかを返す
function headSvg(kind, tip, dir, color, thick) {
  if (kind === 'none') return { svg: '', trim: 0 };
  const px = -dir.y; const py = dir.x;
  const P2 = (arr) => arr.map((p) => p.map(f1).join(',')).join(' ');
  // クラス図の印: 白抜きの三角（継承・実現）、ひし形（集約は白抜き・コンポジションは塗り）、ロリポップ（インターフェース）
  if (kind === 'tri') {
    const L = 14; const W = 13; const bx = tip.x - dir.x * L; const by = tip.y - dir.y * L;
    return { svg: `<polygon class="jp-uml-head-o" points="${P2([[bx + px * W / 2, by + py * W / 2], [tip.x, tip.y], [bx - px * W / 2, by - py * W / 2]])}"${color ? styleAttr({ stroke: color }) : ''}/>`, trim: L };
  }
  if (kind === 'diam' || kind === 'diamf') {
    const L = 18; const W = 10; const mx = tip.x - dir.x * L / 2; const my = tip.y - dir.y * L / 2;
    const pts = P2([[tip.x, tip.y], [mx + px * W / 2, my + py * W / 2], [tip.x - dir.x * L, tip.y - dir.y * L], [mx - px * W / 2, my - py * W / 2]]);
    return { svg: `<polygon class="${kind === 'diamf' ? 'jp-uml-head' : 'jp-uml-head-o'}" points="${pts}"${color ? styleAttr(kind === 'diamf' ? { fill: color, stroke: color } : { stroke: color }) : ''}/>`, trim: L };
  }
  // ER図の印（鳥の足）: 箱に近い方から、多い側の印（| または 鳥の足）、少ない側の印（| または ○）
  if (kind.startsWith('er-')) {
    const at = (d) => ({ x: tip.x - dir.x * d, y: tip.y - dir.y * d });
    const cls = 'jp-uml-head-line'; const sa = color ? styleAttr({ stroke: color }) : '';
    const bar = (d) => { const c = at(d); return `<line class="${cls}" x1="${f1(c.x + px * 7)}" y1="${f1(c.y + py * 7)}" x2="${f1(c.x - px * 7)}" y2="${f1(c.y - py * 7)}"${sa}/>`; };
    const circ = (d) => { const c = at(d); return `<circle class="jp-uml-head-o" cx="${f1(c.x)}" cy="${f1(c.y)}" r="4.5"${sa}/>`; };
    const foot = () => { const b = at(13); return `<path class="${cls}" d="M${f1(b.x)},${f1(b.y)} L${f1(tip.x + px * 8)},${f1(tip.y + py * 8)} M${f1(b.x)},${f1(b.y)} L${f1(tip.x)},${f1(tip.y)} M${f1(b.x)},${f1(b.y)} L${f1(tip.x - px * 8)},${f1(tip.y - py * 8)}"${sa}/>`; };
    const svg = kind === 'er-one' ? bar(6) + bar(11) : kind === 'er-zone' ? bar(6) + circ(16) : kind === 'er-many1' ? foot() + bar(17) : foot() + circ(19);
    return { svg, trim: 0 };
  }
  if (kind === 'lolli') {
    const r = 6;
    return { svg: `<circle class="jp-uml-head-o" cx="${f1(tip.x - dir.x * r)}" cy="${f1(tip.y - dir.y * r)}" r="${r}"${color ? styleAttr({ stroke: color }) : ''}/>`, trim: r * 2 };
  }
  if (kind === 'arrow' || kind === 'open') {
    const L = thick ? 13 : 10; const W = thick ? 10 : 7.5;
    const bx = tip.x - dir.x * L; const by = tip.y - dir.y * L;
    const pts = [[bx + px * W / 2, by + py * W / 2], [tip.x, tip.y], [bx - px * W / 2, by - py * W / 2]].map((p) => p.map(f1).join(',')).join(' ');
    if (kind === 'open') return { svg: `<polyline class="jp-uml-head-line" points="${pts}"${color ? styleAttr({ stroke: color }) : ''}/>`, trim: 1 };
    return { svg: `<polygon class="jp-uml-head" points="${pts}"${color ? styleAttr({ fill: color, stroke: color }) : ''}/>`, trim: L * 0.85 };
  }
  if (kind === 'x') {
    const cx = tip.x - dir.x * 5; const cy = tip.y - dir.y * 5; const r = thick ? 6 : 4.5;
    const l = (ax, ay) => `<line class="jp-uml-head-line" x1="${f1(cx + ax * r)}" y1="${f1(cy + ay * r)}" x2="${f1(cx - ax * r)}" y2="${f1(cy - ay * r)}"${color ? styleAttr({ stroke: color }) : ''}/>`;
    return { svg: l(dir.x + px, dir.y + py) + l(dir.x - px, dir.y - py), trim: 0 };
  }
  const r = thick ? 5.5 : 4.5;
  return {
    svg: `<circle class="jp-uml-head-o" cx="${f1(tip.x - dir.x * r)}" cy="${f1(tip.y - dir.y * r)}" r="${r}"${color ? styleAttr({ stroke: color }) : ''}/>`,
    trim: r * 2,
  };
}

function edgeLineStyle(e, st) {
  const width = st.width || (e.line === 'thick' ? 3 : null);
  const dash = st.dash ? (st.dash === true ? '6 4' : st.dash) : e.line === 'dotted' ? '5 4' : null;
  return styleAttr({ stroke: st.stroke, 'stroke-width': width, 'stroke-dasharray': dash });
}
const isThick = (e, st) => e.line === 'thick' || (st.width || 0) >= 2.5;

// ================================================================ フローチャート: レイアウト

// 段（rank）に分けて並べる、いわゆる階層型レイアウト。
//   1. 閉路を外す  2. 段を決める  3. 長い矢印に中継点を入れる
//   4. 交差が減るよう段内の順番を決める（subgraph の中身はまとめる）  5. 座標を決める
// 段の番号は 2 刻みにして、間の段に矢印のラベル用の場所を作る。
const CPAD = 14;    // subgraph の枠の内側の余白
const CTITLE = 20;  // subgraph のタイトルの高さ

// 戻る矢印（閉路を作る矢印）: 入ってくる矢印がないノードから深さ優先でたどり、たどり中のノードへ戻るもの
function backEdges(n, edges) {
  const outK = Array.from({ length: n }, () => []);
  const indeg = new Array(n).fill(0);
  edges.forEach((e, k) => { if (e.u !== e.v) { outK[e.u].push(k); indeg[e.v]++; } });
  const state = new Array(n).fill(0);
  const rev = new Array(edges.length).fill(false);
  const dfs = (x) => {
    state[x] = 1;
    for (const k of outK[x]) {
      const y = edges[k].v;
      if (state[y] === 1) rev[k] = true; else if (state[y] === 0) dfs(y);
    }
    state[x] = 2;
  };
  for (let x = 0; x < n; x++) if (!indeg[x] && !state[x]) dfs(x);
  for (let x = 0; x < n; x++) if (!state[x]) dfs(x);
  return rev;
}

function layoutFlow(nodes, edges, sames, opt, warnings, extras = []) {
  const horiz = opt.dir === 'LR' || opt.dir === 'RL';
  const crossOf = (w, h) => (horiz ? h : w);
  const alongOf = (w, h) => (horiz ? w : h);
  const n = nodes.length;

  const group = new Array(n).fill(-1);
  sames.forEach((g, gi) => g.forEach((x) => { group[x] = gi; }));

  // 1. 閉路を外す（戻る矢印を逆向きにする）
  const rev = backEdges(n, edges);
  const E = [];
  edges.forEach((e, k) => {
    if (e.u === e.v) return;
    E.push(rev[k] ? { u: e.v, v: e.u, len: e.len, k } : { u: e.u, v: e.v, len: e.len, k });
  });
  const inGroupEdge = (e) => group[e.u] >= 0 && group[e.u] === group[e.v];

  // 2. 段を決める（最長経路）。same は同じ段にそろえる
  const rank = new Array(n).fill(0);
  let changed = true; let it = 0;
  while (changed && it++ < n * 2 + 10) {
    changed = false;
    for (const e of E.concat(extras)) {
      if (inGroupEdge(e)) continue;
      const r = rank[e.u] + 2 * e.len;
      if (rank[e.v] < r) { rank[e.v] = r; changed = true; }
    }
    for (const g of sames) {
      const m = Math.max(...g.map((x) => rank[x]));
      for (const x of g) if (rank[x] !== m) { rank[x] = m; changed = true; }
    }
  }
  if (changed) warnings.push('same の指定が矢印の向きと矛盾しているため、守れていない箇所があります');
  // 入ってくる矢印がないノードは、行き先のすぐ手前まで寄せる
  const hasIn = new Array(n).fill(false);
  for (const e of E.concat(extras)) if (!inGroupEdge(e)) hasIn[e.v] = true;
  for (let x = 0; x < n; x++) {
    if (hasIn[x] || group[x] >= 0) continue;
    const outs = E.concat(extras).filter((e) => e.u === x && !inGroupEdge(e));
    if (!outs.length) continue;
    const r = Math.min(...outs.map((e) => rank[e.v] - 2 * e.len));
    if (r > rank[x]) rank[x] = r;
  }
  const minR = Math.min(0, ...rank);
  for (let x = 0; x < n; x++) rank[x] -= minR;

  // 3. 中継点（ダミー）を入れる。ダミーは両端に共通する subgraph に属する
  const commonPath = (a, b) => { const p = []; for (let i = 0; i < Math.min(a.length, b.length) && a[i] === b[i]; i++) p.push(a[i]); return p; };
  const V = nodes.map((nd, x) => ({ real: true, r: rank[x], cs: crossOf(nd.w, nd.h), as: alongOf(nd.w, nd.h), cl: nd.cl || [] }));
  const chains = new Array(edges.length).fill(null);
  for (const e of E) {
    let { u, v } = e;
    // 戻る矢印（閉路を外すため逆にしたもの）は中継点を置かない。描くときに外側を直角に回す
    if (rank[u] === rank[v] || (rev[e.k] && !opt.keepBack)) continue;
    if (rank[u] > rank[v]) [u, v] = [v, u];
    const src = edges[e.k];
    const mid = src.lw ? Math.round((rank[u] + rank[v]) / 2) : -1;
    const cl = commonPath(V[u].cl, V[v].cl);
    const ids = [u];
    for (let r = rank[u] + 1; r < rank[v]; r++) {
      const isLabel = r === mid;
      ids.push(V.length);
      V.push({ real: false, r, cs: isLabel ? crossOf(src.lw, src.lh) : 0, as: isLabel ? alongOf(src.lw, src.lh) : 0, label: isLabel ? e.k : null, cl });
    }
    ids.push(v);
    chains[e.k] = { ids, rev: ids[0] !== src.u };
    // 条件分岐の横へ出す矢印は、左右どちらに置きたいかを最初の中継点に覚えておく
    if (src.side && ids.length > 2) V[ids[1]].bias = src.side;
  }
  const R = Math.max(0, ...V.map((v) => v.r)) + 1;
  let L = Array.from({ length: R }, () => []);
  V.forEach((v, i) => L[v.r].push(i));
  const up = V.map(() => []); const down = V.map(() => []);
  const weightOf = (a, b) => (!V[a].real && !V[b].real ? 8 : !V[a].real || !V[b].real ? 2 : 1);
  chains.forEach((c, k) => {
    if (!c) return;
    // 条件分岐の「真下へ出す矢印」は、分岐先が真下にそろうよう強く引っ張る
    const boost = edges[k].straight ? 20 : 1;
    for (let i = 0; i + 1 < c.ids.length; i++) {
      const a = c.ids[i]; const b = c.ids[i + 1]; const w = weightOf(a, b) * boost;
      down[a].push([b, w]); up[b].push([a, w]);
    }
  });
  // 条件分岐の行き先は「左へ出すもの・真下・右へ出すもの」の順に並べる
  down.forEach((l) => l.sort((p, q) => (V[p[0]].bias || 0) - (V[q[0]].bias || 0)));

  // 4. 段内の順番（重心法で交差を減らす）。同じ subgraph のものは隣り合うようにまとめる
  const groupOrder = (list, key, depth, gk = null) => {
    const groups = []; const map = new Map();
    for (const v of list) {
      const c = V[v].cl[depth];
      if (c === undefined) { groups.push({ c: null, items: [v] }); continue; }
      let g = map.get(c);
      if (!g) { g = { c, items: [] }; map.set(c, g); groups.push(g); }
      g.items.push(v);
    }
    groups.forEach((g) => { g.k = gk && g.c !== null && gk.has(g.c) ? gk.get(g.c) : g.items.reduce((a, v) => a + key(v), 0) / g.items.length; });
    groups.sort((a, b) => a.k - b.k);
    return groups.flatMap((g) => (g.c === null ? g.items : groupOrder(g.items, key, depth + 1, gk)));
  };
  const visitOrder = new Array(V.length).fill(-1); let cnt = 0;
  const visit = (x) => { if (visitOrder[x] >= 0) return; visitOrder[x] = cnt++; for (const [y] of down[x]) visit(y); };
  for (let x = 0; x < V.length; x++) visit(x);
  L = L.map((l) => groupOrder(l.slice().sort((a, b) => visitOrder[a] - visitOrder[b]), (v) => visitOrder[v], 0));
  const pos = new Array(V.length);
  const setPos = () => L.forEach((l) => l.forEach((v, i) => { pos[v] = i; }));
  const crossings = () => {
    let c = 0;
    for (let r = 0; r + 1 < R; r++) {
      const segs = [];
      for (const a of L[r]) for (const [b] of down[a]) segs.push([pos[a], pos[b]]);
      for (let i = 0; i < segs.length; i++) for (let j = i + 1; j < segs.length; j++) {
        if ((segs[i][0] - segs[j][0]) * (segs[i][1] - segs[j][1]) < 0) c++;
      }
    }
    return c;
  };
  setPos();
  let best = L.map((l) => l.slice()); let bestC = crossings();
  for (let iter = 0; iter < 24 && bestC > 0; iter++) {
    const downSweep = iter % 2 === 0;
    for (let s = 1; s < R; s++) {
      const r = downSweep ? s : R - 1 - s;
      const nb = downSweep ? up : down;
      const bc = new Map();
      for (const v of L[r]) {
        const ns = nb[v];
        bc.set(v, (ns.length ? ns.reduce((a, [y]) => a + pos[y], 0) / ns.length : pos[v]) + (V[v].bias || 0) * 0.4);
      }
      L[r] = groupOrder(L[r].slice().sort((a, b) => bc.get(a) - bc.get(b) || pos[a] - pos[b]), (v) => bc.get(v), 0);
      L[r].forEach((v, i) => { pos[v] = i; });
    }
    const c = crossings();
    if (c < bestC) { bestC = c; best = L.map((l) => l.slice()); }
  }
  L = best; setPos();
  // 並んだ subgraph どうしの左右の順番は、どの段でも同じにする（段ごとに入れ替わると枠が重なる）
  {
    const cen = (v) => pos[v] - (L[V[v].r].length - 1) / 2;
    const sum = new Map();
    V.forEach((v, i) => v.cl.forEach((c) => { const t = sum.get(c) || [0, 0]; t[0] += cen(i); t[1]++; sum.set(c, t); }));
    const gk = new Map([...sum].map(([c, [t, n]]) => [c, t / n]));
    L = L.map((l) => groupOrder(l, cen, 0, gk)); setPos();
  }

  // 5. 座標。段内は「隣とぶつからない範囲で、つながる相手の位置にできるだけ近づける」を繰り返す
  const { gap, rankGap } = opt;
  const solid = (v) => V[v].real || V[v].label != null;
  const sepOf = (a, b) => {
    const cp = commonPath(V[a].cl, V[b].cl).length;
    const outA = V[a].cl.length - cp; const inB = V[b].cl.length - cp;
    // subgraph の枠をまたぐ分だけ余白を足す（左右向きの図では、枠の上にタイトルの場所も）
    const pad = (outA + inB) * CPAD + (horiz ? inB * CTITLE : 0);
    return (V[a].cs + V[b].cs) / 2 + pad + (solid(a) && solid(b) ? gap : solid(a) || solid(b) ? gap * 0.5 : gap * 0.3);
  };
  const xs = new Array(V.length);
  for (const l of L) { let x = 0; l.forEach((v, i) => { if (i) x += sepOf(l[i - 1], v); xs[v] = x; }); }
  const place = (l, nbOf) => {
    if (!l.length) return;
    const d = []; const w = []; const S = [0];
    l.forEach((v, i) => {
      const ns = nbOf(v);
      const ws = ns.reduce((a, [, wt]) => a + wt, 0);
      d.push(ws ? ns.reduce((a, [y, wt]) => a + xs[y] * wt, 0) / ws : xs[v]);
      w.push(ws || 0.01);
      if (i) S.push(S[i - 1] + sepOf(l[i - 1], v));
    });
    const q = isotonic(d.map((di, i) => di - S[i]), w);
    l.forEach((v, i) => { xs[v] = q[i] + S[i]; });
  };
  for (let iter = 0; iter < 8; iter++) {
    for (let r = 1; r < R; r++) place(L[r], (v) => up[v]);
    for (let r = R - 2; r >= 0; r--) place(L[r], (v) => down[v]);
  }
  for (let iter = 0; iter < 2; iter++) for (let r = 0; r < R; r++) place(L[r], (v) => up[v].concat(down[v]));
  // 「真下へ出す矢印」の行き先は、ひし形のちょうど真下に置く（ぶつかる隣は、間隔を守る分だけずらす）
  const pin = (l, v, x) => {
    const d = []; const w = []; const S = [0];
    l.forEach((u, i) => {
      d.push(u === v ? x : xs[u]); w.push(u === v ? 1e6 : solid(u) ? 1 : 0.2);
      if (i) S.push(S[i - 1] + sepOf(l[i - 1], u));
    });
    const q = isotonic(d.map((di, i) => di - S[i]), w);
    l.forEach((u, i) => { xs[u] = q[i] + S[i]; });
  };
  chains.map((c, k) => ({ c, k })).filter(({ c, k }) => c && !c.rev && edges[k].straight)
    .sort((p, q) => V[p.c.ids[0]].r - V[q.c.ids[0]].r)
    .forEach(({ c }) => { for (let i = 1; i < c.ids.length; i++) pin(L[V[c.ids[i]].r], c.ids[i], xs[c.ids[0]]); });
  // 横へ出す矢印の行き先は、ひし形の横の頂点より外側に置く（直角1回で入れるように）。
  // ほかの矢印も入ってくるノードは動かさない
  const indegE = new Array(n).fill(0);
  // 戻る矢印（向きを逆にして並べたもの）は数えない。ループの戻り元になっているだけのノードも外側へ動かせるように
  for (const e of E) if (!rev[e.k]) indegE[e.v]++;
  chains.forEach((c, k) => {
    if (!c || c.rev || !edges[k].side) return;
    const d = c.ids[0]; const t = c.ids[c.ids.length - 1];
    if (!V[t].real) return;
    // ほかの矢印も入ってくるノードは、真下の流れが合流してくるとき（本線の合流点）だけ動かさない
    if (indegE[t] !== 1) {
      const sk = chains.findIndex((c2, k2) => c2 && !c2.rev && edges[k2].straight && c2.ids[0] === d);
      if (sk < 0) return;
      const start = chains[sk].ids[chains[sk].ids.length - 1];
      const seen = new Set([start]); const q = [start]; let hit = start === t;
      while (q.length && !hit) { const x = q.shift(); for (const e of E) if (!rev[e.k] && e.u === x && !seen.has(e.v)) { if (e.v === t) { hit = true; break; } seen.add(e.v); q.push(e.v); } }
      if (hit) return;
    }
    const sd = Math.abs(xs[t] - xs[d]) > 1 ? Math.sign(xs[t] - xs[d]) : edges[k].side;
    const want = xs[d] + sd * (V[d].cs / 2 + 24);
    if (sd * (xs[t] - want) >= 0) return;
    for (let i = 1; i < c.ids.length; i++) pin(L[V[c.ids[i]].r], c.ids[i], want);
  });

  // subgraph の枠（全段にわたる範囲）に、外のノードや矢印が入り込まないよう押し出す
  const level = new Map();
  V.forEach((v) => v.cl.forEach((c, d) => level.set(c, d)));
  const clist = [...level.keys()].sort((a, b) => level.get(b) - level.get(a));
  for (let pass = 0; pass < 2; pass++) {
    for (const c of clist) {
      const d = level.get(c);
      const inC = (v) => V[v].cl[d] === c;
      let c0 = Infinity; let c1 = -Infinity; let r0 = Infinity; let r1 = -Infinity;
      V.forEach((v, i) => {
        if (!inC(i)) return;
        const k = v.cl.length - d;
        c0 = Math.min(c0, xs[i] - v.cs / 2 - k * CPAD - (horiz ? k * CTITLE : 0));
        c1 = Math.max(c1, xs[i] + v.cs / 2 + k * CPAD);
        r0 = Math.min(r0, v.r); r1 = Math.max(r1, v.r);
      });
      for (let r = r0; r <= r1; r++) {
        const l = L[r];
        let a = l.findIndex(inC); let b = l.length - 1 - [...l].reverse().findIndex(inC);
        if (a < 0) { a = l.filter((v) => xs[v] < (c0 + c1) / 2).length; b = a - 1; }
        const before = l.slice(0, a); const after = l.slice(b + 1);
        for (let j = before.length - 1; j >= 0; j--) {
          const v = before[j];
          const lim = j === before.length - 1 ? c0 - gap * 0.5 - V[v].cs / 2 : xs[before[j + 1]] - sepOf(v, before[j + 1]);
          xs[v] = Math.min(xs[v], lim);
        }
        for (let j = 0; j < after.length; j++) {
          const v = after[j];
          const lim = j === 0 ? c1 + gap * 0.5 + V[v].cs / 2 : xs[after[j - 1]] + sepOf(after[j - 1], v);
          xs[v] = Math.max(xs[v], lim);
        }
      }
    }
  }

  const thick = L.map((l) => Math.max(0, ...l.map((v) => V[v].as)));
  const ys = []; let y = 0;
  for (let r = 0; r < R; r++) { y = r === 0 ? thick[0] / 2 : y + thick[r - 1] / 2 + rankGap / 2 + thick[r] / 2; ys.push(y); }

  const toXY = (c, a) => {
    switch (opt.dir) {
      case 'BT': return { x: c, y: -a };
      case 'LR': return { x: a, y: c };
      case 'RL': return { x: -a, y: c };
      default: return { x: c, y: a };
    }
  };
  const P = V.map((v, i) => toXY(xs[i], ys[v.r]));
  const nodePos = nodes.map((_, x) => P[x]);
  const edgePts = edges.map((e, k) => {
    if (e.u === e.v) return null;
    const c = chains[k];
    if (!c) return [P[e.u], P[e.v]];
    const pts = c.ids.map((i) => P[i]);
    return c.rev ? pts.reverse() : pts;
  });
  const labelPos = edges.map((e, k) => {
    const c = chains[k];
    if (c) { const d = c.ids.find((i) => V[i].label === k); if (d != null) return P[d]; }
    if (e.u !== e.v && e.lw) return { x: (P[e.u].x + P[e.v].x) / 2, y: (P[e.u].y + P[e.v].y) / 2 };
    return null;
  });
  const axis = { TB: { x: 0, y: 1 }, BT: { x: 0, y: -1 }, LR: { x: 1, y: 0 }, RL: { x: -1, y: 0 } }[opt.dir];
  return { nodePos, edgePts, labelPos, axis, back: rev };
}

// 重み付きの単調（非減少）回帰。隣どうしの最小間隔を守りつつ、希望位置に最も近い並びを求める
function isotonic(t, w) {
  const blocks = [];
  for (let i = 0; i < t.length; i++) {
    blocks.push({ s: t[i] * w[i], w: w[i], n: 1 });
    while (blocks.length > 1) {
      const b = blocks[blocks.length - 1]; const a = blocks[blocks.length - 2];
      if (a.s / a.w <= b.s / b.w) break;
      a.s += b.s; a.w += b.w; a.n += b.n; blocks.pop();
    }
  }
  const out = [];
  for (const b of blocks) for (let k = 0; k < b.n; k++) out.push(b.s / b.w);
  return out;
}

// ================================================================ フローチャート: ノードの形

// 小さな記号の形。ラベルは書いたときだけ、形の下に出す
const SMALL_SHAPES = new Set(['fork', 'fcirc', 'smcirc', 'frcirc', 'hourglass', 'bolt', 'crosscirc']);
const OUTSIDE_LABEL = new Set([...SMALL_SHAPES, 'icon', 'image']);

// 線分 p→q と線分 a→b の交点（p→q 上の位置 t。交わらなければ null）
function segT(p, q, a, b) {
  const rx = q.x - p.x; const ry = q.y - p.y; const sx = b.x - a.x; const sy = b.y - a.y;
  const den = rx * sy - ry * sx;
  if (Math.abs(den) < 1e-9) return null;
  const t = ((a.x - p.x) * sy - (a.y - p.y) * sx) / den; const u = ((a.x - p.x) * ry - (a.y - p.y) * rx) / den;
  return t >= -1e-9 && t <= 1 + 1e-9 && u >= -1e-9 && u <= 1 + 1e-9 ? t : null;
}
// 輪郭（多角形）と線分 p→q の交点のうち、p にいちばん近いもの
function polyHit(poly, p, q) {
  let best = null;
  for (let i = 0; i < poly.length; i++) {
    const t = segT(p, q, poly[i], poly[(i + 1) % poly.length]);
    if (t != null && t > 1e-6 && (best == null || t < best)) best = t;
  }
  return best == null ? null : { x: p.x + (q.x - p.x) * best, y: p.y + (q.y - p.y) * best };
}
const rectPoly = (x0, y0, x1, y1) => [{ x: x0, y: y0 }, { x: x1, y: y0 }, { x: x1, y: y1 }, { x: x0, y: y1 }];
const ellipsePoly = (cx, cy, rx, ry, n = 32) => Array.from({ length: n }, (_, i) => ({ x: cx + rx * Math.cos((i / n) * 2 * Math.PI), y: cy + ry * Math.sin((i / n) * 2 * Math.PI) }));

// ノードの大きさ。tb はラベルの文字の塊、opt.pad は Mermaid の padding
function nodeSize(nd, tb, opt) {
  const horiz = opt.dir === 'LR' || opt.dir === 'RL';
  const p = opt.pad;
  const tw = tb.w + (p != null ? 2 * (p - 13) : 0); const th = tb.h + (p != null ? 2 * (p * 0.6 - 8) : 0);
  const h = th + 16;
  const meta = nd.meta || {};
  // 形の外にラベルを出すもの: 形の大きさ sw×sh と、ラベル
  const outside = (sw, sh) => {
    const has = tb.lines.length > 0;
    return { w: Math.max(sw, has ? tw + 8 : 0), h: sh + (has ? 6 + tb.h : 0), sw, sh, labelTop: meta.pos === 't' };
  };
  switch (nd.shape) {
    case 'classbox': return { w: nd.cb.w, h: nd.cb.h };
    case 'note': return { w: Math.max(tw + 30, 60), h: Math.max(th + 20, 36) };
    case 'diamond': { const bw = tw + 16; const bh = th + 8; return { w: Math.max(bw * 1.6, 60), h: Math.max(bh * 2.6, 44) }; }
    case 'circle': { const d = Math.max(Math.hypot(tw, th) + 14, 44); return { w: d, h: d }; }
    case 'dblcircle': { const d = Math.max(Math.hypot(tw, th) + 22, 52); return { w: d, h: d }; }
    case 'cylinder': case 'lincyl': { const w = Math.max(tw + 28, 56); const ry = Math.min(9, w * 0.12); return { w, h: h + ry * 2 + (nd.shape === 'lincyl' ? 6 : 0), ry }; }
    case 'stadium': return { w: Math.max(tw + 40, 60), h };
    case 'subroutine': return { w: Math.max(tw + 42, 66), h };
    case 'hexagon': { const dx = h * 0.45; return { w: Math.max(tw + 26 + dx * 2, 60), h, dx }; }
    case 'leanR': case 'leanL': case 'trap': case 'trapAlt': case 'asym': { const dx = h * 0.4; return { w: Math.max(tw + 26 + dx, 60), h, dx }; }
    case 'round': return { w: Math.max(tw + 28, 52), h };
    case 'card': return { w: Math.max(tw + 36, 60), h };
    case 'braceL': case 'braceR': return { w: Math.max(tw + 30, 50), h };
    case 'braces': return { w: Math.max(tw + 40, 56), h };
    case 'delay': return { w: Math.max(tw + 26 + h / 2, 60), h };
    case 'hcyl': case 'bowrect': { const rx = Math.min(h / 4, 10); return { w: Math.max(tw + 30 + rx * 2, 60), h, rx }; }
    case 'curvtrap': return { w: Math.max(tw + 30 + h * 0.55, 70), h };
    case 'divrect': return { w: Math.max(tw + 26, 60), h: h + 12 };
    case 'doc': case 'tagdoc': return { w: Math.max(tw + 26, 60), h: h + 10 };
    case 'lindoc': return { w: Math.max(tw + 36, 66), h: h + 10 };
    case 'docs': return { w: Math.max(tw + 34, 68), h: h + 18 };
    case 'tri': case 'fliptri': { const w = Math.max(tw * 1.8 + 30, 70); return { w, h: Math.max(th * 2 + 28, w * 0.55) }; }
    case 'winpane': return { w: Math.max(tw + 36, 60), h: h + 10 };
    case 'linrect': return { w: Math.max(tw + 36, 60), h };
    case 'notchpent': return { w: Math.max(tw + 46, 64), h };
    case 'slrect': return { w: Math.max(tw + 26, 60), h: h + 10 };
    case 'strect': return { w: Math.max(tw + 34, 64), h: h + 8 };
    case 'flag': return { w: Math.max(tw + 30, 64), h: h + 12 };
    case 'tagrect': return { w: Math.max(tw + 30, 60), h };
    case 'text': return { w: Math.max(tw + 10, 20), h: th + 8 };
    case 'fork': return outside(horiz ? 10 : 70, horiz ? 70 : 10);
    case 'fcirc': return outside(14, 14);
    case 'smcirc': return outside(16, 16);
    case 'frcirc': return outside(22, 22);
    case 'crosscirc': return outside(30, 30);
    case 'hourglass': return outside(30, 40);
    case 'bolt': return outside(26, 40);
    case 'icon': { const s = Math.min(Math.max(Number(meta.h) || 48, 16), 400); return outside(s, s); }
    case 'image': {
      const w = Number(meta.w) || Number(meta.h) || 80; const hh = Number(meta.h) || w;
      return outside(Math.min(Math.max(w, 8), 1200), Math.min(Math.max(hh, 8), 1200));
    }
    default: return { w: Math.max(tw + 26, 52), h };
  }
}

// ノードの輪郭（矢印の端を止める位置に使う）。x, y は中心
function nodeOutline(nd, x, y) {
  const { w, h } = nd; const l = x - w / 2; const t = y - h / 2; const r = l + w; const b = t + h; const dx = nd.dx || 0;
  const P = (pts) => pts.map(([px, py]) => ({ x: px, y: py }));
  switch (nd.shape) {
    case 'diamond': return P([[x, t], [r, y], [x, b], [l, y]]);
    case 'circle': case 'dblcircle': return ellipsePoly(x, y, w / 2, h / 2);
    case 'hexagon': return P([[l + dx, t], [r - dx, t], [r, y], [r - dx, b], [l + dx, b], [l, y]]);
    case 'leanR': return P([[l + dx, t], [r, t], [r - dx, b], [l, b]]);
    case 'leanL': return P([[l, t], [r - dx, t], [r, b], [l + dx, b]]);
    case 'trap': return P([[l + dx / 2, t], [r - dx / 2, t], [r, b], [l, b]]);
    case 'trapAlt': return P([[l, t], [r, t], [r - dx / 2, b], [l + dx / 2, b]]);
    case 'asym': return P([[l, t], [r, t], [r, b], [l, b], [l + dx, y]]);
    case 'tri': return P([[x, t], [r, b], [l, b]]);
    case 'fliptri': return P([[l, t], [r, t], [x, b]]);
    case 'card': return P([[l + 12, t], [r, t], [r, b], [l, b], [l, t + 12]]);
    case 'notchpent': return P([[l + 12, t], [r - 12, t], [r, t + 12], [r, b], [l, b], [l, t + 12]]);
    case 'slrect': return P([[l, t + 10], [r, t], [r, b], [l, b]]);
    case 'curvtrap': return P([[l + h * 0.3, t], [r - h * 0.25, t], [r, y], [r - h * 0.25, b], [l + h * 0.3, b], [l, y]]);
    case 'stadium': return [...ellipsePoly(r - h / 2, y, h / 2, h / 2, 16).filter((q) => q.x >= r - h / 2), ...ellipsePoly(l + h / 2, y, h / 2, h / 2, 16).filter((q) => q.x <= l + h / 2)]
      .sort((p1, p2) => Math.atan2(p1.y - y, p1.x - x) - Math.atan2(p2.y - y, p2.x - x));
    default: return rectPoly(l, t, r, b);
  }
}

function nodeSvg(nd, x, y, rough) {
  const st = nd.style || {};
  const sa = styleAttr({ fill: st.fill, stroke: st.stroke, 'stroke-width': st.width, 'stroke-dasharray': dashOf(st, '5 3'), 'stroke-dashoffset': st.dashOffset, animation: st.animation });
  const la = styleAttr({ stroke: st.stroke, 'stroke-width': st.width }); // 中の線（塗りなし）
  const sol = styleAttr({ fill: st.stroke || st.fill, stroke: st.stroke });
  const { w, h } = nd; let l = x - w / 2; let t = y - h / 2; let r = l + w; let b = t + h;
  const dx = nd.dx || 0;
  const poly = (pts) => `<polygon class="jp-uml-node" points="${pts.map((p) => p.map(f1).join(',')).join(' ')}"${sa}/>`;
  const path = (d, cls = 'jp-uml-node', a = sa) => `<path class="${cls}" d="${d}"${a}/>`;
  const line = (d) => path(d, 'jp-uml-node-line', la);
  const rect = (rx, x0 = l, y0 = t, ww = w, hh = h) => `<rect class="jp-uml-node" x="${f1(x0)}" y="${f1(y0)}" width="${f1(ww)}" height="${f1(hh)}" rx="${f1(rx)}"${sa}/>`;
  const F = (n) => f1(n);
  // 書類の形（下辺が波打つ）
  const docPath = (x0, y0, x1, y1) => { const W = x1 - x0; const a = 5; return `M${F(x0)},${F(y0)} H${F(x1)} V${F(y1 - a)} Q${F(x1 - W / 4)},${F(y1 - 3 * a)} ${F(x1 - W / 2)},${F(y1 - a)} T${F(x0)},${F(y1 - a)} Z`; };
  let shape = ''; let tx = x; let ty = y;
  // 形の外にラベルを出す形では、形を上（pos: t なら下）に寄せる
  if (OUTSIDE_LABEL.has(nd.shape)) {
    const sw = nd.sw; const sh = nd.sh; const has = nd.lines.length > 0;
    const sy = has ? (nd.labelTop ? b - sh / 2 : t + sh / 2) : y;
    ty = has ? (nd.labelTop ? t + (h - sh - 6) / 2 : b - (h - sh - 6) / 2) : y;
    l = x - sw / 2; r = x + sw / 2; t = sy - sh / 2; b = sy + sh / 2;
    const cx = x; const cy = sy;
    switch (nd.shape) {
      case 'fork': shape = `<rect class="jp-uml-node-solid" x="${F(l)}" y="${F(t)}" width="${F(sw)}" height="${F(sh)}" rx="2"${sol}/>`; break;
      case 'fcirc': shape = `<circle class="jp-uml-node-solid" cx="${F(cx)}" cy="${F(cy)}" r="${F(sw / 2)}"${sol}/>`; break;
      case 'smcirc': shape = `<circle class="jp-uml-node-solid" cx="${F(cx)}" cy="${F(cy)}" r="${F(sw / 2)}"${sol}/>`; break;
      case 'frcirc': shape = `<circle class="jp-uml-node" cx="${F(cx)}" cy="${F(cy)}" r="${F(sw / 2)}"${sa}/><circle class="jp-uml-node-solid" cx="${F(cx)}" cy="${F(cy)}" r="${F(sw / 2 - 5)}"${sol}/>`; break;
      case 'crosscirc': {
        const rr = sw / 2; const k = rr * 0.707;
        shape = `<circle class="jp-uml-node" cx="${F(cx)}" cy="${F(cy)}" r="${F(rr)}"${sa}/>` + line(`M${F(cx - k)},${F(cy - k)} L${F(cx + k)},${F(cy + k)} M${F(cx + k)},${F(cy - k)} L${F(cx - k)},${F(cy + k)}`);
        break;
      }
      case 'hourglass': shape = poly([[l, t], [r, t], [l, b], [r, b]]); break;
      case 'bolt': shape = poly([[l + sw * 0.6, t], [l + sw * 0.15, cy + 2], [cx, cy + 2], [l + sw * 0.4, b], [r - sw * 0.15, cy - 2], [cx, cy - 2]]); break;
      case 'icon': {
        const form = (nd.meta || {}).form;
        const fr = form === 'circle' ? `<circle class="jp-uml-node" cx="${F(cx)}" cy="${F(cy)}" r="${F(sw / 2)}"${sa}/>`
          : form === 'square' || form === 'rounded' ? `<rect class="jp-uml-node" x="${F(l)}" y="${F(t)}" width="${F(sw)}" height="${F(sh)}" rx="${form === 'rounded' ? F(sw * 0.15) : 0}"${sa}/>` : '';
        const is = fr ? sw * 0.62 : sw;
        shape = fr + iconSvg((nd.meta || {}).icon, cx - is / 2, cy - is / 2, is, st.stroke || null);
        break;
      }
      case 'image': {
        const m = nd.meta || {};
        shape = `<image href="${esc(m.img)}" x="${F(l)}" y="${F(t)}" width="${F(sw)}" height="${F(sh)}" preserveAspectRatio="${m.constraint === 'on' ? 'xMidYMid meet' : 'none'}"/>`;
        break;
      }
      default: break;
    }
  } else {
    switch (nd.shape) {
      case 'diamond': shape = poly([[x, t], [r, y], [x, b], [l, y]]); break;
      case 'circle': shape = `<circle class="jp-uml-node" cx="${F(x)}" cy="${F(y)}" r="${F(w / 2)}"${sa}/>`; break;
      case 'dblcircle': shape = `<circle class="jp-uml-node" cx="${F(x)}" cy="${F(y)}" r="${F(w / 2)}"${sa}/><circle class="jp-uml-node-line" cx="${F(x)}" cy="${F(y)}" r="${F(w / 2 - 4)}"${la}/>`; break;
      case 'cylinder': case 'lincyl': {
        const ry = nd.ry;
        shape = path(`M${F(l)},${F(t + ry)} A${F(w / 2)},${F(ry)} 0 0 1 ${F(r)},${F(t + ry)} V${F(b - ry)} A${F(w / 2)},${F(ry)} 0 0 1 ${F(l)},${F(b - ry)} Z`)
          + line(`M${F(l)},${F(t + ry)} A${F(w / 2)},${F(ry)} 0 0 0 ${F(r)},${F(t + ry)}`)
          + (nd.shape === 'lincyl' ? line(`M${F(l)},${F(t + ry + 6)} A${F(w / 2)},${F(ry)} 0 0 0 ${F(r)},${F(t + ry + 6)}`) : '');
        ty = y + ry / 2 + (nd.shape === 'lincyl' ? 3 : 0);
        break;
      }
      case 'stadium': shape = rect(h / 2); break;
      case 'round': shape = rect(8); break;
      case 'subroutine': shape = rect(0) + line(`M${F(l + 8)},${F(t)} V${F(b)} M${F(r - 8)},${F(t)} V${F(b)}`); break;
      case 'hexagon': shape = poly([[l + dx, t], [r - dx, t], [r, y], [r - dx, b], [l + dx, b], [l, y]]); break;
      case 'leanR': shape = poly([[l + dx, t], [r, t], [r - dx, b], [l, b]]); break;
      case 'leanL': shape = poly([[l, t], [r - dx, t], [r, b], [l + dx, b]]); break;
      case 'trap': shape = poly([[l + dx / 2, t], [r - dx / 2, t], [r, b], [l, b]]); break;
      case 'trapAlt': shape = poly([[l, t], [r, t], [r - dx / 2, b], [l + dx / 2, b]]); break;
      case 'asym': shape = poly([[l, t], [r, t], [r, b], [l, b], [l + dx, y]]); tx = x + dx / 2; break;
      case 'card': shape = poly([[l + 12, t], [r, t], [r, b], [l, b], [l, t + 12]]); tx = x + 3; break;
      case 'notchpent': shape = poly([[l + 12, t], [r - 12, t], [r, t + 12], [r, b], [l, b], [l, t + 12]]); break;
      case 'slrect': shape = poly([[l, t + 10], [r, t], [r, b], [l, b]]); ty = y + 5; break;
      case 'tri': shape = poly([[x, t], [r, b], [l, b]]); ty = t + h * 0.68; break;
      case 'fliptri': shape = poly([[l, t], [r, t], [x, b]]); ty = t + h * 0.32; break;
      case 'braceL': case 'braceR': case 'braces': {
        const br = (x0, s) => line(`M${F(x0 + s * 8)},${F(t)} Q${F(x0)},${F(t)} ${F(x0)},${F(t + 8)} V${F(y - 6)} Q${F(x0)},${F(y)} ${F(x0 - s * 6)},${F(y)} Q${F(x0)},${F(y)} ${F(x0)},${F(y + 6)} V${F(b - 8)} Q${F(x0)},${F(b)} ${F(x0 + s * 8)},${F(b)}`);
        shape = `<rect x="${F(l)}" y="${F(t)}" width="${F(w)}" height="${F(h)}" fill="transparent" stroke="none"/>`
          + (nd.shape !== 'braceR' ? br(l + 6, 1) : '') + (nd.shape !== 'braceL' ? br(r - 6, -1) : '');
        break;
      }
      case 'delay': shape = path(`M${F(l)},${F(t)} H${F(r - h / 2)} A${F(h / 2)},${F(h / 2)} 0 0 1 ${F(r - h / 2)},${F(b)} H${F(l)} Z`); tx = x - h / 8; break;
      case 'hcyl': {
        const rx = nd.rx;
        shape = path(`M${F(l + rx)},${F(t)} H${F(r - rx)} A${F(rx)},${F(h / 2)} 0 0 1 ${F(r - rx)},${F(b)} H${F(l + rx)} A${F(rx)},${F(h / 2)} 0 0 1 ${F(l + rx)},${F(t)} Z`)
          + line(`M${F(r - rx)},${F(t)} A${F(rx)},${F(h / 2)} 0 0 0 ${F(r - rx)},${F(b)}`);
        tx = x - rx / 2;
        break;
      }
      case 'bowrect': {
        const rx = nd.rx;
        shape = path(`M${F(l + rx)},${F(t)} H${F(r)} A${F(rx)},${F(h / 2)} 0 0 0 ${F(r)},${F(b)} H${F(l + rx)} A${F(rx)},${F(h / 2)} 0 0 1 ${F(l + rx)},${F(t)} Z`);
        break;
      }
      case 'curvtrap': shape = path(`M${F(l + h * 0.3)},${F(t)} H${F(r - h * 0.25)} A${F(h * 0.25)},${F(h / 2)} 0 0 1 ${F(r - h * 0.25)},${F(b)} H${F(l + h * 0.3)} L${F(l)},${F(y)} Z`); tx = x + h * 0.03; break;
      case 'divrect': shape = rect(0) + line(`M${F(l)},${F(t + 12)} H${F(r)}`); ty = y + 6; break;
      case 'doc': case 'tagdoc': case 'lindoc': {
        shape = path(docPath(l, t, r, b));
        if (nd.shape === 'lindoc') { shape += line(`M${F(l + 10)},${F(t)} V${F(b - 4)}`); tx = x + 5; }
        if (nd.shape === 'tagdoc') shape += path(`M${F(r - 14)},${F(b - 7)} L${F(r)},${F(b - 7 - 10)} V${F(b - 7)} Z`, 'jp-uml-node-solid', sol);
        ty = y - 4;
        break;
      }
      case 'docs': {
        shape = path(docPath(l + 8, t, r, b - 8)) + path(docPath(l + 4, t + 4, r - 4, b - 4)) + path(docPath(l, t + 8, r - 8, b));
        tx = x - 4; ty = y;
        break;
      }
      case 'winpane': shape = rect(0) + line(`M${F(l + 10)},${F(t)} V${F(b)} M${F(l)},${F(t + 10)} H${F(r)}`); tx = x + 5; ty = y + 5; break;
      case 'linrect': shape = rect(0) + line(`M${F(l + 10)},${F(t)} V${F(b)}`); tx = x + 5; break;
      case 'strect': shape = rect(0, l + 8, t, w - 8, h - 8) + rect(0, l + 4, t + 4, w - 8, h - 8) + rect(0, l, t + 8, w - 8, h - 8); tx = x - 4; ty = y + 4; break;
      case 'flag': {
        const a = 6;
        shape = path(`M${F(l)},${F(t + a)} C${F(l + w * 0.25)},${F(t - a)} ${F(l + w * 0.25)},${F(t + a * 2.5)} ${F(x)},${F(t + a)} S${F(r - w * 0.25)},${F(t - a)} ${F(r)},${F(t + a)} V${F(b - a)} C${F(r - w * 0.25)},${F(b + a)} ${F(r - w * 0.25)},${F(b - a * 2.5)} ${F(x)},${F(b - a)} S${F(l + w * 0.25)},${F(b + a)} ${F(l)},${F(b - a)} Z`);
        break;
      }
      case 'tagrect': shape = rect(0) + path(`M${F(r - 14)},${F(b)} L${F(r)},${F(b - 14)} V${F(b)} Z`, 'jp-uml-node-solid', sol); break;
      case 'text': shape = ''; break;
      case 'classbox': {
        // クラス図の箱: 名前（と «注釈»）、属性、操作の3段
        const cb = nd.cb; const ts = st.text ? { text: st.text } : {};
        shape = rect(2);
        let yy = t + 8;
        for (const a of cb.annot) { shape += textSvg([a], x, yy + cb.alh / 2, { ...ts, fontSize: FS - 2 }); yy += cb.alh; }
        shape += textSvg([cb.name], x, yy + LH / 2, { ...ts, bold: true, italic: cb.abstract });
        yy = t + cb.hH;
        const row = (list) => {
          if (!list) return;
          shape += line(`M${F(l)},${F(yy)} H${F(r)}`);
          let y2 = yy + 5;
          for (const m of list.items) {
            if (m.cells) {
              // ER図の属性: 列をそろえる。主キー（PK）の名前は太字、説明は薄く
              let xx = l + 12;
              m.cells.forEach((c, ci) => {
                if (c) shape += ci === 3 ? `<g class="jp-uml-er-note">${textSvg([c], xx, y2 + LH / 2, ts, 'start')}</g>` : textSvg([c], xx, y2 + LH / 2, { ...ts, bold: ci === 1 && m.key || ci === 2 }, 'start');
                xx += list.colW[ci] + list.gaps[ci];
              });
            } else shape += textSvg([m.text], l + 10, y2 + LH / 2, { ...ts, italic: m.italic, deco: m.underline ? 'underline' : null }, 'start');
            y2 += LH;
          }
          yy += list.h;
        };
        row(cb.attrs); row(cb.methods);
        break;
      }
      case 'note': {
        const k = 10;
        shape = `<path class="jp-uml-label-mask" d="M${F(l)},${F(t)} H${F(r - k)} L${F(r)},${F(t + k)} V${F(b)} H${F(l)} Z"/>` + path(`M${F(l)},${F(t)} H${F(r - k)} L${F(r)},${F(t + k)} V${F(b)} H${F(l)} Z`, 'jp-uml-note', sa) + path(`M${F(r - k)},${F(t)} V${F(t + k)} H${F(r)}`, 'jp-uml-note', sa);
        break;
      }
      default: shape = rect(2);
    }
  }
  const op = st.opacity != null ? ` opacity="${st.opacity}"` : '';
  const body = rough && shape ? `<g filter="url(#${rough})">${shape}</g>` : shape;
  return `<g class="jp-uml-n"${op}>${body}${nd.lines.length ? textSvg(nd.lines, tx, ty, st) : ''}</g>`;
}

// 矢印の上の文字には、いつも蛍光ペンのようなハイライトを敷く。
// 下に背景色の四角（後ろの線を隠す）、その上に半透明のハイライト。色を付けた矢印は、その色のハイライトにする
function hiliteSvg(x, y, w, h, st) {
  const c = st && /^#[0-9a-f]{6}$/i.test(st.stroke || '') ? `${st.stroke}40` : null;
  const box = `x="${f1(x)}" y="${f1(y)}" width="${f1(w)}" height="${f1(h)}" rx="3"`;
  return `<rect class="jp-uml-label-mask" ${box}/><rect class="jp-uml-label-bg" ${box}${styleAttr({ fill: c })}/>`;
}
function labelSvg(lines, w, h, p, st) {
  const ts = st ? { text: st.text, fontSize: st.fontSize, bold: st.bold, italic: st.italic } : null;
  return hiliteSvg(p.x - w / 2, p.y - h / 2, w, h, st) + textSvg(lines, p.x, p.y, ts);
}

let ROUGH_SEQ = 0;

function renderFlow(model, measure) {
  const warnings = model.warnings;
  const mo = model.opt;
  const depth = Math.max(0, ...[...model.clusters.keys()].map((c) => clusterPath(model, c).length));
  const opt = {
    dir: model.dir, gap: mo.gap || 36, rankGap: (mo.rankGap || 56) + depth * 16,
    wrap: mo.wrap || 14 * FS, pad: mo.pad,
  };
  const rough = model.view && model.view.look === 'handDrawn' ? `jp-uml-rough-${++ROUGH_SEQ}` : null;
  const ids = [...model.nodes.keys()];
  const index = new Map(ids.map((id, i) => [id, i]));
  const defaultNode = model.classDefs.default;
  const N = ids.map((id) => {
    const nd = model.nodes.get(id);
    const style = resolveStyle(model, nd.classes, nd.style, nd.line, warnings, defaultNode);
    const hide = SMALL_SHAPES.has(nd.shape) && !nd.explicitLabel;
    const tb = hide || nd.shape === 'classbox' ? { lines: [], w: 0, h: 0 } : textBlock(nd.label, opt.wrap, measure, style.fontSize || FS);
    const base = { ...nd, style, lines: tb.lines, cl: clusterPath(model, nd.cluster), cb: nd.shape === 'classbox' ? classLayout(nd, measure) : null };
    return { ...base, ...nodeSize(base, tb, opt) };
  });
  const linkOf = new Map(model.links.map((l) => [l.id, l]));
  const horiz = opt.dir === 'LR' || opt.dir === 'RL';
  const linkDefault = Object.assign({}, ...model.linkStyles.filter((l) => l.which === 'default').map((l) => l.st));
  const defaultCurve = model.linkStyles.filter((l) => l.which === 'default' && l.curve).map((l) => l.curve).pop() || mo.curve;
  // 条件分岐（ひし形）から2本の線が出ていてラベルがないときは、「はい」「いいえ」を自動で付ける（jp_uml の拡張）
  // 「はい」は先へ進む最初の線（真下へ出す線）、「いいえ」はもう1本。片方だけ書いてあれば、もう片方を補う
  const autoLabel = new Map();
  if (mo.yesNo !== false) {
    const pair = typeof mo.yesNo === 'string' && mo.yesNo.includes('/') ? mo.yesNo.split('/').map((x) => x.trim()) : ['はい', 'いいえ'];
    const adj = new Map();
    model.edges.forEach((e) => { if (!adj.has(e.from)) adj.set(e.from, []); adj.get(e.from).push(e.to); });
    const reachesId = (a, b) => { const seen = new Set([a]); const q = [a]; while (q.length) { const x = q.shift(); if (x === b) return true; for (const y of adj.get(x) || []) if (!seen.has(y)) { seen.add(y); q.push(y); } } return false; };
    for (const nd of model.nodes.values()) {
      if (nd.shape !== 'diamond') continue;
      const outs = model.edges.map((e, k) => k).filter((k) => model.edges[k].from === nd.id && model.edges[k].to !== nd.id && !model.edges[k].invisible);
      if (outs.length !== 2) continue;
      const has = outs.map((k) => (model.edges[k].label ? plainText(model.edges[k].label).trim() : ''));
      if (has[0] && has[1]) continue;
      if (!has[0] && !has[1]) {
        const yes = outs.find((k) => !reachesId(model.edges[k].to, nd.id)) ?? outs[0];
        for (const k of outs) autoLabel.set(k, k === yes ? pair[0] : pair[1]);
      } else {
        const known = has[0] || has[1]; const other = has[0] ? outs[1] : outs[0];
        if (known === pair[0]) autoLabel.set(other, pair[1]); else if (known === pair[1]) autoLabel.set(other, pair[0]);
      }
    }
  }
  const Ed = model.edges.map((e0, k) => {
    const e = autoLabel.has(k) ? { ...e0, label: autoLabel.get(k) } : e0;
    const mine = model.linkStyles.filter((l) => Array.isArray(l.which) && l.which.includes(k));
    const own = Object.assign({}, ...mine.map((l) => l.st));
    const style = resolveStyle(model, e.classes, own, e.lineNo, warnings, linkDefault);
    const tb = e.label && !e.invisible ? textBlock(e.label, Number.isFinite(opt.wrap) ? 10 * FS : Infinity, measure, style.fontSize || FS) : null;
    const meta = e.meta || {};
    const ownCurve = curveOf(meta.curve, e.lineNo, warnings) || mine.filter((l) => l.curve).map((l) => l.curve).pop() || defaultCurve;
    const curve = ownCurve || 'basis';
    const anim = meta.animate === 'true' || meta.animate === true ? (meta.animation === 'slow' ? 'slow' : 'fast') : meta.animation === 'fast' || meta.animation === 'slow' ? meta.animation : null;
    return { ...e, style, curve, curveSet: !!ownCurve, anim, u: index.get(e.from), v: index.get(e.to), lines: tb && tb.lines, lw: tb ? tb.w + 10 : 0, lh: tb ? tb.h + 4 : 0 };
  });
  for (const l of model.linkStyles) {
    if (Array.isArray(l.which)) for (const k of l.which) if (k >= Ed.length) warnings.push(`${l.ln}行目: linkStyle ${k} の矢印がありません（矢印は 0〜${Ed.length - 1}）`);
  }

  // ---------------------------------------------------------------- 別の向きで並べる subgraph（direction）
  // 中のノードが外とつながっていても、subgraph に書いた向きを優先して中を並べる（Mermaid では無視されるが、jp_uml では使う）
  const inCl = (i, cid) => N[i].cl.includes(cid);
  const collapsed = new Set(); const dirOf = new Map([[null, opt.dir]]);
  const byDepth = [...model.clusters.values()].sort((a, b) => clusterPath(model, a.id).length - clusterPath(model, b.id).length);
  for (const c of byDepth) {
    if (!c.dir) continue;
    let owner = null;
    for (const p of clusterPath(model, c.parent)) if (collapsed.has(p)) owner = p;
    if (c.dir !== dirOf.get(owner)) { collapsed.add(c.id); dirOf.set(c.id, c.dir); }
  }
  // 配置の単位（items）: ノードと、別に並べる subgraph のかたまり
  const items = N.map((nd) => ({ w: nd.w, h: nd.h, shape: nd.shape, cl: nd.cl }));
  const pseudoOf = new Map();
  for (const cid of collapsed) { pseudoOf.set(cid, items.length); items.push({ cluster: cid, w: 0, h: 0, shape: 'pseudo', cl: clusterPath(model, model.clusters.get(cid).parent) }); }
  const ownerOf = (i) => { const p = items[i].cl; for (let j = p.length - 1; j >= 0; j--) if (collapsed.has(p[j])) return p[j]; return null; };
  const chainOf = (i) => { const ch = []; for (let x = i, n = 0; n < 100; n++) { const o = ownerOf(x); ch.push(o); if (o === null) break; x = pseudoOf.get(o); } return ch; };
  const repIn = (i, S) => { for (let x = i, n = 0; n < 100; n++) { const o = ownerOf(x); if (o === S) return x; if (o === null) return -1; x = pseudoOf.get(o); } return -1; };
  // 矢印ごとに、どのかたまりの中で配置するか（両端を含むいちばん内側）
  const scopeEdges = new Map();
  Ed.forEach((e, k) => {
    const cu = chainOf(e.u); const cv = chainOf(e.v);
    const S = cu.find((s) => cv.includes(s)) ?? null;
    e.scope = S; e.lu = repIn(e.u, S); e.lv = repIn(e.v, S);
    if (!scopeEdges.has(S)) scopeEdges.set(S, []);
    scopeEdges.get(S).push(k);
  });
  const isTopReal = (k) => { const e = Ed[k]; return e.scope === null && e.lu < N.length && e.lv < N.length && !e.toCl && !e.fromCl; };

  // ---------------------------------------------------------------- 条件分岐・合流（全体の向きで並べる部分だけ）
  const topIts = items.map((_, i) => i).filter((i) => ownerOf(i) === null);
  const topLoc = new Map(topIts.map((i, j) => [i, j]));
  const topKs = scopeEdges.get(null) || [];
  const topBack = backEdges(topIts.length, topKs.map((k) => ({ u: topLoc.get(Ed[k].lu), v: topLoc.get(Ed[k].lv) })));
  const back = new Array(Ed.length).fill(false);
  topKs.forEach((k, j) => { back[k] = topBack[j]; });
  const reaches = (from, to) => {
    const seen = new Set([from]); const q = [from];
    while (q.length) {
      const x = q.shift();
      if (x === to) return true;
      for (const k of topKs) { const e = Ed[k]; if (e.lu === x && !seen.has(e.lv)) { seen.add(e.lv); q.push(e.lv); } }
    }
    return false;
  };
  const branch = new Map(); // 矢印の番号 → { role: 'straight' | 'side', d: ひし形のノード番号 }
  N.forEach((nd, i) => {
    if (nd.shape !== 'diamond' || ownerOf(i) !== null) return;
    const outs = [];
    Ed.forEach((e, k) => { if (e.u === i && e.v !== i && !e.invisible) outs.push(k); });
    if (outs.length < 2 || outs.length > 3 || !outs.every(isTopReal)) return;
    const main = outs.find((k) => !reaches(Ed[k].v, i)) ?? outs[0];
    const sides = outs.filter((k) => k !== main);
    outs.forEach((k) => branch.set(k, k === main ? { role: 'straight', d: i } : { role: 'side', d: i, pref: sides.length === 1 ? 1 : sides.indexOf(k) ? 1 : -1 }));
  });
  const inc = items.map(() => []); const outN = items.map(() => 0);
  topKs.forEach((k) => { const e = Ed[k]; if (!e.invisible && e.lu !== e.lv && !back[k]) { inc[e.lv].push(k); outN[e.lu]++; } });
  const roleOf = (k) => {
    for (let j = k, n = 0; n <= items.length; n++) {
      if (branch.has(j)) return branch.get(j).role;
      const x = Ed[j].lu;
      if (inc[x].length !== 1) return null;
      j = inc[x][0];
    }
    return null;
  };
  const merge = new Map(); // 矢印の番号 → 'main'（本線）| 'join'（本線に合流する線）
  items.forEach((_, t) => {
    if (t >= N.length || inc[t].length < 2 || !inc[t].every(isTopReal)) return;
    const roles = inc[t].map(roleOf);
    const mi = roles.indexOf('straight');
    if (mi < 0 || !roles.includes('side')) return;
    inc[t].forEach((k, i) => merge.set(k, i === mi ? 'main' : 'join'));
  });
  const simple = (k) => { const e = Ed[k]; return !e.invisible && e.lu !== e.lv && !back[k] && outN[e.lu] === 1 && inc[e.lv].length === 1; };

  // ---------------------------------------------------------------- 配置（内側のかたまりから順に）
  const res = new Map();
  const memberIts = (cid, S) => [...new Set(N.map((_, i) => i).filter((i) => inCl(i, cid)).map((i) => repIn(i, S)).filter((x) => x >= 0))];
  const reachLocal = (edges, n) => { const adj = Array.from({ length: n }, () => []); edges.forEach((e) => { if (e.u !== e.v) adj[e.u].push(e.v); }); return (a, b) => { const seen = new Set([a]); const q = [a]; while (q.length) { const x = q.shift(); if (x === b) return true; for (const y of adj[x]) if (!seen.has(y)) { seen.add(y); q.push(y); } } return false; }; };
  const layoutScope = (S) => {
    const its = items.map((_, i) => i).filter((i) => ownerOf(i) === S);
    for (const i of its) {
      if (!items[i].cluster) continue;
      const r = layoutScope(items[i].cluster);
      items[i].w = r.bw + CPAD * 2; items[i].h = r.bh + CPAD * 2 + CTITLE;
    }
    const loc = new Map(its.map((i, j) => [i, j]));
    const relCl = (i) => { const p = items[i].cl; const at = S ? p.indexOf(S) : -1; return p.slice(at + 1); };
    const ks = scopeEdges.get(S) || [];
    const top = S === null;
    const ledges = ks.map((k) => {
      const e = Ed[k]; const b = { len: e.len, lw: e.lw, lh: e.lh, u: loc.get(e.lu), v: loc.get(e.lv) };
      if (!top) return b;
      if (branch.has(k)) return { ...b, lw: 0, lh: 0, straight: branch.get(k).role === 'straight', side: branch.get(k).pref };
      return merge.get(k) === 'main' || simple(k) ? { ...b, straight: true } : b;
    });
    // subgraph への矢印: 枠の外のノードが、subgraph 全体の上（下）に来るように段だけそろえる
    const extras = []; const reach = reachLocal(ledges, its.length);
    ks.forEach((k, j) => {
      const e = Ed[k]; const le = ledges[j];
      if (e.toCl && !collapsed.has(e.toCl)) for (const m of memberIts(e.toCl, S)) { const v = loc.get(m); if (v != null && v !== le.u && !reach(v, le.u)) extras.push({ u: le.u, v, len: e.len }); }
      if (e.fromCl && !collapsed.has(e.fromCl)) for (const m of memberIts(e.fromCl, S)) { const u = loc.get(m); if (u != null && u !== le.v && !reach(le.v, u)) extras.push({ u, v: le.v, len: e.len }); }
    });
    const lsames = model.sames.map((g) => g.ids.map((id) => index.get(id))).filter((g) => g.every((i) => ownerOf(i) === S)).map((g) => g.map((i) => loc.get(i)));
    const lay = layoutFlow(its.map((i) => ({ w: items[i].w, h: items[i].h, cl: relCl(i) })), ledges, lsames, { ...opt, dir: dirOf.get(S), keepBack: !top }, warnings, extras);
    // かたまりの大きさ（ノード・矢印・ラベル・中の subgraph の余白を含む）
    const bb = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
    const g = (x, y, hw = 0, hh = 0, top0 = 0) => { bb.x0 = Math.min(bb.x0, x - hw); bb.x1 = Math.max(bb.x1, x + hw); bb.y0 = Math.min(bb.y0, y - hh - top0); bb.y1 = Math.max(bb.y1, y + hh); };
    its.forEach((i, j) => { const d = relCl(i).length; const p = lay.nodePos[j]; g(p.x, p.y, items[i].w / 2 + d * CPAD, items[i].h / 2 + d * CPAD, d * CTITLE); });
    lay.edgePts.forEach((pts) => pts && pts.forEach((p) => g(p.x, p.y)));
    ks.forEach((k, j) => { const p = lay.labelPos[j]; if (p && Ed[k].lines) g(p.x, p.y, Ed[k].lw / 2, Ed[k].lh / 2); });
    if (bb.x0 === Infinity) { bb.x0 = bb.y0 = 0; bb.x1 = bb.y1 = 20; }
    const r = { its, ks, lay, bw: bb.x1 - bb.x0, bh: bb.y1 - bb.y0, cx: (bb.x0 + bb.x1) / 2, cy: (bb.y0 + bb.y1) / 2 };
    res.set(S, r);
    return r;
  };
  layoutScope(null);
  const clPorts = new Map();
  const P = new Array(items.length); const EP = new Array(Ed.length).fill(null); const LP = new Array(Ed.length).fill(null);
  const AX = new Array(Ed.length); const BACKL = new Array(Ed.length).fill(false);
  const placeScope = (S, dx, dy) => {
    const r = res.get(S);
    const mv = (p) => p && { x: p.x + dx, y: p.y + dy };
    r.its.forEach((i, j) => { P[i] = mv(r.lay.nodePos[j]); });
    r.ks.forEach((k, j) => { EP[k] = r.lay.edgePts[j] && r.lay.edgePts[j].map(mv); LP[k] = mv(r.lay.labelPos[j]); AX[k] = r.lay.axis; BACKL[k] = r.lay.back[j]; });
    for (const i of r.its) if (items[i].cluster) { const c = res.get(items[i].cluster); placeScope(items[i].cluster, P[i].x - c.cx, P[i].y + CTITLE / 2 - c.cy); }
  };
  placeScope(null, 0, 0);
  const A = res.get(null).lay.axis;

  // ---------------------------------------------------------------- 描画の準備
  const parts = []; const labels = []; const edgeParts = [];
  const box = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
  const grow = (x, y, hw = 0, hh = 0) => {
    box.x0 = Math.min(box.x0, x - hw); box.x1 = Math.max(box.x1, x + hw);
    box.y0 = Math.min(box.y0, y - hh); box.y1 = Math.max(box.y1, y + hh);
  };
  N.forEach((nd, i) => grow(P[i].x, P[i].y, nd.w / 2, nd.h / 2));
  const itemPoly = (i) => (i < N.length ? nodeOutline(N[i], P[i].x, P[i].y) : rectPoly(P[i].x - items[i].w / 2, P[i].y - items[i].h / 2, P[i].x + items[i].w / 2, P[i].y + items[i].h / 2));

  // subgraph の枠（内側から順に大きさを決める）。別に並べたものは、そのかたまりの大きさそのまま
  const cboxes = new Map();
  const clusterBox = (cid) => {
    if (cboxes.has(cid)) return cboxes.get(cid);
    if (collapsed.has(cid)) {
      const i = pseudoOf.get(cid); const it = items[i];
      const rb = { x0: P[i].x - it.w / 2, x1: P[i].x + it.w / 2, y0: P[i].y - it.h / 2, y1: P[i].y + it.h / 2 };
      cboxes.set(cid, rb);
      return rb;
    }
    const b = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
    N.forEach((nd, i) => {
      if (nd.cluster !== cid) return;
      b.x0 = Math.min(b.x0, P[i].x - nd.w / 2); b.x1 = Math.max(b.x1, P[i].x + nd.w / 2);
      b.y0 = Math.min(b.y0, P[i].y - nd.h / 2); b.y1 = Math.max(b.y1, P[i].y + nd.h / 2);
    });
    for (const c of model.clusters.values()) {
      if (c.parent !== cid) continue;
      const cb = clusterBox(c.id);
      if (!cb) continue;
      b.x0 = Math.min(b.x0, cb.x0); b.x1 = Math.max(b.x1, cb.x1); b.y0 = Math.min(b.y0, cb.y0); b.y1 = Math.max(b.y1, cb.y1);
    }
    const r = b.x0 === Infinity ? null : { x0: b.x0 - CPAD, x1: b.x1 + CPAD, y0: b.y0 - CPAD - CTITLE, y1: b.y1 + CPAD };
    cboxes.set(cid, r);
    return r;
  };
  const clusterSvg = [];
  for (const c of byDepth) {
    const b = clusterBox(c.id);
    if (!b) continue;
    const st = resolveStyle(model, c.classes, c.style, c.line, warnings);
    clusterSvg.push(`<rect class="jp-uml-cluster" x="${f1(b.x0)}" y="${f1(b.y0)}" width="${f1(b.x1 - b.x0)}" height="${f1(b.y1 - b.y0)}" rx="4"${styleAttr({ fill: st.fill, stroke: st.stroke, 'stroke-width': st.width, 'stroke-dasharray': dashOf(st, '6 4') })}/>`);
    if (c.title) clusterSvg.push(textSvg([c.title], (b.x0 + b.x1) / 2, b.y0 + CTITLE / 2 + 3, Object.assign({ bold: true }, st.text ? { text: st.text } : {}, st.fontSize ? { fontSize: st.fontSize } : {})));
    grow(b.x0, b.y0); grow(b.x1, b.y1);
  }

  // 向きによらず扱えるよう、c（段の中の横方向）と a（段が進む方向）の座標に直して経路を作る
  const Cv = horiz ? { x: 0, y: 1 } : { x: 1, y: 0 };
  const toCA = (p) => ({ c: p.x * Cv.x + p.y * Cv.y, a: p.x * A.x + p.y * A.y });
  const fromCA = (q) => ({ x: Cv.x * q.c + A.x * q.a, y: Cv.y * q.c + A.y * q.a });
  const nodeCA = (i) => ({ ...toCA(P[i]), hc: (horiz ? items[i].h : items[i].w) / 2, ha: (horiz ? items[i].w : items[i].h) / 2 });
  const sideOf = new Map(); const sidesByDiamond = new Map();
  for (const [k, b] of branch) {
    if (b.role !== 'side') continue;
    if (!sidesByDiamond.has(b.d)) sidesByDiamond.set(b.d, []);
    sidesByDiamond.get(b.d).push(k);
  }
  for (const [d, ks] of sidesByDiamond) {
    const dc = nodeCA(d).c;
    if (ks.length === 1) { const tc = nodeCA(Ed[ks[0]].v).c; sideOf.set(ks[0], tc < dc - nodeCA(d).hc ? -1 : tc > dc + nodeCA(d).hc ? 1 : branch.get(ks[0]).pref); }
    else { const s = ks.slice().sort((p, q) => nodeCA(Ed[p].v).c - nodeCA(Ed[q].v).c); sideOf.set(s[0], -1); sideOf.set(s[1], 1); }
  }
  // 直角の線が通れるかの判定: ノードの占める範囲（少し余白を足す）と、すでに引いた縦の線
  const M = 6;
  const rects = items.map((_, i) => { const q = nodeCA(i); return { i, c0: q.c - q.hc - M, c1: q.c + q.hc + M, a0: q.a - q.ha - M, a1: q.a + q.ha + M }; })
    .filter((r) => r.i < N.length || true);
  const usedV = [];
  const ov = (p0, p1, q0, q1) => Math.max(Math.min(p0, p1), Math.min(q0, q1)) < Math.min(Math.max(p0, p1), Math.max(q0, q1));
  const hitH = (a, c0, c1, ign) => rects.find((r) => !ign.includes(r.i) && a > r.a0 && a < r.a1 && ov(c0, c1, r.c0, r.c1));
  const hitV = (c, a0, a1, ign) => rects.find((r) => !ign.includes(r.i) && c > r.c0 && c < r.c1 && ov(a0, a1, r.a0, r.a1))
    || usedV.find((u) => Math.abs(u.c - c) < 10 && ov(a0, a1, u.a0, u.a1));
  const labelFree = (q, lc, la) => rects.every((r) => {
    const x0 = q.c - lc / 2; const x1 = q.c + lc / 2; const y0 = q.a - la / 2; const y1 = q.a + la / 2;
    if (!ov(x0, x1, r.c0, r.c1) || !ov(y0, y1, r.a0, r.a1)) return true;
    if (items[r.i].shape !== 'diamond') return false;
    const m = nodeCA(r.i);
    const dx = Math.max(x0, Math.min(m.c, x1)) - m.c; const dy = Math.max(y0, Math.min(m.a, y1)) - m.a;
    return Math.abs(dx) / (m.hc + 3) + Math.abs(dy) / (m.ha + 3) >= 1;
  });
  const findLane = (c, side, a0, a1, ign) => {
    for (let n = 0; n < 200; n++) {
      const h = hitV(c, a0, a1, ign);
      if (!h) break;
      c = h.c0 !== undefined ? (side > 0 ? h.c1 + 10 : h.c0 - 10) : h.u + side * 12;
    }
    return c;
  };
  const useRoute = (route) => {
    for (let i = 0; i + 1 < route.length; i++) {
      const p = route[i]; const q = route[i + 1];
      if (Math.abs(p.c - q.c) < 0.5) usedV.push({ c: p.c, u: p.c, a0: Math.min(p.a, q.a), a1: Math.max(p.a, q.a) });
    }
    return route;
  };
  const loopBack = (s, side, t, ign) => {
    const start = side > 0 ? Math.max(s.c, t.c + t.hc) + 24 : Math.min(s.c, t.c - t.hc) - 24;
    const lane = findLane(start, side, t.a, s.a, ign);
    const tin = { c: t.c + side * t.hc, a: t.a };
    if (!hitH(t.a, lane, tin.c, ign)) return [s, { c: lane, a: s.a }, { c: lane, a: t.a }, tin];
    const am = t.a - t.ha - 18;
    const lane2 = findLane(lane, side, am, s.a, ign);
    return [s, { c: lane2, a: s.a }, { c: lane2, a: am }, { c: t.c, a: am }, { c: t.c, a: t.a - t.ha }];
  };
  const JOIN = 18;
  const joinRoute = (k) => {
    const e = Ed[k]; const S = nodeCA(e.lu); const T = nodeCA(e.lv);
    const aj = T.a - T.ha - JOIN; const s = { c: S.c, a: S.a + S.ha };
    if (s.a > aj - 4 || Math.abs(S.c - T.c) < 1 || hitV(S.c, s.a, aj, [e.lu, e.lv]) || hitH(aj, S.c, T.c, [e.lu, e.lv])) return null;
    return [s, { c: S.c, a: aj }, { c: T.c, a: aj }];
  };

  // 条件分岐（ひし形）以外のノードから、先へ進む矢印が2本以上出るとき（線の形を指定した矢印は除く）
  const fanOuts = new Map();
  items.forEach((_, u) => {
    if (u >= N.length || ownerOf(u) !== null) return;
    const ks = topKs.filter((k) => { const e = Ed[k]; return e.lu === u && !e.invisible && e.lu !== e.lv && !back[k] && !branch.has(k) && !merge.has(k) && isTopReal(k) && !e.curveSet; });
    const ahead = ks.filter((k) => nodeCA(Ed[k].lv).a - nodeCA(Ed[k].lv).ha > nodeCA(u).a + nodeCA(u).ha + 8);
    if (ahead.length >= 2) fanOuts.set(u, ahead);
  });
  const fanCache = new Map();
  const fanRoute = (k) => {
    if (fanCache.has(k)) return fanCache.get(k);
    const e = Ed[k]; const ks = fanOuts.get(e.lu);
    let route = null;
    if (ks && ks.includes(k)) {
      const S = nodeCA(e.lu); const T = nodeCA(e.lv); const ign = [e.lu, e.lv];
      const bot = S.a + S.ha;
      const minTop = Math.min(...ks.map((j) => { const t = nodeCA(Ed[j].lv); return t.a - t.ha; }));
      const mid = bot + Math.min(Math.max((minTop - bot) / 2, 8), 28);
      const top = T.a - T.ha;
      // フォーク（太い棒）は、棒の幅の中なら行き先の真上からまっすぐ出す
      const sc = items[e.lu].shape === 'fork' ? Math.min(Math.max(T.c, S.c - S.hc + 4), S.c + S.hc - 4) : S.c;
      const s = { c: sc, a: bot };
      if (Math.abs(T.c - sc) < 1 && !hitV(sc, bot, top, ign)) route = [s, { c: T.c, a: top }];
      else if (!hitH(mid, sc, T.c, ign) && !hitV(T.c, mid, top, ign)) route = [s, { c: sc, a: mid }, { c: T.c, a: mid }, { c: T.c, a: top }];
      else {
        // 途中にノードがあるときは、空いた通り道を下りて、行き先の上から入る
        const side = T.c >= S.c ? 1 : -1; const am = top - 18;
        const lane = findLane(T.c, side, mid, am, ign);
        if (!hitH(mid, sc, lane, ign) && !hitH(am, lane, T.c, ign)) route = [s, { c: sc, a: mid }, { c: lane, a: mid }, { c: lane, a: am }, { c: T.c, a: am }, { c: T.c, a: top }];
      }
      if (route) route = route.filter((p, i) => !i || Math.abs(p.c - route[i - 1].c) > 0.5 || Math.abs(p.a - route[i - 1].a) > 0.5);
    }
    fanCache.set(k, route);
    return route;
  };

  // 条件分岐以外で、先へ進む矢印が2本以上1つのノードに集まるとき（線の形を指定した矢印は除く）
  const fanIn = new Map();
  items.forEach((_, t) => {
    if (t >= N.length || ownerOf(t) !== null) return;
    const T = nodeCA(t);
    const ks = topKs.filter((k) => { const e = Ed[k]; return e.lv === t && !e.invisible && e.lu !== e.lv && !back[k] && isTopReal(k) && !branch.has(k) && !merge.has(k); });
    const fwd = ks.filter((k) => { const S = nodeCA(Ed[k].lu); return S.a + S.ha < T.a - T.ha - 8; });
    if (fwd.length < 2) return;
    const own = fwd.filter((k) => !fanRoute(k) && !Ed[k].curveSet);
    if (!own.length) return;
    const ign = (k) => [Ed[k].lu, t];
    const top = T.a - T.ha; const aj = top - JOIN;
    // 本線: 行き先の上から入る分かれ線（直角の分岐線）があればそれ。なければ、行き先にいちばん近い位置から来る線
    const hasMain = fwd.some((k) => fanRoute(k));
    let mainK = null;
    if (!hasMain) mainK = own.slice().sort((p, q) => Math.abs(nodeCA(Ed[p].lu).c - T.c) - Math.abs(nodeCA(Ed[q].lu).c - T.c))[0];
    // 本線の元がほぼ真上にあるときは、少しずれていても折らずにまっすぐ入れ、合流点もその線の上にする
    let jc = T.c;
    if (mainK != null && Math.abs(nodeCA(Ed[mainK].lu).c - T.c) < Math.min(T.hc * 0.6, 16)) jc = nodeCA(Ed[mainK].lu).c;
    // 左右の両側から合流するときは、合流する線に矢じりを付けない（向かい合った矢じりが重なるため）
    const sides = new Set(own.filter((k) => k !== mainK).map((k) => Math.sign(nodeCA(Ed[k].lu).c - jc)).filter(Boolean));
    const noHead = sides.size > 1;
    for (const k of own) {
      const S = nodeCA(Ed[k].lu); const s = { c: S.c, a: S.a + S.ha };
      let route = null; let main = false;
      if (k === mainK) {
        const en = { c: jc, a: top };
        const mid = (s.a + aj) / 2;
        if (Math.abs(S.c - jc) < 1) { if (!hitV(S.c, s.a, top, ign(k))) route = [{ c: jc, a: s.a }, en]; }
        else if (!hitV(S.c, s.a, mid, ign(k)) && !hitH(mid, S.c, jc, ign(k)) && !hitV(jc, mid, top, ign(k))) route = [s, { c: S.c, a: mid }, { c: jc, a: mid }, en];
        main = true;
      } else if (Math.abs(S.c - jc) < 1) {
        if (!hitV(S.c, s.a, top, ign(k))) { route = [s, { c: jc, a: top }]; main = true; }
      } else if (s.a < aj - 4 && !hitV(S.c, s.a, aj, ign(k)) && !hitH(aj, S.c, jc, ign(k))) {
        route = [s, { c: S.c, a: aj }, { c: jc, a: aj }];
      }
      if (route) fanIn.set(k, { route, main, noHead: !main && noHead });
    }
  });
  const fanInRoute = (k) => fanIn.get(k) || null;

  // 線の見た目（クラス・アニメーション）
  const edgeAttrs = (e, st) => {
    const cls = `jp-uml-edge${e.anim ? ` jp-uml-anim${e.anim === 'slow' ? ' jp-uml-anim-slow' : ''}` : ''}`;
    const width = st.width || (e.line === 'thick' ? 3 : null);
    const dash = dashOf(st, '6 4') || (e.line === 'dotted' && !e.anim ? '5 4' : null);
    return `class="${cls}"${styleAttr({ stroke: st.stroke, 'stroke-width': width, 'stroke-dasharray': dash, 'stroke-dashoffset': st.dashOffset, animation: st.animation, opacity: st.opacity })}`;
  };
  // 端を形の輪郭まで伸ばす／縮める（直角の線用）: 端の点から、その線の向きのまま輪郭にぶつかる点
  const snapEnd = (i, p, q) => {
    if (i == null) return p;
    const c = P[i]; const vert = Math.abs(p.x - q.x) < 0.5;
    const inner = vert ? { x: p.x, y: c.y } : { x: c.x, y: p.y };
    const far = { x: inner.x + (q.x - inner.x) * 4, y: inner.y + (q.y - inner.y) * 4 };
    return polyHit(itemPoly(i), inner, far) || p;
  };
  // 折れ線（直角・直線・階段）を描く。ui / vi は両端のノード（合流点のように端がノードでなければ null）
  const endsOf = new Map(); // 矢印 → 両端の点と向き（クラス図の多重度を置くのに使う）
  const polySvg = (e, st, thick, pts, ui, vi) => {
    const n = pts.length;
    pts = pts.map((p) => ({ ...p }));
    if (ui != null) pts[0] = snapEnd(ui, pts[0], pts[1]);
    if (vi != null) pts[n - 1] = snapEnd(vi, pts[n - 1], pts[n - 2]);
    const dEnd = norm(pts[n - 1].x - pts[n - 2].x, pts[n - 1].y - pts[n - 2].y);
    const dStart = norm(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
    endsOf.set(e, { s: pts[0], sd: dStart, t: pts[n - 1], td: dEnd });
    const hEnd = headSvg(e.head, pts[n - 1], dEnd, st.stroke, thick);
    const hStart = headSvg(e.tail, pts[0], dStart, st.stroke, thick);
    const q = pts.map((p) => ({ ...p }));
    q[n - 1] = { x: q[n - 1].x - dEnd.x * hEnd.trim, y: q[n - 1].y - dEnd.y * hEnd.trim };
    q[0] = { x: q[0].x - dStart.x * hStart.trim, y: q[0].y - dStart.y * hStart.trim };
    pts.forEach((p) => grow(p.x, p.y));
    return `<path ${edgeAttrs(e, st)} d="M${q.map((p) => `${f1(p.x)},${f1(p.y)}`).join(' L')}"/>${hEnd.svg}${hStart.svg}`;
  };
  const orthoSvg = (e, st, thick, route, ui, vi) => polySvg(e, st, thick, route.map(fromCA), ui, vi);
  // 折れ線の始まりを、輪郭 poly から出たところで切る
  const cropStart = (pts, poly) => {
    for (let i = 0; i + 1 < pts.length; i++) {
      const hit = polyHit(poly, pts[i], pts[i + 1]);
      if (hit) return [hit, ...pts.slice(i + 1)];
    }
    return pts;
  };
  const cropEnd = (pts, poly) => cropStart(pts.slice().reverse(), poly).reverse();

  // 向きを変えた subgraph（かたまり grp）の中のノード node から、枠の外へ出るまでの点の列 [ノードの中心, 枠の上の点, 枠の少し外]
  // toward はかたまりの外で次に通る点。ax は外側の並びの向き。ほかのノードにぶつからない出口（流れの向きの辺 → 横の辺）を選ぶ
  const innerLink = (node, grp, toward, ax, scope) => {
    const cr = { x: Math.abs(ax.y), y: Math.abs(ax.x) };
    const al = (p) => p.x * ax.x + p.y * ax.y; const cs = (p) => p.x * cr.x + p.y * cr.y;
    const pt = (a, c) => ({ x: ax.x * a + cr.x * c, y: ax.y * a + cr.y * c });
    const b = clusterBox(items[grp].cluster) || { x0: P[grp].x - items[grp].w / 2, y0: P[grp].y - items[grp].h / 2, x1: P[grp].x + items[grp].w / 2, y1: P[grp].y + items[grp].h / 2 };
    const A2 = [al({ x: b.x0, y: b.y0 }), al({ x: b.x1, y: b.y1 })]; const C2 = [cs({ x: b.x0, y: b.y0 }), cs({ x: b.x1, y: b.y1 })];
    const a0 = Math.min(...A2); const a1 = Math.max(...A2); const c0 = Math.min(...C2); const c1 = Math.max(...C2);
    const n = P[node]; const na = al(n); const nc = cs(n); const ta = al(toward); const tc = cs(toward);
    const obst = N.map((_, i) => i).filter((i) => i !== node && repIn(i, scope) === grp).map((i) => {
      const q = P[i]; const w = N[i].w; const h = N[i].h; const ca = Math.abs(ax.x) * w + Math.abs(ax.y) * h; const cc = Math.abs(cr.x) * w + Math.abs(cr.y) * h;
      return { a0: al(q) - ca / 2 - 4, a1: al(q) + ca / 2 + 4, c0: cs(q) - cc / 2 - 4, c1: cs(q) + cc / 2 + 4 };
    });
    const freeA = (c, from, to) => !obst.some((r) => c > r.c0 && c < r.c1 && Math.max(Math.min(from, to), r.a0) < Math.min(Math.max(from, to), r.a1));
    const freeC = (a, from, to) => !obst.some((r) => a > r.a0 && a < r.a1 && Math.max(Math.min(from, to), r.c0) < Math.min(Math.max(from, to), r.c1));
    const OUT = 12;
    const sideA = ta >= a1 ? a1 : ta <= a0 ? a0 : (Math.abs(ta - a1) < Math.abs(ta - a0) ? a1 : a0);
    const sideC = tc >= (c0 + c1) / 2 ? c1 : c0;
    const viaA = [pt(na, nc), pt(sideA, nc), pt(sideA + Math.sign(sideA - na || 1) * OUT, nc)];
    // 横の辺から出たときは、枠の外側に沿って行き先の高さまで進んでから向かう（中のノードを斜めに横切らないように）
    const outC = sideC + Math.sign(sideC - nc || 1) * OUT;
    const viaC = [pt(na, nc), pt(na, sideC), pt(na, outC)];
    if (ta < a0 || ta > a1) viaC.push(pt(ta < a0 ? Math.max(ta, a0 - OUT) : Math.min(ta, a1 + OUT), outC));
    const okA = freeA(nc, na, sideA); const okC = freeC(na, nc, sideC);
    // 外の行き先が枠の流れの向きの先（手前）にあるなら、流れの向きの辺から出る。横にあるなら横の辺から
    const ahead = ta >= a1 || ta <= a0;
    if (ahead ? okA || !okC : !okC && okA) return viaA;
    return viaC;
  };

  // 戻る矢印の直角の経路（並びの向き ax の座標で考える）。両端の横から出て、間のノードより外側の通り道を通る
  const loopRoute = (e, ax) => {
    const cr = { x: Math.abs(ax.y), y: Math.abs(ax.x) };
    const al = (p) => p.x * ax.x + p.y * ax.y; const cs = (p) => p.x * cr.x + p.y * cr.y;
    const pt = (a, c) => ({ x: ax.x * a + cr.x * c, y: ax.y * a + cr.y * c });
    const half = (i) => ({ c: (Math.abs(cr.x) * N[i].w + Math.abs(cr.y) * N[i].h) / 2, a: (Math.abs(ax.x) * N[i].w + Math.abs(ax.y) * N[i].h) / 2 });
    const u = e.u; const v = e.v;
    const aS = al(P[u]); const aT = al(P[v]); const cS = cs(P[u]); const cT = cs(P[v]);
    const lo = Math.min(aS, aT); const hi = Math.max(aS, aT);
    const M2 = 10;
    const obs = N.map((_, i) => i).filter((i) => e.scope === null || repIn(i, e.scope) >= 0).map((i) => {
      const h = half(i); const c = cs(P[i]); const a = al(P[i]);
      return { i, c0: c - h.c - M2, c1: c + h.c + M2, a0: a - h.a - M2, a1: a + h.a + M2 };
    });
    const sIn = e.lu !== u && e.lu >= N.length; const tIn = e.lv !== v && e.lv >= N.length;
    let best = null;
    for (const side of [1, -1]) {
      const span = obs.filter((r) => r.a1 > lo && r.a0 < hi);
      const edge = side > 0 ? Math.max(cS + half(u).c, cT + half(v).c, ...span.map((r) => r.c1)) : Math.min(cS - half(u).c, cT - half(v).c, ...span.map((r) => r.c0));
      const lane = edge + side * 16;
      // 端から通り道までの横の線が、ほかのノードを横切らないか
      const cross = (a, c, i) => obs.some((r) => r.i !== i && a > r.a0 && a < r.a1 && Math.max(Math.min(c, lane), r.c0) < Math.min(Math.max(c, lane), r.c1));
      const cost = Math.abs(lane - cS) + Math.abs(lane - cT) + (sIn ? 0 : cross(aS, cS, u) ? 1e6 : 0) + (tIn ? 0 : cross(aT, cT, v) ? 1e6 : 0);
      if (!best || cost < best.cost - 0.5) best = { side, lane, cost };
    }
    const { side } = best; let { lane } = best;
    const start = sIn ? innerLink(u, e.lu, pt(aS, lane), ax, e.scope) : [pt(aS, cS + side * half(u).c)];
    const end = tIn ? innerLink(v, e.lv, pt(aT, lane), ax, e.scope).reverse() : [pt(aT, cT + side * half(v).c)];
    const s1 = start[start.length - 1]; const e0 = end[0];
    // かたまりの枠の外へ出た点より内側に通り道があると折り返してしまうので、通り道をその外側へずらす
    lane = side > 0 ? Math.max(lane, cs(s1), cs(e0)) : Math.min(lane, cs(s1), cs(e0));
    const route = [...start, pt(al(s1), lane), pt(al(e0), lane), ...end];
    return route.filter((p, i) => !i || Math.hypot(p.x - route[i - 1].x, p.y - route[i - 1].y) > 0.5);
  };

  // 折れ線のいちばん長い区間の真ん中（ラベルを置く場所）
  const longestMid = (pts) => {
    let bi = 0; let bl = -1;
    for (let i = 0; i + 1 < pts.length; i++) { const l = Math.hypot(pts[i + 1].x - pts[i].x, pts[i + 1].y - pts[i].y); if (l > bl) { bl = l; bi = i; } }
    return { x: (pts[bi].x + pts[bi + 1].x) / 2, y: (pts[bi].y + pts[bi + 1].y) / 2 };
  };
  // 向きを変えた subgraph に出入りする、先へ進む矢印の直角の経路（並びの向き ax の座標で考える）
  const crossRoute = (e, ax) => {
    const cr = { x: Math.abs(ax.y), y: Math.abs(ax.x) };
    const al = (p) => p.x * ax.x + p.y * ax.y; const cs = (p) => p.x * cr.x + p.y * cr.y;
    const pt = (a, c) => ({ x: ax.x * a + cr.x * c, y: ax.y * a + cr.y * c });
    const half = (i) => ({ c: (Math.abs(cr.x) * N[i].w + Math.abs(cr.y) * N[i].h) / 2, a: (Math.abs(ax.x) * N[i].w + Math.abs(ax.y) * N[i].h) / 2 });
    const u = e.u; const v = e.v;
    const sIn = e.lu !== u && e.lu >= N.length; const tIn = e.lv !== v && e.lv >= N.length;
    if (al(P[v]) < al(P[u]) - 1) return loopRoute(e, ax); // 並びの向きでは戻る向きなら、ループと同じ回り方
    const start = sIn ? innerLink(u, e.lu, P[v], ax, e.scope) : [pt(al(P[u]) + half(u).a, cs(P[u]))];
    const end = tIn ? innerLink(v, e.lv, start[start.length - 1], ax, e.scope).reverse() : [pt(al(P[v]) - half(v).a, cs(P[v]))];
    const s1 = start[start.length - 1]; const e0 = end[0];
    const sa = al(s1); const sc = cs(s1); const ea = al(e0); const ec = cs(e0);
    let mid;
    if (Math.abs(sc - ec) < 1) mid = null;
    else {
      // 横に移る位置: 途中のノードにぶつからないところを、出口のすぐ先・真ん中・入口のすぐ手前の順に探す
      const M2 = 8;
      const obs = N.map((_, i) => i).filter((i) => i !== u && i !== v && (e.scope === null || repIn(i, e.scope) >= 0)).map((i) => {
        const h = half(i); const c = cs(P[i]); const a = al(P[i]);
        return { c0: c - h.c - M2, c1: c + h.c + M2, a0: a - h.a - M2, a1: a + h.a + M2 };
      });
      const ov = (p0, p1, q0, q1) => Math.max(Math.min(p0, p1), q0) < Math.min(Math.max(p0, p1), q1);
      const free = (m) => !obs.some((r) => (sc > r.c0 && sc < r.c1 && ov(sa, m, r.a0, r.a1)) || (m > r.a0 && m < r.a1 && ov(sc, ec, r.c0, r.c1)) || (ec > r.c0 && ec < r.c1 && ov(m, ea, r.a0, r.a1)));
      const lo = Math.min(sa, ea); const hi = Math.max(sa, ea);
      const cands = [(sa + ea) / 2, sa + Math.sign(ea - sa) * 14, ea - Math.sign(ea - sa) * 14];
      for (let t = 1; t < 8; t++) cands.push(lo + (hi - lo) * t / 8);
      mid = cands.find((m) => m >= lo && m <= hi && free(m)) ?? (sa + ea) / 2;
    }
    const route = mid == null ? [...start, ...end] : [...start, pt(mid, sc), pt(mid, ec), ...end];
    return route.filter((p, i) => !i || Math.hypot(p.x - route[i - 1].x, p.y - route[i - 1].y) > 0.5);
  };

  // ---------------------------------------------------------------- 矢印
  Ed.forEach((e, k) => {
    if (e.invisible) return;
    const st = e.style; const thick = isThick(e, st);
    let lp = LP[k];
    const br = branch.get(k);
    if (br) {
      const d = nodeCA(e.u); const t = nodeCA(e.v);
      const lc = horiz ? e.lh : e.lw; const la = horiz ? e.lw : e.lh;
      const ign = [e.u, e.v];
      let route;
      let joins = false;
      if (br.role === 'straight') {
        // 下の頂点から真下へ。分岐先がずれてしまったときだけ、直角に1回曲げる
        const dn = t.a >= d.a ? 1 : -1;
        const s = { c: d.c, a: d.a + dn * d.ha }; const en = { c: t.c, a: t.a - dn * t.ha };
        const mid = (s.a + en.a) / 2;
        route = Math.abs(t.c - d.c) < 1 ? [s, en] : [s, { c: d.c, a: mid }, { c: t.c, a: mid }, en];
        if (e.lines) lp = fromCA({ c: s.c + 6 + lc / 2, a: s.a + dn * (4 + la / 2) });
      } else {
        // 横の頂点から真横へ出し、分岐先の真上（真下）で直角に曲げる
        const side = sideOf.get(k);
        const s = { c: d.c + side * d.hc, a: d.a };
        if (Math.abs(t.a - d.a) < 1) route = [s, { c: t.c - side * t.hc, a: t.a }];
        else if (t.a > d.a && merge.get(k) === 'join') {
          // 行き先が合流点のとき: 外側を下りて、行き先の手前で本線に横から入る
          const aj = t.a - t.ha - JOIN;
          const lane = findLane(side * (t.c - s.c) >= 24 ? t.c + side * 24 : s.c + side * 24, side, d.a, aj, ign);
          route = [s, { c: lane, a: d.a }, { c: lane, a: aj }, { c: t.c, a: aj }];
          joins = true;
        } else if (t.a > d.a) {
          const top = t.a - t.ha;
          if (side * (t.c - s.c) >= 12 && !hitH(d.a, s.c, t.c, ign) && !hitV(t.c, d.a, top, ign)) {
            route = [s, { c: t.c, a: d.a }, { c: t.c, a: top }];
          } else {
            // 分岐先が近い・反対側にある、または途中にノードがあるときは、空いた通り道を下りて上から入る
            const am = top - 18;
            const lane = findLane(s.c + side * 24, side, d.a, am, ign);
            route = [s, { c: lane, a: d.a }, { c: lane, a: am }, { c: t.c, a: am }, { c: t.c, a: top }];
          }
        } else route = loopBack(s, side, t, ign);
        if (e.lines) {
          // ラベルは横の頂点のすぐ先、線の上に。ノードに重なるなら線の下、それでもだめなら縦の線の脇
          const cand = [{ c: s.c + side * (6 + lc / 2), a: d.a - 4 - la / 2 }, { c: s.c + side * (6 + lc / 2), a: d.a + 4 + la / 2 }];
          for (let i = 1; i + 1 < route.length; i++) {
            const p = route[i]; const q = route[i + 1];
            if (Math.abs(p.c - q.c) > 0.5) continue;
            const dir = Math.sign(q.a - p.a); const len = Math.abs(q.a - p.a);
            for (let off = 8; off + la <= len || off === 8; off += 12) {
              const a = p.a + dir * (off + la / 2);
              cand.push({ c: p.c + side * (6 + lc / 2), a }, { c: p.c - side * (6 + lc / 2), a });
            }
            break;
          }
          lp = fromCA(cand.find((q) => labelFree(q, lc, la)) ?? cand[0]);
        }
      }
      edgeParts.push(orthoSvg(e, st, thick, useRoute(route), e.u, joins ? null : e.v));
    } else if (merge.has(k) && nodeCA(e.lv).a > nodeCA(e.lu).a + 1 && (merge.get(k) === 'main' || joinRoute(k))) {
      const S = nodeCA(e.lu); const T = nodeCA(e.lv);
      const lc = horiz ? e.lh : e.lw; const la = horiz ? e.lw : e.lh;
      const s = { c: S.c, a: S.a + S.ha };
      let route;
      if (merge.get(k) === 'main') {
        const en = { c: T.c, a: T.a - T.ha };
        const mid = (s.a + en.a - JOIN) / 2;
        route = Math.abs(T.c - S.c) < 1 ? [s, en] : [s, { c: S.c, a: mid }, { c: T.c, a: mid }, en];
      } else route = joinRoute(k);
      edgeParts.push(orthoSvg(e, st, thick, useRoute(route), e.lu, merge.get(k) === 'main' ? e.lv : null));
      if (e.lines) {
        const a = s.a + 4 + la / 2;
        const cand = [{ c: S.c + 6 + lc / 2, a }, { c: S.c - 6 - lc / 2, a }];
        lp = fromCA(cand.find((q) => labelFree(q, lc, la)) ?? cand[0]);
      }
    } else if (fanRoute(k)) {
      // 条件分岐以外で複数に分かれる矢印: 出口から少し進んだところで横に分かれ、行き先の真上（真横）から直角に入る
      const route = fanRoute(k);
      edgeParts.push(orthoSvg(e, st, thick, useRoute(route), e.lu, e.lv));
      if (e.lines) {
        const lc = horiz ? e.lh : e.lw; const la = horiz ? e.lw : e.lh;
        // ラベルは、分かれたあとのいちばん長い縦の線（左右向きの図では横の線）の脇に
        const segs = [];
        for (let i = route.length > 2 ? 1 : 0; i + 1 < route.length; i++) {
          const p = route[i]; const q = route[i + 1];
          if (Math.abs(p.c - q.c) < 0.5) segs.push({ c: p.c, a: (p.a + q.a) / 2, len: Math.abs(q.a - p.a) });
        }
        segs.sort((x, y) => y.len - x.len);
        const cand = [];
        for (const g of segs) for (const sd of [1, -1]) cand.push({ c: g.c + sd * (6 + lc / 2), a: g.a });
        lp = fromCA(cand.find((x) => labelFree(x, lc, la)) ?? cand[0]);
      }
    } else if (fanInRoute(k)) {
      // 条件分岐以外で1つのノードに集まる矢印: 本線はまっすぐ入り、ほかの線は行き先の手前で本線に横から合流する
      const { route, main, noHead } = fanInRoute(k);
      edgeParts.push(orthoSvg(noHead && e.head === 'arrow' ? { ...e, head: 'none' } : e, st, thick, useRoute(route), e.lu, main ? e.lv : null));
      if (e.lines) {
        const lc = horiz ? e.lh : e.lw; const la = horiz ? e.lw : e.lh;
        const p = route[0]; const q = route[1];
        const a = Math.min(p.a + 4 + la / 2, (p.a + q.a) / 2);
        const cand = [{ c: p.c + 6 + lc / 2, a }, { c: p.c - 6 - lc / 2, a }];
        lp = fromCA(cand.find((x) => labelFree(x, lc, la)) ?? cand[0]);
      }
    } else if (e.scope === null && back[k] && BACKL[k] && e.lu !== e.lv && e.lu < N.length && e.lv < N.length && !e.toCl && !e.fromCl && nodeCA(e.lv).a < nodeCA(e.lu).a - 1) {
      // 戻る矢印（ループ）: 出る側の横から出て、外側を回って戻る。横がふさがっていない側を選ぶ
      const S = nodeCA(e.lu); const T = nodeCA(e.lv); const ign = [e.lu, e.lv];
      const pref = S.c >= T.c - 1 ? 1 : -1;
      let route = null; let side = pref;
      for (const sd of [pref, -pref]) {
        const s = { c: S.c + sd * S.hc, a: S.a };
        const r = loopBack(s, sd, T, ign);
        if (!hitH(S.a, s.c, r[1].c, ign)) { route = r; side = sd; break; }
        if (!route) { route = r; side = sd; }
      }
      edgeParts.push(orthoSvg(e, st, thick, useRoute(route), e.lu, e.lv));
      if (e.lines) {
        const lc = horiz ? e.lh : e.lw;
        lp = fromCA({ c: route[1].c + side * (6 + lc / 2), a: (route[1].a + route[2].a) / 2 });
      }
    } else if (e.u === e.v) {
      // 自分自身への矢印: 横（左右向きの図では下）に輪を描く
      const nu = N[e.u]; const pu = P[e.u];
      const vert = !(AX[k] && AX[k].x !== 0);
      const a = vert ? { x: pu.x + nu.w / 2, y: pu.y - nu.h / 4 } : { x: pu.x - nu.w / 4, y: pu.y + nu.h / 2 };
      const b = vert ? { x: pu.x + nu.w / 2, y: pu.y + nu.h / 4 } : { x: pu.x + nu.w / 4, y: pu.y + nu.h / 2 };
      const c1 = vert ? { x: a.x + 40, y: a.y - 14 } : { x: a.x - 14, y: a.y + 40 };
      const c2 = vert ? { x: b.x + 40, y: b.y + 14 } : { x: b.x + 14, y: b.y + 40 };
      const dir = norm(b.x - c2.x, b.y - c2.y);
      const hd = headSvg(e.head, b, dir, st.stroke, thick);
      const be = { x: b.x - dir.x * hd.trim, y: b.y - dir.y * hd.trim };
      edgeParts.push(`<path ${edgeAttrs(e, st)} d="M${f1(a.x)},${f1(a.y)} C${f1(c1.x)},${f1(c1.y)} ${f1(c2.x)},${f1(c2.y)} ${f1(be.x)},${f1(be.y)}"/>${hd.svg}`);
      grow(a.x + (vert ? 32 : 0), a.y + (vert ? 0 : 32));
      if (e.lines) lp = vert ? { x: a.x + 36 + e.lw / 2, y: pu.y } : { x: pu.x, y: a.y + 36 + e.lh / 2 };
    } else {
      const ax = AX[k] || A;
      let pts = (EP[k] || [P[e.lu], P[e.lv]]).map((p) => ({ ...p }));
      if (pts.length === 3 && !e.lines) pts = [pts[0], pts[2]];
      // subgraph から・subgraph への矢印は、枠の辺（流れの向きの側）から枠の辺へまっすぐ結ぶ
      let boxOrtho = false;
      const fc = e.fromCl && !collapsed.has(e.fromCl) && clusterBox(e.fromCl);
      const tc = e.toCl && !collapsed.has(e.toCl) && clusterBox(e.toCl);
      if (fc || tc) {
        const cr = { x: Math.abs(ax.y), y: Math.abs(ax.x) };
        const al = (p) => p.x * ax.x + p.y * ax.y; const cs = (p) => p.x * cr.x + p.y * cr.y;
        const pt = (a, c) => ({ x: ax.x * a + cr.x * c, y: ax.y * a + cr.y * c });
        const rng = (b) => { const A = [al({ x: b.x0, y: b.y0 }), al({ x: b.x1, y: b.y1 })]; const C = [cs({ x: b.x0, y: b.y0 }), cs({ x: b.x1, y: b.y1 })]; return { a0: Math.min(...A), a1: Math.max(...A), c0: Math.min(...C), c1: Math.max(...C) }; };
        const su = fc ? rng(fc) : null; const sv = tc ? rng(tc) : null;
        const pu0 = P[e.lu]; const pv0 = P[e.lv];
        const au = su ? (su.a0 + su.a1) / 2 : al(pu0); const av = sv ? (sv.a0 + sv.a1) / 2 : al(pv0);
        const fwd = av >= au;
        let cu = su ? null : cs(pu0); let cv = sv ? null : cs(pv0);
        const clampC = (r, c) => Math.min(Math.max(c, r.c0 + 14), r.c1 - 14);
        if (su && sv) {
          const lo = Math.max(su.c0, sv.c0) + 14; const hi = Math.min(su.c1, sv.c1) - 14;
          if (lo <= hi) cu = cv = (lo + hi) / 2; else { cu = clampC(su, (sv.c0 + sv.c1) / 2); cv = clampC(sv, cu); }
        } else if (su) cu = clampC(su, cv); else cv = clampC(sv, cu);
        // 同じ枠の同じ辺に何本も付くときは、少しずつずらす
        const port = (cid, side, r, c) => { const key = `${cid}|${side}`; const used = clPorts.get(key) || []; let x = c; for (let t = 1; used.some((q) => Math.abs(q - x) < 9) && t < 16; t++) x = Math.min(Math.max(c + (t % 2 ? 1 : -1) * Math.ceil(t / 2) * 10, r.c0 + 6), r.c1 - 6); used.push(x); clPorts.set(key, used); return x; };
        if (su) cu = port(e.fromCl, fwd ? 1 : 0, su, cu);
        if (sv) cv = port(e.toCl, fwd ? 0 : 1, sv, su && sv && cv === cu ? cu : cv);
        const s0 = su ? pt(fwd ? su.a1 : su.a0, cu) : pt(au, cu);
        const s1 = sv ? pt(fwd ? sv.a0 : sv.a1, cv) : pt(av, cv);
        // 枠の辺から出て、途中で直角に曲がって相手の枠の辺へ
        const am = (al(s0) + al(s1)) / 2;
        pts = Math.abs(cs(s0) - cs(s1)) < 1 ? [s0, s1] : [s0, pt(am, cs(s0)), pt(am, cs(s1)), s1];
        boxOrtho = true;
        if (e.lines) lp = longestMid(pts);
      }
      // 線の形: 階段（step）は段の向きに沿って直角に折る。線の形を指定していない矢印も、直角に折る（jp_uml の標準）
      if (!e.curveSet && !boxOrtho && pts.length > 2) {
        // 途中の点（段をまたぐ中継点）の小さなずれは、前の点にそろえて細かい段差を作らない
        const crs = { x: Math.abs(ax.y), y: Math.abs(ax.x) };
        for (let i = 1; i + 1 < pts.length; i++) {
          const d = (pts[i].x - pts[i - 1].x) * crs.x + (pts[i].y - pts[i - 1].y) * crs.y;
          if (Math.abs(d) < 6) { pts[i].x -= d * crs.x; pts[i].y -= d * crs.y; }
        }
      }
      if (/^step/.test(e.curve) || (!e.curveSet && !boxOrtho)) {
        const st2 = [pts[0]];
        for (let i = 0; i + 1 < pts.length; i++) {
          const p0 = pts[i]; const p1 = pts[i + 1];
          const dd = (p1.x - p0.x) * ax.x + (p1.y - p0.y) * ax.y;
          const f = e.curve === 'stepBefore' ? 0 : e.curve === 'stepAfter' ? 1 : 0.5;
          const m0 = { x: p0.x + ax.x * dd * f, y: p0.y + ax.y * dd * f };
          const m1 = { x: m0.x + (p1.x - p0.x) * (1 - Math.abs(ax.x)), y: m0.y + (p1.y - p0.y) * (1 - Math.abs(ax.y)) };
          st2.push(m0, m1, p1);
        }
        pts = st2.filter((p, i) => !i || Math.hypot(p.x - st2[i - 1].x, p.y - st2[i - 1].y) > 0.5);
      }
      // 向きを変えた subgraph の中のノードとつながる矢印: かたまりの外の経路に、中のノードから枠までの線を足す
      let cu = e.lu; let cv = e.lv;
      let ortho = false;
      if (BACKL[k] && e.lu !== e.lv && e.u !== e.v && !fc && !tc && !e.fromCl && !e.toCl) {
        // 戻る矢印（ループ）: 向きを変えた subgraph の中や、その中のノードとつながるものも、外側を直角に回す
        pts = loopRoute(e, ax); cu = e.u; cv = e.v; ortho = true;
        if (e.lines) lp = longestMid(pts);
      } else if (!fc && !tc && !e.fromCl && !e.toCl && e.u !== e.v && ((e.lu !== e.u && e.lu >= N.length) || (e.lv !== e.v && e.lv >= N.length))) {
        // 向きを変えた subgraph に出入りする矢印: 中のノードから枠の辺へ出て、直角に曲がって行き先へ
        pts = crossRoute(e, ax); cu = e.u; cv = e.v; ortho = true;
        if (e.lines) lp = longestMid(pts);
      } else if (!fc && !e.fromCl && e.lu !== e.u && e.lu >= N.length && pts.length >= 2) {
        pts = [...innerLink(e.u, e.lu, pts[1], ax, e.scope), ...pts.slice(1)]; cu = e.u;
      }
      if (!tc && !e.toCl && e.lv !== e.v && e.lv >= N.length && pts.length >= 2) {
        pts = [...pts.slice(0, -1), ...innerLink(e.v, e.lv, pts[pts.length - 2], ax, e.scope).reverse()]; cv = e.v;
      }
      if (!fc) pts = cropStart(pts, itemPoly(cu));
      if (!tc) pts = cropEnd(pts, itemPoly(cv));
      if (pts.length < 2) return;
      if (ortho || boxOrtho || !e.curveSet || e.curve !== 'basis' && e.curve !== 'monotoneX' && e.curve !== 'monotoneY' && e.curve !== 'natural' && e.curve !== 'cardinal' && e.curve !== 'catmullRom' && e.curve !== 'bumpX' && e.curve !== 'bumpY') {
        edgeParts.push(polySvg(e, st, thick, pts, null, null));
      } else {
        // 区間ごとの制御点（段の向きに沿わせて滑らかにつなぐ）
        const segs = [];
        for (let i = 0; i + 1 < pts.length; i++) {
          const p0 = pts[i]; const p1 = pts[i + 1];
          const dd = (p1.x - p0.x) * ax.x + (p1.y - p0.y) * ax.y;
          segs.push([p0, { x: p0.x + ax.x * dd / 2, y: p0.y + ax.y * dd / 2 }, { x: p1.x - ax.x * dd / 2, y: p1.y - ax.y * dd / 2 }, p1]);
        }
        const tangent = (from, to, alt) => ((to.x === from.x && to.y === from.y) ? norm(to.x - alt.x, to.y - alt.y) : norm(to.x - from.x, to.y - from.y));
        const last = segs[segs.length - 1]; const first = segs[0];
        const dEnd = tangent(last[2], last[3], last[0]);
        const dStart = tangent(first[1], first[0], first[3]);
        endsOf.set(e, { s: first[0], sd: dStart, t: last[3], td: dEnd });
        const hEnd = headSvg(e.head, last[3], dEnd, st.stroke, thick);
        const hStart = headSvg(e.tail, first[0], dStart, st.stroke, thick);
        const sh = (p, dv, t) => ({ x: p.x - dv.x * t, y: p.y - dv.y * t });
        last[3] = sh(last[3], dEnd, hEnd.trim); last[2] = sh(last[2], dEnd, hEnd.trim);
        first[0] = sh(first[0], dStart, hStart.trim); first[1] = sh(first[1], dStart, hStart.trim);
        const d = `M${f1(segs[0][0].x)},${f1(segs[0][0].y)}` + segs.map((s) => ` C${f1(s[1].x)},${f1(s[1].y)} ${f1(s[2].x)},${f1(s[2].y)} ${f1(s[3].x)},${f1(s[3].y)}`).join('');
        edgeParts.push(`<path ${edgeAttrs(e, st)} d="${d}"/>${hEnd.svg}${hStart.svg}`);
        pts.forEach((p) => grow(p.x, p.y));
      }
    }
    if (e.lines && lp) { labels.push(labelSvg(e.lines, e.lw, e.lh, lp, st)); grow(lp.x, lp.y, e.lw / 2, e.lh / 2); }
  });

  // クラス図の多重度（"1" "*" など）: 矢印の端のすぐ近く、線の横に置く
  Ed.forEach((e) => {
    const en = endsOf.get(e);
    if (!en || (!e.startLabel && !e.endLabel)) return;
    const put = (txt, p, d) => {
      if (!txt) return;
      const w = CTX.measure(txt) * (FS - 2) / FS + 6; const h = LH * 0.9;
      const back = { x: -d.x, y: -d.y }; const side = { x: -back.y, y: back.x };
      const q = { x: p.x + back.x * (14 + (Math.abs(back.y) > 0.5 ? h / 2 : w / 2)) + side.x * (w / 2 + 6), y: p.y + back.y * (14 + (Math.abs(back.y) > 0.5 ? h / 2 : w / 2)) + side.y * (h / 2 + 4) };
      labels.push(textSvg([txt], q.x, q.y, { fontSize: FS - 2 })); grow(q.x, q.y, w / 2, h / 2);
    };
    put(e.startLabel, en.s, en.sd); put(e.endLabel, en.t, en.td);
  });

  // ---------------------------------------------------------------- ノード（リンク・説明つき）
  N.forEach((nd, i) => {
    let s = nodeSvg(nd, P[i].x, P[i].y, rough);
    const ln = linkOf.get(nd.id);
    if (ln) {
      const tip = ln.tip ? `<title>${esc(ln.tip)}</title>` : '';
      s = ln.url
        ? `<a class="jp-uml-link" href="${esc(ln.url)}" data-href="${esc(ln.url)}" target="${esc(ln.target || '_blank')}">${tip}${s}</a>`
        : `<g>${tip}${s}</g>`;
    }
    parts.push(s);
  });
  const roughDefs = rough ? `<defs><filter id="${rough}" x="-5%" y="-5%" width="110%" height="110%"><feTurbulence type="fractalNoise" baseFrequency="0.035" numOctaves="2" seed="7"/><feDisplacementMap in="SourceGraphic" scale="3.2"/></filter></defs>` : '';
  const edgesSvg = rough ? `<g filter="url(#${rough})">${edgeParts.join('')}</g>` : edgeParts.join('');
  const clSvg = rough ? `<g filter="url(#${rough})">${clusterSvg.filter((x) => x.startsWith('<rect')).join('')}</g>${clusterSvg.filter((x) => !x.startsWith('<rect')).join('')}` : clusterSvg.join('');
  return wrapSvg(roughDefs + clSvg + edgesSvg + parts.join('') + labels.join(''), box, model);
}

// ================================================================ シーケンス図: 描画

function renderSeq(model, measure) {
  const warnings = model.warnings;
  const wrap = 16 * FS;
  const ids = [...model.parts.keys()];
  if (!ids.length) throw new JpUmlError(0, 'シーケンス図に参加者がいません');
  const col = new Map(ids.map((id, i) => [id, i]));
  const boxOf = new Map();
  model.boxes.forEach((b, bi) => b.members.forEach((m) => boxOf.set(m, bi)));
  const P = ids.map((id) => {
    const p = model.parts.get(id);
    const tb = textBlock(p.label, 12 * FS, measure);
    const style = resolveStyle(model, p.classes, p.style, p.line, warnings);
    const actor = p.kind === 'actor';
    return { ...p, style, actor, lines: tb.lines, w: actor ? Math.max(tb.w + 10, 44) : Math.max(tb.w + 24, 72), h: actor ? 40 + tb.h : tb.h + 16 };
  });
  const headH = Math.max(...P.map((p) => p.h), 32);
  const top0 = model.boxes.some((b) => b.label) ? 26 : 0;

  // 事前に各イベントの文字の大きさを測る
  let num = 0;
  const ev = model.events.map((e) => {
    if (e.type === 'msg') {
      const text = model.number ? `${++num}. ${e.label}`.trim() : e.label;
      const tb = text ? textBlock(text, wrap, measure) : { lines: [], w: 0, h: 0 };
      return { ...e, a: col.get(e.from), b: col.get(e.to), tb, st: resolveStyle(model, e.classes, null, e.lineNo, warnings) };
    }
    if (e.type === 'note') {
      const cs = e.who.map((w) => col.get(w));
      const lv = (e.levels || []).find((x) => x > 0) || 0;
      const st = resolveStyle(model, [...(lv ? model.headClasses[lv] || [] : []), ...e.classes], null, e.line, warnings);
      let tb = textBlock(e.text, wrap, measure);
      if (lv) {
        // 見出しのあるメモ: 行ごとに大きさを変えて並べる（# は大きく太字、## はやや大きく…）
        const rows = e.text.split('\n').map((t, i) => {
          const L = e.levels[i] || 0; const fs = L === 1 ? FS + 4 : L === 2 ? FS + 2 : L >= 3 ? FS + 1 : FS;
          return { L, fs, tb: textBlock(t, wrap, (x) => measure(x) * (L ? 1.08 : 1), fs) };
        });
        tb = { lines: [], rows, w: Math.max(...rows.map((r) => r.tb.w)), h: rows.reduce((a, r) => a + r.tb.h + (r.L ? 4 : 0), 0) };
      }
      return { ...e, c0: Math.min(...cs), c1: Math.max(...cs), tb, st };
    }
    if (e.type === 'start') {
      // 枠の色の優先順位: 行に直接書いた :::色 ＞ 種類ごとの指定（alt: 赤）＞ 全部の枠の指定（枠: 赤）
      const st = e.kind === 'rect' ? {} : Object.assign({},
        resolveStyle(model, model.blockClasses || [], model.blockOwn, e.line, warnings),
        resolveStyle(model, (model.kindClasses || {})[e.kind] || [], (model.kindOwn || {})[e.kind], e.line, warnings),
        resolveStyle(model, e.classes || [], null, e.line, warnings));
      return { ...e, tb: e.text ? textBlock(`[${e.text}]`, wrap, measure) : null, st };
    }
    if (e.type === 'else') return { ...e, tb: e.text ? textBlock(`[${e.text}]`, wrap, measure) : null };
    if (e.type === 'activate' || e.type === 'deactivate' || e.type === 'create' || e.type === 'destroy') return { ...e, p: col.get(e.who) };
    return { ...e };
  });

  // 列の位置: 「i 列と j 列の間は最低 d」を集めて、左から順に決める
  const need = [];
  for (let i = 0; i + 1 < P.length; i++) {
    const sepBox = boxOf.get(ids[i]) !== boxOf.get(ids[i + 1]) && (boxOf.has(ids[i]) || boxOf.has(ids[i + 1]));
    need.push([i, i + 1, (P[i].w + P[i + 1].w) / 2 + 28 + (sepBox ? 20 : 0)]);
  }
  let rightPad = 0;
  for (const e of ev) {
    if (e.type === 'msg') {
      if (e.a === e.b) {
        const w = 40 + e.tb.w + 12;
        if (e.a + 1 < P.length) need.push([e.a, e.a + 1, w + P[e.a + 1].w / 2 + 6]); else rightPad = Math.max(rightPad, w);
      } else need.push([Math.min(e.a, e.b), Math.max(e.a, e.b), e.tb.w + 32]);
    } else if (e.type === 'note') {
      const w = e.tb.w + 20;
      if (e.pos === 'right') {
        if (e.c1 + 1 < P.length) need.push([e.c1, e.c1 + 1, w + 24]); else rightPad = Math.max(rightPad, w + 14);
      } else if (e.pos === 'left') {
        if (e.c0 > 0) need.push([e.c0 - 1, e.c0, w + 24]);
      } else if (e.c0 === e.c1) {
        if (e.c0 + 1 < P.length) need.push([e.c0, e.c0 + 1, w / 2 + 16]);
        if (e.c0 > 0) need.push([e.c0 - 1, e.c0, w / 2 + 16]);
      } else need.push([e.c0, e.c1, w - 40]);
    }
  }
  const X = [];
  P.forEach((p, j) => {
    X[j] = j === 0 ? p.w / 2 : -Infinity;
    for (const [a, b, d] of need) if (b === j) X[j] = Math.max(X[j], X[a] + d);
  });

  const back = []; const parts = []; const front = [];
  const box = { x0: 0, y0: 0, x1: X[X.length - 1] + P[P.length - 1].w / 2 + rightPad, y1: 0 };
  const grow = (x0, x1) => { box.x0 = Math.min(box.x0, x0); box.x1 = Math.max(box.x1, x1); };

  // 活性化（activate / ->>+）。参加者ごとに重なりの深さを持つ
  const act = P.map(() => []);
  const bars = [];
  const barX = (p) => X[p] + Math.max(0, act[p].length - 1) * 5;
  const edgeX = (p, side) => (act[p].length ? barX(p) + side * 5 : X[p]);
  const activate = (p, y) => act[p].push(y);
  const deactivate = (p, y, ln) => {
    if (!act[p].length) { warnings.push(`${ln}行目: 「${ids[p]}」は活性化されていません`); return; }
    const depth = act[p].length - 1;
    bars.push({ p, depth, y0: act[p].pop(), y1: y });
  };

  let y = top0 + headH + 18;
  // 途中から現れる参加者（create）と、途中で消える参加者（destroy）
  const created = new Map(); const destroyed = new Map(); const pendC = new Set(); const pendD = new Set();
  const crossAt = (p, yy) => {
    const c = (P[p].style && P[p].style.stroke) || null; const r = 7;
    front.push(`<path class="jp-uml-head-line jp-uml-destroy" d="M${f1(X[p] - r)},${f1(yy - r)} L${f1(X[p] + r)},${f1(yy + r)} M${f1(X[p] + r)},${f1(yy - r)} L${f1(X[p] - r)},${f1(yy + r)}"${styleAttr({ stroke: c, 'stroke-width': 2 })}/>`);
  };
  const finish = (p, yy) => { destroyed.set(p, yy); pendD.delete(p); while (act[p].length) deactivate(p, yy, 0); crossAt(p, yy); };
  const stack = []; // 開いているブロック
  const addExtent = (l, r) => { for (const b of stack) { b.l = Math.min(b.l, l); b.r = Math.max(b.r, r); } };
  const blocks = [];
  for (const e of ev) {
    if (e.type === 'msg') {
      const st = e.st; const thick = isThick(e, st);
      if (e.a === e.b) {
        const ay = y + 6; const loopH = Math.max(22, e.tb.h);
        const xa = edgeX(e.a, 1);
        if (e.act === '+') activate(e.b, ay + loopH);
        const end = { x: edgeX(e.a, 1), y: ay + loopH };
        const hd = headSvg(e.head, end, { x: -1, y: 0 }, st.stroke, thick);
        parts.push(`<path class="jp-uml-edge" d="M${f1(xa)},${f1(ay)} H${f1(xa + 36)} V${f1(ay + loopH)} H${f1(end.x + hd.trim)}"${edgeLineStyle(e, st)}/>${hd.svg}`);
        if (e.tb.lines.length) front.push(hiliteSvg(xa + 40, ay + loopH / 2 - e.tb.h / 2 - 1, e.tb.w + 8, e.tb.h + 2, st) + textSvg(e.tb.lines, xa + 44, ay + loopH / 2, st.text ? { text: st.text } : null, 'start'));
        if (e.act === '-') deactivate(e.a, ay + loopH, e.lineNo);
        if (pendD.has(e.a)) finish(e.a, ay + loopH);
        addExtent(X[e.a], xa + 44 + e.tb.w); grow(X[e.a], xa + 44 + e.tb.w);
        y = ay + loopH + 16;
      } else {
        const dir = X[e.b] > X[e.a] ? 1 : -1;
        const making = pendC.has(e.b);
        const ay = y + Math.max(e.tb.h ? e.tb.h + 4 : 6, making ? headH / 2 + 4 : 0);
        if (making) { created.set(e.b, ay - headH / 2); pendC.delete(e.b); }
        const xa = edgeX(e.a, dir);
        if (e.act === '+') activate(e.b, ay);
        const xb = making ? X[e.b] - dir * P[e.b].w / 2 : edgeX(e.b, -dir);
        const hEnd = headSvg(e.head, { x: xb, y: ay }, { x: dir, y: 0 }, st.stroke, thick);
        const hStart = headSvg(e.tail, { x: xa, y: ay }, { x: -dir, y: 0 }, st.stroke, thick);
        parts.push(`<line class="jp-uml-edge" x1="${f1(xa + dir * hStart.trim)}" y1="${f1(ay)}" x2="${f1(xb - dir * hEnd.trim)}" y2="${f1(ay)}"${edgeLineStyle(e, st)}/>${hEnd.svg}${hStart.svg}`);
        if (e.tb.lines.length) front.push(hiliteSvg((xa + xb) / 2 - e.tb.w / 2 - 4, y - 1, e.tb.w + 8, e.tb.h + 2, st) + textSvg(e.tb.lines, (xa + xb) / 2, y + e.tb.h / 2, st.text ? { text: st.text } : null));
        if (e.act === '-') deactivate(e.a, ay, e.lineNo);
        for (const q of [e.b, e.a]) if (pendD.has(q)) finish(q, ay);
        addExtent(Math.min(X[e.a], X[e.b]), Math.max(X[e.a], X[e.b]));
        y = ay + (making ? headH / 2 + 12 : 16);
      }
    } else if (e.type === 'note') {
      const st = e.st; const h = e.tb.h + 12; const top = y + 2;
      let x0; let w;
      if (e.pos === 'right') { w = e.tb.w + 20; x0 = edgeX(e.c1, 1) + 8; }
      else if (e.pos === 'left') { w = e.tb.w + 20; x0 = edgeX(e.c0, -1) - 8 - w; }
      else { w = Math.max(e.tb.w + 20, e.c0 === e.c1 ? 60 : X[e.c1] - X[e.c0] + 40); x0 = (X[e.c0] + X[e.c1]) / 2 - w / 2; }
      // メモの色は半透明なので、下に背景色の四角を敷いて、後ろの縦線や矢印が透けないようにする
      front.push(`<rect class="jp-uml-label-mask" x="${f1(x0)}" y="${f1(top)}" width="${f1(w)}" height="${f1(h)}" rx="3"/><rect class="jp-uml-note" x="${f1(x0)}" y="${f1(top)}" width="${f1(w)}" height="${f1(h)}" rx="3"${styleAttr({ fill: st.fill, stroke: st.stroke })}/>`
        + (e.tb.rows ? (() => {
          let yy = top + 6; let out = '';
          for (const r of e.tb.rows) {
            if (r.L) yy += 2;
            out += textSvg(r.tb.lines, x0 + w / 2, yy + r.tb.h / 2, { ...st, fontSize: r.fs, bold: r.L > 0 || st.bold, text: r.L ? st.stroke || st.text : st.text });
            yy += r.tb.h + (r.L ? 2 : 0);
          }
          return out;
        })() : textSvg(e.tb.lines, x0 + w / 2, top + h / 2, st)));
      addExtent(x0, x0 + w); grow(x0, x0 + w);
      y = top + h + 12;
    } else if (e.type === 'create') {
      pendC.add(e.p);
    } else if (e.type === 'destroy') {
      pendD.add(e.p);
    } else if (e.type === 'activate') {
      activate(e.p, y);
    } else if (e.type === 'deactivate') {
      deactivate(e.p, y, e.line);
    } else if (e.type === 'start') {
      y += 6;
      const tagW = e.kind === 'rect' ? 0 : measure(e.kind) + 16;
      const b = { kind: e.kind, color: e.color, y0: y, l: Infinity, r: -Infinity, tagW, tb: e.tb, seps: [], st: e.st || {} };
      stack.push(b); blocks.push(b);
      y += e.kind === 'rect' ? 8 : Math.max(22, e.tb ? e.tb.h + 6 : 0) + 8;
    } else if (e.type === 'else') {
      y += 4;
      stack[stack.length - 1].seps.push({ y, tb: e.tb });
      y += Math.max(18, e.tb ? e.tb.h + 4 : 0) + 6;
    } else if (e.type === 'end') {
      y += 4;
      const b = stack.pop();
      b.y1 = y;
      if (b.l === Infinity) { b.l = X[0]; b.r = X[X.length - 1]; }
      b.l -= 14; b.r += 14;
      const headW = b.tagW + (b.tb ? b.tb.w + 16 : 0) + 8;
      const sepW = Math.max(0, ...b.seps.map((s) => (s.tb ? s.tb.w + 16 : 0)));
      b.r = Math.max(b.r, b.l + Math.max(headW, sepW));
      for (const o of stack) { o.l = Math.min(o.l, b.l); o.r = Math.max(o.r, b.r); }
      grow(b.l, b.r);
      y += 10;
    }
  }
  for (const p of [...pendD]) { finish(p, y); y += 10; }
  for (const p of [...pendC]) created.set(p, y);
  const bottom = y + 6;
  for (let p = 0; p < P.length; p++) while (act[p].length) deactivate(p, bottom - 4, 0);

  // box（参加者のグループ）
  model.boxes.forEach((b) => {
    if (!b.members.length) return;
    const cs = b.members.map((m) => col.get(m));
    const c0 = Math.min(...cs); const c1 = Math.max(...cs);
    const x0 = X[c0] - P[c0].w / 2 - 10; const x1 = X[c1] + P[c1].w / 2 + 10;
    back.push(`<rect class="jp-uml-box" x="${f1(x0)}" y="0" width="${f1(x1 - x0)}" height="${f1(bottom + headH + 8)}" rx="4"${b.color ? styleAttr({ fill: b.color, 'fill-opacity': 0.12, stroke: b.color }) : ''}/>`);
    if (b.label) back.push(textSvg([b.label], (x0 + x1) / 2, 13, { bold: true }));
    grow(x0, x1);
  });
  // 囲み（rect は色付きの背景）
  const blockText = [];
  for (const b of blocks) {
    if (b.kind === 'rect') {
      back.push(`<rect x="${f1(b.l)}" y="${f1(b.y0)}" width="${f1(b.r - b.l)}" height="${f1(b.y1 - b.y0)}" rx="3"${styleAttr({ fill: b.color, 'fill-opacity': 0.6 })}/>`);
      continue;
    }
    // 枠と区切り線は生存線の上、文字（loop・alt などの札と条件）は活性化の帯よりも上に描き、
    // 文字の後ろには背景色の下地を敷いて、縦線が文字を横切らないようにする
    // 枠の色（「赤: 枠」や行末の :::赤）。札は枠の色の薄い塗り、文字は文字色の指定か枠の色
    const bs = b.st || {};
    let s = `<rect class="jp-uml-block" x="${f1(b.l)}" y="${f1(b.y0)}" width="${f1(b.r - b.l)}" height="${f1(b.y1 - b.y0)}" rx="3"${styleAttr({ stroke: bs.stroke, 'stroke-width': bs.width, 'stroke-dasharray': dashOf(bs, '6 4') })}/>`;
    for (const sp of b.seps) s += `<line class="jp-uml-block-sep" x1="${f1(b.l)}" y1="${f1(sp.y)}" x2="${f1(b.r)}" y2="${f1(sp.y)}"${styleAttr({ stroke: bs.stroke })}/>`;
    parts.unshift(s);
    const under = (x0, y0, tb) => `<rect class="jp-uml-label-mask" x="${f1(x0 - 3)}" y="${f1(y0)}" width="${f1(tb.w + 6)}" height="${f1(tb.h)}" rx="2"/>`;
    let t = `<path class="jp-uml-block-tag" d="M${f1(b.l)},${f1(b.y0)} h${f1(b.tagW)} v14 l-6,6 H${f1(b.l)} Z"${styleAttr({ fill: bs.fill, stroke: bs.stroke, 'stroke-width': bs.width })}/>`;
    t += `<text class="jp-uml-text jp-uml-block-kind" x="${f1(b.l + 7)}" y="${f1(b.y0 + 10 + (FS - 2) * 0.36)}"${styleAttr({ fill: bs.text })}>${esc(b.kind)}</text>`;
    if (b.tb) t += under(b.l + b.tagW + 8, b.y0 + 4, b.tb) + textSvg(b.tb.lines, b.l + b.tagW + 8, b.y0 + 4 + b.tb.h / 2, null, 'start');
    for (const sp of b.seps) if (sp.tb) t += under(b.l + 8, sp.y + 4, sp.tb) + textSvg(sp.tb.lines, b.l + 8, sp.y + 4 + sp.tb.h / 2, null, 'start');
    blockText.push(t);
  }

  // 参加者・生存線・活性化
  const heads = [];
  P.forEach((p, j) => {
    // 縦線（生存線）は参加者と同じ色にする（色を付けた参加者だけ。少し濃く見えるよう不透明に）
    // 「赤: 縦線」などで全部の縦線の色を決めたときは、それを使う
    const L = model.life;
    const lc = (L && (L.stroke || L.fill)) || (p.style && p.style.stroke);
    heads.push(`<line class="jp-uml-life" x1="${f1(X[j])}" y1="${f1((created.has(j) ? created.get(j) : top0) + headH)}" x2="${f1(X[j])}" y2="${f1(destroyed.has(j) ? destroyed.get(j) : bottom)}"${styleAttr({ stroke: lc, opacity: L && L.opacity != null ? L.opacity : lc ? 0.9 : null, 'stroke-width': (L && L.width) || (lc ? 1.4 : null), 'stroke-dasharray': L ? dashOf(L, null) : null })}/>`);
    grow(X[j] - p.w / 2, X[j] + p.w / 2);
  });
  const barSvg = bars.sort((a, b) => a.depth - b.depth).map((b) => {
    const st = P[b.p].style;
    return `<rect class="jp-uml-act" x="${f1(X[b.p] + b.depth * 5 - 5)}" y="${f1(b.y0)}" width="10" height="${f1(Math.max(4, b.y1 - b.y0))}"${styleAttr({ fill: st.fill, stroke: st.stroke })}/>`;
  });
  const people = [];
  P.forEach((p, j) => {
    people.push(participantSvg(p, X[j], created.has(j) ? created.get(j) : top0, headH));
    if (!destroyed.has(j)) people.push(participantSvg(p, X[j], bottom, headH));
  });
  box.y1 = bottom + headH + (model.boxes.length ? 8 : 0);
  return wrapSvg(back.join('') + heads.join('') + parts.join('') + barSvg.join('') + blockText.join('') + front.join('') + people.join(''), box, model);
}

function participantSvg(p, x, top, headH) {
  const st = p.style || {};
  const sa = styleAttr({ fill: st.fill, stroke: st.stroke, 'stroke-width': st.width });
  if (p.actor) {
    // 人の形。名前は下に
    const th = p.lines.length * LH; const hy = top + headH - th - 33;
    return `<circle class="jp-uml-node" cx="${f1(x)}" cy="${f1(hy)}" r="6.5"${sa}/>`
      + `<path class="jp-uml-actor" d="M${f1(x)},${f1(hy + 6.5)} V${f1(hy + 21)} M${f1(x - 11)},${f1(hy + 12)} H${f1(x + 11)} M${f1(x)},${f1(hy + 21)} L${f1(x - 9)},${f1(hy + 32)} M${f1(x)},${f1(hy + 21)} L${f1(x + 9)},${f1(hy + 32)}"${st.stroke ? styleAttr({ stroke: st.stroke }) : ''}/>`
      + textSvg(p.lines, x, top + headH - th / 2 - 2, st);
  }
  if (p.kind === 'cylinder') return nodeSvg({ ...p, w: p.w, h: headH, ry: 7, shape: 'cylinder' }, x, top + headH / 2);
  return `<rect class="jp-uml-node" x="${f1(x - p.w / 2)}" y="${f1(top)}" width="${f1(p.w)}" height="${f1(headH)}" rx="3"${sa}/>${textSvg(p.lines, x, top + headH / 2, st)}`;
}

// ================================================================ 描画: ツリー図

function renderTree(model, measure) {
  const ROW = 26; const IND = 22; const IC = 16; const GAP = 6;
  const items = model.items;
  const out = []; const lines = []; const notes = [];
  const ls = model.lineSt || {}; const ns = model.noteSt || {};
  items.forEach((it, r) => {
    it.x = it.depth * IND; it.y = r * ROW + ROW / 2;
    it.tx = it.more ? it.x + 2 : it.x + IC + GAP;
    it.tw = measure(it.name) * (it.folder ? 1.06 : 1);
  });
  const nameEnd = Math.max(...items.map((it) => it.tx + it.tw));
  const noteX = nameEnd + 28;
  // 枝: 親のアイコンの真下から、子の行まで縦に下ろし、横に曲げる
  for (const p of items) {
    if (!p.children.length) continue;
    const cx = p.x + IC / 2; const last = p.children[p.children.length - 1];
    let d = `M${f1(cx)},${f1(p.y + IC / 2 + 1)} V${f1(last.y - 4)} Q${f1(cx)},${f1(last.y)} ${f1(cx + 4)},${f1(last.y)} H${f1(last.x - 3)}`;
    for (const c of p.children) if (c !== last) d += ` M${f1(cx)},${f1(c.y)} H${f1(c.x - 3)}`;
    lines.push(`<path class="jp-uml-tree-line" d="${d}"${styleAttr({ stroke: ls.stroke, 'stroke-width': ls.width, 'stroke-dasharray': dashOf(ls, '4 3') })}/>`);
  }
  for (const it of items) {
    const st = it.st || {};
    const color = st.text && !/^#fff(fff)?$/i.test(st.text) ? st.text : st.stroke;
    if (it.more) {
      out.push(`<text class="jp-uml-tree-more" x="${f1(it.tx)}" y="${f1(it.y + BASE)}">${esc(it.name)}</text>`);
    } else {
      const x = it.x; const y = it.y;
      const sa = styleAttr({ fill: st.fill, stroke: st.stroke, 'stroke-width': st.width });
      if (it.folder) {
        const y0 = y - 6.5;
        out.push(`<path class="jp-uml-tree-folder" d="M${f1(x + 0.5)},${f1(y0 + 1.5)} a1,1 0 0 1 1,-1 h4.2 l1.6,1.8 h7.7 a1,1 0 0 1 1,1 v9.7 a1,1 0 0 1 -1,1 h-13.5 a1,1 0 0 1 -1,-1 Z"${sa}/>`
          + `<path class="jp-uml-tree-folder-lip" d="M${f1(x + 0.5)},${f1(y0 + 4.3)} H${f1(x + 15.5)}"${st.stroke ? styleAttr({ stroke: st.stroke }) : ''}/>`);
      } else {
        out.push(`<path class="jp-uml-tree-file" d="M${f1(x + 2.5)},${f1(y - 7.5)} h7 l4,4 v11 h-11 Z M${f1(x + 9.5)},${f1(y - 7.5)} v4 h4"${sa}/>`);
      }
      out.push(textSvg([it.name], it.tx, y, { text: color, bold: it.folder || st.bold, italic: st.italic, deco: st.deco }, 'start'));
    }
    if (it.comment) {
      lines.push(`<path class="jp-uml-tree-leader" d="M${f1(it.tx + it.tw + 6)},${f1(it.y)} H${f1(noteX - 6)}"/>`);
      const lt = labelText(it.comment).split('\n');
      it.nw = measure(plainText(lt[0]));
      notes.push(`<g class="jp-uml-tree-note">${textSvg(lt.slice(0, 1), noteX, it.y, { text: ns.text || ns.stroke, bold: ns.bold, italic: ns.italic }, 'start')}</g>`);
    }
  }
  const noteEnd = Math.max(0, ...items.filter((it) => it.comment).map((it) => noteX + it.nw));
  const box = { x0: 0, y0: 0, x1: Math.max(nameEnd, noteEnd), y1: items.length * ROW };
  return wrapSvg(lines.join('') + out.join('') + notes.join(''), box, model);
}

// ================================================================ 仕上げ

const SVG_STYLE = `
.jp-uml-svg{font-family:var(--jp-uml-font,-apple-system,"Hiragino Sans","Noto Sans JP",sans-serif);font-size:${FS}px}
.jp-uml-svg .jp-uml-node{fill:var(--jp-uml-node-fill,#f2f4f8);stroke:var(--jp-uml-node-stroke,#7b8494);stroke-width:1.3}
.jp-uml-svg .jp-uml-node-line{fill:none;stroke:var(--jp-uml-node-stroke,#7b8494);stroke-width:1.3}
.jp-uml-svg .jp-uml-node-solid{fill:var(--jp-uml-node-stroke,#7b8494);stroke:var(--jp-uml-node-stroke,#7b8494);stroke-width:1}
.jp-uml-svg .jp-uml-icon{color:var(--jp-uml-text,#1f2329)}
.jp-uml-svg .jp-uml-text{fill:var(--jp-uml-text,#1f2329)}
.jp-uml-svg .jp-uml-title{font-size:${FS + 3}px;font-weight:bold}
.jp-uml-svg .jp-uml-edge{fill:none;stroke:var(--jp-uml-edge,#6b7280);stroke-width:1.5}
.jp-uml-svg .jp-uml-anim{stroke-dasharray:9 5;stroke-dashoffset:900;animation:dash 20s linear infinite}
.jp-uml-svg .jp-uml-anim-slow{animation-duration:50s}
@keyframes dash{to{stroke-dashoffset:0}}
@media (prefers-reduced-motion:reduce){.jp-uml-svg .jp-uml-anim{animation:none}}
.jp-uml-svg .jp-uml-head{fill:var(--jp-uml-edge,#6b7280);stroke:var(--jp-uml-edge,#6b7280);stroke-width:1;stroke-linejoin:round}
.jp-uml-svg .jp-uml-head-line{fill:none;stroke:var(--jp-uml-edge,#6b7280);stroke-width:1.6;stroke-linejoin:round}
.jp-uml-svg .jp-uml-head-o{fill:var(--jp-uml-bg,#fff);stroke:var(--jp-uml-edge,#6b7280);stroke-width:1.5}
.jp-uml-svg .jp-uml-label-mask{fill:var(--jp-uml-bg,#fff)}
.jp-uml-svg .jp-uml-label-bg{fill:var(--jp-uml-label-bg,rgba(250,204,21,.38))}
.jp-uml-svg .jp-uml-cluster{fill:var(--jp-uml-cluster-fill,rgba(120,130,150,.07));stroke:var(--jp-uml-cluster-stroke,var(--jp-uml-block,#9aa2b1));stroke-width:1.2}
.jp-uml-svg .jp-uml-link{cursor:pointer}
.jp-uml-svg .jp-uml-link:hover .jp-uml-node{stroke-width:2.2}
.jp-uml-svg .jp-uml-note{fill:var(--jp-uml-note-fill,#fff6d1);stroke:var(--jp-uml-note-stroke,#caa53d)}
.jp-uml-svg .jp-uml-life{stroke:var(--jp-uml-life,var(--jp-uml-edge,#6b7280));stroke-width:1;stroke-dasharray:4 4;opacity:.7}
.jp-uml-svg .jp-uml-act{fill:var(--jp-uml-node-fill,#f2f4f8);stroke:var(--jp-uml-node-stroke,#7b8494);stroke-width:1.2}
.jp-uml-svg .jp-uml-actor{fill:none;stroke:var(--jp-uml-node-stroke,#7b8494);stroke-width:1.5}
.jp-uml-svg .jp-uml-box{fill:none;stroke:var(--jp-uml-block,#9aa2b1);stroke-width:1}
.jp-uml-svg .jp-uml-block{fill:none;stroke:var(--jp-uml-block,#9aa2b1);stroke-width:1.2}
.jp-uml-svg .jp-uml-block-tag{fill:var(--jp-uml-node-fill,#f2f4f8);stroke:var(--jp-uml-block,#9aa2b1);stroke-width:1.2}
.jp-uml-svg .jp-uml-block-kind{font-size:${FS - 2}px;font-weight:bold}
.jp-uml-svg .jp-uml-er-note .jp-uml-text{fill:var(--jp-uml-edge,#6b7280)}
.jp-uml-svg .jp-uml-mind-edge{fill:none;stroke:var(--jp-uml-edge,#6b7280);stroke-linecap:round}
.jp-uml-svg .jp-uml-mind-root{fill:var(--jp-uml-node-fill,#f2f4f8)}
.jp-uml-svg .jp-uml-gantt-band{fill:var(--jp-uml-cluster-fill,rgba(120,130,150,.07))}
.jp-uml-svg .jp-uml-gantt-off{fill:var(--jp-uml-edge,#6b7280);opacity:.08}
.jp-uml-svg .jp-uml-gantt-grid{stroke:var(--jp-uml-edge,#6b7280);stroke-width:1;opacity:.15}
.jp-uml-svg .jp-uml-gantt-sep{stroke:var(--jp-uml-edge,#6b7280);stroke-width:1;opacity:.35}
.jp-uml-svg .jp-uml-gantt-axis{fill:none;stroke:var(--jp-uml-edge,#6b7280);stroke-width:1.2}
.jp-uml-svg .jp-uml-gantt-tick{font-size:11px;fill:var(--jp-uml-edge,#6b7280)}
.jp-uml-svg .jp-uml-gantt-we{fill:#e5484d}
.jp-uml-svg .jp-uml-gantt-month{font-size:12px;font-weight:bold}
.jp-uml-svg .jp-uml-gantt-bar{stroke-width:1.2}
.jp-uml-svg .jp-uml-gantt-todo{fill:#3b82f6;stroke:#2563eb}
.jp-uml-svg .jp-uml-gantt-active{fill:#93c5fd;stroke:#2563eb}
.jp-uml-svg .jp-uml-gantt-done{fill:#b8bcc6;stroke:#8b8d98}
.jp-uml-svg .jp-uml-gantt-crit{fill:#e5484d;stroke:#b42318}
.jp-uml-svg .jp-uml-gantt-in{font-size:11px;fill:#fff}
.jp-uml-svg .jp-uml-gantt-in-active,.jp-uml-svg .jp-uml-gantt-in-done{fill:#1f2328}
.jp-uml-svg .jp-uml-gantt-today{stroke:#e5484d;stroke-width:1.5;stroke-dasharray:4 3}
.jp-uml-svg .jp-uml-gantt-today-t{font-size:11px;fill:#e5484d}
.jp-uml-svg .jp-uml-pie{stroke:var(--jp-uml-bg,#fff);stroke-width:2}
.jp-uml-svg .jp-uml-pie-pct{fill:#fff;font-size:13px;font-weight:bold}
.jp-uml-svg .jp-uml-tl-axis{fill:none;stroke:var(--jp-uml-edge,#6b7280);stroke-width:2}
.jp-uml-svg .jp-uml-tl-stem{fill:none;stroke-width:1.5}
.jp-uml-svg .jp-uml-tl-event{stroke-width:1.2}
.jp-uml-svg .jp-uml-tl-period{stroke-width:1}
.jp-uml-svg .jp-uml-tree-line{fill:none;stroke:var(--jp-uml-edge,#6b7280);stroke-width:1.2}
.jp-uml-svg .jp-uml-tree-leader{fill:none;stroke:var(--jp-uml-edge,#6b7280);stroke-width:1;stroke-dasharray:1 3;opacity:.45}
.jp-uml-svg .jp-uml-tree-folder{fill:var(--jp-uml-folder-fill,#f5c84c);stroke:var(--jp-uml-folder-stroke,#c99400);stroke-width:1.1;stroke-linejoin:round}
.jp-uml-svg .jp-uml-tree-folder-lip{fill:none;stroke:var(--jp-uml-folder-stroke,#c99400);stroke-width:1.1}
.jp-uml-svg .jp-uml-tree-file{fill:var(--jp-uml-bg,#fff);stroke:var(--jp-uml-node-stroke,#7b8494);stroke-width:1.1;stroke-linejoin:round}
.jp-uml-svg .jp-uml-tree-more{fill:var(--jp-uml-edge,#6b7280)}
.jp-uml-svg .jp-uml-tree-note .jp-uml-text{fill:var(--jp-uml-edge,#6b7280)}
.jp-uml-svg .jp-uml-block-sep{stroke:var(--jp-uml-block,#9aa2b1);stroke-dasharray:5 4}
`.replace(/\n/g, '');

// 図全体を <svg> で包む。model.view: テーマの色・文字の大きさ（倍率）・余白・読み上げ用の説明
function wrapSvg(inner, box, model) {
  const view = (model && model.view) || {};
  const title = model && model.title;
  const m = view.padding != null ? view.padding : 12;
  let extra = '';
  if (title) {
    const gap = view.titleMargin != null ? view.titleMargin : 18;
    const cy = box.y0 - gap;
    extra = `<text class="jp-uml-text jp-uml-title" text-anchor="middle" x="${f1((box.x0 + box.x1) / 2)}" y="${f1(cy + BASE)}">${esc(plainText(title))}</text>`;
    box = { ...box, y0: box.y0 - gap - 16 };
  }
  const w = box.x1 - box.x0 + m * 2; const h = box.y1 - box.y0 + m * 2;
  const k = view.scale || 1;
  const vars = Object.entries(view.vars || {}).map(([a, b]) => `${a}:${esc(b)}`).join(';');
  const style = ['max-width:100%;height:auto', vars, view.bg && `background:${esc(view.bg)}`].filter(Boolean).join(';');
  const acc = view.acc || {};
  const a11y = (acc.title ? `<title>${esc(acc.title)}</title>` : '') + (acc.descr ? `<desc>${esc(acc.descr)}</desc>` : '');
  const role = acc.title || acc.descr ? ` role="img"${acc.title ? ` aria-label="${esc(acc.title)}"` : ''}` : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" class="jp-uml-svg"${role} width="${Math.ceil(w * k)}" height="${Math.ceil(h * k)}" viewBox="${f1(box.x0 - m)} ${f1(box.y0 - m)} ${Math.ceil(w)} ${Math.ceil(h)}" style="${style}">${a11y}<style>${SVG_STYLE}</style>${extra}${inner}</svg>`;
}

/**
 * jp_uml の記法（Mermaid ベース）を SVG 文字列にする。
 * @param {string} src
 * @param {{ measure?: (text: string) => number, icon?: (name: string) => string|null }} [options]
 *   measure: 文字幅(px, 14px時)を返す関数。icon: アイコン名（"fa:user" など）から 24×24 の SVG の中身を返す関数
 * @returns {{ svg: string, warnings: string[] }}  記法の誤りは JpUmlError を投げる
 */
function render(src, options = {}) {
  const measure = options.measure || estimateWidth;
  CTX.measure = measure; CTX.icon = options.icon || null; CTX.missing = new Set();
  const model = parse(src);
  const svg = model.type === 'flow' ? renderFlow(model, measure) : model.type === 'tree' ? renderTree(model, measure) : model.type === 'mindmap' ? renderMindmap(model, measure) : model.type === 'gantt' ? renderGantt(model, measure, options.now) : model.type === 'pie' ? renderPie(model, measure) : model.type === 'timeline' ? renderTimeline(model, measure) : renderSeq(model, measure);
  const warnings = [...model.warnings];
  if (CTX.missing.size) warnings.push(`アイコン ${[...CTX.missing].join('、')} が見つかりません${CTX.icon ? '' : '（アイコンは Obsidian の中でだけ表示します）'}`);
  return { svg, warnings: [...new Set(warnings)] };
}

const engine = { render, parse, treePaths, treeSource, templates, fromMermaid, convertMermaidBlocks, completionsAt, diagramKind, JpUmlError, VERSION };

// ================================================================ Obsidian プラグイン

// Font Awesome の名前 → Obsidian に入っている Lucide アイコンの名前（同じ名前のものは書かない）
const FA2LUCIDE = {
  home: 'house', gear: 'settings', cog: 'settings', search: 'search', 'magnifying-glass': 'search', envelope: 'mail', times: 'x', xmark: 'x',
  close: 'x', spinner: 'loader', 'camera-retro': 'camera', desktop: 'monitor', mobile: 'smartphone', 'mobile-screen': 'smartphone',
  'info-circle': 'info', 'circle-info': 'info', 'question-circle': 'help-circle', 'circle-question': 'help-circle',
  'exclamation-triangle': 'alert-triangle', 'triangle-exclamation': 'alert-triangle', 'exclamation-circle': 'alert-circle',
  stop: 'square', print: 'printer', 'shopping-cart': 'shopping-cart', 'cart-shopping': 'shopping-cart', 'money-bill': 'banknote',
  'chart-bar': 'bar-chart', 'chart-line': 'line-chart', 'chart-pie': 'pie-chart', comment: 'message-square', comments: 'messages-square',
  pen: 'pencil', edit: 'pencil', 'pen-to-square': 'pencil', 'map-marker': 'map-pin', 'location-dot': 'map-pin', robot: 'bot',
  microchip: 'cpu', 'network-wired': 'network', sync: 'refresh-cw', rotate: 'refresh-cw', refresh: 'refresh-cw', bolt: 'zap',
  fire: 'flame', coffee: 'coffee', 'mug-saucer': 'coffee', hdd: 'hard-drive', 'paper-plane': 'send', 'sign-in': 'log-in',
  'sign-out': 'log-out', 'right-to-bracket': 'log-in', 'right-from-bracket': 'log-out', cube: 'box', cubes: 'boxes', trash: 'trash-2',
  'trash-can': 'trash-2', 'file-alt': 'file-text', 'file-lines': 'file-text', 'folder-open': 'folder-open', 'user-circle': 'user-circle',
  'circle-user': 'user-circle', 'check-circle': 'check-circle', 'circle-check': 'check-circle', 'times-circle': 'x-circle',
  'circle-xmark': 'x-circle', 'thumbs-up': 'thumbs-up', 'thumbs-down': 'thumbs-down', 'shield-alt': 'shield', 'shield-halved': 'shield',
  building: 'building', industry: 'factory', 'university': 'landmark', 'graduation-cap': 'graduation-cap', 'credit-card': 'credit-card',
  twitter: 'twitter', github: 'github', gitlab: 'gitlab', linkedin: 'linkedin', facebook: 'facebook', youtube: 'youtube', slack: 'slack',
  'arrow-right': 'arrow-right', 'arrow-left': 'arrow-left', 'arrow-up': 'arrow-up', 'arrow-down': 'arrow-down', ban: 'ban',
};

// アイコンの名前（"fa:user"、"fa:fa-house"、"lucide:house"、"house" など）から、Lucide のアイコン名の候補を出す
function iconCandidates(name) {
  const m = /^([\w-]+):(.+)$/.exec(name || '');
  const pack = m ? m[1] : ''; const raw = (m ? m[2] : name || '').replace(/^fa-/, '');
  return (/^fa/.test(pack) ? [ownKey(FA2LUCIDE, raw), raw] : [raw]).filter(Boolean);
}
engine.iconCandidates = iconCandidates;

if (obsidian) {
  let ctx = null;
  const canvasMeasure = () => {
    if (!ctx) ctx = document.createElement('canvas').getContext('2d');
    const bodyStyle = getComputedStyle(document.body);
    const family = bodyStyle.getPropertyValue('--font-text').trim() || bodyStyle.fontFamily || 'sans-serif';
    ctx.font = `${FS}px ${family}`;
    const cache = new Map();
    return (t) => { let w = cache.get(t); if (w == null) { w = ctx.measureText(t).width; cache.set(t, w); } return w; };
  };
  // "fa:user"、"lucide:house"、"house" などを Obsidian のアイコンにする
  const iconCache = new Map();
  const obsidianIcon = (name) => {
    if (iconCache.has(name)) return iconCache.get(name);
    let out = null;
    if (typeof obsidian.getIcon === 'function') {
      for (const c of iconCandidates(name)) {
        const el = obsidian.getIcon(c) || obsidian.getIcon(`lucide-${c}`);
        if (el) { const xs = new XMLSerializer(); out = [...el.childNodes].map((n) => xs.serializeToString(n)).join(''); break; }
      }
    }
    iconCache.set(name, out);
    return out;
  };

  // 画面の色（Obsidian のテーマ）をそのまま埋め込んで、単独で開ける SVG にする
  const THEME_VAR_NAMES = ['bg', 'block', 'life', 'cluster-fill', 'cluster-stroke', 'edge', 'font', 'label-bg', 'node-fill', 'node-stroke', 'note-fill', 'note-stroke', 'text'].map((n) => `--jp-uml-${n}`);
  // 保存・コピー用の SVG。Excel や Word、PowerPoint などは CSS の変数（var(--…)）や <style> の多くを読まないため、
  // 画面で実際に使われている色・線・文字の書式を、要素ごとの属性（fill="…" など）に書き出して、CSS なしで同じ見た目にする
  const COLOR_RE = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/;
  const splitColor = (v) => {
    const m = COLOR_RE.exec(String(v).trim());
    if (!m) return { c: v, a: 1 };
    const a = m[4] == null ? 1 : m[4].endsWith('%') ? parseFloat(m[4]) / 100 : parseFloat(m[4]);
    return { c: `rgb(${Math.round(+m[1])},${Math.round(+m[2])},${Math.round(+m[3])})`, a };
  };
  const PLAIN = ['stroke-width', 'stroke-dasharray', 'stroke-linecap', 'stroke-linejoin', 'font-family', 'font-size', 'font-weight', 'font-style'];
  const SKIP = new Set(['style', 'title', 'desc', 'defs', 'filter', 'fefilter']);
  const bake = (live, out) => {
    if (!live || !out || live.nodeType !== 1) return;
    const tag = live.tagName.toLowerCase();
    if (SKIP.has(tag)) return;
    const c = getComputedStyle(live);
    for (const p of ['fill', 'stroke']) {
      const v = c.getPropertyValue(p).trim();
      if (!v) continue;
      if (v === 'none') { out.setAttribute(p, 'none'); out.removeAttribute(`${p}-opacity`); continue; }
      const col = splitColor(v); const base = parseFloat(c.getPropertyValue(`${p}-opacity`));
      const op = (Number.isFinite(base) ? base : 1) * col.a;
      out.setAttribute(p, col.c);
      if (op < 0.999) out.setAttribute(`${p}-opacity`, String(+op.toFixed(3))); else out.removeAttribute(`${p}-opacity`);
    }
    for (const p of PLAIN) {
      const v = c.getPropertyValue(p).trim();
      // 単位 px は外す（古い描画エンジンでも読めるように）
      if (v && v !== 'none' && v !== 'normal') out.setAttribute(p, p === 'font-family' ? v : v.replace(/(\d)px\b/g, '$1')); else if (p === 'stroke-dasharray') out.removeAttribute(p);
    }
    const op = parseFloat(c.opacity);
    if (Number.isFinite(op) && op < 0.999) out.setAttribute('opacity', String(op));
    const td = c.getPropertyValue('text-decoration-line').trim();
    if (td && td !== 'none') out.setAttribute('text-decoration', td);
    if (tag !== 'svg' || live.parentNode && live.parentNode.namespaceURI === 'http://www.w3.org/2000/svg') { out.removeAttribute('style'); }
    out.removeAttribute('class');
    const lc = live.children; const oc = out.children;
    for (let i = 0; i < lc.length; i++) bake(lc[i], oc[i]);
  };
  const standaloneSvg = (node) => {
    const cs = getComputedStyle(node);
    const clone = node.cloneNode(true);
    const bg = splitColor(cs.getPropertyValue('--jp-uml-bg').trim() || '#ffffff').c;
    // 子要素の色や書式を属性に書き出す（ルートの svg 自身は除く）
    for (let i = 0; i < node.children.length; i++) bake(node.children[i], clone.children[i]);
    clone.querySelectorAll('style').forEach((el) => el.remove());
    clone.removeAttribute('style'); clone.removeAttribute('class');
    clone.setAttribute('style', `background:${bg}`);
    // 背景色を四角でも敷く（style の背景を無視する画像ソフトがあるため）
    const vb = (clone.getAttribute('viewBox') || '').split(/[\s,]+/).map(Number);
    if (vb.length === 4 && vb.every(Number.isFinite)) {
      const r = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
      r.setAttribute('x', vb[0]); r.setAttribute('y', vb[1]); r.setAttribute('width', vb[2]); r.setAttribute('height', vb[3]);
      r.setAttribute('fill', bg);
      const after = [...clone.children].find((c) => !['title', 'desc', 'defs'].includes(c.tagName.toLowerCase()));
      clone.insertBefore(r, after || null);
    }
    if (!clone.getAttribute('xmlns')) clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    return `<?xml version="1.0" encoding="UTF-8"?>\n${new XMLSerializer().serializeToString(clone)}\n`;
  };
  const safeName = (s) => String(s).replace(/[\\/:*?"<>|#^[\]\u0000-\u001f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80);

  // 作る前の確認画面: どこに・何を作るか、すでにあって触らないもの、作れないもの
  class TreeConfirm extends obsidian.Modal {
    constructor(app, plan, onOk) { super(app); this.plan = plan; this.onOk = onOk; }
    onOpen() {
      const { contentEl } = this; const p = this.plan;
      contentEl.addClass('jp-uml-confirm');
      contentEl.createEl('h3', { text: 'ツリー図からフォルダ・ファイルを作成' });
      const nf = p.create.filter((x) => x.folder).length; const nfile = p.create.length - nf;
      contentEl.createEl('p', { text: `作成する場所: ${p.base ? `「${p.base}」（このノートと同じフォルダ）` : 'Vault の一番上（このノートと同じ場所）'}` });
      contentEl.createEl('p', { text: `フォルダ ${nf} 個・ファイル ${nfile} 個を作ります。ファイルの中身は空です。` });
      const show = (title, xs) => {
        if (!xs.length) return;
        contentEl.createEl('div', { cls: 'jp-uml-confirm-title', text: title });
        const ul = contentEl.createEl('ul');
        xs.slice(0, 40).forEach((x) => ul.createEl('li', { text: `${x.rel}${x.folder ? '/' : ''}` }));
        if (xs.length > 40) ul.createEl('li', { text: `ほか ${xs.length - 40} 個` });
      };
      show('作るもの', p.create);
      show('すでにあるので、そのままにするもの', p.exists);
      show('同じ名前の別の種類（ファイル／フォルダ）があるので作れないもの', p.conflict);
      const bar = contentEl.createDiv({ cls: 'modal-button-container' });
      const ok = bar.createEl('button', { cls: 'mod-cta', text: '作成' });
      ok.disabled = !p.create.length;
      ok.addEventListener('click', () => { this.close(); this.onOk(); });
      bar.createEl('button', { text: 'キャンセル' }).addEventListener('click', () => this.close());
    }
    onClose() { this.contentEl.empty(); }
  }

  // 入力補完: ```jp_uml ブロックの中で、図の種類・キーワード・色の名前・図の中の名前を候補に出す
  class JpUmlSuggest extends obsidian.EditorSuggest {
    blockAt(editor, lineNo) {
      let start = -1;
      for (let i = lineNo - 1; i >= 0; i--) {
        const l = editor.getLine(i);
        if (/^\s{0,3}(`{3,}|~{3,})/.test(l)) { if (/^\s{0,3}(`{3,}|~{3,})\s*jp_uml\s*$/.test(l)) start = i; break; }
      }
      if (start < 0) return null;
      const out = [];
      for (let i = start + 1; i < editor.lineCount(); i++) { const l = editor.getLine(i); if (i !== lineNo && /^\s{0,3}(`{3,}|~{3,})\s*$/.test(l)) break; out.push(l); }
      return { start, lines: out };
    }
    onTrigger(cursor, editor) {
      const before = editor.getLine(cursor.line).slice(0, cursor.ch);
      const q = /([\p{L}\p{N}_・[\]*.-]*)$/u.exec(before)[1];
      // 1文字以上打ったとき、または ::: のすぐ後ろ（色の名前）だけ出す
      if (!q && !/:::$/.test(before)) return null;
      const b = this.blockAt(editor, cursor.line);
      if (!b) return null;
      this.block = b;
      return { start: { line: cursor.line, ch: cursor.ch - q.length }, end: cursor, query: q };
    }
    getSuggestions(ctx) {
      const b = this.block; const lineInBlock = ctx.start.line - b.start - 1;
      const before = ctx.editor.getLine(ctx.start.line).slice(0, ctx.end.ch);
      const q = ctx.query.toLowerCase();
      const seen = new Set();
      return completionsAt(b.lines.join('\n'), lineInBlock, before)
        .filter((c) => (!q || c.label.toLowerCase().startsWith(q) || c.label.toLowerCase().includes(q)) && c.label.toLowerCase() !== q && !seen.has(c.label) && seen.add(c.label))
        .sort((a, c) => (c.label.toLowerCase().startsWith(q) ? 1 : 0) - (a.label.toLowerCase().startsWith(q) ? 1 : 0))
        .slice(0, 30);
    }
    renderSuggestion(c, el) {
      el.addClass('jp-uml-suggest');
      el.createSpan({ text: c.label });
      if (c.detail) el.createSpan({ cls: 'jp-uml-suggest-detail', text: `  ${c.detail}` });
    }
    selectSuggestion(c) {
      const ctx = this.context; if (!ctx) return;
      ctx.editor.replaceRange(c.label, ctx.start, ctx.end);
      ctx.editor.setCursor({ line: ctx.start.line, ch: ctx.start.ch + c.label.length });
      this.close();
    }
  }

  // テンプレートを選ぶ画面
  class TemplatePick extends obsidian.FuzzySuggestModal {
    constructor(app, onPick) { super(app); this.onPick = onPick; this.setPlaceholder('どの図のテンプレートを入れますか？'); }
    getItems() { return templates(); }
    getItemText(t) { return t.label; }
    onChooseItem(t) { this.onPick(t); }
  }

  // フォルダを選ぶ画面（名前を打って絞りこむ）
  class FolderPick extends obsidian.FuzzySuggestModal {
    constructor(app, onPick) { super(app); this.onPick = onPick; this.setPlaceholder('ツリー図にするフォルダを選んでください'); }
    getItems() { return this.app.vault.getAllLoadedFiles().filter((f) => f instanceof obsidian.TFolder); }
    getItemText(f) { return f.isRoot() ? `/（Vault 全体: ${this.app.vault.getName()}）` : f.path; }
    onChooseItem(f) { this.onPick(f); }
  }

  class JpUmlPlugin extends obsidian.Plugin {
    // ノートと同じフォルダに「ノート名-図N.svg」（タイトルがあれば「ノート名-タイトル.svg」）で保存。同じ名前があれば上書き
    async saveSvg(node, src, el, mdCtx) {
      const path = this.outPath(src, el, mdCtx, 'svg');
      const data = standaloneSvg(node);
      const existing = this.app.vault.getAbstractFileByPath(path);
      if (existing instanceof obsidian.TFile) await this.app.vault.modify(existing, data);
      else await this.app.vault.create(path, data);
      return path;
    }

    // PNG（2倍の大きさ）で保存。色を書き出した SVG を画像として読み、canvas に描いて PNG にする
    async savePng(node, src, el, mdCtx) {
      const path = this.outPath(src, el, mdCtx, 'png');
      const svg = standaloneSvg(node);
      const w = parseFloat(node.getAttribute('width')) || node.getBoundingClientRect().width;
      const h = parseFloat(node.getAttribute('height')) || node.getBoundingClientRect().height;
      const scale = 2;
      const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
      try {
        const img = new Image();
        await new Promise((ok, ng) => { img.onload = ok; img.onerror = () => ng(new Error('画像にできませんでした')); img.src = url; });
        const canvas = document.createElement('canvas');
        canvas.width = Math.ceil(w * scale); canvas.height = Math.ceil(h * scale);
        canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
        const blob = await new Promise((ok) => canvas.toBlob(ok, 'image/png'));
        if (!blob) throw new Error('PNG を作れませんでした');
        const data = await blob.arrayBuffer();
        const existing = this.app.vault.getAbstractFileByPath(path);
        if (existing instanceof obsidian.TFile) await this.app.vault.modifyBinary(existing, data);
        else await this.app.vault.createBinary(path, data);
        return path;
      } finally { URL.revokeObjectURL(url); }
    }

    // 保存するファイルの場所: ノートと同じフォルダの「ノート名-図N.拡張子」（タイトルがあれば「ノート名-タイトル.拡張子」）
    outPath(src, el, mdCtx, ext) {
      const sourcePath = (mdCtx && mdCtx.sourcePath) || '';
      const file = this.app.vault.getAbstractFileByPath(sourcePath);
      const folder = file && file.parent ? file.parent.path : sourcePath.split('/').slice(0, -1).join('/');
      const base = (file && file.basename) || sourcePath.split('/').pop().replace(/\.md$/i, '') || '図';
      let label = '';
      const t = /^\s*---[\s\S]*?^\s*title\s*:\s*(.+?)\s*$[\s\S]*?^\s*---/m.exec(src);
      if (t) label = safeName(t[1].replace(/^(['"])(.*)\1$/, '$2'));
      if (!label) {
        let n = 1;
        const info = mdCtx && mdCtx.getSectionInfo ? mdCtx.getSectionInfo(el) : null;
        if (info && info.text) n = info.text.split('\n').slice(0, info.lineStart).filter((l) => /^\s*(```|~~~)\s*jp_uml\b/.test(l)).length + 1;
        label = `図${n}`;
      }
      const name = `${safeName(base) || '図'}-${label}.${ext}`;
      return obsidian.normalizePath(folder && folder !== '/' ? `${folder}/${name}` : name);
    }

    // ツリー図を、ノートと同じフォルダの下に、実際のフォルダ・ファイルとして作る（すでにあるものは触らない）
    async planTree(src, mdCtx) {
      const sourcePath = (mdCtx && mdCtx.sourcePath) || '';
      const file = this.app.vault.getAbstractFileByPath(sourcePath);
      const base = file && file.parent ? file.parent.path : sourcePath.split('/').slice(0, -1).join('/');
      const at = (rel) => obsidian.normalizePath(base && base !== '/' ? `${base}/${rel}` : rel);
      // 途中のフォルダ（src/main.ts の src など）も、作るものに入れる
      const list = []; const seen = new Set();
      for (const e of treePaths(src)) {
        const segs = e.path.split('/');
        for (let k = 1; k <= segs.length; k++) {
          const rel = segs.slice(0, k).join('/');
          if (seen.has(rel)) continue;
          seen.add(rel);
          list.push({ rel, path: at(rel), folder: k < segs.length || e.folder });
        }
      }
      const adapter = this.app.vault.adapter;
      const plan = { base: base && base !== '/' ? base : '', create: [], exists: [], conflict: [] };
      for (const x of list) {
        // 作れないものの中身も作れない
        if (plan.conflict.some((c) => x.rel.startsWith(`${c.rel}/`))) { plan.conflict.push(x); continue; }
        const st = await adapter.stat(x.path);
        if (!st) plan.create.push(x);
        else if ((st.type === 'folder') === x.folder) plan.exists.push(x);
        else plan.conflict.push(x);
      }
      return plan;
    }

    async makeTree(plan) {
      const vault = this.app.vault; const adapter = vault.adapter;
      let folders = 0; let files = 0;
      for (const x of plan.create) {
        // 「.」で始まる名前は Obsidian のファイル一覧に出ないので、直接書く
        const hidden = x.path.split('/').some((seg) => seg.startsWith('.'));
        if (x.folder) { if (hidden) await adapter.mkdir(x.path); else await vault.createFolder(x.path); folders++; }
        else { if (hidden) await adapter.write(x.path, ''); else await vault.create(x.path, ''); files++; }
      }
      return { folders, files };
    }

    // フォルダの中身を読んで、ツリー図（```jp_uml ブロック）の文字にする
    //   .git・.obsidian・.trash・node_modules・.DS_Store は読まない。多すぎるときは途中で「...」にする
    async treeBlockOf(folderPath) {
      const adapter = this.app.vault.adapter;
      const skip = new Set(['.git', this.app.vault.configDir, '.obsidian', '.trash', 'node_modules', '.DS_Store']);
      const MAX_ITEMS = 500; const MAX_DEPTH = 12;
      let count = 0; let cut = false;
      const base = (p) => p.split('/').pop();
      const read = async (path, depth) => {
        const kids = [];
        let ls;
        try { ls = await adapter.list(path || '/'); } catch (_) { return kids; }
        const items = [...ls.folders.map((p) => ({ p, folder: true })), ...ls.files.map((p) => ({ p, folder: false }))]
          .filter((x) => !skip.has(base(x.p)));
        if (items.length && depth >= MAX_DEPTH) { cut = true; return [{ more: true }]; }
        // フォルダが先、名前の順（数字は数として）。上限に達したら残りは「...」
        const coll = new Intl.Collator('ja', { numeric: true, sensitivity: 'base' });
        items.sort((a, b) => (b.folder ? 1 : 0) - (a.folder ? 1 : 0) || coll.compare(base(a.p), base(b.p)));
        for (const x of items) {
          if (count >= MAX_ITEMS) { cut = true; kids.push({ more: true }); break; }
          count++;
          kids.push({ name: base(x.p), folder: x.folder, children: x.folder ? await read(x.p, depth + 1) : [] });
        }
        return kids;
      };
      const isRoot = !folderPath || folderPath === '/';
      const root = { name: isRoot ? this.app.vault.getName() : base(folderPath), folder: true, children: await read(isRoot ? '' : folderPath, 0) };
      return { text: `\`\`\`jp_uml\n${treeSource(root)}\n\`\`\`\n`, count, cut };
    }

    async copyTreeOf(folderPath) {
      const r = await this.treeBlockOf(folderPath);
      await navigator.clipboard.writeText(r.text);
      new obsidian.Notice(`ツリー図をコピーしました（${r.count} 個${r.cut ? '。多いので一部を「...」で省きました' : ''}）`);
    }

    onload() {
      this.registerEditorSuggest(new JpUmlSuggest(this.app));
      // ファイル一覧でフォルダを右クリック →「ツリー図としてコピー」
      this.registerEvent(this.app.workspace.on('file-menu', (menu, file) => {
        if (!(file instanceof obsidian.TFolder)) return;
        menu.addItem((item) => item.setTitle('ツリー図としてコピー').setIcon('folder-tree').onClick(() => this.copyTreeOf(file.path).catch((e) => new obsidian.Notice(`コピーできませんでした（${e && e.message}）`))));
      }));
      // コマンド「テンプレートを挿入」: 図の種類を選ぶと、書き出しをカーソルの位置に入れる
      this.addCommand({
        id: 'insert-template',
        name: 'テンプレートを挿入',
        editorCallback: (editor) => {
          new TemplatePick(this.app, (t) => {
            const cur = editor.getCursor(); const line = editor.getLine(cur.line);
            const text = `\`\`\`jp_uml\n${t.src}\n\`\`\`\n`;
            editor.replaceRange(`${line.trim() ? '\n' : ''}${text}`, line.trim() ? { line: cur.line, ch: line.length } : cur);
          }).open();
        },
      });
      // コマンド「Mermaid の図を jp_uml に変換」: 選んだ範囲（選んでいなければノート全体）の ```mermaid を ```jp_uml にする
      this.addCommand({
        id: 'convert-mermaid',
        name: 'Mermaid の図を jp_uml に変換',
        editorCallback: (editor) => {
          const sel = editor.somethingSelected();
          const r = convertMermaidBlocks(sel ? editor.getSelection() : editor.getValue());
          if (r.converted) {
            if (sel) editor.replaceSelection(r.text);
            else { const last = editor.lastLine(); editor.replaceRange(r.text, { line: 0, ch: 0 }, { line: last, ch: editor.getLine(last).length }); }
          }
          new obsidian.Notice(r.converted || r.skipped.length
            ? `${r.converted} 個の図を変換しました${r.skipped.length ? `（jp_uml で描けない種類の図 ${r.skipped.length} 個はそのままです: ${[...new Set(r.skipped)].join('、')}）` : ''}`
            : '```mermaid のブロックが見つかりません');
        },
      });
      // コマンド「フォルダからツリー図を挿入」: フォルダを選ぶと、カーソルの位置にツリー図を入れる
      this.addCommand({
        id: 'insert-folder-tree',
        name: 'フォルダからツリー図を挿入',
        editorCallback: (editor) => {
          new FolderPick(this.app, async (folder) => {
            try {
              const r = await this.treeBlockOf(folder.path);
              const cur = editor.getCursor();
              const line = editor.getLine(cur.line);
              editor.replaceRange(`${line.trim() ? '\n' : ''}${r.text}`, line.trim() ? { line: cur.line, ch: line.length } : cur);
              if (r.cut) new obsidian.Notice('フォルダの中身が多いので、一部を「...」で省きました');
            } catch (e) { new obsidian.Notice(`ツリー図を作れませんでした（${e && e.message}）`); }
          }).open();
        },
      });
      this.registerMarkdownCodeBlockProcessor('jp_uml', (src, el, mdCtx) => {
        el.addClass('jp-uml-container');
        try {
          const { svg, warnings } = render(src, { measure: canvasMeasure(), icon: obsidianIcon });
          const doc = new DOMParser().parseFromString(svg, 'image/svg+xml');
          const node = document.importNode(doc.documentElement, true);
          el.appendChild(node);
          // click のリンク: URL はブラウザで、それ以外は Vault の中のノートとして開く
          node.querySelectorAll('a.jp-uml-link').forEach((a) => {
            a.addEventListener('click', (ev) => {
              ev.preventDefault();
              const href = a.getAttribute('data-href') || '';
              const target = a.getAttribute('target') || '_blank';
              if (/^[a-z][\w+.-]*:/i.test(href)) window.open(href, target);
              else this.app.workspace.openLinkText(href, (mdCtx && mdCtx.sourcePath) || '', target === '_blank');
            });
          });
          let isTree = false;
          try { isTree = parse(src).type === 'tree'; } catch (_) { /* 描けているので起きない */ }
          const tools = el.createDiv({ cls: 'jp-uml-tools' });
          const saveBtn = tools.createEl('button', { cls: 'jp-uml-save', text: 'SVGで保存' });
          saveBtn.addEventListener('click', async () => {
            try {
              const path = await this.saveSvg(node, src, el, mdCtx);
              new obsidian.Notice(`SVG を保存しました: ${path}`);
            } catch (e) {
              console.error(e);
              new obsidian.Notice(`SVG を保存できませんでした（${e && e.message}）`);
            }
          });
          const pngBtn = tools.createEl('button', { cls: 'jp-uml-save-png', text: 'PNGで保存' });
          pngBtn.addEventListener('click', async () => {
            try {
              const path = await this.savePng(node, src, el, mdCtx);
              new obsidian.Notice(`PNG を保存しました: ${path}`);
            } catch (e) {
              console.error(e);
              new obsidian.Notice(`PNG を保存できませんでした（${e && e.message}）`);
            }
          });
          const btn = tools.createEl('button', { cls: 'jp-uml-copy', text: 'SVGをコピー' });
          btn.addEventListener('click', async () => {
            await navigator.clipboard.writeText(standaloneSvg(node));
            new obsidian.Notice('SVG をコピーしました');
          });
          if (isTree) {
            const mk = tools.createEl('button', { cls: 'jp-uml-make', text: 'フォルダ・ファイルを作成' });
            mk.addEventListener('click', async () => {
              try {
                const plan = await this.planTree(src, mdCtx);
                if (!plan.create.length && !plan.conflict.length) { new obsidian.Notice('ツリーのフォルダ・ファイルは、すべてもうあります'); return; }
                new TreeConfirm(this.app, plan, async () => {
                  try {
                    const r = await this.makeTree(plan);
                    new obsidian.Notice(`フォルダ ${r.folders} 個・ファイル ${r.files} 個を作成しました`);
                  } catch (e) {
                    console.error(e);
                    new obsidian.Notice(`作成の途中で失敗しました（${e && e.message}）`);
                  }
                }).open();
              } catch (e) {
                new obsidian.Notice(e instanceof JpUmlError ? `作成できません: ${e.message}` : `作成できません（${e && e.message}）`);
              }
            });
          }
          if (warnings.length) el.createEl('div', { cls: 'jp-uml-warn', text: warnings.map((w) => `⚠ ${w}`).join('\n') });
        } catch (e) {
          el.createEl('pre', { cls: 'jp-uml-error', text: `jp_uml: ${e instanceof JpUmlError ? e.message : `描画に失敗しました（${e && e.message}）`}` });
          if (!(e instanceof JpUmlError)) console.error(e);
        }
      });
    }
  }
  module.exports = JpUmlPlugin;
  module.exports.engine = engine;
} else {
  module.exports = engine;
}

  return module.exports;
})();
const ICONS = {"icons":{"a-arrow-down":"<path d=\"M3.5 13h6\"/><path d=\"m2 16 4.5-9 4.5 9\"/><path d=\"M18 7v9\"/><path d=\"m14 12 4 4 4-4\"/>","a-arrow-up":"<path d=\"M3.5 13h6\"/><path d=\"m2 16 4.5-9 4.5 9\"/><path d=\"M18 16V7\"/><path d=\"m14 11 4-4 4 4\"/>","a-large-small":"<path d=\"M21 14h-5\"/><path d=\"M16 16v-3.5a2.5 2.5 0 0 1 5 0V16\"/><path d=\"M4.5 13h6\"/><path d=\"m3 16 4.5-9 4.5 9\"/>","accessibility":"<circle cx=\"16\" cy=\"4\" r=\"1\"/><path d=\"m18 19 1-7-6 1\"/><path d=\"m5 8 3-3 5.5 3-2.36 3.5\"/><path d=\"M4.24 14.5a5 5 0 0 0 6.88 6\"/><path d=\"M13.76 17.5a5 5 0 0 0-6.88-6\"/>","activity":"<path d=\"M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2\"/>","air-vent":"<path d=\"M6 12H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2\"/><path d=\"M6 8h12\"/><path d=\"M18.3 17.7a2.5 2.5 0 0 1-3.16 3.83 2.53 2.53 0 0 1-1.14-2V12\"/><path d=\"M6.6 15.6A2 2 0 1 0 10 17v-5\"/>","airplay":"<path d=\"M5 17H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-1\"/><path d=\"m12 15 5 6H7Z\"/>","alarm-clock-check":"<circle cx=\"12\" cy=\"13\" r=\"8\"/><path d=\"M5 3 2 6\"/><path d=\"m22 6-3-3\"/><path d=\"M6.38 18.7 4 21\"/><path d=\"M17.64 18.67 20 21\"/><path d=\"m9 13 2 2 4-4\"/>","alarm-clock-minus":"<circle cx=\"12\" cy=\"13\" r=\"8\"/><path d=\"M5 3 2 6\"/><path d=\"m22 6-3-3\"/><path d=\"M6.38 18.7 4 21\"/><path d=\"M17.64 18.67 20 21\"/><path d=\"M9 13h6\"/>","alarm-clock-off":"<path d=\"M6.87 6.87a8 8 0 1 0 11.26 11.26\"/><path d=\"M19.9 14.25a8 8 0 0 0-9.15-9.15\"/><path d=\"m22 6-3-3\"/><path d=\"M6.26 18.67 4 21\"/><path d=\"m2 2 20 20\"/><path d=\"M4 4 2 6\"/>","alarm-clock-plus":"<circle cx=\"12\" cy=\"13\" r=\"8\"/><path d=\"M5 3 2 6\"/><path d=\"m22 6-3-3\"/><path d=\"M6.38 18.7 4 21\"/><path d=\"M17.64 18.67 20 21\"/><path d=\"M12 10v6\"/><path d=\"M9 13h6\"/>","alarm-clock":"<circle cx=\"12\" cy=\"13\" r=\"8\"/><path d=\"M12 9v4l2 2\"/><path d=\"M5 3 2 6\"/><path d=\"m22 6-3-3\"/><path d=\"M6.38 18.7 4 21\"/><path d=\"M17.64 18.67 20 21\"/>","alarm-smoke":"<path d=\"M11 21c0-2.5 2-2.5 2-5\"/><path d=\"M16 21c0-2.5 2-2.5 2-5\"/><path d=\"m19 8-.8 3a1.25 1.25 0 0 1-1.2 1H7a1.25 1.25 0 0 1-1.2-1L5 8\"/><path d=\"M21 3a1 1 0 0 1 1 1v2a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V4a1 1 0 0 1 1-1z\"/><path d=\"M6 21c0-2.5 2-2.5 2-5\"/>","album":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\" ry=\"2\"/><polyline points=\"11 3 11 11 14 8 17 11 17 3\"/>","align-center-horizontal":"<path d=\"M2 12h20\"/><path d=\"M10 16v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-4\"/><path d=\"M10 8V4a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v4\"/><path d=\"M20 16v1a2 2 0 0 1-2 2h-2a2 2 0 0 1-2-2v-1\"/><path d=\"M14 8V7c0-1.1.9-2 2-2h2a2 2 0 0 1 2 2v1\"/>","align-center-vertical":"<path d=\"M12 2v20\"/><path d=\"M8 10H4a2 2 0 0 1-2-2V6c0-1.1.9-2 2-2h4\"/><path d=\"M16 10h4a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2h-4\"/><path d=\"M8 20H7a2 2 0 0 1-2-2v-2c0-1.1.9-2 2-2h1\"/><path d=\"M16 14h1a2 2 0 0 1 2 2v2a2 2 0 0 1-2 2h-1\"/>","align-center":"<path d=\"M17 12H7\"/><path d=\"M19 18H5\"/><path d=\"M21 6H3\"/>","align-end-horizontal":"<rect width=\"6\" height=\"16\" x=\"4\" y=\"2\" rx=\"2\"/><rect width=\"6\" height=\"9\" x=\"14\" y=\"9\" rx=\"2\"/><path d=\"M22 22H2\"/>","align-end-vertical":"<rect width=\"16\" height=\"6\" x=\"2\" y=\"4\" rx=\"2\"/><rect width=\"9\" height=\"6\" x=\"9\" y=\"14\" rx=\"2\"/><path d=\"M22 22V2\"/>","align-horizontal-distribute-center":"<rect width=\"6\" height=\"14\" x=\"4\" y=\"5\" rx=\"2\"/><rect width=\"6\" height=\"10\" x=\"14\" y=\"7\" rx=\"2\"/><path d=\"M17 22v-5\"/><path d=\"M17 7V2\"/><path d=\"M7 22v-3\"/><path d=\"M7 5V2\"/>","align-horizontal-distribute-end":"<rect width=\"6\" height=\"14\" x=\"4\" y=\"5\" rx=\"2\"/><rect width=\"6\" height=\"10\" x=\"14\" y=\"7\" rx=\"2\"/><path d=\"M10 2v20\"/><path d=\"M20 2v20\"/>","align-horizontal-distribute-start":"<rect width=\"6\" height=\"14\" x=\"4\" y=\"5\" rx=\"2\"/><rect width=\"6\" height=\"10\" x=\"14\" y=\"7\" rx=\"2\"/><path d=\"M4 2v20\"/><path d=\"M14 2v20\"/>","align-horizontal-justify-center":"<rect width=\"6\" height=\"14\" x=\"2\" y=\"5\" rx=\"2\"/><rect width=\"6\" height=\"10\" x=\"16\" y=\"7\" rx=\"2\"/><path d=\"M12 2v20\"/>","align-horizontal-justify-end":"<rect width=\"6\" height=\"14\" x=\"2\" y=\"5\" rx=\"2\"/><rect width=\"6\" height=\"10\" x=\"12\" y=\"7\" rx=\"2\"/><path d=\"M22 2v20\"/>","align-horizontal-justify-start":"<rect width=\"6\" height=\"14\" x=\"6\" y=\"5\" rx=\"2\"/><rect width=\"6\" height=\"10\" x=\"16\" y=\"7\" rx=\"2\"/><path d=\"M2 2v20\"/>","align-horizontal-space-around":"<rect width=\"6\" height=\"10\" x=\"9\" y=\"7\" rx=\"2\"/><path d=\"M4 22V2\"/><path d=\"M20 22V2\"/>","align-horizontal-space-between":"<rect width=\"6\" height=\"14\" x=\"3\" y=\"5\" rx=\"2\"/><rect width=\"6\" height=\"10\" x=\"15\" y=\"7\" rx=\"2\"/><path d=\"M3 2v20\"/><path d=\"M21 2v20\"/>","align-justify":"<path d=\"M3 12h18\"/><path d=\"M3 18h18\"/><path d=\"M3 6h18\"/>","align-left":"<path d=\"M15 12H3\"/><path d=\"M17 18H3\"/><path d=\"M21 6H3\"/>","align-right":"<path d=\"M21 12H9\"/><path d=\"M21 18H7\"/><path d=\"M21 6H3\"/>","align-start-horizontal":"<rect width=\"6\" height=\"16\" x=\"4\" y=\"6\" rx=\"2\"/><rect width=\"6\" height=\"9\" x=\"14\" y=\"6\" rx=\"2\"/><path d=\"M22 2H2\"/>","align-start-vertical":"<rect width=\"9\" height=\"6\" x=\"6\" y=\"14\" rx=\"2\"/><rect width=\"16\" height=\"6\" x=\"6\" y=\"4\" rx=\"2\"/><path d=\"M2 2v20\"/>","align-vertical-distribute-center":"<path d=\"M22 17h-3\"/><path d=\"M22 7h-5\"/><path d=\"M5 17H2\"/><path d=\"M7 7H2\"/><rect x=\"5\" y=\"14\" width=\"14\" height=\"6\" rx=\"2\"/><rect x=\"7\" y=\"4\" width=\"10\" height=\"6\" rx=\"2\"/>","align-vertical-distribute-end":"<rect width=\"14\" height=\"6\" x=\"5\" y=\"14\" rx=\"2\"/><rect width=\"10\" height=\"6\" x=\"7\" y=\"4\" rx=\"2\"/><path d=\"M2 20h20\"/><path d=\"M2 10h20\"/>","align-vertical-distribute-start":"<rect width=\"14\" height=\"6\" x=\"5\" y=\"14\" rx=\"2\"/><rect width=\"10\" height=\"6\" x=\"7\" y=\"4\" rx=\"2\"/><path d=\"M2 14h20\"/><path d=\"M2 4h20\"/>","align-vertical-justify-center":"<rect width=\"14\" height=\"6\" x=\"5\" y=\"16\" rx=\"2\"/><rect width=\"10\" height=\"6\" x=\"7\" y=\"2\" rx=\"2\"/><path d=\"M2 12h20\"/>","align-vertical-justify-end":"<rect width=\"14\" height=\"6\" x=\"5\" y=\"12\" rx=\"2\"/><rect width=\"10\" height=\"6\" x=\"7\" y=\"2\" rx=\"2\"/><path d=\"M2 22h20\"/>","align-vertical-justify-start":"<rect width=\"14\" height=\"6\" x=\"5\" y=\"16\" rx=\"2\"/><rect width=\"10\" height=\"6\" x=\"7\" y=\"6\" rx=\"2\"/><path d=\"M2 2h20\"/>","align-vertical-space-around":"<rect width=\"10\" height=\"6\" x=\"7\" y=\"9\" rx=\"2\"/><path d=\"M22 20H2\"/><path d=\"M22 4H2\"/>","align-vertical-space-between":"<rect width=\"14\" height=\"6\" x=\"5\" y=\"15\" rx=\"2\"/><rect width=\"10\" height=\"6\" x=\"7\" y=\"3\" rx=\"2\"/><path d=\"M2 21h20\"/><path d=\"M2 3h20\"/>","ambulance":"<path d=\"M10 10H6\"/><path d=\"M14 18V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v11a1 1 0 0 0 1 1h2\"/><pathd=\"M19 18h2a1 1 0 0 0 1-1v-3.28a1 1 0 0 0-.684-.948l-1.923-.641a1 1 0 0 1-.578-.502l-1.539-3.076A1 1 0 0 0 16.382 8H14\"/><path d=\"M8 8v4\"/><path d=\"M9 18h6\"/><circle cx=\"17\" cy=\"18\" r=\"2\"/><circle cx=\"7\" cy=\"18\" r=\"2\"/>","ampersand":"<path d=\"M17.5 12c0 4.4-3.6 8-8 8A4.5 4.5 0 0 1 5 15.5c0-6 8-4 8-8.5a3 3 0 1 0-6 0c0 3 2.5 8.5 12 13\"/><path d=\"M16 12h3\"/>","ampersands":"<path d=\"M10 17c-5-3-7-7-7-9a2 2 0 0 1 4 0c0 2.5-5 2.5-5 6 0 1.7 1.3 3 3 3 2.8 0 5-2.2 5-5\"/><path d=\"M22 17c-5-3-7-7-7-9a2 2 0 0 1 4 0c0 2.5-5 2.5-5 6 0 1.7 1.3 3 3 3 2.8 0 5-2.2 5-5\"/>","amphora":"<path d=\"M10 2v5.632c0 .424-.272.795-.653.982A6 6 0 0 0 6 14c.006 4 3 7 5 8\"/><path d=\"M10 5H8a2 2 0 0 0 0 4h.68\"/><path d=\"M14 2v5.632c0 .424.272.795.652.982A6 6 0 0 1 18 14c0 4-3 7-5 8\"/><path d=\"M14 5h2a2 2 0 0 1 0 4h-.68\"/><path d=\"M18 22H6\"/><path d=\"M9 2h6\"/>","anchor":"<path d=\"M12 22V8\"/><path d=\"M5 12H2a10 10 0 0 0 20 0h-3\"/><circle cx=\"12\" cy=\"5\" r=\"3\"/>","angry":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><path d=\"M16 16s-1.5-2-4-2-4 2-4 2\"/><path d=\"M7.5 8 10 9\"/><path d=\"m14 9 2.5-1\"/><path d=\"M9 10h.01\"/><path d=\"M15 10h.01\"/>","annoyed":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><path d=\"M8 15h8\"/><path d=\"M8 9h2\"/><path d=\"M14 9h2\"/>","antenna":"<path d=\"M2 12 7 2\"/><path d=\"m7 12 5-10\"/><path d=\"m12 12 5-10\"/><path d=\"m17 12 5-10\"/><path d=\"M4.5 7h15\"/><path d=\"M12 16v6\"/>","anvil":"<path d=\"M7 10H6a4 4 0 0 1-4-4 1 1 0 0 1 1-1h4\"/><path d=\"M7 5a1 1 0 0 1 1-1h13a1 1 0 0 1 1 1 7 7 0 0 1-7 7H8a1 1 0 0 1-1-1z\"/><path d=\"M9 12v5\"/><path d=\"M15 12v5\"/><path d=\"M5 20a3 3 0 0 1 3-3h8a3 3 0 0 1 3 3 1 1 0 0 1-1 1H6a1 1 0 0 1-1-1\"/>","aperture":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><path d=\"m14.31 8 5.74 9.94\"/><path d=\"M9.69 8h11.48\"/><path d=\"m7.38 12 5.74-9.94\"/><path d=\"M9.69 16 3.95 6.06\"/><path d=\"M14.31 16H2.83\"/><path d=\"m16.62 12-5.74 9.94\"/>","app-window-mac":"<rect width=\"20\" height=\"16\" x=\"2\" y=\"4\" rx=\"2\"/><path d=\"M6 8h.01\"/><path d=\"M10 8h.01\"/><path d=\"M14 8h.01\"/>","app-window":"<rect x=\"2\" y=\"4\" width=\"20\" height=\"16\" rx=\"2\"/><path d=\"M10 4v4\"/><path d=\"M2 8h20\"/><path d=\"M6 4v4\"/>","apple":"<path d=\"M12 20.94c1.5 0 2.75 1.06 4 1.06 3 0 6-8 6-12.22A4.91 4.91 0 0 0 17 5c-2.22 0-4 1.44-5 2-1-.56-2.78-2-5-2a4.9 4.9 0 0 0-5 4.78C2 14 5 22 8 22c1.25 0 2.5-1.06 4-1.06Z\"/><path d=\"M10 2c1 .5 2 2 2 5\"/>","archive-restore":"<rect width=\"20\" height=\"5\" x=\"2\" y=\"3\" rx=\"1\"/><path d=\"M4 8v11a2 2 0 0 0 2 2h2\"/><path d=\"M20 8v11a2 2 0 0 1-2 2h-2\"/><path d=\"m9 15 3-3 3 3\"/><path d=\"M12 12v9\"/>","archive-x":"<rect width=\"20\" height=\"5\" x=\"2\" y=\"3\" rx=\"1\"/><path d=\"M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8\"/><path d=\"m9.5 17 5-5\"/><path d=\"m9.5 12 5 5\"/>","archive":"<rect width=\"20\" height=\"5\" x=\"2\" y=\"3\" rx=\"1\"/><path d=\"M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8\"/><path d=\"M10 12h4\"/>","armchair":"<path d=\"M19 9V6a2 2 0 0 0-2-2H7a2 2 0 0 0-2 2v3\"/><path d=\"M3 16a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-5a2 2 0 0 0-4 0v1.5a.5.5 0 0 1-.5.5h-9a.5.5 0 0 1-.5-.5V11a2 2 0 0 0-4 0z\"/><path d=\"M5 18v2\"/><path d=\"M19 18v2\"/>","arrow-big-down-dash":"<path d=\"M15 5H9\"/><path d=\"M15 9v3h4l-7 7-7-7h4V9z\"/>","arrow-big-down":"<path d=\"M15 6v6h4l-7 7-7-7h4V6h6z\"/>","arrow-big-left-dash":"<path d=\"M19 15V9\"/><path d=\"M15 15h-3v4l-7-7 7-7v4h3v6z\"/>","arrow-big-left":"<path d=\"M18 15h-6v4l-7-7 7-7v4h6v6z\"/>","arrow-big-right-dash":"<path d=\"M5 9v6\"/><path d=\"M9 9h3V5l7 7-7 7v-4H9V9z\"/>","arrow-big-right":"<path d=\"M6 9h6V5l7 7-7 7v-4H6V9z\"/>","arrow-big-up-dash":"<path d=\"M9 19h6\"/><path d=\"M9 15v-3H5l7-7 7 7h-4v3H9z\"/>","arrow-big-up":"<path d=\"M9 18v-6H5l7-7 7 7h-4v6H9z\"/>","arrow-down-0-1":"<path d=\"m3 16 4 4 4-4\"/><path d=\"M7 20V4\"/><rect x=\"15\" y=\"4\" width=\"4\" height=\"6\" ry=\"2\"/><path d=\"M17 20v-6h-2\"/><path d=\"M15 20h4\"/>","arrow-down-1-0":"<path d=\"m3 16 4 4 4-4\"/><path d=\"M7 20V4\"/><path d=\"M17 10V4h-2\"/><path d=\"M15 10h4\"/><rect x=\"15\" y=\"14\" width=\"4\" height=\"6\" ry=\"2\"/>","arrow-down-a-z":"<path d=\"m3 16 4 4 4-4\"/><path d=\"M7 20V4\"/><path d=\"M20 8h-5\"/><path d=\"M15 10V6.5a2.5 2.5 0 0 1 5 0V10\"/><path d=\"M15 14h5l-5 6h5\"/>","arrow-down-from-line":"<path d=\"M19 3H5\"/><path d=\"M12 21V7\"/><path d=\"m6 15 6 6 6-6\"/>","arrow-down-left":"<path d=\"M17 7 7 17\"/><path d=\"M17 17H7V7\"/>","arrow-down-narrow-wide":"<path d=\"m3 16 4 4 4-4\"/><path d=\"M7 20V4\"/><path d=\"M11 4h4\"/><path d=\"M11 8h7\"/><path d=\"M11 12h10\"/>","arrow-down-right":"<path d=\"m7 7 10 10\"/><path d=\"M17 7v10H7\"/>","arrow-down-to-dot":"<path d=\"M12 2v14\"/><path d=\"m19 9-7 7-7-7\"/><circle cx=\"12\" cy=\"21\" r=\"1\"/>","arrow-down-to-line":"<path d=\"M12 17V3\"/><path d=\"m6 11 6 6 6-6\"/><path d=\"M19 21H5\"/>","arrow-down-up":"<path d=\"m3 16 4 4 4-4\"/><path d=\"M7 20V4\"/><path d=\"m21 8-4-4-4 4\"/><path d=\"M17 4v16\"/>","arrow-down-wide-narrow":"<path d=\"m3 16 4 4 4-4\"/><path d=\"M7 20V4\"/><path d=\"M11 4h10\"/><path d=\"M11 8h7\"/><path d=\"M11 12h4\"/>","arrow-down-z-a":"<path d=\"m3 16 4 4 4-4\"/><path d=\"M7 4v16\"/><path d=\"M15 4h5l-5 6h5\"/><path d=\"M15 20v-3.5a2.5 2.5 0 0 1 5 0V20\"/><path d=\"M20 18h-5\"/>","arrow-down":"<path d=\"M12 5v14\"/><path d=\"m19 12-7 7-7-7\"/>","arrow-left-from-line":"<path d=\"m9 6-6 6 6 6\"/><path d=\"M3 12h14\"/><path d=\"M21 19V5\"/>","arrow-left-right":"<path d=\"M8 3 4 7l4 4\"/><path d=\"M4 7h16\"/><path d=\"m16 21 4-4-4-4\"/><path d=\"M20 17H4\"/>","arrow-left-to-line":"<path d=\"M3 19V5\"/><path d=\"m13 6-6 6 6 6\"/><path d=\"M7 12h14\"/>","arrow-left":"<path d=\"m12 19-7-7 7-7\"/><path d=\"M19 12H5\"/>","arrow-right-from-line":"<path d=\"M3 5v14\"/><path d=\"M21 12H7\"/><path d=\"m15 18 6-6-6-6\"/>","arrow-right-left":"<path d=\"m16 3 4 4-4 4\"/><path d=\"M20 7H4\"/><path d=\"m8 21-4-4 4-4\"/><path d=\"M4 17h16\"/>","arrow-right-to-line":"<path d=\"M17 12H3\"/><path d=\"m11 18 6-6-6-6\"/><path d=\"M21 5v14\"/>","arrow-right":"<path d=\"M5 12h14\"/><path d=\"m12 5 7 7-7 7\"/>","arrow-up-0-1":"<path d=\"m3 8 4-4 4 4\"/><path d=\"M7 4v16\"/><rect x=\"15\" y=\"4\" width=\"4\" height=\"6\" ry=\"2\"/><path d=\"M17 20v-6h-2\"/><path d=\"M15 20h4\"/>","arrow-up-1-0":"<path d=\"m3 8 4-4 4 4\"/><path d=\"M7 4v16\"/><path d=\"M17 10V4h-2\"/><path d=\"M15 10h4\"/><rect x=\"15\" y=\"14\" width=\"4\" height=\"6\" ry=\"2\"/>","arrow-up-a-z":"<path d=\"m3 8 4-4 4 4\"/><path d=\"M7 4v16\"/><path d=\"M20 8h-5\"/><path d=\"M15 10V6.5a2.5 2.5 0 0 1 5 0V10\"/><path d=\"M15 14h5l-5 6h5\"/>","arrow-up-down":"<path d=\"m21 16-4 4-4-4\"/><path d=\"M17 20V4\"/><path d=\"m3 8 4-4 4 4\"/><path d=\"M7 4v16\"/>","arrow-up-from-dot":"<path d=\"m5 9 7-7 7 7\"/><path d=\"M12 16V2\"/><circle cx=\"12\" cy=\"21\" r=\"1\"/>","arrow-up-from-line":"<path d=\"m18 9-6-6-6 6\"/><path d=\"M12 3v14\"/><path d=\"M5 21h14\"/>","arrow-up-left":"<path d=\"M7 17V7h10\"/><path d=\"M17 17 7 7\"/>","arrow-up-narrow-wide":"<path d=\"m3 8 4-4 4 4\"/><path d=\"M7 4v16\"/><path d=\"M11 12h4\"/><path d=\"M11 16h7\"/><path d=\"M11 20h10\"/>","arrow-up-right":"<path d=\"M7 7h10v10\"/><path d=\"M7 17 17 7\"/>","arrow-up-to-line":"<path d=\"M5 3h14\"/><path d=\"m18 13-6-6-6 6\"/><path d=\"M12 7v14\"/>","arrow-up-wide-narrow":"<path d=\"m3 8 4-4 4 4\"/><path d=\"M7 4v16\"/><path d=\"M11 12h10\"/><path d=\"M11 16h7\"/><path d=\"M11 20h4\"/>","arrow-up-z-a":"<path d=\"m3 8 4-4 4 4\"/><path d=\"M7 4v16\"/><path d=\"M15 4h5l-5 6h5\"/><path d=\"M15 20v-3.5a2.5 2.5 0 0 1 5 0V20\"/><path d=\"M20 18h-5\"/>","arrow-up":"<path d=\"m5 12 7-7 7 7\"/><path d=\"M12 19V5\"/>","arrows-up-from-line":"<path d=\"m4 6 3-3 3 3\"/><path d=\"M7 17V3\"/><path d=\"m14 6 3-3 3 3\"/><path d=\"M17 17V3\"/><path d=\"M4 21h16\"/>","asterisk":"<path d=\"M12 6v12\"/><path d=\"M17.196 9 6.804 15\"/><path d=\"m6.804 9 10.392 6\"/>","at-sign":"<circle cx=\"12\" cy=\"12\" r=\"4\"/><path d=\"M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8\"/>","atom":"<circle cx=\"12\" cy=\"12\" r=\"1\"/><path d=\"M20.2 20.2c2.04-2.03.02-7.36-4.5-11.9-4.54-4.52-9.87-6.54-11.9-4.5-2.04 2.03-.02 7.36 4.5 11.9 4.54 4.52 9.87 6.54 11.9 4.5Z\"/><path d=\"M15.7 15.7c4.52-4.54 6.54-9.87 4.5-11.9-2.03-2.04-7.36-.02-11.9 4.5-4.52 4.54-6.54 9.87-4.5 11.9 2.03 2.04 7.36.02 11.9-4.5Z\"/>","audio-lines":"<path d=\"M2 10v3\"/><path d=\"M6 6v11\"/><path d=\"M10 3v18\"/><path d=\"M14 8v7\"/><path d=\"M18 5v13\"/><path d=\"M22 10v3\"/>","audio-waveform":"<path d=\"M2 13a2 2 0 0 0 2-2V7a2 2 0 0 1 4 0v13a2 2 0 0 0 4 0V4a2 2 0 0 1 4 0v13a2 2 0 0 0 4 0v-4a2 2 0 0 1 2-2\"/>","award":"<path d=\"m15.477 12.89 1.515 8.526a.5.5 0 0 1-.81.47l-3.58-2.687a1 1 0 0 0-1.197 0l-3.586 2.686a.5.5 0 0 1-.81-.469l1.514-8.526\"/><circle cx=\"12\" cy=\"8\" r=\"6\"/>","axe":"<path d=\"m14 12-8.5 8.5a2.12 2.12 0 1 1-3-3L11 9\"/><path d=\"M15 13 9 7l4-4 6 6h3a8 8 0 0 1-7 7z\"/>","axis-3d":"<path d=\"M4 4v16h16\"/><path d=\"m4 20 7-7\"/>","baby":"<path d=\"M9 12h.01\"/><path d=\"M15 12h.01\"/><path d=\"M10 16c.5.3 1.2.5 2 .5s1.5-.2 2-.5\"/><path d=\"M19 6.3a9 9 0 0 1 1.8 3.9 2 2 0 0 1 0 3.6 9 9 0 0 1-17.6 0 2 2 0 0 1 0-3.6A9 9 0 0 1 12 3c2 0 3.5 1.1 3.5 2.5s-.9 2.5-2 2.5c-.8 0-1.5-.4-1.5-1\"/>","backpack":"<path d=\"M4 10a4 4 0 0 1 4-4h8a4 4 0 0 1 4 4v10a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z\"/><path d=\"M8 10h8\"/><path d=\"M8 18h8\"/><path d=\"M8 22v-6a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v6\"/><path d=\"M9 6V4a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2\"/>","badge-alert":"<path d=\"M3.85 8.62a4 4 0 0 1 4.78-4.77 4 4 0 0 1 6.74 0 4 4 0 0 1 4.78 4.78 4 4 0 0 1 0 6.74 4 4 0 0 1-4.77 4.78 4 4 0 0 1-6.75 0 4 4 0 0 1-4.78-4.77 4 4 0 0 1 0-6.76Z\"/><line x1=\"12\" x2=\"12\" y1=\"8\" y2=\"12\"/><line x1=\"12\" x2=\"12.01\" y1=\"16\" y2=\"16\"/>","badge-cent":"<path d=\"M3.85 8.62a4 4 0 0 1 4.78-4.77 4 4 0 0 1 6.74 0 4 4 0 0 1 4.78 4.78 4 4 0 0 1 0 6.74 4 4 0 0 1-4.77 4.78 4 4 0 0 1-6.75 0 4 4 0 0 1-4.78-4.77 4 4 0 0 1 0-6.76Z\"/><path d=\"M12 7v10\"/><path d=\"M15.4 10a4 4 0 1 0 0 4\"/>","badge-check":"<path d=\"M3.85 8.62a4 4 0 0 1 4.78-4.77 4 4 0 0 1 6.74 0 4 4 0 0 1 4.78 4.78 4 4 0 0 1 0 6.74 4 4 0 0 1-4.77 4.78 4 4 0 0 1-6.75 0 4 4 0 0 1-4.78-4.77 4 4 0 0 1 0-6.76Z\"/><path d=\"m9 12 2 2 4-4\"/>","badge-dollar-sign":"<path d=\"M3.85 8.62a4 4 0 0 1 4.78-4.77 4 4 0 0 1 6.74 0 4 4 0 0 1 4.78 4.78 4 4 0 0 1 0 6.74 4 4 0 0 1-4.77 4.78 4 4 0 0 1-6.75 0 4 4 0 0 1-4.78-4.77 4 4 0 0 1 0-6.76Z\"/><path d=\"M16 8h-6a2 2 0 1 0 0 4h4a2 2 0 1 1 0 4H8\"/><path d=\"M12 18V6\"/>","badge-euro":"<path d=\"M3.85 8.62a4 4 0 0 1 4.78-4.77 4 4 0 0 1 6.74 0 4 4 0 0 1 4.78 4.78 4 4 0 0 1 0 6.74 4 4 0 0 1-4.77 4.78 4 4 0 0 1-6.75 0 4 4 0 0 1-4.78-4.77 4 4 0 0 1 0-6.76Z\"/><path d=\"M7 12h5\"/><path d=\"M15 9.4a4 4 0 1 0 0 5.2\"/>","badge-help":"<path d=\"M3.85 8.62a4 4 0 0 1 4.78-4.77 4 4 0 0 1 6.74 0 4 4 0 0 1 4.78 4.78 4 4 0 0 1 0 6.74 4 4 0 0 1-4.77 4.78 4 4 0 0 1-6.75 0 4 4 0 0 1-4.78-4.77 4 4 0 0 1 0-6.76Z\"/><path d=\"M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3\"/><line x1=\"12\" x2=\"12.01\" y1=\"17\" y2=\"17\"/>","badge-indian-rupee":"<path d=\"M3.85 8.62a4 4 0 0 1 4.78-4.77 4 4 0 0 1 6.74 0 4 4 0 0 1 4.78 4.78 4 4 0 0 1 0 6.74 4 4 0 0 1-4.77 4.78 4 4 0 0 1-6.75 0 4 4 0 0 1-4.78-4.77 4 4 0 0 1 0-6.76Z\"/><path d=\"M8 8h8\"/><path d=\"M8 12h8\"/><path d=\"m13 17-5-1h1a4 4 0 0 0 0-8\"/>","badge-info":"<path d=\"M3.85 8.62a4 4 0 0 1 4.78-4.77 4 4 0 0 1 6.74 0 4 4 0 0 1 4.78 4.78 4 4 0 0 1 0 6.74 4 4 0 0 1-4.77 4.78 4 4 0 0 1-6.75 0 4 4 0 0 1-4.78-4.77 4 4 0 0 1 0-6.76Z\"/><line x1=\"12\" x2=\"12\" y1=\"16\" y2=\"12\"/><line x1=\"12\" x2=\"12.01\" y1=\"8\" y2=\"8\"/>","badge-japanese-yen":"<path d=\"M3.85 8.62a4 4 0 0 1 4.78-4.77 4 4 0 0 1 6.74 0 4 4 0 0 1 4.78 4.78 4 4 0 0 1 0 6.74 4 4 0 0 1-4.77 4.78 4 4 0 0 1-6.75 0 4 4 0 0 1-4.78-4.77 4 4 0 0 1 0-6.76Z\"/><path d=\"m9 8 3 3v7\"/><path d=\"m12 11 3-3\"/><path d=\"M9 12h6\"/><path d=\"M9 16h6\"/>","badge-minus":"<path d=\"M3.85 8.62a4 4 0 0 1 4.78-4.77 4 4 0 0 1 6.74 0 4 4 0 0 1 4.78 4.78 4 4 0 0 1 0 6.74 4 4 0 0 1-4.77 4.78 4 4 0 0 1-6.75 0 4 4 0 0 1-4.78-4.77 4 4 0 0 1 0-6.76Z\"/><line x1=\"8\" x2=\"16\" y1=\"12\" y2=\"12\"/>","badge-percent":"<path d=\"M3.85 8.62a4 4 0 0 1 4.78-4.77 4 4 0 0 1 6.74 0 4 4 0 0 1 4.78 4.78 4 4 0 0 1 0 6.74 4 4 0 0 1-4.77 4.78 4 4 0 0 1-6.75 0 4 4 0 0 1-4.78-4.77 4 4 0 0 1 0-6.76Z\"/><path d=\"m15 9-6 6\"/><path d=\"M9 9h.01\"/><path d=\"M15 15h.01\"/>","badge-plus":"<path d=\"M3.85 8.62a4 4 0 0 1 4.78-4.77 4 4 0 0 1 6.74 0 4 4 0 0 1 4.78 4.78 4 4 0 0 1 0 6.74 4 4 0 0 1-4.77 4.78 4 4 0 0 1-6.75 0 4 4 0 0 1-4.78-4.77 4 4 0 0 1 0-6.76Z\"/><line x1=\"12\" x2=\"12\" y1=\"8\" y2=\"16\"/><line x1=\"8\" x2=\"16\" y1=\"12\" y2=\"12\"/>","badge-pound-sterling":"<path d=\"M3.85 8.62a4 4 0 0 1 4.78-4.77 4 4 0 0 1 6.74 0 4 4 0 0 1 4.78 4.78 4 4 0 0 1 0 6.74 4 4 0 0 1-4.77 4.78 4 4 0 0 1-6.75 0 4 4 0 0 1-4.78-4.77 4 4 0 0 1 0-6.76Z\"/><path d=\"M8 12h4\"/><path d=\"M10 16V9.5a2.5 2.5 0 0 1 5 0\"/><path d=\"M8 16h7\"/>","badge-russian-ruble":"<path d=\"M3.85 8.62a4 4 0 0 1 4.78-4.77 4 4 0 0 1 6.74 0 4 4 0 0 1 4.78 4.78 4 4 0 0 1 0 6.74 4 4 0 0 1-4.77 4.78 4 4 0 0 1-6.75 0 4 4 0 0 1-4.78-4.77 4 4 0 0 1 0-6.76Z\"/><path d=\"M9 16h5\"/><path d=\"M9 12h5a2 2 0 1 0 0-4h-3v9\"/>","badge-swiss-franc":"<path d=\"M3.85 8.62a4 4 0 0 1 4.78-4.77 4 4 0 0 1 6.74 0 4 4 0 0 1 4.78 4.78 4 4 0 0 1 0 6.74 4 4 0 0 1-4.77 4.78 4 4 0 0 1-6.75 0 4 4 0 0 1-4.78-4.77 4 4 0 0 1 0-6.76Z\"/><path d=\"M11 17V8h4\"/><path d=\"M11 12h3\"/><path d=\"M9 16h4\"/>","badge-x":"<path d=\"M3.85 8.62a4 4 0 0 1 4.78-4.77 4 4 0 0 1 6.74 0 4 4 0 0 1 4.78 4.78 4 4 0 0 1 0 6.74 4 4 0 0 1-4.77 4.78 4 4 0 0 1-6.75 0 4 4 0 0 1-4.78-4.77 4 4 0 0 1 0-6.76Z\"/><line x1=\"15\" x2=\"9\" y1=\"9\" y2=\"15\"/><line x1=\"9\" x2=\"15\" y1=\"9\" y2=\"15\"/>","badge":"<path d=\"M3.85 8.62a4 4 0 0 1 4.78-4.77 4 4 0 0 1 6.74 0 4 4 0 0 1 4.78 4.78 4 4 0 0 1 0 6.74 4 4 0 0 1-4.77 4.78 4 4 0 0 1-6.75 0 4 4 0 0 1-4.78-4.77 4 4 0 0 1 0-6.76Z\"/>","baggage-claim":"<path d=\"M22 18H6a2 2 0 0 1-2-2V7a2 2 0 0 0-2-2\"/><path d=\"M17 14V4a2 2 0 0 0-2-2h-1a2 2 0 0 0-2 2v10\"/><rect width=\"13\" height=\"8\" x=\"8\" y=\"6\" rx=\"1\"/><circle cx=\"18\" cy=\"20\" r=\"2\"/><circle cx=\"9\" cy=\"20\" r=\"2\"/>","ban":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><path d=\"m4.9 4.9 14.2 14.2\"/>","banana":"<path d=\"M4 13c3.5-2 8-2 10 2a5.5 5.5 0 0 1 8 5\"/><path d=\"M5.15 17.89c5.52-1.52 8.65-6.89 7-12C11.55 4 11.5 2 13 2c3.22 0 5 5.5 5 8 0 6.5-4.2 12-10.49 12C5.11 22 2 22 2 20c0-1.5 1.14-1.55 3.15-2.11Z\"/>","bandage":"<path d=\"M10 10.01h.01\"/><path d=\"M10 14.01h.01\"/><path d=\"M14 10.01h.01\"/><path d=\"M14 14.01h.01\"/><path d=\"M18 6v11.5\"/><path d=\"M6 6v12\"/><rect x=\"2\" y=\"6\" width=\"20\" height=\"12\" rx=\"2\"/>","banknote":"<rect width=\"20\" height=\"12\" x=\"2\" y=\"6\" rx=\"2\"/><circle cx=\"12\" cy=\"12\" r=\"2\"/><path d=\"M6 12h.01M18 12h.01\"/>","barcode":"<path d=\"M3 5v14\"/><path d=\"M8 5v14\"/><path d=\"M12 5v14\"/><path d=\"M17 5v14\"/><path d=\"M21 5v14\"/>","baseline":"<path d=\"M4 20h16\"/><path d=\"m6 16 6-12 6 12\"/><path d=\"M8 12h8\"/>","bath":"<path d=\"M10 4 8 6\"/><path d=\"M17 19v2\"/><path d=\"M2 12h20\"/><path d=\"M7 19v2\"/><path d=\"M9 5 7.621 3.621A2.121 2.121 0 0 0 4 5v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-5\"/>","battery-charging":"<path d=\"M15 7h1a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2h-2\"/><path d=\"M6 7H4a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h1\"/><path d=\"m11 7-3 5h4l-3 5\"/><line x1=\"22\" x2=\"22\" y1=\"11\" y2=\"13\"/>","battery-full":"<rect width=\"16\" height=\"10\" x=\"2\" y=\"7\" rx=\"2\" ry=\"2\"/><line x1=\"22\" x2=\"22\" y1=\"11\" y2=\"13\"/><line x1=\"6\" x2=\"6\" y1=\"11\" y2=\"13\"/><line x1=\"10\" x2=\"10\" y1=\"11\" y2=\"13\"/><line x1=\"14\" x2=\"14\" y1=\"11\" y2=\"13\"/>","battery-low":"<rect width=\"16\" height=\"10\" x=\"2\" y=\"7\" rx=\"2\" ry=\"2\"/><line x1=\"22\" x2=\"22\" y1=\"11\" y2=\"13\"/><line x1=\"6\" x2=\"6\" y1=\"11\" y2=\"13\"/>","battery-medium":"<rect width=\"16\" height=\"10\" x=\"2\" y=\"7\" rx=\"2\" ry=\"2\"/><line x1=\"22\" x2=\"22\" y1=\"11\" y2=\"13\"/><line x1=\"6\" x2=\"6\" y1=\"11\" y2=\"13\"/><line x1=\"10\" x2=\"10\" y1=\"11\" y2=\"13\"/>","battery-warning":"<path d=\"M10 17h.01\"/><path d=\"M10 7v6\"/><path d=\"M14 7h2a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2h-2\"/><path d=\"M22 11v2\"/><path d=\"M6 7H4a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h2\"/>","battery":"<rect width=\"16\" height=\"10\" x=\"2\" y=\"7\" rx=\"2\" ry=\"2\"/><line x1=\"22\" x2=\"22\" y1=\"11\" y2=\"13\"/>","beaker":"<path d=\"M4.5 3h15\"/><path d=\"M6 3v16a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V3\"/><path d=\"M6 14h12\"/>","bean-off":"<path d=\"M9 9c-.64.64-1.521.954-2.402 1.165A6 6 0 0 0 8 22a13.96 13.96 0 0 0 9.9-4.1\"/><path d=\"M10.75 5.093A6 6 0 0 1 22 8c0 2.411-.61 4.68-1.683 6.66\"/><path d=\"M5.341 10.62a4 4 0 0 0 6.487 1.208M10.62 5.341a4.015 4.015 0 0 1 2.039 2.04\"/><line x1=\"2\" x2=\"22\" y1=\"2\" y2=\"22\"/>","bean":"<path d=\"M10.165 6.598C9.954 7.478 9.64 8.36 9 9c-.64.64-1.521.954-2.402 1.165A6 6 0 0 0 8 22c7.732 0 14-6.268 14-14a6 6 0 0 0-11.835-1.402Z\"/><path d=\"M5.341 10.62a4 4 0 1 0 5.279-5.28\"/>","bed-double":"<path d=\"M2 20v-8a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v8\"/><path d=\"M4 10V6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v4\"/><path d=\"M12 4v6\"/><path d=\"M2 18h20\"/>","bed-single":"<path d=\"M3 20v-8a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v8\"/><path d=\"M5 10V6a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v4\"/><path d=\"M3 18h18\"/>","bed":"<path d=\"M2 4v16\"/><path d=\"M2 8h18a2 2 0 0 1 2 2v10\"/><path d=\"M2 17h20\"/><path d=\"M6 8v9\"/>","beef":"<circle cx=\"12.5\" cy=\"8.5\" r=\"2.5\"/><path d=\"M12.5 2a6.5 6.5 0 0 0-6.22 4.6c-1.1 3.13-.78 3.9-3.18 6.08A3 3 0 0 0 5 18c4 0 8.4-1.8 11.4-4.3A6.5 6.5 0 0 0 12.5 2Z\"/><path d=\"m18.5 6 2.19 4.5a6.48 6.48 0 0 1 .31 2 6.49 6.49 0 0 1-2.6 5.2C15.4 20.2 11 22 7 22a3 3 0 0 1-2.68-1.66L2.4 16.5\"/>","beer-off":"<path d=\"M13 13v5\"/><path d=\"M17 11.47V8\"/><path d=\"M17 11h1a3 3 0 0 1 2.745 4.211\"/><path d=\"m2 2 20 20\"/><path d=\"M5 8v12a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2v-3\"/><path d=\"M7.536 7.535C6.766 7.649 6.154 8 5.5 8a2.5 2.5 0 0 1-1.768-4.268\"/><path d=\"M8.727 3.204C9.306 2.767 9.885 2 11 2c1.56 0 2 1.5 3 1.5s1.72-.5 2.5-.5a1 1 0 1 1 0 5c-.78 0-1.5-.5-2.5-.5a3.149 3.149 0 0 0-.842.12\"/><path d=\"M9 14.6V18\"/>","beer":"<path d=\"M17 11h1a3 3 0 0 1 0 6h-1\"/><path d=\"M9 12v6\"/><path d=\"M13 12v6\"/><path d=\"M14 7.5c-1 0-1.44.5-3 .5s-2-.5-3-.5-1.72.5-2.5.5a2.5 2.5 0 0 1 0-5c.78 0 1.57.5 2.5.5S9.44 2 11 2s2 1.5 3 1.5 1.72-.5 2.5-.5a2.5 2.5 0 0 1 0 5c-.78 0-1.5-.5-2.5-.5Z\"/><path d=\"M5 8v12a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V8\"/>","bell-dot":"<path d=\"M19.4 14.9C20.2 16.4 21 17 21 17H3s3-2 3-9c0-3.3 2.7-6 6-6 .7 0 1.3.1 1.9.3\"/><path d=\"M10.3 21a1.94 1.94 0 0 0 3.4 0\"/><circle cx=\"18\" cy=\"8\" r=\"3\"/>","bell-electric":"<path d=\"M18.8 4A6.3 8.7 0 0 1 20 9\"/><path d=\"M9 9h.01\"/><circle cx=\"9\" cy=\"9\" r=\"7\"/><rect width=\"10\" height=\"6\" x=\"4\" y=\"16\" rx=\"2\"/><path d=\"M14 19c3 0 4.6-1.6 4.6-1.6\"/><circle cx=\"20\" cy=\"16\" r=\"2\"/>","bell-minus":"<path d=\"M18.4 12c.8 3.8 2.6 5 2.6 5H3s3-2 3-9c0-3.3 2.7-6 6-6 1.8 0 3.4.8 4.5 2\"/><path d=\"M10.3 21a1.94 1.94 0 0 0 3.4 0\"/><path d=\"M15 8h6\"/>","bell-off":"<path d=\"M8.7 3A6 6 0 0 1 18 8a21.3 21.3 0 0 0 .6 5\"/><path d=\"M17 17H3s3-2 3-9a4.67 4.67 0 0 1 .3-1.7\"/><path d=\"M10.3 21a1.94 1.94 0 0 0 3.4 0\"/><path d=\"m2 2 20 20\"/>","bell-plus":"<path d=\"M19.3 14.8C20.1 16.4 21 17 21 17H3s3-2 3-9c0-3.3 2.7-6 6-6 1 0 1.9.2 2.8.7\"/><path d=\"M10.3 21a1.94 1.94 0 0 0 3.4 0\"/><path d=\"M15 8h6\"/><path d=\"M18 5v6\"/>","bell-ring":"<path d=\"M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9\"/><path d=\"M10.3 21a1.94 1.94 0 0 0 3.4 0\"/><path d=\"M4 2C2.8 3.7 2 5.7 2 8\"/><path d=\"M22 8c0-2.3-.8-4.3-2-6\"/>","bell":"<path d=\"M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9\"/><path d=\"M10.3 21a1.94 1.94 0 0 0 3.4 0\"/>","between-horizontal-end":"<rect width=\"13\" height=\"7\" x=\"3\" y=\"3\" rx=\"1\"/><path d=\"m22 15-3-3 3-3\"/><rect width=\"13\" height=\"7\" x=\"3\" y=\"14\" rx=\"1\"/>","between-horizontal-start":"<rect width=\"13\" height=\"7\" x=\"8\" y=\"3\" rx=\"1\"/><path d=\"m2 9 3 3-3 3\"/><rect width=\"13\" height=\"7\" x=\"8\" y=\"14\" rx=\"1\"/>","between-vertical-end":"<rect width=\"7\" height=\"13\" x=\"3\" y=\"3\" rx=\"1\"/><path d=\"m9 22 3-3 3 3\"/><rect width=\"7\" height=\"13\" x=\"14\" y=\"3\" rx=\"1\"/>","between-vertical-start":"<rect width=\"7\" height=\"13\" x=\"3\" y=\"8\" rx=\"1\"/><path d=\"m15 2-3 3-3-3\"/><rect width=\"7\" height=\"13\" x=\"14\" y=\"8\" rx=\"1\"/>","biceps-flexed":"<path d=\"M12.409 13.017A5 5 0 0 1 22 15c0 3.866-4 7-9 7-4.077 0-8.153-.82-10.371-2.462-.426-.316-.631-.832-.62-1.362C2.118 12.723 2.627 2 10 2a3 3 0 0 1 3 3 2 2 0 0 1-2 2c-1.105 0-1.64-.444-2-1\"/><path d=\"M15 14a5 5 0 0 0-7.584 2\"/><path d=\"M9.964 6.825C8.019 7.977 9.5 13 8 15\"/>","bike":"<circle cx=\"18.5\" cy=\"17.5\" r=\"3.5\"/><circle cx=\"5.5\" cy=\"17.5\" r=\"3.5\"/><circle cx=\"15\" cy=\"5\" r=\"1\"/><path d=\"M12 17.5V14l-3-3 4-3 2 3h2\"/>","binary":"<rect x=\"14\" y=\"14\" width=\"4\" height=\"6\" rx=\"2\"/><rect x=\"6\" y=\"4\" width=\"4\" height=\"6\" rx=\"2\"/><path d=\"M6 20h4\"/><path d=\"M14 10h4\"/><path d=\"M6 14h2v6\"/><path d=\"M14 4h2v6\"/>","binoculars":"<path d=\"M10 10h4\"/><path d=\"M19 7V4a1 1 0 0 0-1-1h-2a1 1 0 0 0-1 1v3\"/><path d=\"M20 21a2 2 0 0 0 2-2v-3.851c0-1.39-2-2.962-2-4.829V8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v11a2 2 0 0 0 2 2z\"/><path d=\"M 22 16 L 2 16\"/><path d=\"M4 21a2 2 0 0 1-2-2v-3.851c0-1.39 2-2.962 2-4.829V8a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v11a2 2 0 0 1-2 2z\"/><path d=\"M9 7V4a1 1 0 0 0-1-1H6a1 1 0 0 0-1 1v3\"/>","biohazard":"<circle cx=\"12\" cy=\"11.9\" r=\"2\"/><path d=\"M6.7 3.4c-.9 2.5 0 5.2 2.2 6.7C6.5 9 3.7 9.6 2 11.6\"/><path d=\"m8.9 10.1 1.4.8\"/><path d=\"M17.3 3.4c.9 2.5 0 5.2-2.2 6.7 2.4-1.2 5.2-.6 6.9 1.5\"/><path d=\"m15.1 10.1-1.4.8\"/><path d=\"M16.7 20.8c-2.6-.4-4.6-2.6-4.7-5.3-.2 2.6-2.1 4.8-4.7 5.2\"/><path d=\"M12 13.9v1.6\"/><path d=\"M13.5 5.4c-1-.2-2-.2-3 0\"/><path d=\"M17 16.4c.7-.7 1.2-1.6 1.5-2.5\"/><path d=\"M5.5 13.9c.3.9.8 1.8 1.5 2.5\"/>","bird":"<path d=\"M16 7h.01\"/><path d=\"M3.4 18H12a8 8 0 0 0 8-8V7a4 4 0 0 0-7.28-2.3L2 20\"/><path d=\"m20 7 2 .5-2 .5\"/><path d=\"M10 18v3\"/><path d=\"M14 17.75V21\"/><path d=\"M7 18a6 6 0 0 0 3.84-10.61\"/>","bitcoin":"<path d=\"M11.767 19.089c4.924.868 6.14-6.025 1.216-6.894m-1.216 6.894L5.86 18.047m5.908 1.042-.347 1.97m1.563-8.864c4.924.869 6.14-6.025 1.215-6.893m-1.215 6.893-3.94-.694m5.155-6.2L8.29 4.26m5.908 1.042.348-1.97M7.48 20.364l3.126-17.727\"/>","blend":"<circle cx=\"9\" cy=\"9\" r=\"7\"/><circle cx=\"15\" cy=\"15\" r=\"7\"/>","blinds":"<path d=\"M3 3h18\"/><path d=\"M20 7H8\"/><path d=\"M20 11H8\"/><path d=\"M10 19h10\"/><path d=\"M8 15h12\"/><path d=\"M4 3v14\"/><circle cx=\"4\" cy=\"19\" r=\"2\"/>","blocks":"<rect width=\"7\" height=\"7\" x=\"14\" y=\"3\" rx=\"1\"/><path d=\"M10 21V8a1 1 0 0 0-1-1H4a1 1 0 0 0-1 1v12a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-5a1 1 0 0 0-1-1H3\"/>","bluetooth-connected":"<path d=\"m7 7 10 10-5 5V2l5 5L7 17\"/><line x1=\"18\" x2=\"21\" y1=\"12\" y2=\"12\"/><line x1=\"3\" x2=\"6\" y1=\"12\" y2=\"12\"/>","bluetooth-off":"<path d=\"m17 17-5 5V12l-5 5\"/><path d=\"m2 2 20 20\"/><path d=\"M14.5 9.5 17 7l-5-5v4.5\"/>","bluetooth-searching":"<path d=\"m7 7 10 10-5 5V2l5 5L7 17\"/><path d=\"M20.83 14.83a4 4 0 0 0 0-5.66\"/><path d=\"M18 12h.01\"/>","bluetooth":"<path d=\"m7 7 10 10-5 5V2l5 5L7 17\"/>","bold":"<path d=\"M6 12h9a4 4 0 0 1 0 8H7a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h7a4 4 0 0 1 0 8\"/>","bolt":"<path d=\"M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z\"/><circle cx=\"12\" cy=\"12\" r=\"4\"/>","bomb":"<circle cx=\"11\" cy=\"13\" r=\"9\"/><path d=\"M14.35 4.65 16.3 2.7a2.41 2.41 0 0 1 3.4 0l1.6 1.6a2.4 2.4 0 0 1 0 3.4l-1.95 1.95\"/><path d=\"m22 2-1.5 1.5\"/>","bone":"<path d=\"M17 10c.7-.7 1.69 0 2.5 0a2.5 2.5 0 1 0 0-5 .5.5 0 0 1-.5-.5 2.5 2.5 0 1 0-5 0c0 .81.7 1.8 0 2.5l-7 7c-.7.7-1.69 0-2.5 0a2.5 2.5 0 0 0 0 5c.28 0 .5.22.5.5a2.5 2.5 0 1 0 5 0c0-.81-.7-1.8 0-2.5Z\"/>","book-a":"<path d=\"M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H19a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H6.5a1 1 0 0 1 0-5H20\"/><path d=\"m8 13 4-7 4 7\"/><path d=\"M9.1 11h5.7\"/>","book-audio":"<path d=\"M12 6v7\"/><path d=\"M16 8v3\"/><path d=\"M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H19a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H6.5a1 1 0 0 1 0-5H20\"/><path d=\"M8 8v3\"/>","book-check":"<path d=\"M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H19a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H6.5a1 1 0 0 1 0-5H20\"/><path d=\"m9 9.5 2 2 4-4\"/>","book-copy":"<path d=\"M2 16V4a2 2 0 0 1 2-2h11\"/><path d=\"M22 18H11a2 2 0 1 0 0 4h10.5a.5.5 0 0 0 .5-.5v-15a.5.5 0 0 0-.5-.5H11a2 2 0 0 0-2 2v12\"/><path d=\"M5 14H4a2 2 0 1 0 0 4h1\"/>","book-dashed":"<path d=\"M12 17h2\"/><path d=\"M12 22h2\"/><path d=\"M12 2h2\"/><path d=\"M18 22h1a1 1 0 0 0 1-1\"/><path d=\"M18 2h1a1 1 0 0 1 1 1v1\"/><path d=\"M20 15v2h-2\"/><path d=\"M20 8v3\"/><path d=\"M4 11V9\"/><path d=\"M4 19.5V15\"/><path d=\"M4 5v-.5A2.5 2.5 0 0 1 6.5 2H8\"/><path d=\"M8 22H6.5a1 1 0 0 1 0-5H8\"/>","book-down":"<path d=\"M12 13V7\"/><path d=\"M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H19a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H6.5a1 1 0 0 1 0-5H20\"/><path d=\"m9 10 3 3 3-3\"/>","book-headphones":"<path d=\"M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H19a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H6.5a1 1 0 0 1 0-5H20\"/><path d=\"M8 12v-2a4 4 0 0 1 8 0v2\"/><circle cx=\"15\" cy=\"12\" r=\"1\"/><circle cx=\"9\" cy=\"12\" r=\"1\"/>","book-heart":"<path d=\"M16 8.2A2.22 2.22 0 0 0 13.8 6c-.8 0-1.4.3-1.8.9-.4-.6-1-.9-1.8-.9A2.22 2.22 0 0 0 8 8.2c0 .6.3 1.2.7 1.6A226.652 226.652 0 0 0 12 13a404 404 0 0 0 3.3-3.1 2.413 2.413 0 0 0 .7-1.7\"/><path d=\"M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H19a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H6.5a1 1 0 0 1 0-5H20\"/>","book-image":"<path d=\"m20 13.7-2.1-2.1a2 2 0 0 0-2.8 0L9.7 17\"/><path d=\"M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H19a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H6.5a1 1 0 0 1 0-5H20\"/><circle cx=\"10\" cy=\"8\" r=\"2\"/>","book-key":"<path d=\"m19 3 1 1\"/><path d=\"m20 2-4.5 4.5\"/><path d=\"M20 8v13a1 1 0 0 1-1 1H6.5a1 1 0 0 1 0-5H20\"/><path d=\"M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H14\"/><circle cx=\"14\" cy=\"8\" r=\"2\"/>","book-lock":"<path d=\"M18 6V4a2 2 0 1 0-4 0v2\"/><path d=\"M20 15v6a1 1 0 0 1-1 1H6.5a1 1 0 0 1 0-5H20\"/><path d=\"M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H10\"/><rect x=\"12\" y=\"6\" width=\"8\" height=\"5\" rx=\"1\"/>","book-marked":"<path d=\"M10 2v8l3-3 3 3V2\"/><path d=\"M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H19a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H6.5a1 1 0 0 1 0-5H20\"/>","book-minus":"<path d=\"M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H19a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H6.5a1 1 0 0 1 0-5H20\"/><path d=\"M9 10h6\"/>","book-open-check":"<path d=\"M12 21V7\"/><path d=\"m16 12 2 2 4-4\"/><path d=\"M22 6V4a1 1 0 0 0-1-1h-5a4 4 0 0 0-4 4 4 4 0 0 0-4-4H3a1 1 0 0 0-1 1v13a1 1 0 0 0 1 1h6a3 3 0 0 1 3 3 3 3 0 0 1 3-3h6a1 1 0 0 0 1-1v-1.3\"/>","book-open-text":"<path d=\"M12 7v14\"/><path d=\"M16 12h2\"/><path d=\"M16 8h2\"/><path d=\"M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z\"/><path d=\"M6 12h2\"/><path d=\"M6 8h2\"/>","book-open":"<path d=\"M12 7v14\"/><path d=\"M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z\"/>","book-plus":"<path d=\"M12 7v6\"/><path d=\"M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H19a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H6.5a1 1 0 0 1 0-5H20\"/><path d=\"M9 10h6\"/>","book-text":"<path d=\"M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H19a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H6.5a1 1 0 0 1 0-5H20\"/><path d=\"M8 11h8\"/><path d=\"M8 7h6\"/>","book-type":"<path d=\"M10 13h4\"/><path d=\"M12 6v7\"/><path d=\"M16 8V6H8v2\"/><path d=\"M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H19a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H6.5a1 1 0 0 1 0-5H20\"/>","book-up-2":"<path d=\"M12 13V7\"/><path d=\"M18 2h1a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H6.5a1 1 0 0 1 0-5H20\"/><path d=\"M4 19.5v-15A2.5 2.5 0 0 1 6.5 2\"/><path d=\"m9 10 3-3 3 3\"/><path d=\"m9 5 3-3 3 3\"/>","book-up":"<path d=\"M12 13V7\"/><path d=\"M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H19a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H6.5a1 1 0 0 1 0-5H20\"/><path d=\"m9 10 3-3 3 3\"/>","book-user":"<path d=\"M15 13a3 3 0 1 0-6 0\"/><path d=\"M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H19a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H6.5a1 1 0 0 1 0-5H20\"/><circle cx=\"12\" cy=\"8\" r=\"2\"/>","book-x":"<path d=\"m14.5 7-5 5\"/><path d=\"M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H19a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H6.5a1 1 0 0 1 0-5H20\"/><path d=\"m9.5 7 5 5\"/>","book":"<path d=\"M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H19a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H6.5a1 1 0 0 1 0-5H20\"/>","bookmark-check":"<path d=\"m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2Z\"/><path d=\"m9 10 2 2 4-4\"/>","bookmark-minus":"<path d=\"m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z\"/><line x1=\"15\" x2=\"9\" y1=\"10\" y2=\"10\"/>","bookmark-plus":"<path d=\"m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z\"/><line x1=\"12\" x2=\"12\" y1=\"7\" y2=\"13\"/><line x1=\"15\" x2=\"9\" y1=\"10\" y2=\"10\"/>","bookmark-x":"<path d=\"m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2Z\"/><path d=\"m14.5 7.5-5 5\"/><path d=\"m9.5 7.5 5 5\"/>","bookmark":"<path d=\"m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z\"/>","boom-box":"<path d=\"M4 9V5a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v4\"/><path d=\"M8 8v1\"/><path d=\"M12 8v1\"/><path d=\"M16 8v1\"/><rect width=\"20\" height=\"12\" x=\"2\" y=\"9\" rx=\"2\"/><circle cx=\"8\" cy=\"15\" r=\"2\"/><circle cx=\"16\" cy=\"15\" r=\"2\"/>","bot-message-square":"<path d=\"M12 6V2H8\"/><path d=\"m8 18-4 4V8a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2Z\"/><path d=\"M2 12h2\"/><path d=\"M9 11v2\"/><path d=\"M15 11v2\"/><path d=\"M20 12h2\"/>","bot-off":"<path d=\"M13.67 8H18a2 2 0 0 1 2 2v4.33\"/><path d=\"M2 14h2\"/><path d=\"M20 14h2\"/><path d=\"M22 22 2 2\"/><path d=\"M8 8H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h12a2 2 0 0 0 1.414-.586\"/><path d=\"M9 13v2\"/><path d=\"M9.67 4H12v2.33\"/>","bot":"<path d=\"M12 8V4H8\"/><rect width=\"16\" height=\"12\" x=\"4\" y=\"8\" rx=\"2\"/><path d=\"M2 14h2\"/><path d=\"M20 14h2\"/><path d=\"M15 13v2\"/><path d=\"M9 13v2\"/>","box":"<path d=\"M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z\"/><path d=\"m3.3 7 8.7 5 8.7-5\"/><path d=\"M12 22V12\"/>","boxes":"<path d=\"M2.97 12.92A2 2 0 0 0 2 14.63v3.24a2 2 0 0 0 .97 1.71l3 1.8a2 2 0 0 0 2.06 0L12 19v-5.5l-5-3-4.03 2.42Z\"/><path d=\"m7 16.5-4.74-2.85\"/><path d=\"m7 16.5 5-3\"/><path d=\"M7 16.5v5.17\"/><path d=\"M12 13.5V19l3.97 2.38a2 2 0 0 0 2.06 0l3-1.8a2 2 0 0 0 .97-1.71v-3.24a2 2 0 0 0-.97-1.71L17 10.5l-5 3Z\"/><path d=\"m17 16.5-5-3\"/><path d=\"m17 16.5 4.74-2.85\"/><path d=\"M17 16.5v5.17\"/><path d=\"M7.97 4.42A2 2 0 0 0 7 6.13v4.37l5 3 5-3V6.13a2 2 0 0 0-.97-1.71l-3-1.8a2 2 0 0 0-2.06 0l-3 1.8Z\"/><path d=\"M12 8 7.26 5.15\"/><path d=\"m12 8 4.74-2.85\"/><path d=\"M12 13.5V8\"/>","braces":"<path d=\"M8 3H7a2 2 0 0 0-2 2v5a2 2 0 0 1-2 2 2 2 0 0 1 2 2v5c0 1.1.9 2 2 2h1\"/><path d=\"M16 21h1a2 2 0 0 0 2-2v-5c0-1.1.9-2 2-2a2 2 0 0 1-2-2V5a2 2 0 0 0-2-2h-1\"/>","brackets":"<path d=\"M16 3h3v18h-3\"/><path d=\"M8 21H5V3h3\"/>","brain-circuit":"<path d=\"M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z\"/><path d=\"M9 13a4.5 4.5 0 0 0 3-4\"/><path d=\"M6.003 5.125A3 3 0 0 0 6.401 6.5\"/><path d=\"M3.477 10.896a4 4 0 0 1 .585-.396\"/><path d=\"M6 18a4 4 0 0 1-1.967-.516\"/><path d=\"M12 13h4\"/><path d=\"M12 18h6a2 2 0 0 1 2 2v1\"/><path d=\"M12 8h8\"/><path d=\"M16 8V5a2 2 0 0 1 2-2\"/><circle cx=\"16\" cy=\"13\" r=\".5\"/><circle cx=\"18\" cy=\"3\" r=\".5\"/><circle cx=\"20\" cy=\"21\" r=\".5\"/><circle cx=\"20\" cy=\"8\" r=\".5\"/>","brain-cog":"<path d=\"M12 5a3 3 0 1 0-5.997.142 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588 4 4 0 0 0 7.636 2.106 3.2 3.2 0 0 0 .164-.546c.028-.13.306-.13.335 0a3.2 3.2 0 0 0 .163.546 4 4 0 0 0 7.636-2.106 4 4 0 0 0 .556-6.588 4 4 0 0 0-2.526-5.77A3 3 0 1 0 12 5\"/><path d=\"M17.599 6.5a3 3 0 0 0 .399-1.375\"/><path d=\"M6.003 5.125A3 3 0 0 0 6.401 6.5\"/><path d=\"M3.477 10.896a4 4 0 0 1 .585-.396\"/><path d=\"M19.938 10.5a4 4 0 0 1 .585.396\"/><path d=\"M6 18a4 4 0 0 1-1.967-.516\"/><path d=\"M19.967 17.484A4 4 0 0 1 18 18\"/><circle cx=\"12\" cy=\"12\" r=\"3\"/><path d=\"m15.7 10.4-.9.4\"/><path d=\"m9.2 13.2-.9.4\"/><path d=\"m13.6 15.7-.4-.9\"/><path d=\"m10.8 9.2-.4-.9\"/><path d=\"m15.7 13.5-.9-.4\"/><path d=\"m9.2 10.9-.9-.4\"/><path d=\"m10.5 15.7.4-.9\"/><path d=\"m13.1 9.2.4-.9\"/>","brain":"<path d=\"M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z\"/><path d=\"M12 5a3 3 0 1 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z\"/><path d=\"M15 13a4.5 4.5 0 0 1-3-4 4.5 4.5 0 0 1-3 4\"/><path d=\"M17.599 6.5a3 3 0 0 0 .399-1.375\"/><path d=\"M6.003 5.125A3 3 0 0 0 6.401 6.5\"/><path d=\"M3.477 10.896a4 4 0 0 1 .585-.396\"/><path d=\"M19.938 10.5a4 4 0 0 1 .585.396\"/><path d=\"M6 18a4 4 0 0 1-1.967-.516\"/><path d=\"M19.967 17.484A4 4 0 0 1 18 18\"/>","brick-wall":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"M12 9v6\"/><path d=\"M16 15v6\"/><path d=\"M16 3v6\"/><path d=\"M3 15h18\"/><path d=\"M3 9h18\"/><path d=\"M8 15v6\"/><path d=\"M8 3v6\"/>","briefcase-business":"<path d=\"M12 12h.01\"/><path d=\"M16 6V4a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v2\"/><path d=\"M22 13a18.15 18.15 0 0 1-20 0\"/><rect width=\"20\" height=\"14\" x=\"2\" y=\"6\" rx=\"2\"/>","briefcase-conveyor-belt":"<path d=\"M10 20v2\"/><path d=\"M14 20v2\"/><path d=\"M18 20v2\"/><path d=\"M21 20H3\"/><path d=\"M6 20v2\"/><path d=\"M8 16V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v12\"/><rect x=\"4\" y=\"6\" width=\"16\" height=\"10\" rx=\"2\"/>","briefcase-medical":"<path d=\"M12 11v4\"/><path d=\"M14 13h-4\"/><path d=\"M16 6V4a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v2\"/><path d=\"M18 6v14\"/><path d=\"M6 6v14\"/><rect width=\"20\" height=\"14\" x=\"2\" y=\"6\" rx=\"2\"/>","briefcase":"<path d=\"M16 20V4a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v16\"/><rect width=\"20\" height=\"14\" x=\"2\" y=\"6\" rx=\"2\"/>","bring-to-front":"<rect x=\"8\" y=\"8\" width=\"8\" height=\"8\" rx=\"2\"/><path d=\"M4 10a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2\"/><path d=\"M14 20a2 2 0 0 0 2 2h4a2 2 0 0 0 2-2v-4a2 2 0 0 0-2-2\"/>","brush":"<path d=\"m9.06 11.9 8.07-8.06a2.85 2.85 0 1 1 4.03 4.03l-8.06 8.08\"/><path d=\"M7.07 14.94c-1.66 0-3 1.35-3 3.02 0 1.33-2.5 1.52-2 2.02 1.08 1.1 2.49 2.02 4 2.02 2.2 0 4-1.8 4-4.04a3.01 3.01 0 0 0-3-3.02z\"/>","bug-off":"<path d=\"M15 7.13V6a3 3 0 0 0-5.14-2.1L8 2\"/><path d=\"M14.12 3.88 16 2\"/><path d=\"M22 13h-4v-2a4 4 0 0 0-4-4h-1.3\"/><path d=\"M20.97 5c0 2.1-1.6 3.8-3.5 4\"/><path d=\"m2 2 20 20\"/><path d=\"M7.7 7.7A4 4 0 0 0 6 11v3a6 6 0 0 0 11.13 3.13\"/><path d=\"M12 20v-8\"/><path d=\"M6 13H2\"/><path d=\"M3 21c0-2.1 1.7-3.9 3.8-4\"/>","bug-play":"<path d=\"M12.765 21.522a.5.5 0 0 1-.765-.424v-8.196a.5.5 0 0 1 .765-.424l5.878 3.674a1 1 0 0 1 0 1.696z\"/><path d=\"M14.12 3.88 16 2\"/><path d=\"M18 11a4 4 0 0 0-4-4h-4a4 4 0 0 0-4 4v3a6.1 6.1 0 0 0 2 4.5\"/><path d=\"M20.97 5c0 2.1-1.6 3.8-3.5 4\"/><path d=\"M3 21c0-2.1 1.7-3.9 3.8-4\"/><path d=\"M6 13H2\"/><path d=\"M6.53 9C4.6 8.8 3 7.1 3 5\"/><path d=\"m8 2 1.88 1.88\"/><path d=\"M9 7.13v-1a3.003 3.003 0 1 1 6 0v1\"/>","bug":"<path d=\"m8 2 1.88 1.88\"/><path d=\"M14.12 3.88 16 2\"/><path d=\"M9 7.13v-1a3.003 3.003 0 1 1 6 0v1\"/><path d=\"M12 20c-3.3 0-6-2.7-6-6v-3a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v3c0 3.3-2.7 6-6 6\"/><path d=\"M12 20v-9\"/><path d=\"M6.53 9C4.6 8.8 3 7.1 3 5\"/><path d=\"M6 13H2\"/><path d=\"M3 21c0-2.1 1.7-3.9 3.8-4\"/><path d=\"M20.97 5c0 2.1-1.6 3.8-3.5 4\"/><path d=\"M22 13h-4\"/><path d=\"M17.2 17c2.1.1 3.8 1.9 3.8 4\"/>","building-2":"<path d=\"M6 22V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v18Z\"/><path d=\"M6 12H4a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h2\"/><path d=\"M18 9h2a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-2\"/><path d=\"M10 6h4\"/><path d=\"M10 10h4\"/><path d=\"M10 14h4\"/><path d=\"M10 18h4\"/>","building":"<rect width=\"16\" height=\"20\" x=\"4\" y=\"2\" rx=\"2\" ry=\"2\"/><path d=\"M9 22v-4h6v4\"/><path d=\"M8 6h.01\"/><path d=\"M16 6h.01\"/><path d=\"M12 6h.01\"/><path d=\"M12 10h.01\"/><path d=\"M12 14h.01\"/><path d=\"M16 10h.01\"/><path d=\"M16 14h.01\"/><path d=\"M8 10h.01\"/><path d=\"M8 14h.01\"/>","bus-front":"<path d=\"M4 6 2 7\"/><path d=\"M10 6h4\"/><path d=\"m22 7-2-1\"/><rect width=\"16\" height=\"16\" x=\"4\" y=\"3\" rx=\"2\"/><path d=\"M4 11h16\"/><path d=\"M8 15h.01\"/><path d=\"M16 15h.01\"/><path d=\"M6 19v2\"/><path d=\"M18 21v-2\"/>","bus":"<path d=\"M8 6v6\"/><path d=\"M15 6v6\"/><path d=\"M2 12h19.6\"/><path d=\"M18 18h3s.5-1.7.8-2.8c.1-.4.2-.8.2-1.2 0-.4-.1-.8-.2-1.2l-1.4-5C20.1 6.8 19.1 6 18 6H4a2 2 0 0 0-2 2v10h3\"/><circle cx=\"7\" cy=\"18\" r=\"2\"/><path d=\"M9 18h5\"/><circle cx=\"16\" cy=\"18\" r=\"2\"/>","cable-car":"<path d=\"M10 3h.01\"/><path d=\"M14 2h.01\"/><path d=\"m2 9 20-5\"/><path d=\"M12 12V6.5\"/><rect width=\"16\" height=\"10\" x=\"4\" y=\"12\" rx=\"3\"/><path d=\"M9 12v5\"/><path d=\"M15 12v5\"/><path d=\"M4 17h16\"/>","cable":"<path d=\"M17 21v-2a1 1 0 0 1-1-1v-1a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v1a1 1 0 0 1-1 1\"/><path d=\"M19 15V6.5a1 1 0 0 0-7 0v11a1 1 0 0 1-7 0V9\"/><path d=\"M21 21v-2h-4\"/><path d=\"M3 5h4V3\"/><path d=\"M7 5a1 1 0 0 1 1 1v1a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a1 1 0 0 1 1-1V3\"/>","cake-slice":"<circle cx=\"9\" cy=\"7\" r=\"2\"/><path d=\"M7.2 7.9 3 11v9c0 .6.4 1 1 1h16c.6 0 1-.4 1-1v-9c0-2-3-6-7-8l-3.6 2.6\"/><path d=\"M16 13H3\"/><path d=\"M16 17H3\"/>","cake":"<path d=\"M20 21v-8a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8\"/><path d=\"M4 16s.5-1 2-1 2.5 2 4 2 2.5-2 4-2 2.5 2 4 2 2-1 2-1\"/><path d=\"M2 21h20\"/><path d=\"M7 8v3\"/><path d=\"M12 8v3\"/><path d=\"M17 8v3\"/><path d=\"M7 4h.01\"/><path d=\"M12 4h.01\"/><path d=\"M17 4h.01\"/>","calculator":"<rect width=\"16\" height=\"20\" x=\"4\" y=\"2\" rx=\"2\"/><line x1=\"8\" x2=\"16\" y1=\"6\" y2=\"6\"/><line x1=\"16\" x2=\"16\" y1=\"14\" y2=\"18\"/><path d=\"M16 10h.01\"/><path d=\"M12 10h.01\"/><path d=\"M8 10h.01\"/><path d=\"M12 14h.01\"/><path d=\"M8 14h.01\"/><path d=\"M12 18h.01\"/><path d=\"M8 18h.01\"/>","calendar-1":"<path d=\"M11 14h1v4\"/><path d=\"M16 2v4\"/><path d=\"M3 10h18\"/><path d=\"M8 2v4\"/><rect x=\"3\" y=\"4\" width=\"18\" height=\"18\" rx=\"2\"/>","calendar-arrow-down":"<path d=\"m14 18 4 4 4-4\"/><path d=\"M16 2v4\"/><path d=\"M18 14v8\"/><path d=\"M21 11.354V6a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h7.343\"/><path d=\"M3 10h18\"/><path d=\"M8 2v4\"/>","calendar-arrow-up":"<path d=\"m14 18 4-4 4 4\"/><path d=\"M16 2v4\"/><path d=\"M18 22v-8\"/><path d=\"M21 11.343V6a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h9\"/><path d=\"M3 10h18\"/><path d=\"M8 2v4\"/>","calendar-check-2":"<path d=\"M8 2v4\"/><path d=\"M16 2v4\"/><path d=\"M21 14V6a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h8\"/><path d=\"M3 10h18\"/><path d=\"m16 20 2 2 4-4\"/>","calendar-check":"<path d=\"M8 2v4\"/><path d=\"M16 2v4\"/><rect width=\"18\" height=\"18\" x=\"3\" y=\"4\" rx=\"2\"/><path d=\"M3 10h18\"/><path d=\"m9 16 2 2 4-4\"/>","calendar-clock":"<path d=\"M21 7.5V6a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h3.5\"/><path d=\"M16 2v4\"/><path d=\"M8 2v4\"/><path d=\"M3 10h5\"/><path d=\"M17.5 17.5 16 16.3V14\"/><circle cx=\"16\" cy=\"16\" r=\"6\"/>","calendar-cog":"<path d=\"m15.2 16.9-.9-.4\"/><path d=\"m15.2 19.1-.9.4\"/><path d=\"M16 2v4\"/><path d=\"m16.9 15.2-.4-.9\"/><path d=\"m16.9 20.8-.4.9\"/><path d=\"m19.5 14.3-.4.9\"/><path d=\"m19.5 21.7-.4-.9\"/><path d=\"M21 10.5V6a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h6\"/><path d=\"m21.7 16.5-.9.4\"/><path d=\"m21.7 19.5-.9-.4\"/><path d=\"M3 10h18\"/><path d=\"M8 2v4\"/><circle cx=\"18\" cy=\"18\" r=\"3\"/>","calendar-days":"<path d=\"M8 2v4\"/><path d=\"M16 2v4\"/><rect width=\"18\" height=\"18\" x=\"3\" y=\"4\" rx=\"2\"/><path d=\"M3 10h18\"/><path d=\"M8 14h.01\"/><path d=\"M12 14h.01\"/><path d=\"M16 14h.01\"/><path d=\"M8 18h.01\"/><path d=\"M12 18h.01\"/><path d=\"M16 18h.01\"/>","calendar-fold":"<path d=\"M8 2v4\"/><path d=\"M16 2v4\"/><path d=\"M21 17V6a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h11Z\"/><path d=\"M3 10h18\"/><path d=\"M15 22v-4a2 2 0 0 1 2-2h4\"/>","calendar-heart":"<path d=\"M3 10h18V6a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h7\"/><path d=\"M8 2v4\"/><path d=\"M16 2v4\"/><path d=\"M21.29 14.7a2.43 2.43 0 0 0-2.65-.52c-.3.12-.57.3-.8.53l-.34.34-.35-.34a2.43 2.43 0 0 0-2.65-.53c-.3.12-.56.3-.79.53-.95.94-1 2.53.2 3.74L17.5 22l3.6-3.55c1.2-1.21 1.14-2.8.19-3.74Z\"/>","calendar-minus-2":"<path d=\"M8 2v4\"/><path d=\"M16 2v4\"/><rect width=\"18\" height=\"18\" x=\"3\" y=\"4\" rx=\"2\"/><path d=\"M3 10h18\"/><path d=\"M10 16h4\"/>","calendar-minus":"<path d=\"M16 19h6\"/><path d=\"M16 2v4\"/><path d=\"M21 15V6a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h8.5\"/><path d=\"M3 10h18\"/><path d=\"M8 2v4\"/>","calendar-off":"<path d=\"M4.2 4.2A2 2 0 0 0 3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 1.82-1.18\"/><path d=\"M21 15.5V6a2 2 0 0 0-2-2H9.5\"/><path d=\"M16 2v4\"/><path d=\"M3 10h7\"/><path d=\"M21 10h-5.5\"/><path d=\"m2 2 20 20\"/>","calendar-plus-2":"<path d=\"M8 2v4\"/><path d=\"M16 2v4\"/><rect width=\"18\" height=\"18\" x=\"3\" y=\"4\" rx=\"2\"/><path d=\"M3 10h18\"/><path d=\"M10 16h4\"/><path d=\"M12 14v4\"/>","calendar-plus":"<path d=\"M8 2v4\"/><path d=\"M16 2v4\"/><path d=\"M21 13V6a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h8\"/><path d=\"M3 10h18\"/><path d=\"M16 19h6\"/><path d=\"M19 16v6\"/>","calendar-range":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"4\" rx=\"2\"/><path d=\"M16 2v4\"/><path d=\"M3 10h18\"/><path d=\"M8 2v4\"/><path d=\"M17 14h-6\"/><path d=\"M13 18H7\"/><path d=\"M7 14h.01\"/><path d=\"M17 18h.01\"/>","calendar-search":"<path d=\"M16 2v4\"/><path d=\"M21 11.75V6a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h7.25\"/><path d=\"m22 22-1.875-1.875\"/><path d=\"M3 10h18\"/><path d=\"M8 2v4\"/><circle cx=\"18\" cy=\"18\" r=\"3\"/>","calendar-x-2":"<path d=\"M8 2v4\"/><path d=\"M16 2v4\"/><path d=\"M21 13V6a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h8\"/><path d=\"M3 10h18\"/><path d=\"m17 22 5-5\"/><path d=\"m17 17 5 5\"/>","calendar-x":"<path d=\"M8 2v4\"/><path d=\"M16 2v4\"/><rect width=\"18\" height=\"18\" x=\"3\" y=\"4\" rx=\"2\"/><path d=\"M3 10h18\"/><path d=\"m14 14-4 4\"/><path d=\"m10 14 4 4\"/>","calendar":"<path d=\"M8 2v4\"/><path d=\"M16 2v4\"/><rect width=\"18\" height=\"18\" x=\"3\" y=\"4\" rx=\"2\"/><path d=\"M3 10h18\"/>","camera-off":"<line x1=\"2\" x2=\"22\" y1=\"2\" y2=\"22\"/><path d=\"M7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16\"/><path d=\"M9.5 4h5L17 7h3a2 2 0 0 1 2 2v7.5\"/><path d=\"M14.121 15.121A3 3 0 1 1 9.88 10.88\"/>","camera":"<path d=\"M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z\"/><circle cx=\"12\" cy=\"13\" r=\"3\"/>","candy-cane":"<path d=\"M5.7 21a2 2 0 0 1-3.5-2l8.6-14a6 6 0 0 1 10.4 6 2 2 0 1 1-3.464-2 2 2 0 1 0-3.464-2Z\"/><path d=\"M17.75 7 15 2.1\"/><path d=\"M10.9 4.8 13 9\"/><path d=\"m7.9 9.7 2 4.4\"/><path d=\"M4.9 14.7 7 18.9\"/>","candy-off":"<path d=\"m8.5 8.5-1 1a4.95 4.95 0 0 0 7 7l1-1\"/><path d=\"M11.843 6.187A4.947 4.947 0 0 1 16.5 7.5a4.947 4.947 0 0 1 1.313 4.657\"/><path d=\"M14 16.5V14\"/><path d=\"M14 6.5v1.843\"/><path d=\"M10 10v7.5\"/><path d=\"m16 7 1-5 1.367.683A3 3 0 0 0 19.708 3H21v1.292a3 3 0 0 0 .317 1.341L22 7l-5 1\"/><path d=\"m8 17-1 5-1.367-.683A3 3 0 0 0 4.292 21H3v-1.292a3 3 0 0 0-.317-1.341L2 17l5-1\"/><line x1=\"2\" x2=\"22\" y1=\"2\" y2=\"22\"/>","candy":"<path d=\"m9.5 7.5-2 2a4.95 4.95 0 1 0 7 7l2-2a4.95 4.95 0 1 0-7-7Z\"/><path d=\"M14 6.5v10\"/><path d=\"M10 7.5v10\"/><path d=\"m16 7 1-5 1.37.68A3 3 0 0 0 19.7 3H21v1.3c0 .46.1.92.32 1.33L22 7l-5 1\"/><path d=\"m8 17-1 5-1.37-.68A3 3 0 0 0 4.3 21H3v-1.3a3 3 0 0 0-.32-1.33L2 17l5-1\"/>","cannabis":"<path d=\"M12 22v-4\"/><path d=\"M7 12c-1.5 0-4.5 1.5-5 3 3.5 1.5 6 1 6 1-1.5 1.5-2 3.5-2 5 2.5 0 4.5-1.5 6-3 1.5 1.5 3.5 3 6 3 0-1.5-.5-3.5-2-5 0 0 2.5.5 6-1-.5-1.5-3.5-3-5-3 1.5-1 4-4 4-6-2.5 0-5.5 1.5-7 3 0-2.5-.5-5-2-7-1.5 2-2 4.5-2 7-1.5-1.5-4.5-3-7-3 0 2 2.5 5 4 6\"/>","captions-off":"<path d=\"M10.5 5H19a2 2 0 0 1 2 2v8.5\"/><path d=\"M17 11h-.5\"/><path d=\"M19 19H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2\"/><path d=\"m2 2 20 20\"/><path d=\"M7 11h4\"/><path d=\"M7 15h2.5\"/>","captions":"<rect width=\"18\" height=\"14\" x=\"3\" y=\"5\" rx=\"2\" ry=\"2\"/><path d=\"M7 15h4M15 15h2M7 11h2M13 11h4\"/>","car-front":"<path d=\"m21 8-2 2-1.5-3.7A2 2 0 0 0 15.646 5H8.4a2 2 0 0 0-1.903 1.257L5 10 3 8\"/><path d=\"M7 14h.01\"/><path d=\"M17 14h.01\"/><rect width=\"18\" height=\"8\" x=\"3\" y=\"10\" rx=\"2\"/><path d=\"M5 18v2\"/><path d=\"M19 18v2\"/>","car-taxi-front":"<path d=\"M10 2h4\"/><path d=\"m21 8-2 2-1.5-3.7A2 2 0 0 0 15.646 5H8.4a2 2 0 0 0-1.903 1.257L5 10 3 8\"/><path d=\"M7 14h.01\"/><path d=\"M17 14h.01\"/><rect width=\"18\" height=\"8\" x=\"3\" y=\"10\" rx=\"2\"/><path d=\"M5 18v2\"/><path d=\"M19 18v2\"/>","car":"<path d=\"M19 17h2c.6 0 1-.4 1-1v-3c0-.9-.7-1.7-1.5-1.9C18.7 10.6 16 10 16 10s-1.3-1.4-2.2-2.3c-.5-.4-1.1-.7-1.8-.7H5c-.6 0-1.1.4-1.4.9l-1.4 2.9A3.7 3.7 0 0 0 2 12v4c0 .6.4 1 1 1h2\"/><circle cx=\"7\" cy=\"17\" r=\"2\"/><path d=\"M9 17h6\"/><circle cx=\"17\" cy=\"17\" r=\"2\"/>","caravan":"<path d=\"M18 19V9a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v8a2 2 0 0 0 2 2h2\"/><path d=\"M2 9h3a1 1 0 0 1 1 1v2a1 1 0 0 1-1 1H2\"/><path d=\"M22 17v1a1 1 0 0 1-1 1H10v-9a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v9\"/><circle cx=\"8\" cy=\"19\" r=\"2\"/>","carrot":"<path d=\"M2.27 21.7s9.87-3.5 12.73-6.36a4.5 4.5 0 0 0-6.36-6.37C5.77 11.84 2.27 21.7 2.27 21.7zM8.64 14l-2.05-2.04M15.34 15l-2.46-2.46\"/><path d=\"M22 9s-1.33-2-3.5-2C16.86 7 15 9 15 9s1.33 2 3.5 2S22 9 22 9z\"/><path d=\"M15 2s-2 1.33-2 3.5S15 9 15 9s2-1.84 2-3.5C17 3.33 15 2 15 2z\"/>","case-lower":"<circle cx=\"7\" cy=\"12\" r=\"3\"/><path d=\"M10 9v6\"/><circle cx=\"17\" cy=\"12\" r=\"3\"/><path d=\"M14 7v8\"/>","case-sensitive":"<path d=\"m3 15 4-8 4 8\"/><path d=\"M4 13h6\"/><circle cx=\"18\" cy=\"12\" r=\"3\"/><path d=\"M21 9v6\"/>","case-upper":"<path d=\"m3 15 4-8 4 8\"/><path d=\"M4 13h6\"/><path d=\"M15 11h4.5a2 2 0 0 1 0 4H15V7h4a2 2 0 0 1 0 4\"/>","cassette-tape":"<rect width=\"20\" height=\"16\" x=\"2\" y=\"4\" rx=\"2\"/><circle cx=\"8\" cy=\"10\" r=\"2\"/><path d=\"M8 12h8\"/><circle cx=\"16\" cy=\"10\" r=\"2\"/><path d=\"m6 20 .7-2.9A1.4 1.4 0 0 1 8.1 16h7.8a1.4 1.4 0 0 1 1.4 1l.7 3\"/>","cast":"<path d=\"M2 8V6a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-6\"/><path d=\"M2 12a9 9 0 0 1 8 8\"/><path d=\"M2 16a5 5 0 0 1 4 4\"/><line x1=\"2\" x2=\"2.01\" y1=\"20\" y2=\"20\"/>","castle":"<path d=\"M22 20v-9H2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2Z\"/><path d=\"M18 11V4H6v7\"/><path d=\"M15 22v-4a3 3 0 0 0-3-3a3 3 0 0 0-3 3v4\"/><path d=\"M22 11V9\"/><path d=\"M2 11V9\"/><path d=\"M6 4V2\"/><path d=\"M18 4V2\"/><path d=\"M10 4V2\"/><path d=\"M14 4V2\"/>","cat":"<path d=\"M12 5c.67 0 1.35.09 2 .26 1.78-2 5.03-2.84 6.42-2.26 1.4.58-.42 7-.42 7 .57 1.07 1 2.24 1 3.44C21 17.9 16.97 21 12 21s-9-3-9-7.56c0-1.25.5-2.4 1-3.44 0 0-1.89-6.42-.5-7 1.39-.58 4.72.23 6.5 2.23A9.04 9.04 0 0 1 12 5Z\"/><path d=\"M8 14v.5\"/><path d=\"M16 14v.5\"/><path d=\"M11.25 16.25h1.5L12 17l-.75-.75Z\"/>","cctv":"<path d=\"M16.75 12h3.632a1 1 0 0 1 .894 1.447l-2.034 4.069a1 1 0 0 1-1.708.134l-2.124-2.97\"/><path d=\"M17.106 9.053a1 1 0 0 1 .447 1.341l-3.106 6.211a1 1 0 0 1-1.342.447L3.61 12.3a2.92 2.92 0 0 1-1.3-3.91L3.69 5.6a2.92 2.92 0 0 1 3.92-1.3z\"/><path d=\"M2 19h3.76a2 2 0 0 0 1.8-1.1L9 15\"/><path d=\"M2 21v-4\"/><path d=\"M7 9h.01\"/>","chart-area":"<path d=\"M3 3v16a2 2 0 0 0 2 2h16\"/><path d=\"M7 11.207a.5.5 0 0 1 .146-.353l2-2a.5.5 0 0 1 .708 0l3.292 3.292a.5.5 0 0 0 .708 0l4.292-4.292a.5.5 0 0 1 .854.353V16a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1z\"/>","chart-bar-big":"<path d=\"M3 3v16a2 2 0 0 0 2 2h16\"/><rect x=\"7\" y=\"13\" width=\"9\" height=\"4\" rx=\"1\"/><rect x=\"7\" y=\"5\" width=\"12\" height=\"4\" rx=\"1\"/>","chart-bar-decreasing":"<path d=\"M3 3v16a2 2 0 0 0 2 2h16\"/><path d=\"M7 11h8\"/><path d=\"M7 16h3\"/><path d=\"M7 6h12\"/>","chart-bar-increasing":"<path d=\"M3 3v16a2 2 0 0 0 2 2h16\"/><path d=\"M7 11h8\"/><path d=\"M7 16h12\"/><path d=\"M7 6h3\"/>","chart-bar-stacked":"<path d=\"M11 13v4\"/><path d=\"M15 5v4\"/><path d=\"M3 3v16a2 2 0 0 0 2 2h16\"/><rect x=\"7\" y=\"13\" width=\"9\" height=\"4\" rx=\"1\"/><rect x=\"7\" y=\"5\" width=\"12\" height=\"4\" rx=\"1\"/>","chart-bar":"<path d=\"M3 3v16a2 2 0 0 0 2 2h16\"/><path d=\"M7 16h8\"/><path d=\"M7 11h12\"/><path d=\"M7 6h3\"/>","chart-candlestick":"<path d=\"M9 5v4\"/><rect width=\"4\" height=\"6\" x=\"7\" y=\"9\" rx=\"1\"/><path d=\"M9 15v2\"/><path d=\"M17 3v2\"/><rect width=\"4\" height=\"8\" x=\"15\" y=\"5\" rx=\"1\"/><path d=\"M17 13v3\"/><path d=\"M3 3v16a2 2 0 0 0 2 2h16\"/>","chart-column-big":"<path d=\"M3 3v16a2 2 0 0 0 2 2h16\"/><rect x=\"15\" y=\"5\" width=\"4\" height=\"12\" rx=\"1\"/><rect x=\"7\" y=\"8\" width=\"4\" height=\"9\" rx=\"1\"/>","chart-column-decreasing":"<path d=\"M13 17V9\"/><path d=\"M18 17v-3\"/><path d=\"M3 3v16a2 2 0 0 0 2 2h16\"/><path d=\"M8 17V5\"/>","chart-column-increasing":"<path d=\"M13 17V9\"/><path d=\"M18 17V5\"/><path d=\"M3 3v16a2 2 0 0 0 2 2h16\"/><path d=\"M8 17v-3\"/>","chart-column-stacked":"<path d=\"M11 13H7\"/><path d=\"M19 9h-4\"/><path d=\"M3 3v16a2 2 0 0 0 2 2h16\"/><rect x=\"15\" y=\"5\" width=\"4\" height=\"12\" rx=\"1\"/><rect x=\"7\" y=\"8\" width=\"4\" height=\"9\" rx=\"1\"/>","chart-column":"<path d=\"M3 3v16a2 2 0 0 0 2 2h16\"/><path d=\"M18 17V9\"/><path d=\"M13 17V5\"/><path d=\"M8 17v-3\"/>","chart-gantt":"<path d=\"M10 6h8\"/><path d=\"M12 16h6\"/><path d=\"M3 3v16a2 2 0 0 0 2 2h16\"/><path d=\"M8 11h7\"/>","chart-line":"<path d=\"M3 3v16a2 2 0 0 0 2 2h16\"/><path d=\"m19 9-5 5-4-4-3 3\"/>","chart-network":"<path d=\"m13.11 7.664 1.78 2.672\"/><path d=\"m14.162 12.788-3.324 1.424\"/><path d=\"m20 4-6.06 1.515\"/><path d=\"M3 3v16a2 2 0 0 0 2 2h16\"/><circle cx=\"12\" cy=\"6\" r=\"2\"/><circle cx=\"16\" cy=\"12\" r=\"2\"/><circle cx=\"9\" cy=\"15\" r=\"2\"/>","chart-no-axes-column-decreasing":"<path d=\"M12 20V10\"/><path d=\"M18 20v-4\"/><path d=\"M6 20V4\"/>","chart-no-axes-column-increasing":"<line x1=\"12\" x2=\"12\" y1=\"20\" y2=\"10\"/><line x1=\"18\" x2=\"18\" y1=\"20\" y2=\"4\"/><line x1=\"6\" x2=\"6\" y1=\"20\" y2=\"16\"/>","chart-no-axes-column":"<line x1=\"18\" x2=\"18\" y1=\"20\" y2=\"10\"/><line x1=\"12\" x2=\"12\" y1=\"20\" y2=\"4\"/><line x1=\"6\" x2=\"6\" y1=\"20\" y2=\"14\"/>","chart-no-axes-combined":"<path d=\"M12 16v5\"/><path d=\"M16 14v7\"/><path d=\"M20 10v11\"/><path d=\"m22 3-8.646 8.646a.5.5 0 0 1-.708 0L9.354 8.354a.5.5 0 0 0-.707 0L2 15\"/><path d=\"M4 18v3\"/><path d=\"M8 14v7\"/>","chart-no-axes-gantt":"<path d=\"M8 6h10\"/><path d=\"M6 12h9\"/><path d=\"M11 18h7\"/>","chart-pie":"<path d=\"M21 12c.552 0 1.005-.449.95-.998a10 10 0 0 0-8.953-8.951c-.55-.055-.998.398-.998.95v8a1 1 0 0 0 1 1z\"/><path d=\"M21.21 15.89A10 10 0 1 1 8 2.83\"/>","chart-scatter":"<circle cx=\"7.5\" cy=\"7.5\" r=\".5\" fill=\"currentColor\"/><circle cx=\"18.5\" cy=\"5.5\" r=\".5\" fill=\"currentColor\"/><circle cx=\"11.5\" cy=\"11.5\" r=\".5\" fill=\"currentColor\"/><circle cx=\"7.5\" cy=\"16.5\" r=\".5\" fill=\"currentColor\"/><circle cx=\"17.5\" cy=\"14.5\" r=\".5\" fill=\"currentColor\"/><path d=\"M3 3v16a2 2 0 0 0 2 2h16\"/>","chart-spline":"<path d=\"M3 3v16a2 2 0 0 0 2 2h16\"/><path d=\"M7 16c.5-2 1.5-7 4-7 2 0 2 3 4 3 2.5 0 4.5-5 5-7\"/>","check-check":"<path d=\"M18 6 7 17l-5-5\"/><path d=\"m22 10-7.5 7.5L13 16\"/>","check":"<path d=\"M20 6 9 17l-5-5\"/>","chef-hat":"<path d=\"M17 21a1 1 0 0 0 1-1v-5.35c0-.457.316-.844.727-1.041a4 4 0 0 0-2.134-7.589 5 5 0 0 0-9.186 0 4 4 0 0 0-2.134 7.588c.411.198.727.585.727 1.041V20a1 1 0 0 0 1 1Z\"/><path d=\"M6 17h12\"/>","cherry":"<path d=\"M2 17a5 5 0 0 0 10 0c0-2.76-2.5-5-5-3-2.5-2-5 .24-5 3Z\"/><path d=\"M12 17a5 5 0 0 0 10 0c0-2.76-2.5-5-5-3-2.5-2-5 .24-5 3Z\"/><path d=\"M7 14c3.22-2.91 4.29-8.75 5-12 1.66 2.38 4.94 9 5 12\"/><path d=\"M22 9c-4.29 0-7.14-2.33-10-7 5.71 0 10 4.67 10 7Z\"/>","chevron-down":"<path d=\"m6 9 6 6 6-6\"/>","chevron-first":"<path d=\"m17 18-6-6 6-6\"/><path d=\"M7 6v12\"/>","chevron-last":"<path d=\"m7 18 6-6-6-6\"/><path d=\"M17 6v12\"/>","chevron-left":"<path d=\"m15 18-6-6 6-6\"/>","chevron-right":"<path d=\"m9 18 6-6-6-6\"/>","chevron-up":"<path d=\"m18 15-6-6-6 6\"/>","chevrons-down-up":"<path d=\"m7 20 5-5 5 5\"/><path d=\"m7 4 5 5 5-5\"/>","chevrons-down":"<path d=\"m7 6 5 5 5-5\"/><path d=\"m7 13 5 5 5-5\"/>","chevrons-left-right-ellipsis":"<path d=\"m18 8 4 4-4 4\"/><path d=\"m6 8-4 4 4 4\"/><path d=\"M8 12h.01\"/><path d=\"M12 12h.01\"/><path d=\"M16 12h.01\"/>","chevrons-left-right":"<path d=\"m9 7-5 5 5 5\"/><path d=\"m15 7 5 5-5 5\"/>","chevrons-left":"<path d=\"m11 17-5-5 5-5\"/><path d=\"m18 17-5-5 5-5\"/>","chevrons-right-left":"<path d=\"m20 17-5-5 5-5\"/><path d=\"m4 17 5-5-5-5\"/>","chevrons-right":"<path d=\"m6 17 5-5-5-5\"/><path d=\"m13 17 5-5-5-5\"/>","chevrons-up-down":"<path d=\"m7 15 5 5 5-5\"/><path d=\"m7 9 5-5 5 5\"/>","chevrons-up":"<path d=\"m17 11-5-5-5 5\"/><path d=\"m17 18-5-5-5 5\"/>","chrome":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><circle cx=\"12\" cy=\"12\" r=\"4\"/><line x1=\"21.17\" x2=\"12\" y1=\"8\" y2=\"8\"/><line x1=\"3.95\" x2=\"8.54\" y1=\"6.06\" y2=\"14\"/><line x1=\"10.88\" x2=\"15.46\" y1=\"21.94\" y2=\"14\"/>","church":"<path d=\"M10 9h4\"/><path d=\"M12 7v5\"/><path d=\"M14 22v-4a2 2 0 0 0-4 0v4\"/><path d=\"M18 22V5.618a1 1 0 0 0-.553-.894l-4.553-2.277a2 2 0 0 0-1.788 0L6.553 4.724A1 1 0 0 0 6 5.618V22\"/><path d=\"m18 7 3.447 1.724a1 1 0 0 1 .553.894V20a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V9.618a1 1 0 0 1 .553-.894L6 7\"/>","cigarette-off":"<path d=\"M12 12H3a1 1 0 0 0-1 1v2a1 1 0 0 0 1 1h13\"/><path d=\"M18 8c0-2.5-2-2.5-2-5\"/><path d=\"m2 2 20 20\"/><path d=\"M21 12a1 1 0 0 1 1 1v2a1 1 0 0 1-.5.866\"/><path d=\"M22 8c0-2.5-2-2.5-2-5\"/><path d=\"M7 12v4\"/>","cigarette":"<path d=\"M17 12H3a1 1 0 0 0-1 1v2a1 1 0 0 0 1 1h14\"/><path d=\"M18 8c0-2.5-2-2.5-2-5\"/><path d=\"M21 16a1 1 0 0 0 1-1v-2a1 1 0 0 0-1-1\"/><path d=\"M22 8c0-2.5-2-2.5-2-5\"/><path d=\"M7 12v4\"/>","circle-alert":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><line x1=\"12\" x2=\"12\" y1=\"8\" y2=\"12\"/><line x1=\"12\" x2=\"12.01\" y1=\"16\" y2=\"16\"/>","circle-arrow-down":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><path d=\"M12 8v8\"/><path d=\"m8 12 4 4 4-4\"/>","circle-arrow-left":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><path d=\"M16 12H8\"/><path d=\"m12 8-4 4 4 4\"/>","circle-arrow-out-down-left":"<path d=\"M2 12a10 10 0 1 1 10 10\"/><path d=\"m2 22 10-10\"/><path d=\"M8 22H2v-6\"/>","circle-arrow-out-down-right":"<path d=\"M12 22a10 10 0 1 1 10-10\"/><path d=\"M22 22 12 12\"/><path d=\"M22 16v6h-6\"/>","circle-arrow-out-up-left":"<path d=\"M2 8V2h6\"/><path d=\"m2 2 10 10\"/><path d=\"M12 2A10 10 0 1 1 2 12\"/>","circle-arrow-out-up-right":"<path d=\"M22 12A10 10 0 1 1 12 2\"/><path d=\"M22 2 12 12\"/><path d=\"M16 2h6v6\"/>","circle-arrow-right":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><path d=\"M8 12h8\"/><path d=\"m12 16 4-4-4-4\"/>","circle-arrow-up":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><path d=\"m16 12-4-4-4 4\"/><path d=\"M12 16V8\"/>","circle-check-big":"<path d=\"M21.801 10A10 10 0 1 1 17 3.335\"/><path d=\"m9 11 3 3L22 4\"/>","circle-check":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><path d=\"m9 12 2 2 4-4\"/>","circle-chevron-down":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><path d=\"m16 10-4 4-4-4\"/>","circle-chevron-left":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><path d=\"m14 16-4-4 4-4\"/>","circle-chevron-right":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><path d=\"m10 8 4 4-4 4\"/>","circle-chevron-up":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><path d=\"m8 14 4-4 4 4\"/>","circle-dashed":"<path d=\"M10.1 2.182a10 10 0 0 1 3.8 0\"/><path d=\"M13.9 21.818a10 10 0 0 1-3.8 0\"/><path d=\"M17.609 3.721a10 10 0 0 1 2.69 2.7\"/><path d=\"M2.182 13.9a10 10 0 0 1 0-3.8\"/><path d=\"M20.279 17.609a10 10 0 0 1-2.7 2.69\"/><path d=\"M21.818 10.1a10 10 0 0 1 0 3.8\"/><path d=\"M3.721 6.391a10 10 0 0 1 2.7-2.69\"/><path d=\"M6.391 20.279a10 10 0 0 1-2.69-2.7\"/>","circle-divide":"<line x1=\"8\" x2=\"16\" y1=\"12\" y2=\"12\"/><line x1=\"12\" x2=\"12\" y1=\"16\" y2=\"16\"/><line x1=\"12\" x2=\"12\" y1=\"8\" y2=\"8\"/><circle cx=\"12\" cy=\"12\" r=\"10\"/>","circle-dollar-sign":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><path d=\"M16 8h-6a2 2 0 1 0 0 4h4a2 2 0 1 1 0 4H8\"/><path d=\"M12 18V6\"/>","circle-dot-dashed":"<path d=\"M10.1 2.18a9.93 9.93 0 0 1 3.8 0\"/><path d=\"M17.6 3.71a9.95 9.95 0 0 1 2.69 2.7\"/><path d=\"M21.82 10.1a9.93 9.93 0 0 1 0 3.8\"/><path d=\"M20.29 17.6a9.95 9.95 0 0 1-2.7 2.69\"/><path d=\"M13.9 21.82a9.94 9.94 0 0 1-3.8 0\"/><path d=\"M6.4 20.29a9.95 9.95 0 0 1-2.69-2.7\"/><path d=\"M2.18 13.9a9.93 9.93 0 0 1 0-3.8\"/><path d=\"M3.71 6.4a9.95 9.95 0 0 1 2.7-2.69\"/><circle cx=\"12\" cy=\"12\" r=\"1\"/>","circle-dot":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><circle cx=\"12\" cy=\"12\" r=\"1\"/>","circle-ellipsis":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><path d=\"M17 12h.01\"/><path d=\"M12 12h.01\"/><path d=\"M7 12h.01\"/>","circle-equal":"<path d=\"M7 10h10\"/><path d=\"M7 14h10\"/><circle cx=\"12\" cy=\"12\" r=\"10\"/>","circle-fading-arrow-up":"<path d=\"M12 2a10 10 0 0 1 7.38 16.75\"/><path d=\"m16 12-4-4-4 4\"/><path d=\"M12 16V8\"/><path d=\"M2.5 8.875a10 10 0 0 0-.5 3\"/><path d=\"M2.83 16a10 10 0 0 0 2.43 3.4\"/><path d=\"M4.636 5.235a10 10 0 0 1 .891-.857\"/><path d=\"M8.644 21.42a10 10 0 0 0 7.631-.38\"/>","circle-fading-plus":"<path d=\"M12 2a10 10 0 0 1 7.38 16.75\"/><path d=\"M12 8v8\"/><path d=\"M16 12H8\"/><path d=\"M2.5 8.875a10 10 0 0 0-.5 3\"/><path d=\"M2.83 16a10 10 0 0 0 2.43 3.4\"/><path d=\"M4.636 5.235a10 10 0 0 1 .891-.857\"/><path d=\"M8.644 21.42a10 10 0 0 0 7.631-.38\"/>","circle-gauge":"<path d=\"M15.6 2.7a10 10 0 1 0 5.7 5.7\"/><circle cx=\"12\" cy=\"12\" r=\"2\"/><path d=\"M13.4 10.6 19 5\"/>","circle-help":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><path d=\"M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3\"/><path d=\"M12 17h.01\"/>","circle-minus":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><path d=\"M8 12h8\"/>","circle-off":"<path d=\"m2 2 20 20\"/><path d=\"M8.35 2.69A10 10 0 0 1 21.3 15.65\"/><path d=\"M19.08 19.08A10 10 0 1 1 4.92 4.92\"/>","circle-parking-off":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><path d=\"m5 5 14 14\"/><path d=\"M13 13a3 3 0 1 0 0-6H9v2\"/><path d=\"M9 17v-2.34\"/>","circle-parking":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><path d=\"M9 17V7h4a3 3 0 0 1 0 6H9\"/>","circle-pause":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><line x1=\"10\" x2=\"10\" y1=\"15\" y2=\"9\"/><line x1=\"14\" x2=\"14\" y1=\"15\" y2=\"9\"/>","circle-percent":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><path d=\"m15 9-6 6\"/><path d=\"M9 9h.01\"/><path d=\"M15 15h.01\"/>","circle-play":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><polygon points=\"10 8 16 12 10 16 10 8\"/>","circle-plus":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><path d=\"M8 12h8\"/><path d=\"M12 8v8\"/>","circle-power":"<path d=\"M12 7v4\"/><path d=\"M7.998 9.003a5 5 0 1 0 8-.005\"/><circle cx=\"12\" cy=\"12\" r=\"10\"/>","circle-slash-2":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><path d=\"M22 2 2 22\"/>","circle-slash":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><line x1=\"9\" x2=\"15\" y1=\"15\" y2=\"9\"/>","circle-stop":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><rect x=\"9\" y=\"9\" width=\"6\" height=\"6\" rx=\"1\"/>","circle-user-round":"<path d=\"M18 20a6 6 0 0 0-12 0\"/><circle cx=\"12\" cy=\"10\" r=\"4\"/><circle cx=\"12\" cy=\"12\" r=\"10\"/>","circle-user":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><circle cx=\"12\" cy=\"10\" r=\"3\"/><path d=\"M7 20.662V19a2 2 0 0 1 2-2h6a2 2 0 0 1 2 2v1.662\"/>","circle-x":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><path d=\"m15 9-6 6\"/><path d=\"m9 9 6 6\"/>","circle":"<circle cx=\"12\" cy=\"12\" r=\"10\"/>","circuit-board":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"M11 9h4a2 2 0 0 0 2-2V3\"/><circle cx=\"9\" cy=\"9\" r=\"2\"/><path d=\"M7 21v-4a2 2 0 0 1 2-2h4\"/><circle cx=\"15\" cy=\"15\" r=\"2\"/>","citrus":"<path d=\"M21.66 17.67a1.08 1.08 0 0 1-.04 1.6A12 12 0 0 1 4.73 2.38a1.1 1.1 0 0 1 1.61-.04z\"/><path d=\"M19.65 15.66A8 8 0 0 1 8.35 4.34\"/><path d=\"m14 10-5.5 5.5\"/><path d=\"M14 17.85V10H6.15\"/>","clapperboard":"<path d=\"M20.2 6 3 11l-.9-2.4c-.3-1.1.3-2.2 1.3-2.5l13.5-4c1.1-.3 2.2.3 2.5 1.3Z\"/><path d=\"m6.2 5.3 3.1 3.9\"/><path d=\"m12.4 3.4 3.1 4\"/><path d=\"M3 11h18v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z\"/>","clipboard-check":"<rect width=\"8\" height=\"4\" x=\"8\" y=\"2\" rx=\"1\" ry=\"1\"/><path d=\"M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2\"/><path d=\"m9 14 2 2 4-4\"/>","clipboard-copy":"<rect width=\"8\" height=\"4\" x=\"8\" y=\"2\" rx=\"1\" ry=\"1\"/><path d=\"M8 4H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2\"/><path d=\"M16 4h2a2 2 0 0 1 2 2v4\"/><path d=\"M21 14H11\"/><path d=\"m15 10-4 4 4 4\"/>","clipboard-list":"<rect width=\"8\" height=\"4\" x=\"8\" y=\"2\" rx=\"1\" ry=\"1\"/><path d=\"M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2\"/><path d=\"M12 11h4\"/><path d=\"M12 16h4\"/><path d=\"M8 11h.01\"/><path d=\"M8 16h.01\"/>","clipboard-minus":"<rect width=\"8\" height=\"4\" x=\"8\" y=\"2\" rx=\"1\" ry=\"1\"/><path d=\"M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2\"/><path d=\"M9 14h6\"/>","clipboard-paste":"<path d=\"M15 2H9a1 1 0 0 0-1 1v2c0 .6.4 1 1 1h6c.6 0 1-.4 1-1V3c0-.6-.4-1-1-1Z\"/><path d=\"M8 4H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2M16 4h2a2 2 0 0 1 2 2v2M11 14h10\"/><path d=\"m17 10 4 4-4 4\"/>","clipboard-pen-line":"<rect width=\"8\" height=\"4\" x=\"8\" y=\"2\" rx=\"1\"/><path d=\"M8 4H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-.5\"/><path d=\"M16 4h2a2 2 0 0 1 1.73 1\"/><path d=\"M8 18h1\"/><path d=\"M21.378 12.626a1 1 0 0 0-3.004-3.004l-4.01 4.012a2 2 0 0 0-.506.854l-.837 2.87a.5.5 0 0 0 .62.62l2.87-.837a2 2 0 0 0 .854-.506z\"/>","clipboard-pen":"<rect width=\"8\" height=\"4\" x=\"8\" y=\"2\" rx=\"1\"/><path d=\"M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-5.5\"/><path d=\"M4 13.5V6a2 2 0 0 1 2-2h2\"/><path d=\"M13.378 15.626a1 1 0 1 0-3.004-3.004l-5.01 5.012a2 2 0 0 0-.506.854l-.837 2.87a.5.5 0 0 0 .62.62l2.87-.837a2 2 0 0 0 .854-.506z\"/>","clipboard-plus":"<rect width=\"8\" height=\"4\" x=\"8\" y=\"2\" rx=\"1\" ry=\"1\"/><path d=\"M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2\"/><path d=\"M9 14h6\"/><path d=\"M12 17v-6\"/>","clipboard-type":"<rect width=\"8\" height=\"4\" x=\"8\" y=\"2\" rx=\"1\" ry=\"1\"/><path d=\"M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2\"/><path d=\"M9 12v-1h6v1\"/><path d=\"M11 17h2\"/><path d=\"M12 11v6\"/>","clipboard-x":"<rect width=\"8\" height=\"4\" x=\"8\" y=\"2\" rx=\"1\" ry=\"1\"/><path d=\"M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2\"/><path d=\"m15 11-6 6\"/><path d=\"m9 11 6 6\"/>","clipboard":"<rect width=\"8\" height=\"4\" x=\"8\" y=\"2\" rx=\"1\" ry=\"1\"/><path d=\"M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2\"/>","clock-1":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><polyline points=\"12 6 12 12 14.5 8\"/>","clock-10":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><polyline points=\"12 6 12 12 8 10\"/>","clock-11":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><polyline points=\"12 6 12 12 9.5 8\"/>","clock-12":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><polyline points=\"12 6 12 12\"/>","clock-2":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><polyline points=\"12 6 12 12 16 10\"/>","clock-3":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><polyline points=\"12 6 12 12 16.5 12\"/>","clock-4":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><polyline points=\"12 6 12 12 16 14\"/>","clock-5":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><polyline points=\"12 6 12 12 14.5 16\"/>","clock-6":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><polyline points=\"12 6 12 12 12 16.5\"/>","clock-7":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><polyline points=\"12 6 12 12 9.5 16\"/>","clock-8":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><polyline points=\"12 6 12 12 8 14\"/>","clock-9":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><polyline points=\"12 6 12 12 7.5 12\"/>","clock-alert":"<path d=\"M12 6v6l4 2\"/><path d=\"M16 21.16a10 10 0 1 1 5-13.516\"/><path d=\"M20 11.5v6\"/><path d=\"M20 21.5h.01\"/>","clock-arrow-down":"<path d=\"M12.338 21.994A10 10 0 1 1 21.925 13.227\"/><path d=\"M12 6v6l2 1\"/><path d=\"m14 18 4 4 4-4\"/><path d=\"M18 14v8\"/>","clock-arrow-up":"<path d=\"M13.228 21.925A10 10 0 1 1 21.994 12.338\"/><path d=\"M12 6v6l1.562.781\"/><path d=\"m14 18 4-4 4 4\"/><path d=\"M18 22v-8\"/>","clock":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><polyline points=\"12 6 12 12 16 14\"/>","cloud-alert":"<path d=\"M12 12v4\"/><path d=\"M12 20h.01\"/><path d=\"M17 18h.5a1 1 0 0 0 0-9h-1.79A7 7 0 1 0 7 17.708\"/>","cloud-cog":"<circle cx=\"12\" cy=\"17\" r=\"3\"/><path d=\"M4.2 15.1A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.5 8.2\"/><path d=\"m15.7 18.4-.9-.3\"/><path d=\"m9.2 15.9-.9-.3\"/><path d=\"m10.6 20.7.3-.9\"/><path d=\"m13.1 14.2.3-.9\"/><path d=\"m13.6 20.7-.4-1\"/><path d=\"m10.8 14.3-.4-1\"/><path d=\"m8.3 18.6 1-.4\"/><path d=\"m14.7 15.8 1-.4\"/>","cloud-download":"<path d=\"M12 13v8l-4-4\"/><path d=\"m12 21 4-4\"/><path d=\"M4.393 15.269A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.436 8.284\"/>","cloud-drizzle":"<path d=\"M4 14.899A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.5 8.242\"/><path d=\"M8 19v1\"/><path d=\"M8 14v1\"/><path d=\"M16 19v1\"/><path d=\"M16 14v1\"/><path d=\"M12 21v1\"/><path d=\"M12 16v1\"/>","cloud-fog":"<path d=\"M4 14.899A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.5 8.242\"/><path d=\"M16 17H7\"/><path d=\"M17 21H9\"/>","cloud-hail":"<path d=\"M4 14.899A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.5 8.242\"/><path d=\"M16 14v2\"/><path d=\"M8 14v2\"/><path d=\"M16 20h.01\"/><path d=\"M8 20h.01\"/><path d=\"M12 16v2\"/><path d=\"M12 22h.01\"/>","cloud-lightning":"<path d=\"M6 16.326A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 .5 8.973\"/><path d=\"m13 12-3 5h4l-3 5\"/>","cloud-moon-rain":"<path d=\"M10.188 8.5A6 6 0 0 1 16 4a1 1 0 0 0 6 6 6 6 0 0 1-3 5.197\"/><path d=\"M11 20v2\"/><path d=\"M3 20a5 5 0 1 1 8.9-4H13a3 3 0 0 1 2 5.24\"/><path d=\"M7 19v2\"/>","cloud-moon":"<path d=\"M10.188 8.5A6 6 0 0 1 16 4a1 1 0 0 0 6 6 6 6 0 0 1-3 5.197\"/><path d=\"M13 16a3 3 0 1 1 0 6H7a5 5 0 1 1 4.9-6Z\"/>","cloud-off":"<path d=\"m2 2 20 20\"/><path d=\"M5.782 5.782A7 7 0 0 0 9 19h8.5a4.5 4.5 0 0 0 1.307-.193\"/><path d=\"M21.532 16.5A4.5 4.5 0 0 0 17.5 10h-1.79A7.008 7.008 0 0 0 10 5.07\"/>","cloud-rain-wind":"<path d=\"M4 14.899A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.5 8.242\"/><path d=\"m9.2 22 3-7\"/><path d=\"m9 13-3 7\"/><path d=\"m17 13-3 7\"/>","cloud-rain":"<path d=\"M4 14.899A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.5 8.242\"/><path d=\"M16 14v6\"/><path d=\"M8 14v6\"/><path d=\"M12 16v6\"/>","cloud-snow":"<path d=\"M4 14.899A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.5 8.242\"/><path d=\"M8 15h.01\"/><path d=\"M8 19h.01\"/><path d=\"M12 17h.01\"/><path d=\"M12 21h.01\"/><path d=\"M16 15h.01\"/><path d=\"M16 19h.01\"/>","cloud-sun-rain":"<path d=\"M12 2v2\"/><path d=\"m4.93 4.93 1.41 1.41\"/><path d=\"M20 12h2\"/><path d=\"m19.07 4.93-1.41 1.41\"/><path d=\"M15.947 12.65a4 4 0 0 0-5.925-4.128\"/><path d=\"M3 20a5 5 0 1 1 8.9-4H13a3 3 0 0 1 2 5.24\"/><path d=\"M11 20v2\"/><path d=\"M7 19v2\"/>","cloud-sun":"<path d=\"M12 2v2\"/><path d=\"m4.93 4.93 1.41 1.41\"/><path d=\"M20 12h2\"/><path d=\"m19.07 4.93-1.41 1.41\"/><path d=\"M15.947 12.65a4 4 0 0 0-5.925-4.128\"/><path d=\"M13 22H7a5 5 0 1 1 4.9-6H13a3 3 0 0 1 0 6Z\"/>","cloud-upload":"<path d=\"M12 13v8\"/><path d=\"M4 14.899A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.5 8.242\"/><path d=\"m8 17 4-4 4 4\"/>","cloud":"<path d=\"M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z\"/>","cloudy":"<path d=\"M17.5 21H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z\"/><path d=\"M22 10a3 3 0 0 0-3-3h-2.207a5.502 5.502 0 0 0-10.702.5\"/>","clover":"<path d=\"M16.17 7.83 2 22\"/><path d=\"M4.02 12a2.827 2.827 0 1 1 3.81-4.17A2.827 2.827 0 1 1 12 4.02a2.827 2.827 0 1 1 4.17 3.81A2.827 2.827 0 1 1 19.98 12a2.827 2.827 0 1 1-3.81 4.17A2.827 2.827 0 1 1 12 19.98a2.827 2.827 0 1 1-4.17-3.81A1 1 0 1 1 4 12\"/><path d=\"m7.83 7.83 8.34 8.34\"/>","club":"<path d=\"M17.28 9.05a5.5 5.5 0 1 0-10.56 0A5.5 5.5 0 1 0 12 17.66a5.5 5.5 0 1 0 5.28-8.6Z\"/><path d=\"M12 17.66L12 22\"/>","code-xml":"<path d=\"m18 16 4-4-4-4\"/><path d=\"m6 8-4 4 4 4\"/><path d=\"m14.5 4-5 16\"/>","code":"<polyline points=\"16 18 22 12 16 6\"/><polyline points=\"8 6 2 12 8 18\"/>","codepen":"<polygon points=\"12 2 22 8.5 22 15.5 12 22 2 15.5 2 8.5 12 2\"/><line x1=\"12\" x2=\"12\" y1=\"22\" y2=\"15.5\"/><polyline points=\"22 8.5 12 15.5 2 8.5\"/><polyline points=\"2 15.5 12 8.5 22 15.5\"/><line x1=\"12\" x2=\"12\" y1=\"2\" y2=\"8.5\"/>","codesandbox":"<path d=\"M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z\"/><polyline points=\"7.5 4.21 12 6.81 16.5 4.21\"/><polyline points=\"7.5 19.79 7.5 14.6 3 12\"/><polyline points=\"21 12 16.5 14.6 16.5 19.79\"/><polyline points=\"3.27 6.96 12 12.01 20.73 6.96\"/><line x1=\"12\" x2=\"12\" y1=\"22.08\" y2=\"12\"/>","coffee":"<path d=\"M10 2v2\"/><path d=\"M14 2v2\"/><path d=\"M16 8a1 1 0 0 1 1 1v8a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4V9a1 1 0 0 1 1-1h14a4 4 0 1 1 0 8h-1\"/><path d=\"M6 2v2\"/>","cog":"<path d=\"M12 20a8 8 0 1 0 0-16 8 8 0 0 0 0 16Z\"/><path d=\"M12 14a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z\"/><path d=\"M12 2v2\"/><path d=\"M12 22v-2\"/><path d=\"m17 20.66-1-1.73\"/><path d=\"M11 10.27 7 3.34\"/><path d=\"m20.66 17-1.73-1\"/><path d=\"m3.34 7 1.73 1\"/><path d=\"M14 12h8\"/><path d=\"M2 12h2\"/><path d=\"m20.66 7-1.73 1\"/><path d=\"m3.34 17 1.73-1\"/><path d=\"m17 3.34-1 1.73\"/><path d=\"m11 13.73-4 6.93\"/>","coins":"<circle cx=\"8\" cy=\"8\" r=\"6\"/><path d=\"M18.09 10.37A6 6 0 1 1 10.34 18\"/><path d=\"M7 6h1v4\"/><path d=\"m16.71 13.88.7.71-2.82 2.82\"/>","columns-2":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"M12 3v18\"/>","columns-3":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"M9 3v18\"/><path d=\"M15 3v18\"/>","columns-4":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"M7.5 3v18\"/><path d=\"M12 3v18\"/><path d=\"M16.5 3v18\"/>","combine":"<path d=\"M10 18H5a3 3 0 0 1-3-3v-1\"/><path d=\"M14 2a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2\"/><path d=\"M20 2a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2\"/><path d=\"m7 21 3-3-3-3\"/><rect x=\"14\" y=\"14\" width=\"8\" height=\"8\" rx=\"2\"/><rect x=\"2\" y=\"2\" width=\"8\" height=\"8\" rx=\"2\"/>","command":"<path d=\"M15 6v12a3 3 0 1 0 3-3H6a3 3 0 1 0 3 3V6a3 3 0 1 0-3 3h12a3 3 0 1 0-3-3\"/>","compass":"<path d=\"m16.24 7.76-1.804 5.411a2 2 0 0 1-1.265 1.265L7.76 16.24l1.804-5.411a2 2 0 0 1 1.265-1.265z\"/><circle cx=\"12\" cy=\"12\" r=\"10\"/>","component":"<path d=\"M15.536 11.293a1 1 0 0 0 0 1.414l2.376 2.377a1 1 0 0 0 1.414 0l2.377-2.377a1 1 0 0 0 0-1.414l-2.377-2.377a1 1 0 0 0-1.414 0z\"/><path d=\"M2.297 11.293a1 1 0 0 0 0 1.414l2.377 2.377a1 1 0 0 0 1.414 0l2.377-2.377a1 1 0 0 0 0-1.414L6.088 8.916a1 1 0 0 0-1.414 0z\"/><path d=\"M8.916 17.912a1 1 0 0 0 0 1.415l2.377 2.376a1 1 0 0 0 1.414 0l2.377-2.376a1 1 0 0 0 0-1.415l-2.377-2.376a1 1 0 0 0-1.414 0z\"/><path d=\"M8.916 4.674a1 1 0 0 0 0 1.414l2.377 2.376a1 1 0 0 0 1.414 0l2.377-2.376a1 1 0 0 0 0-1.414l-2.377-2.377a1 1 0 0 0-1.414 0z\"/>","computer":"<rect width=\"14\" height=\"8\" x=\"5\" y=\"2\" rx=\"2\"/><rect width=\"20\" height=\"8\" x=\"2\" y=\"14\" rx=\"2\"/><path d=\"M6 18h2\"/><path d=\"M12 18h6\"/>","concierge-bell":"<path d=\"M3 20a1 1 0 0 1-1-1v-1a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v1a1 1 0 0 1-1 1Z\"/><path d=\"M20 16a8 8 0 1 0-16 0\"/><path d=\"M12 4v4\"/><path d=\"M10 4h4\"/>","cone":"<path d=\"m20.9 18.55-8-15.98a1 1 0 0 0-1.8 0l-8 15.98\"/><ellipse cx=\"12\" cy=\"19\" rx=\"9\" ry=\"3\"/>","construction":"<rect x=\"2\" y=\"6\" width=\"20\" height=\"8\" rx=\"1\"/><path d=\"M17 14v7\"/><path d=\"M7 14v7\"/><path d=\"M17 3v3\"/><path d=\"M7 3v3\"/><path d=\"M10 14 2.3 6.3\"/><path d=\"m14 6 7.7 7.7\"/><path d=\"m8 6 8 8\"/>","contact-round":"<path d=\"M16 2v2\"/><path d=\"M17.915 22a6 6 0 0 0-12 0\"/><path d=\"M8 2v2\"/><circle cx=\"12\" cy=\"12\" r=\"4\"/><rect x=\"3\" y=\"4\" width=\"18\" height=\"18\" rx=\"2\"/>","contact":"<path d=\"M16 2v2\"/><path d=\"M7 22v-2a2 2 0 0 1 2-2h6a2 2 0 0 1 2 2v2\"/><path d=\"M8 2v2\"/><circle cx=\"12\" cy=\"11\" r=\"3\"/><rect x=\"3\" y=\"4\" width=\"18\" height=\"18\" rx=\"2\"/>","container":"<path d=\"M22 7.7c0-.6-.4-1.2-.8-1.5l-6.3-3.9a1.72 1.72 0 0 0-1.7 0l-10.3 6c-.5.2-.9.8-.9 1.4v6.6c0 .5.4 1.2.8 1.5l6.3 3.9a1.72 1.72 0 0 0 1.7 0l10.3-6c.5-.3.9-1 .9-1.5Z\"/><path d=\"M10 21.9V14L2.1 9.1\"/><path d=\"m10 14 11.9-6.9\"/><path d=\"M14 19.8v-8.1\"/><path d=\"M18 17.5V9.4\"/>","contrast":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><path d=\"M12 18a6 6 0 0 0 0-12v12z\"/>","cookie":"<path d=\"M12 2a10 10 0 1 0 10 10 4 4 0 0 1-5-5 4 4 0 0 1-5-5\"/><path d=\"M8.5 8.5v.01\"/><path d=\"M16 15.5v.01\"/><path d=\"M12 12v.01\"/><path d=\"M11 17v.01\"/><path d=\"M7 14v.01\"/>","cooking-pot":"<path d=\"M2 12h20\"/><path d=\"M20 12v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-8\"/><path d=\"m4 8 16-4\"/><path d=\"m8.86 6.78-.45-1.81a2 2 0 0 1 1.45-2.43l1.94-.48a2 2 0 0 1 2.43 1.46l.45 1.8\"/>","copy-check":"<path d=\"m12 15 2 2 4-4\"/><rect width=\"14\" height=\"14\" x=\"8\" y=\"8\" rx=\"2\" ry=\"2\"/><path d=\"M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2\"/>","copy-minus":"<line x1=\"12\" x2=\"18\" y1=\"15\" y2=\"15\"/><rect width=\"14\" height=\"14\" x=\"8\" y=\"8\" rx=\"2\" ry=\"2\"/><path d=\"M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2\"/>","copy-plus":"<line x1=\"15\" x2=\"15\" y1=\"12\" y2=\"18\"/><line x1=\"12\" x2=\"18\" y1=\"15\" y2=\"15\"/><rect width=\"14\" height=\"14\" x=\"8\" y=\"8\" rx=\"2\" ry=\"2\"/><path d=\"M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2\"/>","copy-slash":"<line x1=\"12\" x2=\"18\" y1=\"18\" y2=\"12\"/><rect width=\"14\" height=\"14\" x=\"8\" y=\"8\" rx=\"2\" ry=\"2\"/><path d=\"M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2\"/>","copy-x":"<line x1=\"12\" x2=\"18\" y1=\"12\" y2=\"18\"/><line x1=\"12\" x2=\"18\" y1=\"18\" y2=\"12\"/><rect width=\"14\" height=\"14\" x=\"8\" y=\"8\" rx=\"2\" ry=\"2\"/><path d=\"M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2\"/>","copy":"<rect width=\"14\" height=\"14\" x=\"8\" y=\"8\" rx=\"2\" ry=\"2\"/><path d=\"M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2\"/>","copyleft":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><path d=\"M9.17 14.83a4 4 0 1 0 0-5.66\"/>","copyright":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><path d=\"M14.83 14.83a4 4 0 1 1 0-5.66\"/>","corner-down-left":"<polyline points=\"9 10 4 15 9 20\"/><path d=\"M20 4v7a4 4 0 0 1-4 4H4\"/>","corner-down-right":"<polyline points=\"15 10 20 15 15 20\"/><path d=\"M4 4v7a4 4 0 0 0 4 4h12\"/>","corner-left-down":"<polyline points=\"14 15 9 20 4 15\"/><path d=\"M20 4h-7a4 4 0 0 0-4 4v12\"/>","corner-left-up":"<polyline points=\"14 9 9 4 4 9\"/><path d=\"M20 20h-7a4 4 0 0 1-4-4V4\"/>","corner-right-down":"<polyline points=\"10 15 15 20 20 15\"/><path d=\"M4 4h7a4 4 0 0 1 4 4v12\"/>","corner-right-up":"<polyline points=\"10 9 15 4 20 9\"/><path d=\"M4 20h7a4 4 0 0 0 4-4V4\"/>","corner-up-left":"<polyline points=\"9 14 4 9 9 4\"/><path d=\"M20 20v-7a4 4 0 0 0-4-4H4\"/>","corner-up-right":"<polyline points=\"15 14 20 9 15 4\"/><path d=\"M4 20v-7a4 4 0 0 1 4-4h12\"/>","cpu":"<rect width=\"16\" height=\"16\" x=\"4\" y=\"4\" rx=\"2\"/><rect width=\"6\" height=\"6\" x=\"9\" y=\"9\" rx=\"1\"/><path d=\"M15 2v2\"/><path d=\"M15 20v2\"/><path d=\"M2 15h2\"/><path d=\"M2 9h2\"/><path d=\"M20 15h2\"/><path d=\"M20 9h2\"/><path d=\"M9 2v2\"/><path d=\"M9 20v2\"/>","creative-commons":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><path d=\"M10 9.3a2.8 2.8 0 0 0-3.5 1 3.1 3.1 0 0 0 0 3.4 2.7 2.7 0 0 0 3.5 1\"/><path d=\"M17 9.3a2.8 2.8 0 0 0-3.5 1 3.1 3.1 0 0 0 0 3.4 2.7 2.7 0 0 0 3.5 1\"/>","credit-card":"<rect width=\"20\" height=\"14\" x=\"2\" y=\"5\" rx=\"2\"/><line x1=\"2\" x2=\"22\" y1=\"10\" y2=\"10\"/>","croissant":"<path d=\"m4.6 13.11 5.79-3.21c1.89-1.05 4.79 1.78 3.71 3.71l-3.22 5.81C8.8 23.16.79 15.23 4.6 13.11Z\"/><path d=\"m10.5 9.5-1-2.29C9.2 6.48 8.8 6 8 6H4.5C2.79 6 2 6.5 2 8.5a7.71 7.71 0 0 0 2 4.83\"/><path d=\"M8 6c0-1.55.24-4-2-4-2 0-2.5 2.17-2.5 4\"/><path d=\"m14.5 13.5 2.29 1c.73.3 1.21.7 1.21 1.5v3.5c0 1.71-.5 2.5-2.5 2.5a7.71 7.71 0 0 1-4.83-2\"/><path d=\"M18 16c1.55 0 4-.24 4 2 0 2-2.17 2.5-4 2.5\"/>","crop":"<path d=\"M6 2v14a2 2 0 0 0 2 2h14\"/><path d=\"M18 22V8a2 2 0 0 0-2-2H2\"/>","cross":"<path d=\"M4 9a2 2 0 0 0-2 2v2a2 2 0 0 0 2 2h4a1 1 0 0 1 1 1v4a2 2 0 0 0 2 2h2a2 2 0 0 0 2-2v-4a1 1 0 0 1 1-1h4a2 2 0 0 0 2-2v-2a2 2 0 0 0-2-2h-4a1 1 0 0 1-1-1V4a2 2 0 0 0-2-2h-2a2 2 0 0 0-2 2v4a1 1 0 0 1-1 1z\"/>","crosshair":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><line x1=\"22\" x2=\"18\" y1=\"12\" y2=\"12\"/><line x1=\"6\" x2=\"2\" y1=\"12\" y2=\"12\"/><line x1=\"12\" x2=\"12\" y1=\"6\" y2=\"2\"/><line x1=\"12\" x2=\"12\" y1=\"22\" y2=\"18\"/>","crown":"<path d=\"M11.562 3.266a.5.5 0 0 1 .876 0L15.39 8.87a1 1 0 0 0 1.516.294L21.183 5.5a.5.5 0 0 1 .798.519l-2.834 10.246a1 1 0 0 1-.956.734H5.81a1 1 0 0 1-.957-.734L2.02 6.02a.5.5 0 0 1 .798-.519l4.276 3.664a1 1 0 0 0 1.516-.294z\"/><path d=\"M5 21h14\"/>","cuboid":"<path d=\"m21.12 6.4-6.05-4.06a2 2 0 0 0-2.17-.05L2.95 8.41a2 2 0 0 0-.95 1.7v5.82a2 2 0 0 0 .88 1.66l6.05 4.07a2 2 0 0 0 2.17.05l9.95-6.12a2 2 0 0 0 .95-1.7V8.06a2 2 0 0 0-.88-1.66Z\"/><path d=\"M10 22v-8L2.25 9.15\"/><path d=\"m10 14 11.77-6.87\"/>","cup-soda":"<path d=\"m6 8 1.75 12.28a2 2 0 0 0 2 1.72h4.54a2 2 0 0 0 2-1.72L18 8\"/><path d=\"M5 8h14\"/><path d=\"M7 15a6.47 6.47 0 0 1 5 0 6.47 6.47 0 0 0 5 0\"/><path d=\"m12 8 1-6h2\"/>","currency":"<circle cx=\"12\" cy=\"12\" r=\"8\"/><line x1=\"3\" x2=\"6\" y1=\"3\" y2=\"6\"/><line x1=\"21\" x2=\"18\" y1=\"3\" y2=\"6\"/><line x1=\"3\" x2=\"6\" y1=\"21\" y2=\"18\"/><line x1=\"21\" x2=\"18\" y1=\"21\" y2=\"18\"/>","cylinder":"<ellipse cx=\"12\" cy=\"5\" rx=\"9\" ry=\"3\"/><path d=\"M3 5v14a9 3 0 0 0 18 0V5\"/>","dam":"<path d=\"M11 11.31c1.17.56 1.54 1.69 3.5 1.69 2.5 0 2.5-2 5-2 1.3 0 1.9.5 2.5 1\"/><path d=\"M11.75 18c.35.5 1.45 1 2.75 1 2.5 0 2.5-2 5-2 1.3 0 1.9.5 2.5 1\"/><path d=\"M2 10h4\"/><path d=\"M2 14h4\"/><path d=\"M2 18h4\"/><path d=\"M2 6h4\"/><path d=\"M7 3a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h4a1 1 0 0 0 1-1L10 4a1 1 0 0 0-1-1z\"/>","database-backup":"<ellipse cx=\"12\" cy=\"5\" rx=\"9\" ry=\"3\"/><path d=\"M3 12a9 3 0 0 0 5 2.69\"/><path d=\"M21 9.3V5\"/><path d=\"M3 5v14a9 3 0 0 0 6.47 2.88\"/><path d=\"M12 12v4h4\"/><path d=\"M13 20a5 5 0 0 0 9-3 4.5 4.5 0 0 0-4.5-4.5c-1.33 0-2.54.54-3.41 1.41L12 16\"/>","database-zap":"<ellipse cx=\"12\" cy=\"5\" rx=\"9\" ry=\"3\"/><path d=\"M3 5V19A9 3 0 0 0 15 21.84\"/><path d=\"M21 5V8\"/><path d=\"M21 12L18 17H22L19 22\"/><path d=\"M3 12A9 3 0 0 0 14.59 14.87\"/>","database":"<ellipse cx=\"12\" cy=\"5\" rx=\"9\" ry=\"3\"/><path d=\"M3 5V19A9 3 0 0 0 21 19V5\"/><path d=\"M3 12A9 3 0 0 0 21 12\"/>","delete":"<path d=\"M10 5a2 2 0 0 0-1.344.519l-6.328 5.74a1 1 0 0 0 0 1.481l6.328 5.741A2 2 0 0 0 10 19h10a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2z\"/><path d=\"m12 9 6 6\"/><path d=\"m18 9-6 6\"/>","dessert":"<circle cx=\"12\" cy=\"4\" r=\"2\"/><path d=\"M10.2 3.2C5.5 4 2 8.1 2 13a2 2 0 0 0 4 0v-1a2 2 0 0 1 4 0v4a2 2 0 0 0 4 0v-4a2 2 0 0 1 4 0v1a2 2 0 0 0 4 0c0-4.9-3.5-9-8.2-9.8\"/><path d=\"M3.2 14.8a9 9 0 0 0 17.6 0\"/>","diameter":"<circle cx=\"19\" cy=\"19\" r=\"2\"/><circle cx=\"5\" cy=\"5\" r=\"2\"/><path d=\"M6.48 3.66a10 10 0 0 1 13.86 13.86\"/><path d=\"m6.41 6.41 11.18 11.18\"/><path d=\"M3.66 6.48a10 10 0 0 0 13.86 13.86\"/>","diamond-minus":"<path d=\"M2.7 10.3a2.41 2.41 0 0 0 0 3.41l7.59 7.59a2.41 2.41 0 0 0 3.41 0l7.59-7.59a2.41 2.41 0 0 0 0-3.41L13.7 2.71a2.41 2.41 0 0 0-3.41 0z\"/><path d=\"M8 12h8\"/>","diamond-percent":"<path d=\"M2.7 10.3a2.41 2.41 0 0 0 0 3.41l7.59 7.59a2.41 2.41 0 0 0 3.41 0l7.59-7.59a2.41 2.41 0 0 0 0-3.41L13.7 2.71a2.41 2.41 0 0 0-3.41 0Z\"/><path d=\"M9.2 9.2h.01\"/><path d=\"m14.5 9.5-5 5\"/><path d=\"M14.7 14.8h.01\"/>","diamond-plus":"<path d=\"M12 8v8\"/><path d=\"M2.7 10.3a2.41 2.41 0 0 0 0 3.41l7.59 7.59a2.41 2.41 0 0 0 3.41 0l7.59-7.59a2.41 2.41 0 0 0 0-3.41L13.7 2.71a2.41 2.41 0 0 0-3.41 0z\"/><path d=\"M8 12h8\"/>","diamond":"<path d=\"M2.7 10.3a2.41 2.41 0 0 0 0 3.41l7.59 7.59a2.41 2.41 0 0 0 3.41 0l7.59-7.59a2.41 2.41 0 0 0 0-3.41l-7.59-7.59a2.41 2.41 0 0 0-3.41 0Z\"/>","dice-1":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\" ry=\"2\"/><path d=\"M12 12h.01\"/>","dice-2":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\" ry=\"2\"/><path d=\"M15 9h.01\"/><path d=\"M9 15h.01\"/>","dice-3":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\" ry=\"2\"/><path d=\"M16 8h.01\"/><path d=\"M12 12h.01\"/><path d=\"M8 16h.01\"/>","dice-4":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\" ry=\"2\"/><path d=\"M16 8h.01\"/><path d=\"M8 8h.01\"/><path d=\"M8 16h.01\"/><path d=\"M16 16h.01\"/>","dice-5":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\" ry=\"2\"/><path d=\"M16 8h.01\"/><path d=\"M8 8h.01\"/><path d=\"M8 16h.01\"/><path d=\"M16 16h.01\"/><path d=\"M12 12h.01\"/>","dice-6":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\" ry=\"2\"/><path d=\"M16 8h.01\"/><path d=\"M16 12h.01\"/><path d=\"M16 16h.01\"/><path d=\"M8 8h.01\"/><path d=\"M8 12h.01\"/><path d=\"M8 16h.01\"/>","dices":"<rect width=\"12\" height=\"12\" x=\"2\" y=\"10\" rx=\"2\" ry=\"2\"/><path d=\"m17.92 14 3.5-3.5a2.24 2.24 0 0 0 0-3l-5-4.92a2.24 2.24 0 0 0-3 0L10 6\"/><path d=\"M6 18h.01\"/><path d=\"M10 14h.01\"/><path d=\"M15 6h.01\"/><path d=\"M18 9h.01\"/>","diff":"<path d=\"M12 3v14\"/><path d=\"M5 10h14\"/><path d=\"M5 21h14\"/>","disc-2":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><circle cx=\"12\" cy=\"12\" r=\"4\"/><path d=\"M12 12h.01\"/>","disc-3":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><path d=\"M6 12c0-1.7.7-3.2 1.8-4.2\"/><circle cx=\"12\" cy=\"12\" r=\"2\"/><path d=\"M18 12c0 1.7-.7 3.2-1.8 4.2\"/>","disc-album":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><circle cx=\"12\" cy=\"12\" r=\"5\"/><path d=\"M12 12h.01\"/>","disc":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><circle cx=\"12\" cy=\"12\" r=\"2\"/>","divide":"<circle cx=\"12\" cy=\"6\" r=\"1\"/><line x1=\"5\" x2=\"19\" y1=\"12\" y2=\"12\"/><circle cx=\"12\" cy=\"18\" r=\"1\"/>","dna-off":"<path d=\"M15 2c-1.35 1.5-2.092 3-2.5 4.5L14 8\"/><path d=\"m17 6-2.891-2.891\"/><path d=\"M2 15c3.333-3 6.667-3 10-3\"/><path d=\"m2 2 20 20\"/><path d=\"m20 9 .891.891\"/><path d=\"M22 9c-1.5 1.35-3 2.092-4.5 2.5l-1-1\"/><path d=\"M3.109 14.109 4 15\"/><path d=\"m6.5 12.5 1 1\"/><path d=\"m7 18 2.891 2.891\"/><path d=\"M9 22c1.35-1.5 2.092-3 2.5-4.5L10 16\"/>","dna":"<path d=\"m10 16 1.5 1.5\"/><path d=\"m14 8-1.5-1.5\"/><path d=\"M15 2c-1.798 1.998-2.518 3.995-2.807 5.993\"/><path d=\"m16.5 10.5 1 1\"/><path d=\"m17 6-2.891-2.891\"/><path d=\"M2 15c6.667-6 13.333 0 20-6\"/><path d=\"m20 9 .891.891\"/><path d=\"M3.109 14.109 4 15\"/><path d=\"m6.5 12.5 1 1\"/><path d=\"m7 18 2.891 2.891\"/><path d=\"M9 22c1.798-1.998 2.518-3.995 2.807-5.993\"/>","dock":"<path d=\"M2 8h20\"/><rect width=\"20\" height=\"16\" x=\"2\" y=\"4\" rx=\"2\"/><path d=\"M6 16h12\"/>","dog":"<path d=\"M11.25 16.25h1.5L12 17z\"/><path d=\"M16 14v.5\"/><path d=\"M4.42 11.247A13.152 13.152 0 0 0 4 14.556C4 18.728 7.582 21 12 21s8-2.272 8-6.444a11.702 11.702 0 0 0-.493-3.309\"/><path d=\"M8 14v.5\"/><path d=\"M8.5 8.5c-.384 1.05-1.083 2.028-2.344 2.5-1.931.722-3.576-.297-3.656-1-.113-.994 1.177-6.53 4-7 1.923-.321 3.651.845 3.651 2.235A7.497 7.497 0 0 1 14 5.277c0-1.39 1.844-2.598 3.767-2.277 2.823.47 4.113 6.006 4 7-.08.703-1.725 1.722-3.656 1-1.261-.472-1.855-1.45-2.239-2.5\"/>","dollar-sign":"<line x1=\"12\" x2=\"12\" y1=\"2\" y2=\"22\"/><path d=\"M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6\"/>","donut":"<path d=\"M20.5 10a2.5 2.5 0 0 1-2.4-3H18a2.95 2.95 0 0 1-2.6-4.4 10 10 0 1 0 6.3 7.1c-.3.2-.8.3-1.2.3\"/><circle cx=\"12\" cy=\"12\" r=\"3\"/>","door-closed":"<path d=\"M18 20V6a2 2 0 0 0-2-2H8a2 2 0 0 0-2 2v14\"/><path d=\"M2 20h20\"/><path d=\"M14 12v.01\"/>","door-open":"<path d=\"M13 4h3a2 2 0 0 1 2 2v14\"/><path d=\"M2 20h3\"/><path d=\"M13 20h9\"/><path d=\"M10 12v.01\"/><path d=\"M13 4.562v16.157a1 1 0 0 1-1.242.97L5 20V5.562a2 2 0 0 1 1.515-1.94l4-1A2 2 0 0 1 13 4.561Z\"/>","dot":"<circle cx=\"12.1\" cy=\"12.1\" r=\"1\"/>","download":"<path d=\"M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4\"/><polyline points=\"7 10 12 15 17 10\"/><line x1=\"12\" x2=\"12\" y1=\"15\" y2=\"3\"/>","drafting-compass":"<path d=\"m12.99 6.74 1.93 3.44\"/><path d=\"M19.136 12a10 10 0 0 1-14.271 0\"/><path d=\"m21 21-2.16-3.84\"/><path d=\"m3 21 8.02-14.26\"/><circle cx=\"12\" cy=\"5\" r=\"2\"/>","drama":"<path d=\"M10 11h.01\"/><path d=\"M14 6h.01\"/><path d=\"M18 6h.01\"/><path d=\"M6.5 13.1h.01\"/><path d=\"M22 5c0 9-4 12-6 12s-6-3-6-12c0-2 2-3 6-3s6 1 6 3\"/><path d=\"M17.4 9.9c-.8.8-2 .8-2.8 0\"/><path d=\"M10.1 7.1C9 7.2 7.7 7.7 6 8.6c-3.5 2-4.7 3.9-3.7 5.6 4.5 7.8 9.5 8.4 11.2 7.4.9-.5 1.9-2.1 1.9-4.7\"/><path d=\"M9.1 16.5c.3-1.1 1.4-1.7 2.4-1.4\"/>","dribbble":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><path d=\"M19.13 5.09C15.22 9.14 10 10.44 2.25 10.94\"/><path d=\"M21.75 12.84c-6.62-1.41-12.14 1-16.38 6.32\"/><path d=\"M8.56 2.75c4.37 6 6 9.42 8 17.72\"/>","drill":"<path d=\"M10 18a1 1 0 0 1 1 1v2a1 1 0 0 1-1 1H5a3 3 0 0 1-3-3 1 1 0 0 1 1-1z\"/><path d=\"M13 10H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1l-.81 3.242a1 1 0 0 1-.97.758H8\"/><path d=\"M14 4h3a1 1 0 0 1 1 1v2a1 1 0 0 1-1 1h-3\"/><path d=\"M18 6h4\"/><path d=\"m5 10-2 8\"/><path d=\"m7 18 2-8\"/>","droplet":"<path d=\"M12 22a7 7 0 0 0 7-7c0-2-1-3.9-3-5.5s-3.5-4-4-6.5c-.5 2.5-2 4.9-4 6.5C6 11.1 5 13 5 15a7 7 0 0 0 7 7z\"/>","droplets":"<path d=\"M7 16.3c2.2 0 4-1.83 4-4.05 0-1.16-.57-2.26-1.71-3.19S7.29 6.75 7 5.3c-.29 1.45-1.14 2.84-2.29 3.76S3 11.1 3 12.25c0 2.22 1.8 4.05 4 4.05z\"/><path d=\"M12.56 6.6A10.97 10.97 0 0 0 14 3.02c.5 2.5 2 4.9 4 6.5s3 3.5 3 5.5a6.98 6.98 0 0 1-11.91 4.97\"/>","drum":"<path d=\"m2 2 8 8\"/><path d=\"m22 2-8 8\"/><ellipse cx=\"12\" cy=\"9\" rx=\"10\" ry=\"5\"/><path d=\"M7 13.4v7.9\"/><path d=\"M12 14v8\"/><path d=\"M17 13.4v7.9\"/><path d=\"M2 9v8a10 5 0 0 0 20 0V9\"/>","drumstick":"<path d=\"M15.4 15.63a7.875 6 135 1 1 6.23-6.23 4.5 3.43 135 0 0-6.23 6.23\"/><path d=\"m8.29 12.71-2.6 2.6a2.5 2.5 0 1 0-1.65 4.65A2.5 2.5 0 1 0 8.7 18.3l2.59-2.59\"/>","dumbbell":"<path d=\"M14.4 14.4 9.6 9.6\"/><path d=\"M18.657 21.485a2 2 0 1 1-2.829-2.828l-1.767 1.768a2 2 0 1 1-2.829-2.829l6.364-6.364a2 2 0 1 1 2.829 2.829l-1.768 1.767a2 2 0 1 1 2.828 2.829z\"/><path d=\"m21.5 21.5-1.4-1.4\"/><path d=\"M3.9 3.9 2.5 2.5\"/><path d=\"M6.404 12.768a2 2 0 1 1-2.829-2.829l1.768-1.767a2 2 0 1 1-2.828-2.829l2.828-2.828a2 2 0 1 1 2.829 2.828l1.767-1.768a2 2 0 1 1 2.829 2.829z\"/>","ear-off":"<path d=\"M6 18.5a3.5 3.5 0 1 0 7 0c0-1.57.92-2.52 2.04-3.46\"/><path d=\"M6 8.5c0-.75.13-1.47.36-2.14\"/><path d=\"M8.8 3.15A6.5 6.5 0 0 1 19 8.5c0 1.63-.44 2.81-1.09 3.76\"/><path d=\"M12.5 6A2.5 2.5 0 0 1 15 8.5M10 13a2 2 0 0 0 1.82-1.18\"/><line x1=\"2\" x2=\"22\" y1=\"2\" y2=\"22\"/>","ear":"<path d=\"M6 8.5a6.5 6.5 0 1 1 13 0c0 6-6 6-6 10a3.5 3.5 0 1 1-7 0\"/><path d=\"M15 8.5a2.5 2.5 0 0 0-5 0v1a2 2 0 1 1 0 4\"/>","earth-lock":"<path d=\"M7 3.34V5a3 3 0 0 0 3 3\"/><path d=\"M11 21.95V18a2 2 0 0 0-2-2 2 2 0 0 1-2-2v-1a2 2 0 0 0-2-2H2.05\"/><path d=\"M21.54 15H17a2 2 0 0 0-2 2v4.54\"/><path d=\"M12 2a10 10 0 1 0 9.54 13\"/><path d=\"M20 6V4a2 2 0 1 0-4 0v2\"/><rect width=\"8\" height=\"5\" x=\"14\" y=\"6\" rx=\"1\"/>","earth":"<path d=\"M21.54 15H17a2 2 0 0 0-2 2v4.54\"/><path d=\"M7 3.34V5a3 3 0 0 0 3 3a2 2 0 0 1 2 2c0 1.1.9 2 2 2a2 2 0 0 0 2-2c0-1.1.9-2 2-2h3.17\"/><path d=\"M11 21.95V18a2 2 0 0 0-2-2a2 2 0 0 1-2-2v-1a2 2 0 0 0-2-2H2.05\"/><circle cx=\"12\" cy=\"12\" r=\"10\"/>","eclipse":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><path d=\"M12 2a7 7 0 1 0 10 10\"/>","egg-fried":"<circle cx=\"11.5\" cy=\"12.5\" r=\"3.5\"/><path d=\"M3 8c0-3.5 2.5-6 6.5-6 5 0 4.83 3 7.5 5s5 2 5 6c0 4.5-2.5 6.5-7 6.5-2.5 0-2.5 2.5-6 2.5s-7-2-7-5.5c0-3 1.5-3 1.5-5C3.5 10 3 9 3 8Z\"/>","egg-off":"<path d=\"M6.399 6.399C5.362 8.157 4.65 10.189 4.5 12c-.37 4.43 1.27 9.95 7.5 10 3.256-.026 5.259-1.547 6.375-3.625\"/><path d=\"M19.532 13.875A14.07 14.07 0 0 0 19.5 12c-.36-4.34-3.95-9.96-7.5-10-1.04.012-2.082.502-3.046 1.297\"/><line x1=\"2\" x2=\"22\" y1=\"2\" y2=\"22\"/>","egg":"<path d=\"M12 22c6.23-.05 7.87-5.57 7.5-10-.36-4.34-3.95-9.96-7.5-10-3.55.04-7.14 5.66-7.5 10-.37 4.43 1.27 9.95 7.5 10z\"/>","ellipsis-vertical":"<circle cx=\"12\" cy=\"12\" r=\"1\"/><circle cx=\"12\" cy=\"5\" r=\"1\"/><circle cx=\"12\" cy=\"19\" r=\"1\"/>","ellipsis":"<circle cx=\"12\" cy=\"12\" r=\"1\"/><circle cx=\"19\" cy=\"12\" r=\"1\"/><circle cx=\"5\" cy=\"12\" r=\"1\"/>","equal-approximately":"<path d=\"M5 15a6.5 6.5 0 0 1 7 0 6.5 6.5 0 0 0 7 0\"/><path d=\"M5 9a6.5 6.5 0 0 1 7 0 6.5 6.5 0 0 0 7 0\"/>","equal-not":"<line x1=\"5\" x2=\"19\" y1=\"9\" y2=\"9\"/><line x1=\"5\" x2=\"19\" y1=\"15\" y2=\"15\"/><line x1=\"19\" x2=\"5\" y1=\"5\" y2=\"19\"/>","equal":"<line x1=\"5\" x2=\"19\" y1=\"9\" y2=\"9\"/><line x1=\"5\" x2=\"19\" y1=\"15\" y2=\"15\"/>","eraser":"<path d=\"m7 21-4.3-4.3c-1-1-1-2.5 0-3.4l9.6-9.6c1-1 2.5-1 3.4 0l5.6 5.6c1 1 1 2.5 0 3.4L13 21\"/><path d=\"M22 21H7\"/><path d=\"m5 11 9 9\"/>","ethernet-port":"<path d=\"m15 20 3-3h2a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h2l3 3z\"/><path d=\"M6 8v1\"/><path d=\"M10 8v1\"/><path d=\"M14 8v1\"/><path d=\"M18 8v1\"/>","euro":"<path d=\"M4 10h12\"/><path d=\"M4 14h9\"/><path d=\"M19 6a7.7 7.7 0 0 0-5.2-2A7.9 7.9 0 0 0 6 12c0 4.4 3.5 8 7.8 8 2 0 3.8-.8 5.2-2\"/>","expand":"<path d=\"m21 21-6-6m6 6v-4.8m0 4.8h-4.8\"/><path d=\"M3 16.2V21m0 0h4.8M3 21l6-6\"/><path d=\"M21 7.8V3m0 0h-4.8M21 3l-6 6\"/><path d=\"M3 7.8V3m0 0h4.8M3 3l6 6\"/>","external-link":"<path d=\"M15 3h6v6\"/><path d=\"M10 14 21 3\"/><path d=\"M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6\"/>","eye-closed":"<path d=\"m15 18-.722-3.25\"/><path d=\"M2 8a10.645 10.645 0 0 0 20 0\"/><path d=\"m20 15-1.726-2.05\"/><path d=\"m4 15 1.726-2.05\"/><path d=\"m9 18 .722-3.25\"/>","eye-off":"<path d=\"M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.747 10.747 0 0 1-1.444 2.49\"/><path d=\"M14.084 14.158a3 3 0 0 1-4.242-4.242\"/><path d=\"M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143\"/><path d=\"m2 2 20 20\"/>","eye":"<path d=\"M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0\"/><circle cx=\"12\" cy=\"12\" r=\"3\"/>","facebook":"<path d=\"M18 2h-3a5 5 0 0 0-5 5v3H7v4h3v8h4v-8h3l1-4h-4V7a1 1 0 0 1 1-1h3z\"/>","factory":"<path d=\"M2 20a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8l-7 5V8l-7 5V4a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2Z\"/><path d=\"M17 18h1\"/><path d=\"M12 18h1\"/><path d=\"M7 18h1\"/>","fan":"<path d=\"M10.827 16.379a6.082 6.082 0 0 1-8.618-7.002l5.412 1.45a6.082 6.082 0 0 1 7.002-8.618l-1.45 5.412a6.082 6.082 0 0 1 8.618 7.002l-5.412-1.45a6.082 6.082 0 0 1-7.002 8.618l1.45-5.412Z\"/><path d=\"M12 12v.01\"/>","fast-forward":"<polygon points=\"13 19 22 12 13 5 13 19\"/><polygon points=\"2 19 11 12 2 5 2 19\"/>","feather":"<path d=\"M12.67 19a2 2 0 0 0 1.416-.588l6.154-6.172a6 6 0 0 0-8.49-8.49L5.586 9.914A2 2 0 0 0 5 11.328V18a1 1 0 0 0 1 1z\"/><path d=\"M16 8 2 22\"/><path d=\"M17.5 15H9\"/>","fence":"<path d=\"M4 3 2 5v15c0 .6.4 1 1 1h2c.6 0 1-.4 1-1V5Z\"/><path d=\"M6 8h4\"/><path d=\"M6 18h4\"/><path d=\"m12 3-2 2v15c0 .6.4 1 1 1h2c.6 0 1-.4 1-1V5Z\"/><path d=\"M14 8h4\"/><path d=\"M14 18h4\"/><path d=\"m20 3-2 2v15c0 .6.4 1 1 1h2c.6 0 1-.4 1-1V5Z\"/>","ferris-wheel":"<circle cx=\"12\" cy=\"12\" r=\"2\"/><path d=\"M12 2v4\"/><path d=\"m6.8 15-3.5 2\"/><path d=\"m20.7 7-3.5 2\"/><path d=\"M6.8 9 3.3 7\"/><path d=\"m20.7 17-3.5-2\"/><path d=\"m9 22 3-8 3 8\"/><path d=\"M8 22h8\"/><path d=\"M18 18.7a9 9 0 1 0-12 0\"/>","figma":"<path d=\"M5 5.5A3.5 3.5 0 0 1 8.5 2H12v7H8.5A3.5 3.5 0 0 1 5 5.5z\"/><path d=\"M12 2h3.5a3.5 3.5 0 1 1 0 7H12V2z\"/><path d=\"M12 12.5a3.5 3.5 0 1 1 7 0 3.5 3.5 0 1 1-7 0z\"/><path d=\"M5 19.5A3.5 3.5 0 0 1 8.5 16H12v3.5a3.5 3.5 0 1 1-7 0z\"/><path d=\"M5 12.5A3.5 3.5 0 0 1 8.5 9H12v7H8.5A3.5 3.5 0 0 1 5 12.5z\"/>","file-archive":"<path d=\"M10 12v-1\"/><path d=\"M10 18v-2\"/><path d=\"M10 7V6\"/><path d=\"M14 2v4a2 2 0 0 0 2 2h4\"/><path d=\"M15.5 22H18a2 2 0 0 0 2-2V7l-5-5H6a2 2 0 0 0-2 2v16a2 2 0 0 0 .274 1.01\"/><circle cx=\"10\" cy=\"20\" r=\"2\"/>","file-audio-2":"<path d=\"M4 22h14a2 2 0 0 0 2-2V7l-5-5H6a2 2 0 0 0-2 2v2\"/><path d=\"M14 2v4a2 2 0 0 0 2 2h4\"/><circle cx=\"3\" cy=\"17\" r=\"1\"/><path d=\"M2 17v-3a4 4 0 0 1 8 0v3\"/><circle cx=\"9\" cy=\"17\" r=\"1\"/>","file-audio":"<path d=\"M17.5 22h.5a2 2 0 0 0 2-2V7l-5-5H6a2 2 0 0 0-2 2v3\"/><path d=\"M14 2v4a2 2 0 0 0 2 2h4\"/><path d=\"M2 19a2 2 0 1 1 4 0v1a2 2 0 1 1-4 0v-4a6 6 0 0 1 12 0v4a2 2 0 1 1-4 0v-1a2 2 0 1 1 4 0\"/>","file-axis-3d":"<path d=\"M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z\"/><path d=\"M14 2v4a2 2 0 0 0 2 2h4\"/><path d=\"m8 18 4-4\"/><path d=\"M8 10v8h8\"/>","file-badge-2":"<path d=\"M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z\"/><circle cx=\"12\" cy=\"10\" r=\"3\"/><path d=\"M14 2v4a2 2 0 0 0 2 2h4\"/><path d=\"m14 12.5 1 5.5-3-1-3 1 1-5.5\"/>","file-badge":"<path d=\"M12 22h6a2 2 0 0 0 2-2V7l-5-5H6a2 2 0 0 0-2 2v3\"/><path d=\"M14 2v4a2 2 0 0 0 2 2h4\"/><path d=\"M5 17a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z\"/><path d=\"M7 16.5 8 22l-3-1-3 1 1-5.5\"/>","file-box":"<path d=\"M14.5 22H18a2 2 0 0 0 2-2V7l-5-5H6a2 2 0 0 0-2 2v4\"/><path d=\"M14 2v4a2 2 0 0 0 2 2h4\"/><path d=\"M3 13.1a2 2 0 0 0-1 1.76v3.24a2 2 0 0 0 .97 1.78L6 21.7a2 2 0 0 0 2.03.01L11 19.9a2 2 0 0 0 1-1.76V14.9a2 2 0 0 0-.97-1.78L8 11.3a2 2 0 0 0-2.03-.01Z\"/><path d=\"M7 17v5\"/><path d=\"M11.7 14.2 7 17l-4.7-2.8\"/>","file-chart-column-increasing":"<path d=\"M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z\"/><path d=\"M14 2v4a2 2 0 0 0 2 2h4\"/><path d=\"M8 18v-2\"/><path d=\"M12 18v-4\"/><path d=\"M16 18v-6\"/>","file-chart-column":"<path d=\"M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z\"/><path d=\"M14 2v4a2 2 0 0 0 2 2h4\"/><path d=\"M8 18v-1\"/><path d=\"M12 18v-6\"/><path d=\"M16 18v-3\"/>","file-chart-line":"<path d=\"M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z\"/><path d=\"M14 2v4a2 2 0 0 0 2 2h4\"/><path d=\"m16 13-3.5 3.5-2-2L8 17\"/>","file-chart-pie":"<path d=\"M14 2v4a2 2 0 0 0 2 2h4\"/><path d=\"M16 22h2a2 2 0 0 0 2-2V7l-5-5H6a2 2 0 0 0-2 2v3.5\"/><path d=\"M4.017 11.512a6 6 0 1 0 8.466 8.475\"/><path d=\"M9 16a1 1 0 0 1-1-1v-4c0-.552.45-1.008.995-.917a6 6 0 0 1 4.922 4.922c.091.544-.365.995-.917.995z\"/>","file-check-2":"<path d=\"M4 22h14a2 2 0 0 0 2-2V7l-5-5H6a2 2 0 0 0-2 2v4\"/><path d=\"M14 2v4a2 2 0 0 0 2 2h4\"/><path d=\"m3 15 2 2 4-4\"/>","file-check":"<path d=\"M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z\"/><path d=\"M14 2v4a2 2 0 0 0 2 2h4\"/><path d=\"m9 15 2 2 4-4\"/>","file-clock":"<path d=\"M16 22h2a2 2 0 0 0 2-2V7l-5-5H6a2 2 0 0 0-2 2v3\"/><path d=\"M14 2v4a2 2 0 0 0 2 2h4\"/><circle cx=\"8\" cy=\"16\" r=\"6\"/><path d=\"M9.5 17.5 8 16.25V14\"/>","file-code-2":"<path d=\"M4 22h14a2 2 0 0 0 2-2V7l-5-5H6a2 2 0 0 0-2 2v4\"/><path d=\"M14 2v4a2 2 0 0 0 2 2h4\"/><path d=\"m5 12-3 3 3 3\"/><path d=\"m9 18 3-3-3-3\"/>","file-code":"<path d=\"M10 12.5 8 15l2 2.5\"/><path d=\"m14 12.5 2 2.5-2 2.5\"/><path d=\"M14 2v4a2 2 0 0 0 2 2h4\"/><path d=\"M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7z\"/>","file-cog":"<path d=\"M14 2v4a2 2 0 0 0 2 2h4\"/><path d=\"m3.2 12.9-.9-.4\"/><path d=\"m3.2 15.1-.9.4\"/><path d=\"M4.677 21.5a2 2 0 0 0 1.313.5H18a2 2 0 0 0 2-2V7l-5-5H6a2 2 0 0 0-2 2v2.5\"/><path d=\"m4.9 11.2-.4-.9\"/><path d=\"m4.9 16.8-.4.9\"/><path d=\"m7.5 10.3-.4.9\"/><path d=\"m7.5 17.7-.4-.9\"/><path d=\"m9.7 12.5-.9.4\"/><path d=\"m9.7 15.5-.9-.4\"/><circle cx=\"6\" cy=\"14\" r=\"3\"/>","file-diff":"<path d=\"M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z\"/><path d=\"M9 10h6\"/><path d=\"M12 13V7\"/><path d=\"M9 17h6\"/>","file-digit":"<path d=\"M4 22h14a2 2 0 0 0 2-2V7l-5-5H6a2 2 0 0 0-2 2v4\"/><path d=\"M14 2v4a2 2 0 0 0 2 2h4\"/><rect width=\"4\" height=\"6\" x=\"2\" y=\"12\" rx=\"2\"/><path d=\"M10 12h2v6\"/><path d=\"M10 18h4\"/>","file-down":"<path d=\"M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z\"/><path d=\"M14 2v4a2 2 0 0 0 2 2h4\"/><path d=\"M12 18v-6\"/><path d=\"m9 15 3 3 3-3\"/>","file-heart":"<path d=\"M4 22h14a2 2 0 0 0 2-2V7l-5-5H6a2 2 0 0 0-2 2v2\"/><path d=\"M14 2v4a2 2 0 0 0 2 2h4\"/><path d=\"M10.29 10.7a2.43 2.43 0 0 0-2.66-.52c-.29.12-.56.3-.78.53l-.35.34-.35-.34a2.43 2.43 0 0 0-2.65-.53c-.3.12-.56.3-.79.53-.95.94-1 2.53.2 3.74L6.5 18l3.6-3.55c1.2-1.21 1.14-2.8.19-3.74Z\"/>","file-image":"<path d=\"M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z\"/><path d=\"M14 2v4a2 2 0 0 0 2 2h4\"/><circle cx=\"10\" cy=\"12\" r=\"2\"/><path d=\"m20 17-1.296-1.296a2.41 2.41 0 0 0-3.408 0L9 22\"/>","file-input":"<path d=\"M4 22h14a2 2 0 0 0 2-2V7l-5-5H6a2 2 0 0 0-2 2v4\"/><path d=\"M14 2v4a2 2 0 0 0 2 2h4\"/><path d=\"M2 15h10\"/><path d=\"m9 18 3-3-3-3\"/>","file-json-2":"<path d=\"M4 22h14a2 2 0 0 0 2-2V7l-5-5H6a2 2 0 0 0-2 2v4\"/><path d=\"M14 2v4a2 2 0 0 0 2 2h4\"/><path d=\"M4 12a1 1 0 0 0-1 1v1a1 1 0 0 1-1 1 1 1 0 0 1 1 1v1a1 1 0 0 0 1 1\"/><path d=\"M8 18a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1 1 1 0 0 1-1-1v-1a1 1 0 0 0-1-1\"/>","file-json":"<path d=\"M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z\"/><path d=\"M14 2v4a2 2 0 0 0 2 2h4\"/><path d=\"M10 12a1 1 0 0 0-1 1v1a1 1 0 0 1-1 1 1 1 0 0 1 1 1v1a1 1 0 0 0 1 1\"/><path d=\"M14 18a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1 1 1 0 0 1-1-1v-1a1 1 0 0 0-1-1\"/>","file-key-2":"<path d=\"M4 22h14a2 2 0 0 0 2-2V7l-5-5H6a2 2 0 0 0-2 2v6\"/><path d=\"M14 2v4a2 2 0 0 0 2 2h4\"/><circle cx=\"4\" cy=\"16\" r=\"2\"/><path d=\"m10 10-4.5 4.5\"/><path d=\"m9 11 1 1\"/>","file-key":"<path d=\"M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z\"/><circle cx=\"10\" cy=\"16\" r=\"2\"/><path d=\"m16 10-4.5 4.5\"/><path d=\"m15 11 1 1\"/>","file-lock-2":"<path d=\"M4 22h14a2 2 0 0 0 2-2V7l-5-5H6a2 2 0 0 0-2 2v1\"/><path d=\"M14 2v4a2 2 0 0 0 2 2h4\"/><rect width=\"8\" height=\"5\" x=\"2\" y=\"13\" rx=\"1\"/><path d=\"M8 13v-2a2 2 0 1 0-4 0v2\"/>","file-lock":"<path d=\"M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z\"/><rect width=\"8\" height=\"6\" x=\"8\" y=\"12\" rx=\"1\"/><path d=\"M10 12v-2a2 2 0 1 1 4 0v2\"/>","file-minus-2":"<path d=\"M4 22h14a2 2 0 0 0 2-2V7l-5-5H6a2 2 0 0 0-2 2v4\"/><path d=\"M14 2v4a2 2 0 0 0 2 2h4\"/><path d=\"M3 15h6\"/>","file-minus":"<path d=\"M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z\"/><path d=\"M14 2v4a2 2 0 0 0 2 2h4\"/><path d=\"M9 15h6\"/>","file-music":"<path d=\"M10.5 22H18a2 2 0 0 0 2-2V7l-5-5H6a2 2 0 0 0-2 2v8.4\"/><path d=\"M8 18v-7.7L16 9v7\"/><circle cx=\"14\" cy=\"16\" r=\"2\"/><circle cx=\"6\" cy=\"18\" r=\"2\"/>","file-output":"<path d=\"M14 2v4a2 2 0 0 0 2 2h4\"/><path d=\"M4 7V4a2 2 0 0 1 2-2 2 2 0 0 0-2 2\"/><path d=\"M4.063 20.999a2 2 0 0 0 2 1L18 22a2 2 0 0 0 2-2V7l-5-5H6\"/><path d=\"m5 11-3 3\"/><path d=\"m5 17-3-3h10\"/>","file-pen-line":"<path d=\"m18 5-2.414-2.414A2 2 0 0 0 14.172 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2\"/><path d=\"M21.378 12.626a1 1 0 0 0-3.004-3.004l-4.01 4.012a2 2 0 0 0-.506.854l-.837 2.87a.5.5 0 0 0 .62.62l2.87-.837a2 2 0 0 0 .854-.506z\"/><path d=\"M8 18h1\"/>","file-pen":"<path d=\"M12.5 22H18a2 2 0 0 0 2-2V7l-5-5H6a2 2 0 0 0-2 2v9.5\"/><path d=\"M14 2v4a2 2 0 0 0 2 2h4\"/><path d=\"M13.378 15.626a1 1 0 1 0-3.004-3.004l-5.01 5.012a2 2 0 0 0-.506.854l-.837 2.87a.5.5 0 0 0 .62.62l2.87-.837a2 2 0 0 0 .854-.506z\"/>","file-plus-2":"<path d=\"M4 22h14a2 2 0 0 0 2-2V7l-5-5H6a2 2 0 0 0-2 2v4\"/><path d=\"M14 2v4a2 2 0 0 0 2 2h4\"/><path d=\"M3 15h6\"/><path d=\"M6 12v6\"/>","file-plus":"<path d=\"M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z\"/><path d=\"M14 2v4a2 2 0 0 0 2 2h4\"/><path d=\"M9 15h6\"/><path d=\"M12 18v-6\"/>","file-question":"<path d=\"M12 17h.01\"/><path d=\"M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7z\"/><path d=\"M9.1 9a3 3 0 0 1 5.82 1c0 2-3 3-3 3\"/>","file-scan":"<path d=\"M20 10V7l-5-5H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h4\"/><path d=\"M14 2v4a2 2 0 0 0 2 2h4\"/><path d=\"M16 14a2 2 0 0 0-2 2\"/><path d=\"M20 14a2 2 0 0 1 2 2\"/><path d=\"M20 22a2 2 0 0 0 2-2\"/><path d=\"M16 22a2 2 0 0 1-2-2\"/>","file-search-2":"<path d=\"M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z\"/><path d=\"M14 2v4a2 2 0 0 0 2 2h4\"/><circle cx=\"11.5\" cy=\"14.5\" r=\"2.5\"/><path d=\"M13.3 16.3 15 18\"/>","file-search":"<path d=\"M14 2v4a2 2 0 0 0 2 2h4\"/><path d=\"M4.268 21a2 2 0 0 0 1.727 1H18a2 2 0 0 0 2-2V7l-5-5H6a2 2 0 0 0-2 2v3\"/><path d=\"m9 18-1.5-1.5\"/><circle cx=\"5\" cy=\"14\" r=\"3\"/>","file-sliders":"<path d=\"M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z\"/><path d=\"M14 2v4a2 2 0 0 0 2 2h4\"/><path d=\"M8 12h8\"/><path d=\"M10 11v2\"/><path d=\"M8 17h8\"/><path d=\"M14 16v2\"/>","file-spreadsheet":"<path d=\"M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z\"/><path d=\"M14 2v4a2 2 0 0 0 2 2h4\"/><path d=\"M8 13h2\"/><path d=\"M14 13h2\"/><path d=\"M8 17h2\"/><path d=\"M14 17h2\"/>","file-stack":"<path d=\"M21 7h-3a2 2 0 0 1-2-2V2\"/><path d=\"M21 6v6.5c0 .8-.7 1.5-1.5 1.5h-7c-.8 0-1.5-.7-1.5-1.5v-9c0-.8.7-1.5 1.5-1.5H17Z\"/><path d=\"M7 8v8.8c0 .3.2.6.4.8.2.2.5.4.8.4H15\"/><path d=\"M3 12v8.8c0 .3.2.6.4.8.2.2.5.4.8.4H11\"/>","file-symlink":"<path d=\"m10 18 3-3-3-3\"/><path d=\"M14 2v4a2 2 0 0 0 2 2h4\"/><path d=\"M4 11V4a2 2 0 0 1 2-2h9l5 5v13a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h7\"/>","file-terminal":"<path d=\"M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z\"/><path d=\"M14 2v4a2 2 0 0 0 2 2h4\"/><path d=\"m8 16 2-2-2-2\"/><path d=\"M12 18h4\"/>","file-text":"<path d=\"M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z\"/><path d=\"M14 2v4a2 2 0 0 0 2 2h4\"/><path d=\"M10 9H8\"/><path d=\"M16 13H8\"/><path d=\"M16 17H8\"/>","file-type-2":"<path d=\"M4 22h14a2 2 0 0 0 2-2V7l-5-5H6a2 2 0 0 0-2 2v4\"/><path d=\"M14 2v4a2 2 0 0 0 2 2h4\"/><path d=\"M2 13v-1h6v1\"/><path d=\"M5 12v6\"/><path d=\"M4 18h2\"/>","file-type":"<path d=\"M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z\"/><path d=\"M14 2v4a2 2 0 0 0 2 2h4\"/><path d=\"M9 13v-1h6v1\"/><path d=\"M12 12v6\"/><path d=\"M11 18h2\"/>","file-up":"<path d=\"M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z\"/><path d=\"M14 2v4a2 2 0 0 0 2 2h4\"/><path d=\"M12 12v6\"/><path d=\"m15 15-3-3-3 3\"/>","file-user":"<path d=\"M14 2v4a2 2 0 0 0 2 2h4\"/><path d=\"M15 18a3 3 0 1 0-6 0\"/><path d=\"M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7z\"/><circle cx=\"12\" cy=\"13\" r=\"2\"/>","file-video-2":"<path d=\"M4 22h14a2 2 0 0 0 2-2V7l-5-5H6a2 2 0 0 0-2 2v4\"/><path d=\"M14 2v4a2 2 0 0 0 2 2h4\"/><rect width=\"8\" height=\"6\" x=\"2\" y=\"12\" rx=\"1\"/><path d=\"m10 15.5 4 2.5v-6l-4 2.5\"/>","file-video":"<path d=\"M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z\"/><path d=\"M14 2v4a2 2 0 0 0 2 2h4\"/><path d=\"m10 11 5 3-5 3v-6Z\"/>","file-volume-2":"<path d=\"M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z\"/><path d=\"M14 2v4a2 2 0 0 0 2 2h4\"/><path d=\"M8 15h.01\"/><path d=\"M11.5 13.5a2.5 2.5 0 0 1 0 3\"/><path d=\"M15 12a5 5 0 0 1 0 6\"/>","file-volume":"<path d=\"M11 11a5 5 0 0 1 0 6\"/><path d=\"M14 2v4a2 2 0 0 0 2 2h4\"/><path d=\"M4 6.765V4a2 2 0 0 1 2-2h9l5 5v13a2 2 0 0 1-2 2H6a2 2 0 0 1-.93-.23\"/><path d=\"M7 10.51a.5.5 0 0 0-.826-.38l-1.893 1.628A1 1 0 0 1 3.63 12H2.5a.5.5 0 0 0-.5.5v3a.5.5 0 0 0 .5.5h1.129a1 1 0 0 1 .652.242l1.893 1.63a.5.5 0 0 0 .826-.38z\"/>","file-warning":"<path d=\"M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z\"/><path d=\"M12 9v4\"/><path d=\"M12 17h.01\"/>","file-x-2":"<path d=\"M4 22h14a2 2 0 0 0 2-2V7l-5-5H6a2 2 0 0 0-2 2v4\"/><path d=\"M14 2v4a2 2 0 0 0 2 2h4\"/><path d=\"m8 12.5-5 5\"/><path d=\"m3 12.5 5 5\"/>","file-x":"<path d=\"M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z\"/><path d=\"M14 2v4a2 2 0 0 0 2 2h4\"/><path d=\"m14.5 12.5-5 5\"/><path d=\"m9.5 12.5 5 5\"/>","file":"<path d=\"M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z\"/><path d=\"M14 2v4a2 2 0 0 0 2 2h4\"/>","files":"<path d=\"M20 7h-3a2 2 0 0 1-2-2V2\"/><path d=\"M9 18a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h7l4 4v10a2 2 0 0 1-2 2Z\"/><path d=\"M3 7.6v12.8A1.6 1.6 0 0 0 4.6 22h9.8\"/>","film":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"M7 3v18\"/><path d=\"M3 7.5h4\"/><path d=\"M3 12h18\"/><path d=\"M3 16.5h4\"/><path d=\"M17 3v18\"/><path d=\"M17 7.5h4\"/><path d=\"M17 16.5h4\"/>","filter-x":"<path d=\"M13.013 3H2l8 9.46V19l4 2v-8.54l.9-1.055\"/><path d=\"m22 3-5 5\"/><path d=\"m17 3 5 5\"/>","filter":"<polygon points=\"22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3\"/>","fingerprint":"<path d=\"M12 10a2 2 0 0 0-2 2c0 1.02-.1 2.51-.26 4\"/><path d=\"M14 13.12c0 2.38 0 6.38-1 8.88\"/><path d=\"M17.29 21.02c.12-.6.43-2.3.5-3.02\"/><path d=\"M2 12a10 10 0 0 1 18-6\"/><path d=\"M2 16h.01\"/><path d=\"M21.8 16c.2-2 .131-5.354 0-6\"/><path d=\"M5 19.5C5.5 18 6 15 6 12a6 6 0 0 1 .34-2\"/><path d=\"M8.65 22c.21-.66.45-1.32.57-2\"/><path d=\"M9 6.8a6 6 0 0 1 9 5.2v2\"/>","fire-extinguisher":"<path d=\"M15 6.5V3a1 1 0 0 0-1-1h-2a1 1 0 0 0-1 1v3.5\"/><path d=\"M9 18h8\"/><path d=\"M18 3h-3\"/><path d=\"M11 3a6 6 0 0 0-6 6v11\"/><path d=\"M5 13h4\"/><path d=\"M17 10a4 4 0 0 0-8 0v10a2 2 0 0 0 2 2h4a2 2 0 0 0 2-2Z\"/>","fish-off":"<path d=\"M18 12.47v.03m0-.5v.47m-.475 5.056A6.744 6.744 0 0 1 15 18c-3.56 0-7.56-2.53-8.5-6 .348-1.28 1.114-2.433 2.121-3.38m3.444-2.088A8.802 8.802 0 0 1 15 6c3.56 0 6.06 2.54 7 6-.309 1.14-.786 2.177-1.413 3.058\"/><path d=\"M7 10.67C7 8 5.58 5.97 2.73 5.5c-1 1.5-1 5 .23 6.5-1.24 1.5-1.24 5-.23 6.5C5.58 18.03 7 16 7 13.33m7.48-4.372A9.77 9.77 0 0 1 16 6.07m0 11.86a9.77 9.77 0 0 1-1.728-3.618\"/><path d=\"m16.01 17.93-.23 1.4A2 2 0 0 1 13.8 21H9.5a5.96 5.96 0 0 0 1.49-3.98M8.53 3h5.27a2 2 0 0 1 1.98 1.67l.23 1.4M2 2l20 20\"/>","fish-symbol":"<path d=\"M2 16s9-15 20-4C11 23 2 8 2 8\"/>","fish":"<path d=\"M6.5 12c.94-3.46 4.94-6 8.5-6 3.56 0 6.06 2.54 7 6-.94 3.47-3.44 6-7 6s-7.56-2.53-8.5-6Z\"/><path d=\"M18 12v.5\"/><path d=\"M16 17.93a9.77 9.77 0 0 1 0-11.86\"/><path d=\"M7 10.67C7 8 5.58 5.97 2.73 5.5c-1 1.5-1 5 .23 6.5-1.24 1.5-1.24 5-.23 6.5C5.58 18.03 7 16 7 13.33\"/><path d=\"M10.46 7.26C10.2 5.88 9.17 4.24 8 3h5.8a2 2 0 0 1 1.98 1.67l.23 1.4\"/><path d=\"m16.01 17.93-.23 1.4A2 2 0 0 1 13.8 21H9.5a5.96 5.96 0 0 0 1.49-3.98\"/>","flag-off":"<path d=\"M8 2c3 0 5 2 8 2s4-1 4-1v11\"/><path d=\"M4 22V4\"/><path d=\"M4 15s1-1 4-1 5 2 8 2\"/><line x1=\"2\" x2=\"22\" y1=\"2\" y2=\"22\"/>","flag-triangle-left":"<path d=\"M17 22V2L7 7l10 5\"/>","flag-triangle-right":"<path d=\"M7 22V2l10 5-10 5\"/>","flag":"<path d=\"M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z\"/><line x1=\"4\" x2=\"4\" y1=\"22\" y2=\"15\"/>","flame-kindling":"<path d=\"M12 2c1 3 2.5 3.5 3.5 4.5A5 5 0 0 1 17 10a5 5 0 1 1-10 0c0-.3 0-.6.1-.9a2 2 0 1 0 3.3-2C8 4.5 11 2 12 2Z\"/><path d=\"m5 22 14-4\"/><path d=\"m5 18 14 4\"/>","flame":"<path d=\"M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 0 0 2.5 2.5z\"/>","flashlight-off":"<path d=\"M16 16v4a2 2 0 0 1-2 2h-4a2 2 0 0 1-2-2V10c0-2-2-2-2-4\"/><path d=\"M7 2h11v4c0 2-2 2-2 4v1\"/><line x1=\"11\" x2=\"18\" y1=\"6\" y2=\"6\"/><line x1=\"2\" x2=\"22\" y1=\"2\" y2=\"22\"/>","flashlight":"<path d=\"M18 6c0 2-2 2-2 4v10a2 2 0 0 1-2 2h-4a2 2 0 0 1-2-2V10c0-2-2-2-2-4V2h12z\"/><line x1=\"6\" x2=\"18\" y1=\"6\" y2=\"6\"/><line x1=\"12\" x2=\"12\" y1=\"12\" y2=\"12\"/>","flask-conical-off":"<path d=\"M10 10 4.72 20.55a1 1 0 0 0 .9 1.45h12.76a1 1 0 0 0 .9-1.45l-1.272-2.542\"/><path d=\"M10 2v2.343\"/><path d=\"M14 2v6.343\"/><path d=\"M8.5 2h7\"/><path d=\"M7 16h9\"/><line x1=\"2\" x2=\"22\" y1=\"2\" y2=\"22\"/>","flask-conical":"<path d=\"M10 2v7.527a2 2 0 0 1-.211.896L4.72 20.55a1 1 0 0 0 .9 1.45h12.76a1 1 0 0 0 .9-1.45l-5.069-10.127A2 2 0 0 1 14 9.527V2\"/><path d=\"M8.5 2h7\"/><path d=\"M7 16h10\"/>","flask-round":"<path d=\"M10 2v7.31\"/><path d=\"M14 9.3V1.99\"/><path d=\"M8.5 2h7\"/><path d=\"M14 9.3a6.5 6.5 0 1 1-4 0\"/><path d=\"M5.52 16h12.96\"/>","flip-horizontal-2":"<path d=\"m3 7 5 5-5 5V7\"/><path d=\"m21 7-5 5 5 5V7\"/><path d=\"M12 20v2\"/><path d=\"M12 14v2\"/><path d=\"M12 8v2\"/><path d=\"M12 2v2\"/>","flip-horizontal":"<path d=\"M8 3H5a2 2 0 0 0-2 2v14c0 1.1.9 2 2 2h3\"/><path d=\"M16 3h3a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-3\"/><path d=\"M12 20v2\"/><path d=\"M12 14v2\"/><path d=\"M12 8v2\"/><path d=\"M12 2v2\"/>","flip-vertical-2":"<path d=\"m17 3-5 5-5-5h10\"/><path d=\"m17 21-5-5-5 5h10\"/><path d=\"M4 12H2\"/><path d=\"M10 12H8\"/><path d=\"M16 12h-2\"/><path d=\"M22 12h-2\"/>","flip-vertical":"<path d=\"M21 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v3\"/><path d=\"M21 16v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-3\"/><path d=\"M4 12H2\"/><path d=\"M10 12H8\"/><path d=\"M16 12h-2\"/><path d=\"M22 12h-2\"/>","flower-2":"<path d=\"M12 5a3 3 0 1 1 3 3m-3-3a3 3 0 1 0-3 3m3-3v1M9 8a3 3 0 1 0 3 3M9 8h1m5 0a3 3 0 1 1-3 3m3-3h-1m-2 3v-1\"/><circle cx=\"12\" cy=\"8\" r=\"2\"/><path d=\"M12 10v12\"/><path d=\"M12 22c4.2 0 7-1.667 7-5-4.2 0-7 1.667-7 5Z\"/><path d=\"M12 22c-4.2 0-7-1.667-7-5 4.2 0 7 1.667 7 5Z\"/>","flower":"<circle cx=\"12\" cy=\"12\" r=\"3\"/><path d=\"M12 16.5A4.5 4.5 0 1 1 7.5 12 4.5 4.5 0 1 1 12 7.5a4.5 4.5 0 1 1 4.5 4.5 4.5 4.5 0 1 1-4.5 4.5\"/><path d=\"M12 7.5V9\"/><path d=\"M7.5 12H9\"/><path d=\"M16.5 12H15\"/><path d=\"M12 16.5V15\"/><path d=\"m8 8 1.88 1.88\"/><path d=\"M14.12 9.88 16 8\"/><path d=\"m8 16 1.88-1.88\"/><path d=\"M14.12 14.12 16 16\"/>","focus":"<circle cx=\"12\" cy=\"12\" r=\"3\"/><path d=\"M3 7V5a2 2 0 0 1 2-2h2\"/><path d=\"M17 3h2a2 2 0 0 1 2 2v2\"/><path d=\"M21 17v2a2 2 0 0 1-2 2h-2\"/><path d=\"M7 21H5a2 2 0 0 1-2-2v-2\"/>","fold-horizontal":"<path d=\"M2 12h6\"/><path d=\"M22 12h-6\"/><path d=\"M12 2v2\"/><path d=\"M12 8v2\"/><path d=\"M12 14v2\"/><path d=\"M12 20v2\"/><path d=\"m19 9-3 3 3 3\"/><path d=\"m5 15 3-3-3-3\"/>","fold-vertical":"<path d=\"M12 22v-6\"/><path d=\"M12 8V2\"/><path d=\"M4 12H2\"/><path d=\"M10 12H8\"/><path d=\"M16 12h-2\"/><path d=\"M22 12h-2\"/><path d=\"m15 19-3-3-3 3\"/><path d=\"m15 5-3 3-3-3\"/>","folder-archive":"<circle cx=\"15\" cy=\"19\" r=\"2\"/><path d=\"M20.9 19.8A2 2 0 0 0 22 18V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h5.1\"/><path d=\"M15 11v-1\"/><path d=\"M15 17v-2\"/>","folder-check":"<path d=\"M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z\"/><path d=\"m9 13 2 2 4-4\"/>","folder-clock":"<circle cx=\"16\" cy=\"16\" r=\"6\"/><path d=\"M7 20H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H20a2 2 0 0 1 2 2\"/><path d=\"M16 14v2l1 1\"/>","folder-closed":"<path d=\"M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z\"/><path d=\"M2 10h20\"/>","folder-code":"<path d=\"M10 10.5 8 13l2 2.5\"/><path d=\"m14 10.5 2 2.5-2 2.5\"/><path d=\"M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2z\"/>","folder-cog":"<circle cx=\"18\" cy=\"18\" r=\"3\"/><path d=\"M10.3 20H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H20a2 2 0 0 1 2 2v3.3\"/><path d=\"m21.7 19.4-.9-.3\"/><path d=\"m15.2 16.9-.9-.3\"/><path d=\"m16.6 21.7.3-.9\"/><path d=\"m19.1 15.2.3-.9\"/><path d=\"m19.6 21.7-.4-1\"/><path d=\"m16.8 15.3-.4-1\"/><path d=\"m14.3 19.6 1-.4\"/><path d=\"m20.7 16.8 1-.4\"/>","folder-dot":"<path d=\"M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z\"/><circle cx=\"12\" cy=\"13\" r=\"1\"/>","folder-down":"<path d=\"M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z\"/><path d=\"M12 10v6\"/><path d=\"m15 13-3 3-3-3\"/>","folder-git-2":"<path d=\"M9 20H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H20a2 2 0 0 1 2 2v5\"/><circle cx=\"13\" cy=\"12\" r=\"2\"/><path d=\"M18 19c-2.8 0-5-2.2-5-5v8\"/><circle cx=\"20\" cy=\"19\" r=\"2\"/>","folder-git":"<circle cx=\"12\" cy=\"13\" r=\"2\"/><path d=\"M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z\"/><path d=\"M14 13h3\"/><path d=\"M7 13h3\"/>","folder-heart":"<path d=\"M11 20H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H20a2 2 0 0 1 2 2v1.5\"/><path d=\"M13.9 17.45c-1.2-1.2-1.14-2.8-.2-3.73a2.43 2.43 0 0 1 3.44 0l.36.34.34-.34a2.43 2.43 0 0 1 3.45-.01c.95.95 1 2.53-.2 3.74L17.5 21Z\"/>","folder-input":"<path d=\"M2 9V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H20a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-1\"/><path d=\"M2 13h10\"/><path d=\"m9 16 3-3-3-3\"/>","folder-kanban":"<path d=\"M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z\"/><path d=\"M8 10v4\"/><path d=\"M12 10v2\"/><path d=\"M16 10v6\"/>","folder-key":"<circle cx=\"16\" cy=\"20\" r=\"2\"/><path d=\"M10 20H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H20a2 2 0 0 1 2 2v2\"/><path d=\"m22 14-4.5 4.5\"/><path d=\"m21 15 1 1\"/>","folder-lock":"<rect width=\"8\" height=\"5\" x=\"14\" y=\"17\" rx=\"1\"/><path d=\"M10 20H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H20a2 2 0 0 1 2 2v2.5\"/><path d=\"M20 17v-2a2 2 0 1 0-4 0v2\"/>","folder-minus":"<path d=\"M9 13h6\"/><path d=\"M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z\"/>","folder-open-dot":"<path d=\"m6 14 1.45-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.55 6a2 2 0 0 1-1.94 1.5H4a2 2 0 0 1-2-2V5c0-1.1.9-2 2-2h3.93a2 2 0 0 1 1.66.9l.82 1.2a2 2 0 0 0 1.66.9H18a2 2 0 0 1 2 2v2\"/><circle cx=\"14\" cy=\"15\" r=\"1\"/>","folder-open":"<path d=\"m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2\"/>","folder-output":"<path d=\"M2 7.5V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H20a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-1.5\"/><path d=\"M2 13h10\"/><path d=\"m5 10-3 3 3 3\"/>","folder-pen":"<path d=\"M2 11.5V5a2 2 0 0 1 2-2h3.9c.7 0 1.3.3 1.7.9l.8 1.2c.4.6 1 .9 1.7.9H20a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-9.5\"/><path d=\"M11.378 13.626a1 1 0 1 0-3.004-3.004l-5.01 5.012a2 2 0 0 0-.506.854l-.837 2.87a.5.5 0 0 0 .62.62l2.87-.837a2 2 0 0 0 .854-.506z\"/>","folder-plus":"<path d=\"M12 10v6\"/><path d=\"M9 13h6\"/><path d=\"M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z\"/>","folder-root":"<path d=\"M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z\"/><circle cx=\"12\" cy=\"13\" r=\"2\"/><path d=\"M12 15v5\"/>","folder-search-2":"<circle cx=\"11.5\" cy=\"12.5\" r=\"2.5\"/><path d=\"M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z\"/><path d=\"M13.3 14.3 15 16\"/>","folder-search":"<path d=\"M10.7 20H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H20a2 2 0 0 1 2 2v4.1\"/><path d=\"m21 21-1.9-1.9\"/><circle cx=\"17\" cy=\"17\" r=\"3\"/>","folder-symlink":"<path d=\"M2 9V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H20a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h7\"/><path d=\"m8 16 3-3-3-3\"/>","folder-sync":"<path d=\"M9 20H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H20a2 2 0 0 1 2 2v.5\"/><path d=\"M12 10v4h4\"/><path d=\"m12 14 1.535-1.605a5 5 0 0 1 8 1.5\"/><path d=\"M22 22v-4h-4\"/><path d=\"m22 18-1.535 1.605a5 5 0 0 1-8-1.5\"/>","folder-tree":"<path d=\"M20 10a1 1 0 0 0 1-1V6a1 1 0 0 0-1-1h-2.5a1 1 0 0 1-.8-.4l-.9-1.2A1 1 0 0 0 15 3h-2a1 1 0 0 0-1 1v5a1 1 0 0 0 1 1Z\"/><path d=\"M20 21a1 1 0 0 0 1-1v-3a1 1 0 0 0-1-1h-2.9a1 1 0 0 1-.88-.55l-.42-.85a1 1 0 0 0-.92-.6H13a1 1 0 0 0-1 1v5a1 1 0 0 0 1 1Z\"/><path d=\"M3 5a2 2 0 0 0 2 2h3\"/><path d=\"M3 3v13a2 2 0 0 0 2 2h3\"/>","folder-up":"<path d=\"M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z\"/><path d=\"M12 10v6\"/><path d=\"m9 13 3-3 3 3\"/>","folder-x":"<path d=\"M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z\"/><path d=\"m9.5 10.5 5 5\"/><path d=\"m14.5 10.5-5 5\"/>","folder":"<path d=\"M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z\"/>","folders":"<path d=\"M20 17a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3.9a2 2 0 0 1-1.69-.9l-.81-1.2a2 2 0 0 0-1.67-.9H8a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2Z\"/><path d=\"M2 8v11a2 2 0 0 0 2 2h14\"/>","footprints":"<path d=\"M4 16v-2.38C4 11.5 2.97 10.5 3 8c.03-2.72 1.49-6 4.5-6C9.37 2 10 3.8 10 5.5c0 3.11-2 5.66-2 8.68V16a2 2 0 1 1-4 0Z\"/><path d=\"M20 20v-2.38c0-2.12 1.03-3.12 1-5.62-.03-2.72-1.49-6-4.5-6C14.63 6 14 7.8 14 9.5c0 3.11 2 5.66 2 8.68V20a2 2 0 1 0 4 0Z\"/><path d=\"M16 17h4\"/><path d=\"M4 13h4\"/>","forklift":"<path d=\"M12 12H5a2 2 0 0 0-2 2v5\"/><circle cx=\"13\" cy=\"19\" r=\"2\"/><circle cx=\"5\" cy=\"19\" r=\"2\"/><path d=\"M8 19h3m5-17v17h6M6 12V7c0-1.1.9-2 2-2h3l5 5\"/>","forward":"<polyline points=\"15 17 20 12 15 7\"/><path d=\"M4 18v-2a4 4 0 0 1 4-4h12\"/>","frame":"<line x1=\"22\" x2=\"2\" y1=\"6\" y2=\"6\"/><line x1=\"22\" x2=\"2\" y1=\"18\" y2=\"18\"/><line x1=\"6\" x2=\"6\" y1=\"2\" y2=\"22\"/><line x1=\"18\" x2=\"18\" y1=\"2\" y2=\"22\"/>","framer":"<path d=\"M5 16V9h14V2H5l14 14h-7m-7 0 7 7v-7m-7 0h7\"/>","frown":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><path d=\"M16 16s-1.5-2-4-2-4 2-4 2\"/><line x1=\"9\" x2=\"9.01\" y1=\"9\" y2=\"9\"/><line x1=\"15\" x2=\"15.01\" y1=\"9\" y2=\"9\"/>","fuel":"<line x1=\"3\" x2=\"15\" y1=\"22\" y2=\"22\"/><line x1=\"4\" x2=\"14\" y1=\"9\" y2=\"9\"/><path d=\"M14 22V4a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v18\"/><path d=\"M14 13h2a2 2 0 0 1 2 2v2a2 2 0 0 0 2 2a2 2 0 0 0 2-2V9.83a2 2 0 0 0-.59-1.42L18 5\"/>","fullscreen":"<path d=\"M3 7V5a2 2 0 0 1 2-2h2\"/><path d=\"M17 3h2a2 2 0 0 1 2 2v2\"/><path d=\"M21 17v2a2 2 0 0 1-2 2h-2\"/><path d=\"M7 21H5a2 2 0 0 1-2-2v-2\"/><rect width=\"10\" height=\"8\" x=\"7\" y=\"8\" rx=\"1\"/>","gallery-horizontal-end":"<path d=\"M2 7v10\"/><path d=\"M6 5v14\"/><rect width=\"12\" height=\"18\" x=\"10\" y=\"3\" rx=\"2\"/>","gallery-horizontal":"<path d=\"M2 3v18\"/><rect width=\"12\" height=\"18\" x=\"6\" y=\"3\" rx=\"2\"/><path d=\"M22 3v18\"/>","gallery-thumbnails":"<rect width=\"18\" height=\"14\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"M4 21h1\"/><path d=\"M9 21h1\"/><path d=\"M14 21h1\"/><path d=\"M19 21h1\"/>","gallery-vertical-end":"<path d=\"M7 2h10\"/><path d=\"M5 6h14\"/><rect width=\"18\" height=\"12\" x=\"3\" y=\"10\" rx=\"2\"/>","gallery-vertical":"<path d=\"M3 2h18\"/><rect width=\"18\" height=\"12\" x=\"3\" y=\"6\" rx=\"2\"/><path d=\"M3 22h18\"/>","gamepad-2":"<line x1=\"6\" x2=\"10\" y1=\"11\" y2=\"11\"/><line x1=\"8\" x2=\"8\" y1=\"9\" y2=\"13\"/><line x1=\"15\" x2=\"15.01\" y1=\"12\" y2=\"12\"/><line x1=\"18\" x2=\"18.01\" y1=\"10\" y2=\"10\"/><path d=\"M17.32 5H6.68a4 4 0 0 0-3.978 3.59c-.006.052-.01.101-.017.152C2.604 9.416 2 14.456 2 16a3 3 0 0 0 3 3c1 0 1.5-.5 2-1l1.414-1.414A2 2 0 0 1 9.828 16h4.344a2 2 0 0 1 1.414.586L17 18c.5.5 1 1 2 1a3 3 0 0 0 3-3c0-1.545-.604-6.584-.685-7.258-.007-.05-.011-.1-.017-.151A4 4 0 0 0 17.32 5z\"/>","gamepad":"<line x1=\"6\" x2=\"10\" y1=\"12\" y2=\"12\"/><line x1=\"8\" x2=\"8\" y1=\"10\" y2=\"14\"/><line x1=\"15\" x2=\"15.01\" y1=\"13\" y2=\"13\"/><line x1=\"18\" x2=\"18.01\" y1=\"11\" y2=\"11\"/><rect width=\"20\" height=\"12\" x=\"2\" y=\"6\" rx=\"2\"/>","gauge":"<path d=\"m12 14 4-4\"/><path d=\"M3.34 19a10 10 0 1 1 17.32 0\"/>","gavel":"<path d=\"m14.5 12.5-8 8a2.119 2.119 0 1 1-3-3l8-8\"/><path d=\"m16 16 6-6\"/><path d=\"m8 8 6-6\"/><path d=\"m9 7 8 8\"/><path d=\"m21 11-8-8\"/>","gem":"<path d=\"M6 3h12l4 6-10 13L2 9Z\"/><path d=\"M11 3 8 9l4 13 4-13-3-6\"/><path d=\"M2 9h20\"/>","ghost":"<path d=\"M9 10h.01\"/><path d=\"M15 10h.01\"/><path d=\"M12 2a8 8 0 0 0-8 8v12l3-3 2.5 2.5L12 19l2.5 2.5L17 19l3 3V10a8 8 0 0 0-8-8z\"/>","gift":"<rect x=\"3\" y=\"8\" width=\"18\" height=\"4\" rx=\"1\"/><path d=\"M12 8v13\"/><path d=\"M19 12v7a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-7\"/><path d=\"M7.5 8a2.5 2.5 0 0 1 0-5A4.8 8 0 0 1 12 8a4.8 8 0 0 1 4.5-5 2.5 2.5 0 0 1 0 5\"/>","git-branch-plus":"<path d=\"M6 3v12\"/><path d=\"M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6z\"/><path d=\"M6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6z\"/><path d=\"M15 6a9 9 0 0 0-9 9\"/><path d=\"M18 15v6\"/><path d=\"M21 18h-6\"/>","git-branch":"<line x1=\"6\" x2=\"6\" y1=\"3\" y2=\"15\"/><circle cx=\"18\" cy=\"6\" r=\"3\"/><circle cx=\"6\" cy=\"18\" r=\"3\"/><path d=\"M18 9a9 9 0 0 1-9 9\"/>","git-commit-horizontal":"<circle cx=\"12\" cy=\"12\" r=\"3\"/><line x1=\"3\" x2=\"9\" y1=\"12\" y2=\"12\"/><line x1=\"15\" x2=\"21\" y1=\"12\" y2=\"12\"/>","git-commit-vertical":"<path d=\"M12 3v6\"/><circle cx=\"12\" cy=\"12\" r=\"3\"/><path d=\"M12 15v6\"/>","git-compare-arrows":"<circle cx=\"5\" cy=\"6\" r=\"3\"/><path d=\"M12 6h5a2 2 0 0 1 2 2v7\"/><path d=\"m15 9-3-3 3-3\"/><circle cx=\"19\" cy=\"18\" r=\"3\"/><path d=\"M12 18H7a2 2 0 0 1-2-2V9\"/><path d=\"m9 15 3 3-3 3\"/>","git-compare":"<circle cx=\"18\" cy=\"18\" r=\"3\"/><circle cx=\"6\" cy=\"6\" r=\"3\"/><path d=\"M13 6h3a2 2 0 0 1 2 2v7\"/><path d=\"M11 18H8a2 2 0 0 1-2-2V9\"/>","git-fork":"<circle cx=\"12\" cy=\"18\" r=\"3\"/><circle cx=\"6\" cy=\"6\" r=\"3\"/><circle cx=\"18\" cy=\"6\" r=\"3\"/><path d=\"M18 9v2c0 .6-.4 1-1 1H7c-.6 0-1-.4-1-1V9\"/><path d=\"M12 12v3\"/>","git-graph":"<circle cx=\"5\" cy=\"6\" r=\"3\"/><path d=\"M5 9v6\"/><circle cx=\"5\" cy=\"18\" r=\"3\"/><path d=\"M12 3v18\"/><circle cx=\"19\" cy=\"6\" r=\"3\"/><path d=\"M16 15.7A9 9 0 0 0 19 9\"/>","git-merge":"<circle cx=\"18\" cy=\"18\" r=\"3\"/><circle cx=\"6\" cy=\"6\" r=\"3\"/><path d=\"M6 21V9a9 9 0 0 0 9 9\"/>","git-pull-request-arrow":"<circle cx=\"5\" cy=\"6\" r=\"3\"/><path d=\"M5 9v12\"/><circle cx=\"19\" cy=\"18\" r=\"3\"/><path d=\"m15 9-3-3 3-3\"/><path d=\"M12 6h5a2 2 0 0 1 2 2v7\"/>","git-pull-request-closed":"<circle cx=\"6\" cy=\"6\" r=\"3\"/><path d=\"M6 9v12\"/><path d=\"m21 3-6 6\"/><path d=\"m21 9-6-6\"/><path d=\"M18 11.5V15\"/><circle cx=\"18\" cy=\"18\" r=\"3\"/>","git-pull-request-create-arrow":"<circle cx=\"5\" cy=\"6\" r=\"3\"/><path d=\"M5 9v12\"/><path d=\"m15 9-3-3 3-3\"/><path d=\"M12 6h5a2 2 0 0 1 2 2v3\"/><path d=\"M19 15v6\"/><path d=\"M22 18h-6\"/>","git-pull-request-create":"<circle cx=\"6\" cy=\"6\" r=\"3\"/><path d=\"M6 9v12\"/><path d=\"M13 6h3a2 2 0 0 1 2 2v3\"/><path d=\"M18 15v6\"/><path d=\"M21 18h-6\"/>","git-pull-request-draft":"<circle cx=\"18\" cy=\"18\" r=\"3\"/><circle cx=\"6\" cy=\"6\" r=\"3\"/><path d=\"M18 6V5\"/><path d=\"M18 11v-1\"/><line x1=\"6\" x2=\"6\" y1=\"9\" y2=\"21\"/>","git-pull-request":"<circle cx=\"18\" cy=\"18\" r=\"3\"/><circle cx=\"6\" cy=\"6\" r=\"3\"/><path d=\"M13 6h3a2 2 0 0 1 2 2v7\"/><line x1=\"6\" x2=\"6\" y1=\"9\" y2=\"21\"/>","github":"<path d=\"M15 22v-4a4.8 4.8 0 0 0-1-3.5c3 0 6-2 6-5.5.08-1.25-.27-2.48-1-3.5.28-1.15.28-2.35 0-3.5 0 0-1 0-3 1.5-2.64-.5-5.36-.5-8 0C6 2 5 2 5 2c-.3 1.15-.3 2.35 0 3.5A5.403 5.403 0 0 0 4 9c0 3.5 3 5.5 6 5.5-.39.49-.68 1.05-.85 1.65-.17.6-.22 1.23-.15 1.85v4\"/><path d=\"M9 18c-4.51 2-5-2-7-2\"/>","gitlab":"<path d=\"m22 13.29-3.33-10a.42.42 0 0 0-.14-.18.38.38 0 0 0-.22-.11.39.39 0 0 0-.23.07.42.42 0 0 0-.14.18l-2.26 6.67H8.32L6.1 3.26a.42.42 0 0 0-.1-.18.38.38 0 0 0-.26-.08.39.39 0 0 0-.23.07.42.42 0 0 0-.14.18L2 13.29a.74.74 0 0 0 .27.83L12 21l9.69-6.88a.71.71 0 0 0 .31-.83Z\"/>","glass-water":"<path d=\"M5.116 4.104A1 1 0 0 1 6.11 3h11.78a1 1 0 0 1 .994 1.105L17.19 20.21A2 2 0 0 1 15.2 22H8.8a2 2 0 0 1-2-1.79z\"/><path d=\"M6 12a5 5 0 0 1 6 0 5 5 0 0 0 6 0\"/>","glasses":"<circle cx=\"6\" cy=\"15\" r=\"4\"/><circle cx=\"18\" cy=\"15\" r=\"4\"/><path d=\"M14 15a2 2 0 0 0-2-2 2 2 0 0 0-2 2\"/><path d=\"M2.5 13 5 7c.7-1.3 1.4-2 3-2\"/><path d=\"M21.5 13 19 7c-.7-1.3-1.5-2-3-2\"/>","globe-lock":"<path d=\"M15.686 15A14.5 14.5 0 0 1 12 22a14.5 14.5 0 0 1 0-20 10 10 0 1 0 9.542 13\"/><path d=\"M2 12h8.5\"/><path d=\"M20 6V4a2 2 0 1 0-4 0v2\"/><rect width=\"8\" height=\"5\" x=\"14\" y=\"6\" rx=\"1\"/>","globe":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><path d=\"M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20\"/><path d=\"M2 12h20\"/>","goal":"<path d=\"M12 13V2l8 4-8 4\"/><path d=\"M20.561 10.222a9 9 0 1 1-12.55-5.29\"/><path d=\"M8.002 9.997a5 5 0 1 0 8.9 2.02\"/>","grab":"<path d=\"M18 11.5V9a2 2 0 0 0-2-2a2 2 0 0 0-2 2v1.4\"/><path d=\"M14 10V8a2 2 0 0 0-2-2a2 2 0 0 0-2 2v2\"/><path d=\"M10 9.9V9a2 2 0 0 0-2-2a2 2 0 0 0-2 2v5\"/><path d=\"M6 14a2 2 0 0 0-2-2a2 2 0 0 0-2 2\"/><path d=\"M18 11a2 2 0 1 1 4 0v3a8 8 0 0 1-8 8h-4a8 8 0 0 1-8-8 2 2 0 1 1 4 0\"/>","graduation-cap":"<path d=\"M21.42 10.922a1 1 0 0 0-.019-1.838L12.83 5.18a2 2 0 0 0-1.66 0L2.6 9.08a1 1 0 0 0 0 1.832l8.57 3.908a2 2 0 0 0 1.66 0z\"/><path d=\"M22 10v6\"/><path d=\"M6 12.5V16a6 3 0 0 0 12 0v-3.5\"/>","grape":"<path d=\"M22 5V2l-5.89 5.89\"/><circle cx=\"16.6\" cy=\"15.89\" r=\"3\"/><circle cx=\"8.11\" cy=\"7.4\" r=\"3\"/><circle cx=\"12.35\" cy=\"11.65\" r=\"3\"/><circle cx=\"13.91\" cy=\"5.85\" r=\"3\"/><circle cx=\"18.15\" cy=\"10.09\" r=\"3\"/><circle cx=\"6.56\" cy=\"13.2\" r=\"3\"/><circle cx=\"10.8\" cy=\"17.44\" r=\"3\"/><circle cx=\"5\" cy=\"19\" r=\"3\"/>","grid-2x2-check":"<path d=\"M12 3v17a1 1 0 0 1-1 1H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v6a1 1 0 0 1-1 1H3\"/><path d=\"m16 19 2 2 4-4\"/>","grid-2x2-plus":"<path d=\"M12 3v17a1 1 0 0 1-1 1H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v6a1 1 0 0 1-1 1H3\"/><path d=\"M16 19h6\"/><path d=\"M19 22v-6\"/>","grid-2x2-x":"<path d=\"M12 3v17a1 1 0 0 1-1 1H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v6a1 1 0 0 1-1 1H3\"/><path d=\"m16 16 5 5\"/><path d=\"m16 21 5-5\"/>","grid-2x2":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"M3 12h18\"/><path d=\"M12 3v18\"/>","grid-3x3":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"M3 9h18\"/><path d=\"M3 15h18\"/><path d=\"M9 3v18\"/><path d=\"M15 3v18\"/>","grip-horizontal":"<circle cx=\"12\" cy=\"9\" r=\"1\"/><circle cx=\"19\" cy=\"9\" r=\"1\"/><circle cx=\"5\" cy=\"9\" r=\"1\"/><circle cx=\"12\" cy=\"15\" r=\"1\"/><circle cx=\"19\" cy=\"15\" r=\"1\"/><circle cx=\"5\" cy=\"15\" r=\"1\"/>","grip-vertical":"<circle cx=\"9\" cy=\"12\" r=\"1\"/><circle cx=\"9\" cy=\"5\" r=\"1\"/><circle cx=\"9\" cy=\"19\" r=\"1\"/><circle cx=\"15\" cy=\"12\" r=\"1\"/><circle cx=\"15\" cy=\"5\" r=\"1\"/><circle cx=\"15\" cy=\"19\" r=\"1\"/>","grip":"<circle cx=\"12\" cy=\"5\" r=\"1\"/><circle cx=\"19\" cy=\"5\" r=\"1\"/><circle cx=\"5\" cy=\"5\" r=\"1\"/><circle cx=\"12\" cy=\"12\" r=\"1\"/><circle cx=\"19\" cy=\"12\" r=\"1\"/><circle cx=\"5\" cy=\"12\" r=\"1\"/><circle cx=\"12\" cy=\"19\" r=\"1\"/><circle cx=\"19\" cy=\"19\" r=\"1\"/><circle cx=\"5\" cy=\"19\" r=\"1\"/>","group":"<path d=\"M3 7V5c0-1.1.9-2 2-2h2\"/><path d=\"M17 3h2c1.1 0 2 .9 2 2v2\"/><path d=\"M21 17v2c0 1.1-.9 2-2 2h-2\"/><path d=\"M7 21H5c-1.1 0-2-.9-2-2v-2\"/><rect width=\"7\" height=\"5\" x=\"7\" y=\"7\" rx=\"1\"/><rect width=\"7\" height=\"5\" x=\"10\" y=\"12\" rx=\"1\"/>","guitar":"<path d=\"m11.9 12.1 4.514-4.514\"/><path d=\"M20.1 2.3a1 1 0 0 0-1.4 0l-1.114 1.114A2 2 0 0 0 17 4.828v1.344a2 2 0 0 1-.586 1.414A2 2 0 0 1 17.828 7h1.344a2 2 0 0 0 1.414-.586L21.7 5.3a1 1 0 0 0 0-1.4z\"/><path d=\"m6 16 2 2\"/><path d=\"M8.2 9.9C8.7 8.8 9.8 8 11 8c2.8 0 5 2.2 5 5 0 1.2-.8 2.3-1.9 2.8l-.9.4A2 2 0 0 0 12 18a4 4 0 0 1-4 4c-3.3 0-6-2.7-6-6a4 4 0 0 1 4-4 2 2 0 0 0 1.8-1.2z\"/><circle cx=\"11.5\" cy=\"12.5\" r=\".5\" fill=\"currentColor\"/>","ham":"<path d=\"M13.144 21.144A7.274 10.445 45 1 0 2.856 10.856\"/><path d=\"M13.144 21.144A7.274 4.365 45 0 0 2.856 10.856a7.274 4.365 45 0 0 10.288 10.288\"/><path d=\"M16.565 10.435 18.6 8.4a2.501 2.501 0 1 0 1.65-4.65 2.5 2.5 0 1 0-4.66 1.66l-2.024 2.025\"/><path d=\"m8.5 16.5-1-1\"/>","hammer":"<path d=\"m15 12-8.373 8.373a1 1 0 1 1-3-3L12 9\"/><path d=\"m18 15 4-4\"/><path d=\"m21.5 11.5-1.914-1.914A2 2 0 0 1 19 8.172V7l-2.26-2.26a6 6 0 0 0-4.202-1.756L9 2.96l.92.82A6.18 6.18 0 0 1 12 8.4V10l2 2h1.172a2 2 0 0 1 1.414.586L18.5 14.5\"/>","hand-coins":"<path d=\"M11 15h2a2 2 0 1 0 0-4h-3c-.6 0-1.1.2-1.4.6L3 17\"/><path d=\"m7 21 1.6-1.4c.3-.4.8-.6 1.4-.6h4c1.1 0 2.1-.4 2.8-1.2l4.6-4.4a2 2 0 0 0-2.75-2.91l-4.2 3.9\"/><path d=\"m2 16 6 6\"/><circle cx=\"16\" cy=\"9\" r=\"2.9\"/><circle cx=\"6\" cy=\"5\" r=\"3\"/>","hand-heart":"<path d=\"M11 14h2a2 2 0 1 0 0-4h-3c-.6 0-1.1.2-1.4.6L3 16\"/><path d=\"m7 20 1.6-1.4c.3-.4.8-.6 1.4-.6h4c1.1 0 2.1-.4 2.8-1.2l4.6-4.4a2 2 0 0 0-2.75-2.91l-4.2 3.9\"/><path d=\"m2 15 6 6\"/><path d=\"M19.5 8.5c.7-.7 1.5-1.6 1.5-2.7A2.73 2.73 0 0 0 16 4a2.78 2.78 0 0 0-5 1.8c0 1.2.8 2 1.5 2.8L16 12Z\"/>","hand-helping":"<path d=\"M11 12h2a2 2 0 1 0 0-4h-3c-.6 0-1.1.2-1.4.6L3 14\"/><path d=\"m7 18 1.6-1.4c.3-.4.8-.6 1.4-.6h4c1.1 0 2.1-.4 2.8-1.2l4.6-4.4a2 2 0 0 0-2.75-2.91l-4.2 3.9\"/><path d=\"m2 13 6 6\"/>","hand-metal":"<path d=\"M18 12.5V10a2 2 0 0 0-2-2a2 2 0 0 0-2 2v1.4\"/><path d=\"M14 11V9a2 2 0 1 0-4 0v2\"/><path d=\"M10 10.5V5a2 2 0 1 0-4 0v9\"/><path d=\"m7 15-1.76-1.76a2 2 0 0 0-2.83 2.82l3.6 3.6C7.5 21.14 9.2 22 12 22h2a8 8 0 0 0 8-8V7a2 2 0 1 0-4 0v5\"/>","hand-platter":"<path d=\"M12 3V2\"/><path d=\"m15.4 17.4 3.2-2.8a2 2 0 1 1 2.8 2.9l-3.6 3.3c-.7.8-1.7 1.2-2.8 1.2h-4c-1.1 0-2.1-.4-2.8-1.2l-1.302-1.464A1 1 0 0 0 6.151 19H5\"/><path d=\"M2 14h12a2 2 0 0 1 0 4h-2\"/><path d=\"M4 10h16\"/><path d=\"M5 10a7 7 0 0 1 14 0\"/><path d=\"M5 14v6a1 1 0 0 1-1 1H2\"/>","hand":"<path d=\"M18 11V6a2 2 0 0 0-2-2a2 2 0 0 0-2 2\"/><path d=\"M14 10V4a2 2 0 0 0-2-2a2 2 0 0 0-2 2v2\"/><path d=\"M10 10.5V6a2 2 0 0 0-2-2a2 2 0 0 0-2 2v8\"/><path d=\"M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15\"/>","handshake":"<path d=\"m11 17 2 2a1 1 0 1 0 3-3\"/><path d=\"m14 14 2.5 2.5a1 1 0 1 0 3-3l-3.88-3.88a3 3 0 0 0-4.24 0l-.88.88a1 1 0 1 1-3-3l2.81-2.81a5.79 5.79 0 0 1 7.06-.87l.47.28a2 2 0 0 0 1.42.25L21 4\"/><path d=\"m21 3 1 11h-2\"/><path d=\"M3 3 2 14l6.5 6.5a1 1 0 1 0 3-3\"/><path d=\"M3 4h8\"/>","hard-drive-download":"<path d=\"M12 2v8\"/><path d=\"m16 6-4 4-4-4\"/><rect width=\"20\" height=\"8\" x=\"2\" y=\"14\" rx=\"2\"/><path d=\"M6 18h.01\"/><path d=\"M10 18h.01\"/>","hard-drive-upload":"<path d=\"m16 6-4-4-4 4\"/><path d=\"M12 2v8\"/><rect width=\"20\" height=\"8\" x=\"2\" y=\"14\" rx=\"2\"/><path d=\"M6 18h.01\"/><path d=\"M10 18h.01\"/>","hard-drive":"<line x1=\"22\" x2=\"2\" y1=\"12\" y2=\"12\"/><path d=\"M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z\"/><line x1=\"6\" x2=\"6.01\" y1=\"16\" y2=\"16\"/><line x1=\"10\" x2=\"10.01\" y1=\"16\" y2=\"16\"/>","hard-hat":"<path d=\"M10 10V5a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v5\"/><path d=\"M14 6a6 6 0 0 1 6 6v3\"/><path d=\"M4 15v-3a6 6 0 0 1 6-6\"/><rect x=\"2\" y=\"15\" width=\"20\" height=\"4\" rx=\"1\"/>","hash":"<line x1=\"4\" x2=\"20\" y1=\"9\" y2=\"9\"/><line x1=\"4\" x2=\"20\" y1=\"15\" y2=\"15\"/><line x1=\"10\" x2=\"8\" y1=\"3\" y2=\"21\"/><line x1=\"16\" x2=\"14\" y1=\"3\" y2=\"21\"/>","haze":"<path d=\"m5.2 6.2 1.4 1.4\"/><path d=\"M2 13h2\"/><path d=\"M20 13h2\"/><path d=\"m17.4 7.6 1.4-1.4\"/><path d=\"M22 17H2\"/><path d=\"M22 21H2\"/><path d=\"M16 13a4 4 0 0 0-8 0\"/><path d=\"M12 5V2.5\"/>","hdmi-port":"<path d=\"M22 9a1 1 0 0 0-1-1H3a1 1 0 0 0-1 1v4a1 1 0 0 0 1 1h1l2 2h12l2-2h1a1 1 0 0 0 1-1Z\"/><path d=\"M7.5 12h9\"/>","heading-1":"<path d=\"M4 12h8\"/><path d=\"M4 18V6\"/><path d=\"M12 18V6\"/><path d=\"m17 12 3-2v8\"/>","heading-2":"<path d=\"M4 12h8\"/><path d=\"M4 18V6\"/><path d=\"M12 18V6\"/><path d=\"M21 18h-4c0-4 4-3 4-6 0-1.5-2-2.5-4-1\"/>","heading-3":"<path d=\"M4 12h8\"/><path d=\"M4 18V6\"/><path d=\"M12 18V6\"/><path d=\"M17.5 10.5c1.7-1 3.5 0 3.5 1.5a2 2 0 0 1-2 2\"/><path d=\"M17 17.5c2 1.5 4 .3 4-1.5a2 2 0 0 0-2-2\"/>","heading-4":"<path d=\"M12 18V6\"/><path d=\"M17 10v3a1 1 0 0 0 1 1h3\"/><path d=\"M21 10v8\"/><path d=\"M4 12h8\"/><path d=\"M4 18V6\"/>","heading-5":"<path d=\"M4 12h8\"/><path d=\"M4 18V6\"/><path d=\"M12 18V6\"/><path d=\"M17 13v-3h4\"/><path d=\"M17 17.7c.4.2.8.3 1.3.3 1.5 0 2.7-1.1 2.7-2.5S19.8 13 18.3 13H17\"/>","heading-6":"<path d=\"M4 12h8\"/><path d=\"M4 18V6\"/><path d=\"M12 18V6\"/><circle cx=\"19\" cy=\"16\" r=\"2\"/><path d=\"M20 10c-2 2-3 3.5-3 6\"/>","heading":"<path d=\"M6 12h12\"/><path d=\"M6 20V4\"/><path d=\"M18 20V4\"/>","headphone-off":"<path d=\"M21 14h-1.343\"/><path d=\"M9.128 3.47A9 9 0 0 1 21 12v3.343\"/><path d=\"m2 2 20 20\"/><path d=\"M20.414 20.414A2 2 0 0 1 19 21h-1a2 2 0 0 1-2-2v-3\"/><path d=\"M3 14h3a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a9 9 0 0 1 2.636-6.364\"/>","headphones":"<path d=\"M3 14h3a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a9 9 0 0 1 18 0v7a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3\"/>","headset":"<path d=\"M3 11h3a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-5Zm0 0a9 9 0 1 1 18 0m0 0v5a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3Z\"/><path d=\"M21 16v2a4 4 0 0 1-4 4h-5\"/>","heart-crack":"<path d=\"M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z\"/><path d=\"m12 13-1-1 2-2-3-3 2-2\"/>","heart-handshake":"<path d=\"M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z\"/><path d=\"M12 5 9.04 7.96a2.17 2.17 0 0 0 0 3.08c.82.82 2.13.85 3 .07l2.07-1.9a2.82 2.82 0 0 1 3.79 0l2.96 2.66\"/><path d=\"m18 15-2-2\"/><path d=\"m15 18-2-2\"/>","heart-off":"<line x1=\"2\" y1=\"2\" x2=\"22\" y2=\"22\"/><path d=\"M16.5 16.5 12 21l-7-7c-1.5-1.45-3-3.2-3-5.5a5.5 5.5 0 0 1 2.14-4.35\"/><path d=\"M8.76 3.1c1.15.22 2.13.78 3.24 1.9 1.5-1.5 2.74-2 4.5-2A5.5 5.5 0 0 1 22 8.5c0 2.12-1.3 3.78-2.67 5.17\"/>","heart-pulse":"<path d=\"M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z\"/><path d=\"M3.22 12H9.5l.5-1 2 4.5 2-7 1.5 3.5h5.27\"/>","heart":"<path d=\"M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z\"/>","heater":"<path d=\"M11 8c2-3-2-3 0-6\"/><path d=\"M15.5 8c2-3-2-3 0-6\"/><path d=\"M6 10h.01\"/><path d=\"M6 14h.01\"/><path d=\"M10 16v-4\"/><path d=\"M14 16v-4\"/><path d=\"M18 16v-4\"/><path d=\"M20 6a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h3\"/><path d=\"M5 20v2\"/><path d=\"M19 20v2\"/>","hexagon":"<path d=\"M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z\"/>","highlighter":"<path d=\"m9 11-6 6v3h9l3-3\"/><path d=\"m22 12-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4\"/>","history":"<path d=\"M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8\"/><path d=\"M3 3v5h5\"/><path d=\"M12 7v5l4 2\"/>","hop-off":"<path d=\"M10.82 16.12c1.69.6 3.91.79 5.18.85.28.01.53-.09.7-.27\"/><path d=\"M11.14 20.57c.52.24 2.44 1.12 4.08 1.37.46.06.86-.25.9-.71.12-1.52-.3-3.43-.5-4.28\"/><path d=\"M16.13 21.05c1.65.63 3.68.84 4.87.91a.9.9 0 0 0 .7-.26\"/><path d=\"M17.99 5.52a20.83 20.83 0 0 1 3.15 4.5.8.8 0 0 1-.68 1.13c-1.17.1-2.5.02-3.9-.25\"/><path d=\"M20.57 11.14c.24.52 1.12 2.44 1.37 4.08.04.3-.08.59-.31.75\"/><path d=\"M4.93 4.93a10 10 0 0 0-.67 13.4c.35.43.96.4 1.17-.12.69-1.71 1.07-5.07 1.07-6.71 1.34.45 3.1.9 4.88.62a.85.85 0 0 0 .48-.24\"/><path d=\"M5.52 17.99c1.05.95 2.91 2.42 4.5 3.15a.8.8 0 0 0 1.13-.68c.2-2.34-.33-5.3-1.57-8.28\"/><path d=\"M8.35 2.68a10 10 0 0 1 9.98 1.58c.43.35.4.96-.12 1.17-1.5.6-4.3.98-6.07 1.05\"/><path d=\"m2 2 20 20\"/>","hop":"<path d=\"M10.82 16.12c1.69.6 3.91.79 5.18.85.55.03 1-.42.97-.97-.06-1.27-.26-3.5-.85-5.18\"/><path d=\"M11.5 6.5c1.64 0 5-.38 6.71-1.07.52-.2.55-.82.12-1.17A10 10 0 0 0 4.26 18.33c.35.43.96.4 1.17-.12.69-1.71 1.07-5.07 1.07-6.71 1.34.45 3.1.9 4.88.62a.88.88 0 0 0 .73-.74c.3-2.14-.15-3.5-.61-4.88\"/><path d=\"M15.62 16.95c.2.85.62 2.76.5 4.28a.77.77 0 0 1-.9.7 16.64 16.64 0 0 1-4.08-1.36\"/><path d=\"M16.13 21.05c1.65.63 3.68.84 4.87.91a.9.9 0 0 0 .96-.96 17.68 17.68 0 0 0-.9-4.87\"/><path d=\"M16.94 15.62c.86.2 2.77.62 4.29.5a.77.77 0 0 0 .7-.9 16.64 16.64 0 0 0-1.36-4.08\"/><path d=\"M17.99 5.52a20.82 20.82 0 0 1 3.15 4.5.8.8 0 0 1-.68 1.13c-2.33.2-5.3-.32-8.27-1.57\"/><path d=\"M4.93 4.93 3 3a.7.7 0 0 1 0-1\"/><path d=\"M9.58 12.18c1.24 2.98 1.77 5.95 1.57 8.28a.8.8 0 0 1-1.13.68 20.82 20.82 0 0 1-4.5-3.15\"/>","hospital":"<path d=\"M12 6v4\"/><path d=\"M14 14h-4\"/><path d=\"M14 18h-4\"/><path d=\"M14 8h-4\"/><path d=\"M18 12h2a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2h2\"/><path d=\"M18 22V4a2 2 0 0 0-2-2H8a2 2 0 0 0-2 2v18\"/>","hotel":"<path d=\"M10 22v-6.57\"/><path d=\"M12 11h.01\"/><path d=\"M12 7h.01\"/><path d=\"M14 15.43V22\"/><path d=\"M15 16a5 5 0 0 0-6 0\"/><path d=\"M16 11h.01\"/><path d=\"M16 7h.01\"/><path d=\"M8 11h.01\"/><path d=\"M8 7h.01\"/><rect x=\"4\" y=\"2\" width=\"16\" height=\"20\" rx=\"2\"/>","hourglass":"<path d=\"M5 22h14\"/><path d=\"M5 2h14\"/><path d=\"M17 22v-4.172a2 2 0 0 0-.586-1.414L12 12l-4.414 4.414A2 2 0 0 0 7 17.828V22\"/><path d=\"M7 2v4.172a2 2 0 0 0 .586 1.414L12 12l4.414-4.414A2 2 0 0 0 17 6.172V2\"/>","house-plug":"<path d=\"M10 12V8.964\"/><path d=\"M14 12V8.964\"/><path d=\"M15 12a1 1 0 0 1 1 1v2a2 2 0 0 1-2 2h-4a2 2 0 0 1-2-2v-2a1 1 0 0 1 1-1z\"/><path d=\"M8.5 21H5a2 2 0 0 1-2-2v-9a2 2 0 0 1 .709-1.528l7-5.999a2 2 0 0 1 2.582 0l7 5.999A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2h-5a2 2 0 0 1-2-2v-2\"/>","house-plus":"<path d=\"M13.22 2.416a2 2 0 0 0-2.511.057l-7 5.999A2 2 0 0 0 3 10v9a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7.354\"/><path d=\"M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8\"/><path d=\"M15 6h6\"/><path d=\"M18 3v6\"/>","house":"<path d=\"M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8\"/><path d=\"M3 10a2 2 0 0 1 .709-1.528l7-5.999a2 2 0 0 1 2.582 0l7 5.999A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z\"/>","ice-cream-bowl":"<path d=\"M12 17c5 0 8-2.69 8-6H4c0 3.31 3 6 8 6m-4 4h8m-4-3v3M5.14 11a3.5 3.5 0 1 1 6.71 0\"/><path d=\"M12.14 11a3.5 3.5 0 1 1 6.71 0\"/><path d=\"M15.5 6.5a3.5 3.5 0 1 0-7 0\"/>","ice-cream-cone":"<path d=\"m7 11 4.08 10.35a1 1 0 0 0 1.84 0L17 11\"/><path d=\"M17 7A5 5 0 0 0 7 7\"/><path d=\"M17 7a2 2 0 0 1 0 4H7a2 2 0 0 1 0-4\"/>","id-card":"<path d=\"M16 10h2\"/><path d=\"M16 14h2\"/><path d=\"M6.17 15a3 3 0 0 1 5.66 0\"/><circle cx=\"9\" cy=\"11\" r=\"2\"/><rect x=\"2\" y=\"5\" width=\"20\" height=\"14\" rx=\"2\"/>","image-down":"<path d=\"M10.3 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v10l-3.1-3.1a2 2 0 0 0-2.814.014L6 21\"/><path d=\"m14 19 3 3v-5.5\"/><path d=\"m17 22 3-3\"/><circle cx=\"9\" cy=\"9\" r=\"2\"/>","image-minus":"<path d=\"M21 9v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h7\"/><line x1=\"16\" x2=\"22\" y1=\"5\" y2=\"5\"/><circle cx=\"9\" cy=\"9\" r=\"2\"/><path d=\"m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21\"/>","image-off":"<line x1=\"2\" x2=\"22\" y1=\"2\" y2=\"22\"/><path d=\"M10.41 10.41a2 2 0 1 1-2.83-2.83\"/><line x1=\"13.5\" x2=\"6\" y1=\"13.5\" y2=\"21\"/><line x1=\"18\" x2=\"21\" y1=\"12\" y2=\"15\"/><path d=\"M3.59 3.59A1.99 1.99 0 0 0 3 5v14a2 2 0 0 0 2 2h14c.55 0 1.052-.22 1.41-.59\"/><path d=\"M21 15V5a2 2 0 0 0-2-2H9\"/>","image-play":"<path d=\"m11 16-5 5\"/><path d=\"M11 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v6.5\"/><path d=\"M15.765 22a.5.5 0 0 1-.765-.424V13.38a.5.5 0 0 1 .765-.424l5.878 3.674a1 1 0 0 1 0 1.696z\"/><circle cx=\"9\" cy=\"9\" r=\"2\"/>","image-plus":"<path d=\"M16 5h6\"/><path d=\"M19 2v6\"/><path d=\"M21 11.5V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h7.5\"/><path d=\"m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21\"/><circle cx=\"9\" cy=\"9\" r=\"2\"/>","image-up":"<path d=\"M10.3 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v10l-3.1-3.1a2 2 0 0 0-2.814.014L6 21\"/><path d=\"m14 19.5 3-3 3 3\"/><path d=\"M17 22v-5.5\"/><circle cx=\"9\" cy=\"9\" r=\"2\"/>","image":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\" ry=\"2\"/><circle cx=\"9\" cy=\"9\" r=\"2\"/><path d=\"m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21\"/>","images":"<path d=\"M18 22H4a2 2 0 0 1-2-2V6\"/><path d=\"m22 13-1.296-1.296a2.41 2.41 0 0 0-3.408 0L11 18\"/><circle cx=\"12\" cy=\"8\" r=\"2\"/><rect width=\"16\" height=\"16\" x=\"6\" y=\"2\" rx=\"2\"/>","import":"<path d=\"M12 3v12\"/><path d=\"m8 11 4 4 4-4\"/><path d=\"M8 5H4a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-4\"/>","inbox":"<polyline points=\"22 12 16 12 14 15 10 15 8 12 2 12\"/><path d=\"M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z\"/>","indent-decrease":"<path d=\"M21 12H11\"/><path d=\"M21 18H11\"/><path d=\"M21 6H11\"/><path d=\"m7 8-4 4 4 4\"/>","indent-increase":"<path d=\"M21 12H11\"/><path d=\"M21 18H11\"/><path d=\"M21 6H11\"/><path d=\"m3 8 4 4-4 4\"/>","indian-rupee":"<path d=\"M6 3h12\"/><path d=\"M6 8h12\"/><path d=\"m6 13 8.5 8\"/><path d=\"M6 13h3\"/><path d=\"M9 13c6.667 0 6.667-10 0-10\"/>","infinity":"<path d=\"M12 12c-2-2.67-4-4-6-4a4 4 0 1 0 0 8c2 0 4-1.33 6-4Zm0 0c2 2.67 4 4 6 4a4 4 0 0 0 0-8c-2 0-4 1.33-6 4Z\"/>","info":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><path d=\"M12 16v-4\"/><path d=\"M12 8h.01\"/>","inspection-panel":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"M7 7h.01\"/><path d=\"M17 7h.01\"/><path d=\"M7 17h.01\"/><path d=\"M17 17h.01\"/>","instagram":"<rect width=\"20\" height=\"20\" x=\"2\" y=\"2\" rx=\"5\" ry=\"5\"/><path d=\"M16 11.37A4 4 0 1 1 12.63 8 4 4 0 0 1 16 11.37z\"/><line x1=\"17.5\" x2=\"17.51\" y1=\"6.5\" y2=\"6.5\"/>","italic":"<line x1=\"19\" x2=\"10\" y1=\"4\" y2=\"4\"/><line x1=\"14\" x2=\"5\" y1=\"20\" y2=\"20\"/><line x1=\"15\" x2=\"9\" y1=\"4\" y2=\"20\"/>","iteration-ccw":"<path d=\"M20 10c0-4.4-3.6-8-8-8s-8 3.6-8 8 3.6 8 8 8h8\"/><polyline points=\"16 14 20 18 16 22\"/>","iteration-cw":"<path d=\"M4 10c0-4.4 3.6-8 8-8s8 3.6 8 8-3.6 8-8 8H4\"/><polyline points=\"8 22 4 18 8 14\"/>","japanese-yen":"<path d=\"M12 9.5V21m0-11.5L6 3m6 6.5L18 3\"/><path d=\"M6 15h12\"/><path d=\"M6 11h12\"/>","joystick":"<path d=\"M21 17a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v2a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-2Z\"/><path d=\"M6 15v-2\"/><path d=\"M12 15V9\"/><circle cx=\"12\" cy=\"6\" r=\"3\"/>","kanban":"<path d=\"M6 5v11\"/><path d=\"M12 5v6\"/><path d=\"M18 5v14\"/>","key-round":"<path d=\"M2.586 17.414A2 2 0 0 0 2 18.828V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.172a2 2 0 0 0 1.414-.586l.814-.814a6.5 6.5 0 1 0-4-4z\"/><circle cx=\"16.5\" cy=\"7.5\" r=\".5\" fill=\"currentColor\"/>","key-square":"<path d=\"M12.4 2.7a2.5 2.5 0 0 1 3.4 0l5.5 5.5a2.5 2.5 0 0 1 0 3.4l-3.7 3.7a2.5 2.5 0 0 1-3.4 0L8.7 9.8a2.5 2.5 0 0 1 0-3.4z\"/><path d=\"m14 7 3 3\"/><path d=\"m9.4 10.6-6.814 6.814A2 2 0 0 0 2 18.828V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.172a2 2 0 0 0 1.414-.586l.814-.814\"/>","key":"<path d=\"m15.5 7.5 2.3 2.3a1 1 0 0 0 1.4 0l2.1-2.1a1 1 0 0 0 0-1.4L19 4\"/><path d=\"m21 2-9.6 9.6\"/><circle cx=\"7.5\" cy=\"15.5\" r=\"5.5\"/>","keyboard-music":"<rect width=\"20\" height=\"16\" x=\"2\" y=\"4\" rx=\"2\"/><path d=\"M6 8h4\"/><path d=\"M14 8h.01\"/><path d=\"M18 8h.01\"/><path d=\"M2 12h20\"/><path d=\"M6 12v4\"/><path d=\"M10 12v4\"/><path d=\"M14 12v4\"/><path d=\"M18 12v4\"/>","keyboard-off":"<path d=\"M 20 4 A2 2 0 0 1 22 6\"/><path d=\"M 22 6 L 22 16.41\"/><path d=\"M 7 16 L 16 16\"/><path d=\"M 9.69 4 L 20 4\"/><path d=\"M14 8h.01\"/><path d=\"M18 8h.01\"/><path d=\"m2 2 20 20\"/><path d=\"M20 20H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2\"/><path d=\"M6 8h.01\"/><path d=\"M8 12h.01\"/>","keyboard":"<path d=\"M10 8h.01\"/><path d=\"M12 12h.01\"/><path d=\"M14 8h.01\"/><path d=\"M16 12h.01\"/><path d=\"M18 8h.01\"/><path d=\"M6 8h.01\"/><path d=\"M7 16h10\"/><path d=\"M8 12h.01\"/><rect width=\"20\" height=\"16\" x=\"2\" y=\"4\" rx=\"2\"/>","lamp-ceiling":"<path d=\"M12 2v5\"/><path d=\"M6 7h12l4 9H2l4-9Z\"/><path d=\"M9.17 16a3 3 0 1 0 5.66 0\"/>","lamp-desk":"<path d=\"m14 5-3 3 2 7 8-8-7-2Z\"/><path d=\"m14 5-3 3-3-3 3-3 3 3Z\"/><path d=\"M9.5 6.5 4 12l3 6\"/><path d=\"M3 22v-2c0-1.1.9-2 2-2h4a2 2 0 0 1 2 2v2H3Z\"/>","lamp-floor":"<path d=\"M9 2h6l3 7H6l3-7Z\"/><path d=\"M12 9v13\"/><path d=\"M9 22h6\"/>","lamp-wall-down":"<path d=\"M11 13h6l3 7H8l3-7Z\"/><path d=\"M14 13V8a2 2 0 0 0-2-2H8\"/><path d=\"M4 9h2a2 2 0 0 0 2-2V5a2 2 0 0 0-2-2H4v6Z\"/>","lamp-wall-up":"<path d=\"M11 4h6l3 7H8l3-7Z\"/><path d=\"M14 11v5a2 2 0 0 1-2 2H8\"/><path d=\"M4 15h2a2 2 0 0 1 2 2v2a2 2 0 0 1-2 2H4v-6Z\"/>","lamp":"<path d=\"M8 2h8l4 10H4L8 2Z\"/><path d=\"M12 12v6\"/><path d=\"M8 22v-2c0-1.1.9-2 2-2h4a2 2 0 0 1 2 2v2H8Z\"/>","land-plot":"<path d=\"m12 8 6-3-6-3v10\"/><path d=\"m8 11.99-5.5 3.14a1 1 0 0 0 0 1.74l8.5 4.86a2 2 0 0 0 2 0l8.5-4.86a1 1 0 0 0 0-1.74L16 12\"/><path d=\"m6.49 12.85 11.02 6.3\"/><path d=\"M17.51 12.85 6.5 19.15\"/>","landmark":"<line x1=\"3\" x2=\"21\" y1=\"22\" y2=\"22\"/><line x1=\"6\" x2=\"6\" y1=\"18\" y2=\"11\"/><line x1=\"10\" x2=\"10\" y1=\"18\" y2=\"11\"/><line x1=\"14\" x2=\"14\" y1=\"18\" y2=\"11\"/><line x1=\"18\" x2=\"18\" y1=\"18\" y2=\"11\"/><polygon points=\"12 2 20 7 4 7\"/>","languages":"<path d=\"m5 8 6 6\"/><path d=\"m4 14 6-6 2-3\"/><path d=\"M2 5h12\"/><path d=\"M7 2h1\"/><path d=\"m22 22-5-10-5 10\"/><path d=\"M14 18h6\"/>","laptop-minimal-check":"<path d=\"M2 20h20\"/><path d=\"m9 10 2 2 4-4\"/><rect x=\"3\" y=\"4\" width=\"18\" height=\"12\" rx=\"2\"/>","laptop-minimal":"<rect width=\"18\" height=\"12\" x=\"3\" y=\"4\" rx=\"2\" ry=\"2\"/><line x1=\"2\" x2=\"22\" y1=\"20\" y2=\"20\"/>","laptop":"<path d=\"M20 16V7a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v9m16 0H4m16 0 1.28 2.55a1 1 0 0 1-.9 1.45H3.62a1 1 0 0 1-.9-1.45L4 16\"/>","lasso-select":"<path d=\"M7 22a5 5 0 0 1-2-4\"/><path d=\"M7 16.93c.96.43 1.96.74 2.99.91\"/><path d=\"M3.34 14A6.8 6.8 0 0 1 2 10c0-4.42 4.48-8 10-8s10 3.58 10 8a7.19 7.19 0 0 1-.33 2\"/><path d=\"M5 18a2 2 0 1 0 0-4 2 2 0 0 0 0 4z\"/><path d=\"M14.33 22h-.09a.35.35 0 0 1-.24-.32v-10a.34.34 0 0 1 .33-.34c.08 0 .15.03.21.08l7.34 6a.33.33 0 0 1-.21.59h-4.49l-2.57 3.85a.35.35 0 0 1-.28.14z\"/>","lasso":"<path d=\"M7 22a5 5 0 0 1-2-4\"/><path d=\"M3.3 14A6.8 6.8 0 0 1 2 10c0-4.4 4.5-8 10-8s10 3.6 10 8-4.5 8-10 8a12 12 0 0 1-5-1\"/><path d=\"M5 18a2 2 0 1 0 0-4 2 2 0 0 0 0 4z\"/>","laugh":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><path d=\"M18 13a6 6 0 0 1-6 5 6 6 0 0 1-6-5h12Z\"/><line x1=\"9\" x2=\"9.01\" y1=\"9\" y2=\"9\"/><line x1=\"15\" x2=\"15.01\" y1=\"9\" y2=\"9\"/>","layers-2":"<path d=\"m16.02 12 5.48 3.13a1 1 0 0 1 0 1.74L13 21.74a2 2 0 0 1-2 0l-8.5-4.87a1 1 0 0 1 0-1.74L7.98 12\"/><path d=\"M13 13.74a2 2 0 0 1-2 0L2.5 8.87a1 1 0 0 1 0-1.74L11 2.26a2 2 0 0 1 2 0l8.5 4.87a1 1 0 0 1 0 1.74Z\"/>","layers-3":"<path d=\"m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z\"/><path d=\"m6.08 9.5-3.5 1.6a1 1 0 0 0 0 1.81l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9a1 1 0 0 0 0-1.83l-3.5-1.59\"/><path d=\"m6.08 14.5-3.5 1.6a1 1 0 0 0 0 1.81l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9a1 1 0 0 0 0-1.83l-3.5-1.59\"/>","layers":"<path d=\"m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z\"/><path d=\"m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65\"/><path d=\"m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65\"/>","layout-dashboard":"<rect width=\"7\" height=\"9\" x=\"3\" y=\"3\" rx=\"1\"/><rect width=\"7\" height=\"5\" x=\"14\" y=\"3\" rx=\"1\"/><rect width=\"7\" height=\"9\" x=\"14\" y=\"12\" rx=\"1\"/><rect width=\"7\" height=\"5\" x=\"3\" y=\"16\" rx=\"1\"/>","layout-grid":"<rect width=\"7\" height=\"7\" x=\"3\" y=\"3\" rx=\"1\"/><rect width=\"7\" height=\"7\" x=\"14\" y=\"3\" rx=\"1\"/><rect width=\"7\" height=\"7\" x=\"14\" y=\"14\" rx=\"1\"/><rect width=\"7\" height=\"7\" x=\"3\" y=\"14\" rx=\"1\"/>","layout-list":"<rect width=\"7\" height=\"7\" x=\"3\" y=\"3\" rx=\"1\"/><rect width=\"7\" height=\"7\" x=\"3\" y=\"14\" rx=\"1\"/><path d=\"M14 4h7\"/><path d=\"M14 9h7\"/><path d=\"M14 15h7\"/><path d=\"M14 20h7\"/>","layout-panel-left":"<rect width=\"7\" height=\"18\" x=\"3\" y=\"3\" rx=\"1\"/><rect width=\"7\" height=\"7\" x=\"14\" y=\"3\" rx=\"1\"/><rect width=\"7\" height=\"7\" x=\"14\" y=\"14\" rx=\"1\"/>","layout-panel-top":"<rect width=\"18\" height=\"7\" x=\"3\" y=\"3\" rx=\"1\"/><rect width=\"7\" height=\"7\" x=\"3\" y=\"14\" rx=\"1\"/><rect width=\"7\" height=\"7\" x=\"14\" y=\"14\" rx=\"1\"/>","layout-template":"<rect width=\"18\" height=\"7\" x=\"3\" y=\"3\" rx=\"1\"/><rect width=\"9\" height=\"7\" x=\"3\" y=\"14\" rx=\"1\"/><rect width=\"5\" height=\"7\" x=\"16\" y=\"14\" rx=\"1\"/>","leaf":"<path d=\"M11 20A7 7 0 0 1 9.8 6.1C15.5 5 17 4.48 19 2c1 2 2 4.18 2 8 0 5.5-4.78 10-10 10Z\"/><path d=\"M2 21c0-3 1.85-5.36 5.08-6C9.5 14.52 12 13 13 12\"/>","leafy-green":"<path d=\"M2 22c1.25-.987 2.27-1.975 3.9-2.2a5.56 5.56 0 0 1 3.8 1.5 4 4 0 0 0 6.187-2.353 3.5 3.5 0 0 0 3.69-5.116A3.5 3.5 0 0 0 20.95 8 3.5 3.5 0 1 0 16 3.05a3.5 3.5 0 0 0-5.831 1.373 3.5 3.5 0 0 0-5.116 3.69 4 4 0 0 0-2.348 6.155C3.499 15.42 4.409 16.712 4.2 18.1 3.926 19.743 3.014 20.732 2 22\"/><path d=\"M2 22 17 7\"/>","lectern":"<path d=\"M16 12h3a2 2 0 0 0 1.902-1.38l1.056-3.333A1 1 0 0 0 21 6H3a1 1 0 0 0-.958 1.287l1.056 3.334A2 2 0 0 0 5 12h3\"/><path d=\"M18 6V3a1 1 0 0 0-1-1h-3\"/><rect width=\"8\" height=\"12\" x=\"8\" y=\"10\" rx=\"1\"/>","letter-text":"<path d=\"M15 12h6\"/><path d=\"M15 6h6\"/><path d=\"m3 13 3.553-7.724a.5.5 0 0 1 .894 0L11 13\"/><path d=\"M3 18h18\"/><path d=\"M4 11h6\"/>","library-big":"<rect width=\"8\" height=\"18\" x=\"3\" y=\"3\" rx=\"1\"/><path d=\"M7 3v18\"/><path d=\"M20.4 18.9c.2.5-.1 1.1-.6 1.3l-1.9.7c-.5.2-1.1-.1-1.3-.6L11.1 5.1c-.2-.5.1-1.1.6-1.3l1.9-.7c.5-.2 1.1.1 1.3.6Z\"/>","library":"<path d=\"m16 6 4 14\"/><path d=\"M12 6v14\"/><path d=\"M8 8v12\"/><path d=\"M4 4v16\"/>","life-buoy":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><path d=\"m4.93 4.93 4.24 4.24\"/><path d=\"m14.83 9.17 4.24-4.24\"/><path d=\"m14.83 14.83 4.24 4.24\"/><path d=\"m9.17 14.83-4.24 4.24\"/><circle cx=\"12\" cy=\"12\" r=\"4\"/>","ligature":"<path d=\"M8 20V8c0-2.2 1.8-4 4-4 1.5 0 2.8.8 3.5 2\"/><path d=\"M6 12h4\"/><path d=\"M14 12h2v8\"/><path d=\"M6 20h4\"/><path d=\"M14 20h4\"/>","lightbulb-off":"<path d=\"M16.8 11.2c.8-.9 1.2-2 1.2-3.2a6 6 0 0 0-9.3-5\"/><path d=\"m2 2 20 20\"/><path d=\"M6.3 6.3a4.67 4.67 0 0 0 1.2 5.2c.7.7 1.3 1.5 1.5 2.5\"/><path d=\"M9 18h6\"/><path d=\"M10 22h4\"/>","lightbulb":"<path d=\"M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.7 1.3 1.5 1.5 2.5\"/><path d=\"M9 18h6\"/><path d=\"M10 22h4\"/>","link-2-off":"<path d=\"M9 17H7A5 5 0 0 1 7 7\"/><path d=\"M15 7h2a5 5 0 0 1 4 8\"/><line x1=\"8\" x2=\"12\" y1=\"12\" y2=\"12\"/><line x1=\"2\" x2=\"22\" y1=\"2\" y2=\"22\"/>","link-2":"<path d=\"M9 17H7A5 5 0 0 1 7 7h2\"/><path d=\"M15 7h2a5 5 0 1 1 0 10h-2\"/><line x1=\"8\" x2=\"16\" y1=\"12\" y2=\"12\"/>","link":"<path d=\"M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71\"/><path d=\"M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71\"/>","linkedin":"<path d=\"M16 8a6 6 0 0 1 6 6v7h-4v-7a2 2 0 0 0-2-2 2 2 0 0 0-2 2v7h-4v-7a6 6 0 0 1 6-6z\"/><rect width=\"4\" height=\"12\" x=\"2\" y=\"9\"/><circle cx=\"4\" cy=\"4\" r=\"2\"/>","list-check":"<path d=\"M11 18H3\"/><path d=\"m15 18 2 2 4-4\"/><path d=\"M16 12H3\"/><path d=\"M16 6H3\"/>","list-checks":"<path d=\"m3 17 2 2 4-4\"/><path d=\"m3 7 2 2 4-4\"/><path d=\"M13 6h8\"/><path d=\"M13 12h8\"/><path d=\"M13 18h8\"/>","list-collapse":"<path d=\"m3 10 2.5-2.5L3 5\"/><path d=\"m3 19 2.5-2.5L3 14\"/><path d=\"M10 6h11\"/><path d=\"M10 12h11\"/><path d=\"M10 18h11\"/>","list-end":"<path d=\"M16 12H3\"/><path d=\"M16 6H3\"/><path d=\"M10 18H3\"/><path d=\"M21 6v10a2 2 0 0 1-2 2h-5\"/><path d=\"m16 16-2 2 2 2\"/>","list-filter":"<path d=\"M3 6h18\"/><path d=\"M7 12h10\"/><path d=\"M10 18h4\"/>","list-minus":"<path d=\"M11 12H3\"/><path d=\"M16 6H3\"/><path d=\"M16 18H3\"/><path d=\"M21 12h-6\"/>","list-music":"<path d=\"M21 15V6\"/><path d=\"M18.5 18a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Z\"/><path d=\"M12 12H3\"/><path d=\"M16 6H3\"/><path d=\"M12 18H3\"/>","list-ordered":"<path d=\"M10 12h11\"/><path d=\"M10 18h11\"/><path d=\"M10 6h11\"/><path d=\"M4 10h2\"/><path d=\"M4 6h1v4\"/><path d=\"M6 18H4c0-1 2-2 2-3s-1-1.5-2-1\"/>","list-plus":"<path d=\"M11 12H3\"/><path d=\"M16 6H3\"/><path d=\"M16 18H3\"/><path d=\"M18 9v6\"/><path d=\"M21 12h-6\"/>","list-restart":"<path d=\"M21 6H3\"/><path d=\"M7 12H3\"/><path d=\"M7 18H3\"/><path d=\"M12 18a5 5 0 0 0 9-3 4.5 4.5 0 0 0-4.5-4.5c-1.33 0-2.54.54-3.41 1.41L11 14\"/><path d=\"M11 10v4h4\"/>","list-start":"<path d=\"M16 12H3\"/><path d=\"M16 18H3\"/><path d=\"M10 6H3\"/><path d=\"M21 18V8a2 2 0 0 0-2-2h-5\"/><path d=\"m16 8-2-2 2-2\"/>","list-todo":"<rect x=\"3\" y=\"5\" width=\"6\" height=\"6\" rx=\"1\"/><path d=\"m3 17 2 2 4-4\"/><path d=\"M13 6h8\"/><path d=\"M13 12h8\"/><path d=\"M13 18h8\"/>","list-tree":"<path d=\"M21 12h-8\"/><path d=\"M21 6H8\"/><path d=\"M21 18h-8\"/><path d=\"M3 6v4c0 1.1.9 2 2 2h3\"/><path d=\"M3 10v6c0 1.1.9 2 2 2h3\"/>","list-video":"<path d=\"M12 12H3\"/><path d=\"M16 6H3\"/><path d=\"M12 18H3\"/><path d=\"m16 12 5 3-5 3v-6Z\"/>","list-x":"<path d=\"M11 12H3\"/><path d=\"M16 6H3\"/><path d=\"M16 18H3\"/><path d=\"m19 10-4 4\"/><path d=\"m15 10 4 4\"/>","list":"<path d=\"M3 12h.01\"/><path d=\"M3 18h.01\"/><path d=\"M3 6h.01\"/><path d=\"M8 12h13\"/><path d=\"M8 18h13\"/><path d=\"M8 6h13\"/>","loader-circle":"<path d=\"M21 12a9 9 0 1 1-6.219-8.56\"/>","loader-pinwheel":"<path d=\"M22 12a1 1 0 0 1-10 0 1 1 0 0 0-10 0\"/><path d=\"M7 20.7a1 1 0 1 1 5-8.7 1 1 0 1 0 5-8.6\"/><path d=\"M7 3.3a1 1 0 1 1 5 8.6 1 1 0 1 0 5 8.6\"/><circle cx=\"12\" cy=\"12\" r=\"10\"/>","loader":"<path d=\"M12 2v4\"/><path d=\"m16.2 7.8 2.9-2.9\"/><path d=\"M18 12h4\"/><path d=\"m16.2 16.2 2.9 2.9\"/><path d=\"M12 18v4\"/><path d=\"m4.9 19.1 2.9-2.9\"/><path d=\"M2 12h4\"/><path d=\"m4.9 4.9 2.9 2.9\"/>","locate-fixed":"<line x1=\"2\" x2=\"5\" y1=\"12\" y2=\"12\"/><line x1=\"19\" x2=\"22\" y1=\"12\" y2=\"12\"/><line x1=\"12\" x2=\"12\" y1=\"2\" y2=\"5\"/><line x1=\"12\" x2=\"12\" y1=\"19\" y2=\"22\"/><circle cx=\"12\" cy=\"12\" r=\"7\"/><circle cx=\"12\" cy=\"12\" r=\"3\"/>","locate-off":"<line x1=\"2\" x2=\"5\" y1=\"12\" y2=\"12\"/><line x1=\"19\" x2=\"22\" y1=\"12\" y2=\"12\"/><line x1=\"12\" x2=\"12\" y1=\"2\" y2=\"5\"/><line x1=\"12\" x2=\"12\" y1=\"19\" y2=\"22\"/><path d=\"M7.11 7.11C5.83 8.39 5 10.1 5 12c0 3.87 3.13 7 7 7 1.9 0 3.61-.83 4.89-2.11\"/><path d=\"M18.71 13.96c.19-.63.29-1.29.29-1.96 0-3.87-3.13-7-7-7-.67 0-1.33.1-1.96.29\"/><line x1=\"2\" x2=\"22\" y1=\"2\" y2=\"22\"/>","locate":"<line x1=\"2\" x2=\"5\" y1=\"12\" y2=\"12\"/><line x1=\"19\" x2=\"22\" y1=\"12\" y2=\"12\"/><line x1=\"12\" x2=\"12\" y1=\"2\" y2=\"5\"/><line x1=\"12\" x2=\"12\" y1=\"19\" y2=\"22\"/><circle cx=\"12\" cy=\"12\" r=\"7\"/>","lock-keyhole-open":"<circle cx=\"12\" cy=\"16\" r=\"1\"/><rect width=\"18\" height=\"12\" x=\"3\" y=\"10\" rx=\"2\"/><path d=\"M7 10V7a5 5 0 0 1 9.33-2.5\"/>","lock-keyhole":"<circle cx=\"12\" cy=\"16\" r=\"1\"/><rect x=\"3\" y=\"10\" width=\"18\" height=\"12\" rx=\"2\"/><path d=\"M7 10V7a5 5 0 0 1 10 0v3\"/>","lock-open":"<rect width=\"18\" height=\"11\" x=\"3\" y=\"11\" rx=\"2\" ry=\"2\"/><path d=\"M7 11V7a5 5 0 0 1 9.9-1\"/>","lock":"<rect width=\"18\" height=\"11\" x=\"3\" y=\"11\" rx=\"2\" ry=\"2\"/><path d=\"M7 11V7a5 5 0 0 1 10 0v4\"/>","log-in":"<path d=\"M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4\"/><polyline points=\"10 17 15 12 10 7\"/><line x1=\"15\" x2=\"3\" y1=\"12\" y2=\"12\"/>","log-out":"<path d=\"M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4\"/><polyline points=\"16 17 21 12 16 7\"/><line x1=\"21\" x2=\"9\" y1=\"12\" y2=\"12\"/>","logs":"<path d=\"M13 12h8\"/><path d=\"M13 18h8\"/><path d=\"M13 6h8\"/><path d=\"M3 12h1\"/><path d=\"M3 18h1\"/><path d=\"M3 6h1\"/><path d=\"M8 12h1\"/><path d=\"M8 18h1\"/><path d=\"M8 6h1\"/>","lollipop":"<circle cx=\"11\" cy=\"11\" r=\"8\"/><path d=\"m21 21-4.3-4.3\"/><path d=\"M11 11a2 2 0 0 0 4 0 4 4 0 0 0-8 0 6 6 0 0 0 12 0\"/>","luggage":"<path d=\"M6 20a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2\"/><path d=\"M8 18V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v14\"/><path d=\"M10 20h4\"/><circle cx=\"16\" cy=\"20\" r=\"2\"/><circle cx=\"8\" cy=\"20\" r=\"2\"/>","magnet":"<path d=\"m6 15-4-4 6.75-6.77a7.79 7.79 0 0 1 11 11L13 22l-4-4 6.39-6.36a2.14 2.14 0 0 0-3-3L6 15\"/><path d=\"m5 8 4 4\"/><path d=\"m12 15 4 4\"/>","mail-check":"<path d=\"M22 13V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v12c0 1.1.9 2 2 2h8\"/><path d=\"m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7\"/><path d=\"m16 19 2 2 4-4\"/>","mail-minus":"<path d=\"M22 15V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v12c0 1.1.9 2 2 2h8\"/><path d=\"m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7\"/><path d=\"M16 19h6\"/>","mail-open":"<path d=\"M21.2 8.4c.5.38.8.97.8 1.6v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V10a2 2 0 0 1 .8-1.6l8-6a2 2 0 0 1 2.4 0l8 6Z\"/><path d=\"m22 10-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 10\"/>","mail-plus":"<path d=\"M22 13V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v12c0 1.1.9 2 2 2h8\"/><path d=\"m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7\"/><path d=\"M19 16v6\"/><path d=\"M16 19h6\"/>","mail-question":"<path d=\"M22 10.5V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v12c0 1.1.9 2 2 2h12.5\"/><path d=\"m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7\"/><path d=\"M18 15.28c.2-.4.5-.8.9-1a2.1 2.1 0 0 1 2.6.4c.3.4.5.8.5 1.3 0 1.3-2 2-2 2\"/><path d=\"M20 22v.01\"/>","mail-search":"<path d=\"M22 12.5V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v12c0 1.1.9 2 2 2h7.5\"/><path d=\"m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7\"/><path d=\"M18 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z\"/><circle cx=\"18\" cy=\"18\" r=\"3\"/><path d=\"m22 22-1.5-1.5\"/>","mail-warning":"<path d=\"M22 10.5V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v12c0 1.1.9 2 2 2h12.5\"/><path d=\"m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7\"/><path d=\"M20 14v4\"/><path d=\"M20 22v.01\"/>","mail-x":"<path d=\"M22 13V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v12c0 1.1.9 2 2 2h9\"/><path d=\"m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7\"/><path d=\"m17 17 4 4\"/><path d=\"m21 17-4 4\"/>","mail":"<rect width=\"20\" height=\"16\" x=\"2\" y=\"4\" rx=\"2\"/><path d=\"m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7\"/>","mailbox":"<path d=\"M22 17a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V9.5C2 7 4 5 6.5 5H18c2.2 0 4 1.8 4 4v8Z\"/><polyline points=\"15,9 18,9 18,11\"/><path d=\"M6.5 5C9 5 11 7 11 9.5V17a2 2 0 0 1-2 2\"/><line x1=\"6\" x2=\"7\" y1=\"10\" y2=\"10\"/>","mails":"<rect width=\"16\" height=\"13\" x=\"6\" y=\"4\" rx=\"2\"/><path d=\"m22 7-7.1 3.78c-.57.3-1.23.3-1.8 0L6 7\"/><path d=\"M2 8v11c0 1.1.9 2 2 2h14\"/>","map-pin-check-inside":"<path d=\"M20 10c0 4.993-5.539 10.193-7.399 11.799a1 1 0 0 1-1.202 0C9.539 20.193 4 14.993 4 10a8 8 0 0 1 16 0\"/><path d=\"m9 10 2 2 4-4\"/>","map-pin-check":"<path d=\"M19.43 12.935c.357-.967.57-1.955.57-2.935a8 8 0 0 0-16 0c0 4.993 5.539 10.193 7.399 11.799a1 1 0 0 0 1.202 0 32.197 32.197 0 0 0 .813-.728\"/><circle cx=\"12\" cy=\"10\" r=\"3\"/><path d=\"m16 18 2 2 4-4\"/>","map-pin-house":"<path d=\"M15 22a1 1 0 0 1-1-1v-4a1 1 0 0 1 .445-.832l3-2a1 1 0 0 1 1.11 0l3 2A1 1 0 0 1 22 17v4a1 1 0 0 1-1 1z\"/><path d=\"M18 10a8 8 0 0 0-16 0c0 4.993 5.539 10.193 7.399 11.799a1 1 0 0 0 .601.2\"/><path d=\"M18 22v-3\"/><circle cx=\"10\" cy=\"10\" r=\"3\"/>","map-pin-minus-inside":"<path d=\"M20 10c0 4.993-5.539 10.193-7.399 11.799a1 1 0 0 1-1.202 0C9.539 20.193 4 14.993 4 10a8 8 0 0 1 16 0\"/><path d=\"M9 10h6\"/>","map-pin-minus":"<path d=\"M18.977 14C19.6 12.701 20 11.343 20 10a8 8 0 0 0-16 0c0 4.993 5.539 10.193 7.399 11.799a1 1 0 0 0 1.202 0 32 32 0 0 0 .824-.738\"/><circle cx=\"12\" cy=\"10\" r=\"3\"/><path d=\"M16 18h6\"/>","map-pin-off":"<path d=\"M12.75 7.09a3 3 0 0 1 2.16 2.16\"/><path d=\"M17.072 17.072c-1.634 2.17-3.527 3.912-4.471 4.727a1 1 0 0 1-1.202 0C9.539 20.193 4 14.993 4 10a8 8 0 0 1 1.432-4.568\"/><path d=\"m2 2 20 20\"/><path d=\"M8.475 2.818A8 8 0 0 1 20 10c0 1.183-.31 2.377-.81 3.533\"/><path d=\"M9.13 9.13a3 3 0 0 0 3.74 3.74\"/>","map-pin-plus-inside":"<path d=\"M20 10c0 4.993-5.539 10.193-7.399 11.799a1 1 0 0 1-1.202 0C9.539 20.193 4 14.993 4 10a8 8 0 0 1 16 0\"/><path d=\"M12 7v6\"/><path d=\"M9 10h6\"/>","map-pin-plus":"<path d=\"M19.914 11.105A7.298 7.298 0 0 0 20 10a8 8 0 0 0-16 0c0 4.993 5.539 10.193 7.399 11.799a1 1 0 0 0 1.202 0 32 32 0 0 0 .824-.738\"/><circle cx=\"12\" cy=\"10\" r=\"3\"/><path d=\"M16 18h6\"/><path d=\"M19 15v6\"/>","map-pin-x-inside":"<path d=\"M20 10c0 4.993-5.539 10.193-7.399 11.799a1 1 0 0 1-1.202 0C9.539 20.193 4 14.993 4 10a8 8 0 0 1 16 0\"/><path d=\"m14.5 7.5-5 5\"/><path d=\"m9.5 7.5 5 5\"/>","map-pin-x":"<path d=\"M19.752 11.901A7.78 7.78 0 0 0 20 10a8 8 0 0 0-16 0c0 4.993 5.539 10.193 7.399 11.799a1 1 0 0 0 1.202 0 19 19 0 0 0 .09-.077\"/><circle cx=\"12\" cy=\"10\" r=\"3\"/><path d=\"m21.5 15.5-5 5\"/><path d=\"m21.5 20.5-5-5\"/>","map-pin":"<path d=\"M20 10c0 4.993-5.539 10.193-7.399 11.799a1 1 0 0 1-1.202 0C9.539 20.193 4 14.993 4 10a8 8 0 0 1 16 0\"/><circle cx=\"12\" cy=\"10\" r=\"3\"/>","map-pinned":"<path d=\"M18 8c0 3.613-3.869 7.429-5.393 8.795a1 1 0 0 1-1.214 0C9.87 15.429 6 11.613 6 8a6 6 0 0 1 12 0\"/><circle cx=\"12\" cy=\"8\" r=\"2\"/><path d=\"M8.714 14h-3.71a1 1 0 0 0-.948.683l-2.004 6A1 1 0 0 0 3 22h18a1 1 0 0 0 .948-1.316l-2-6a1 1 0 0 0-.949-.684h-3.712\"/>","map":"<path d=\"M14.106 5.553a2 2 0 0 0 1.788 0l3.659-1.83A1 1 0 0 1 21 4.619v12.764a1 1 0 0 1-.553.894l-4.553 2.277a2 2 0 0 1-1.788 0l-4.212-2.106a2 2 0 0 0-1.788 0l-3.659 1.83A1 1 0 0 1 3 19.381V6.618a1 1 0 0 1 .553-.894l4.553-2.277a2 2 0 0 1 1.788 0z\"/><path d=\"M15 5.764v15\"/><path d=\"M9 3.236v15\"/>","martini":"<path d=\"M8 22h8\"/><path d=\"M12 11v11\"/><path d=\"m19 3-7 8-7-8Z\"/>","maximize-2":"<polyline points=\"15 3 21 3 21 9\"/><polyline points=\"9 21 3 21 3 15\"/><line x1=\"21\" x2=\"14\" y1=\"3\" y2=\"10\"/><line x1=\"3\" x2=\"10\" y1=\"21\" y2=\"14\"/>","maximize":"<path d=\"M8 3H5a2 2 0 0 0-2 2v3\"/><path d=\"M21 8V5a2 2 0 0 0-2-2h-3\"/><path d=\"M3 16v3a2 2 0 0 0 2 2h3\"/><path d=\"M16 21h3a2 2 0 0 0 2-2v-3\"/>","medal":"<path d=\"M7.21 15 2.66 7.14a2 2 0 0 1 .13-2.2L4.4 2.8A2 2 0 0 1 6 2h12a2 2 0 0 1 1.6.8l1.6 2.14a2 2 0 0 1 .14 2.2L16.79 15\"/><path d=\"M11 12 5.12 2.2\"/><path d=\"m13 12 5.88-9.8\"/><path d=\"M8 7h8\"/><circle cx=\"12\" cy=\"17\" r=\"5\"/><path d=\"M12 18v-2h-.5\"/>","megaphone-off":"<path d=\"M9.26 9.26 3 11v3l14.14 3.14\"/><path d=\"M21 15.34V6l-7.31 2.03\"/><path d=\"M11.6 16.8a3 3 0 1 1-5.8-1.6\"/><line x1=\"2\" x2=\"22\" y1=\"2\" y2=\"22\"/>","megaphone":"<path d=\"m3 11 18-5v12L3 14v-3z\"/><path d=\"M11.6 16.8a3 3 0 1 1-5.8-1.6\"/>","meh":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><line x1=\"8\" x2=\"16\" y1=\"15\" y2=\"15\"/><line x1=\"9\" x2=\"9.01\" y1=\"9\" y2=\"9\"/><line x1=\"15\" x2=\"15.01\" y1=\"9\" y2=\"9\"/>","memory-stick":"<path d=\"M6 19v-3\"/><path d=\"M10 19v-3\"/><path d=\"M14 19v-3\"/><path d=\"M18 19v-3\"/><path d=\"M8 11V9\"/><path d=\"M16 11V9\"/><path d=\"M12 11V9\"/><path d=\"M2 15h20\"/><path d=\"M2 7a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v1.1a2 2 0 0 0 0 3.837V17a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-5.1a2 2 0 0 0 0-3.837Z\"/>","menu":"<line x1=\"4\" x2=\"20\" y1=\"12\" y2=\"12\"/><line x1=\"4\" x2=\"20\" y1=\"6\" y2=\"6\"/><line x1=\"4\" x2=\"20\" y1=\"18\" y2=\"18\"/>","merge":"<path d=\"m8 6 4-4 4 4\"/><path d=\"M12 2v10.3a4 4 0 0 1-1.172 2.872L4 22\"/><path d=\"m20 22-5-5\"/>","message-circle-code":"<path d=\"M10 9.5 8 12l2 2.5\"/><path d=\"m14 9.5 2 2.5-2 2.5\"/><path d=\"M7.9 20A9 9 0 1 0 4 16.1L2 22z\"/>","message-circle-dashed":"<path d=\"M13.5 3.1c-.5 0-1-.1-1.5-.1s-1 .1-1.5.1\"/><path d=\"M19.3 6.8a10.45 10.45 0 0 0-2.1-2.1\"/><path d=\"M20.9 13.5c.1-.5.1-1 .1-1.5s-.1-1-.1-1.5\"/><path d=\"M17.2 19.3a10.45 10.45 0 0 0 2.1-2.1\"/><path d=\"M10.5 20.9c.5.1 1 .1 1.5.1s1-.1 1.5-.1\"/><path d=\"M3.5 17.5 2 22l4.5-1.5\"/><path d=\"M3.1 10.5c0 .5-.1 1-.1 1.5s.1 1 .1 1.5\"/><path d=\"M6.8 4.7a10.45 10.45 0 0 0-2.1 2.1\"/>","message-circle-heart":"<path d=\"M7.9 20A9 9 0 1 0 4 16.1L2 22Z\"/><path d=\"M15.8 9.2a2.5 2.5 0 0 0-3.5 0l-.3.4-.35-.3a2.42 2.42 0 1 0-3.2 3.6l3.6 3.5 3.6-3.5c1.2-1.2 1.1-2.7.2-3.7\"/>","message-circle-more":"<path d=\"M7.9 20A9 9 0 1 0 4 16.1L2 22Z\"/><path d=\"M8 12h.01\"/><path d=\"M12 12h.01\"/><path d=\"M16 12h.01\"/>","message-circle-off":"<path d=\"M20.5 14.9A9 9 0 0 0 9.1 3.5\"/><path d=\"m2 2 20 20\"/><path d=\"M5.6 5.6C3 8.3 2.2 12.5 4 16l-2 6 6-2c3.4 1.8 7.6 1.1 10.3-1.7\"/>","message-circle-plus":"<path d=\"M7.9 20A9 9 0 1 0 4 16.1L2 22Z\"/><path d=\"M8 12h8\"/><path d=\"M12 8v8\"/>","message-circle-question":"<path d=\"M7.9 20A9 9 0 1 0 4 16.1L2 22Z\"/><path d=\"M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3\"/><path d=\"M12 17h.01\"/>","message-circle-reply":"<path d=\"M7.9 20A9 9 0 1 0 4 16.1L2 22Z\"/><path d=\"m10 15-3-3 3-3\"/><path d=\"M7 12h7a2 2 0 0 1 2 2v1\"/>","message-circle-warning":"<path d=\"M7.9 20A9 9 0 1 0 4 16.1L2 22Z\"/><path d=\"M12 8v4\"/><path d=\"M12 16h.01\"/>","message-circle-x":"<path d=\"M7.9 20A9 9 0 1 0 4 16.1L2 22Z\"/><path d=\"m15 9-6 6\"/><path d=\"m9 9 6 6\"/>","message-circle":"<path d=\"M7.9 20A9 9 0 1 0 4 16.1L2 22Z\"/>","message-square-code":"<path d=\"M10 7.5 8 10l2 2.5\"/><path d=\"m14 7.5 2 2.5-2 2.5\"/><path d=\"M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z\"/>","message-square-dashed":"<path d=\"M10 17H7l-4 4v-7\"/><path d=\"M14 17h1\"/><path d=\"M14 3h1\"/><path d=\"M19 3a2 2 0 0 1 2 2\"/><path d=\"M21 14v1a2 2 0 0 1-2 2\"/><path d=\"M21 9v1\"/><path d=\"M3 9v1\"/><path d=\"M5 3a2 2 0 0 0-2 2\"/><path d=\"M9 3h1\"/>","message-square-diff":"<path d=\"m5 19-2 2V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2\"/><path d=\"M9 10h6\"/><path d=\"M12 7v6\"/><path d=\"M9 17h6\"/>","message-square-dot":"<path d=\"M11.7 3H5a2 2 0 0 0-2 2v16l4-4h12a2 2 0 0 0 2-2v-2.7\"/><circle cx=\"18\" cy=\"6\" r=\"3\"/>","message-square-heart":"<path d=\"M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z\"/><path d=\"M14.8 7.5a1.84 1.84 0 0 0-2.6 0l-.2.3-.3-.3a1.84 1.84 0 1 0-2.4 2.8L12 13l2.7-2.7c.9-.9.8-2.1.1-2.8\"/>","message-square-lock":"<path d=\"M19 15v-2a2 2 0 1 0-4 0v2\"/><path d=\"M9 17H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v3.5\"/><rect x=\"13\" y=\"15\" width=\"8\" height=\"5\" rx=\"1\"/>","message-square-more":"<path d=\"M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z\"/><path d=\"M8 10h.01\"/><path d=\"M12 10h.01\"/><path d=\"M16 10h.01\"/>","message-square-off":"<path d=\"M21 15V5a2 2 0 0 0-2-2H9\"/><path d=\"m2 2 20 20\"/><path d=\"M3.6 3.6c-.4.3-.6.8-.6 1.4v16l4-4h10\"/>","message-square-plus":"<path d=\"M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z\"/><path d=\"M12 7v6\"/><path d=\"M9 10h6\"/>","message-square-quote":"<path d=\"M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z\"/><path d=\"M8 12a2 2 0 0 0 2-2V8H8\"/><path d=\"M14 12a2 2 0 0 0 2-2V8h-2\"/>","message-square-reply":"<path d=\"M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z\"/><path d=\"m10 7-3 3 3 3\"/><path d=\"M17 13v-1a2 2 0 0 0-2-2H7\"/>","message-square-share":"<path d=\"M21 12v3a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h7\"/><path d=\"M16 3h5v5\"/><path d=\"m16 8 5-5\"/>","message-square-text":"<path d=\"M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z\"/><path d=\"M13 8H7\"/><path d=\"M17 12H7\"/>","message-square-warning":"<path d=\"M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z\"/><path d=\"M12 7v2\"/><path d=\"M12 13h.01\"/>","message-square-x":"<path d=\"M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z\"/><path d=\"m14.5 7.5-5 5\"/><path d=\"m9.5 7.5 5 5\"/>","message-square":"<path d=\"M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z\"/>","messages-square":"<path d=\"M14 9a2 2 0 0 1-2 2H6l-4 4V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2z\"/><path d=\"M18 9h2a2 2 0 0 1 2 2v11l-4-4h-6a2 2 0 0 1-2-2v-1\"/>","mic-off":"<line x1=\"2\" x2=\"22\" y1=\"2\" y2=\"22\"/><path d=\"M18.89 13.23A7.12 7.12 0 0 0 19 12v-2\"/><path d=\"M5 10v2a7 7 0 0 0 12 5\"/><path d=\"M15 9.34V5a3 3 0 0 0-5.68-1.33\"/><path d=\"M9 9v3a3 3 0 0 0 5.12 2.12\"/><line x1=\"12\" x2=\"12\" y1=\"19\" y2=\"22\"/>","mic-vocal":"<path d=\"m11 7.601-5.994 8.19a1 1 0 0 0 .1 1.298l.817.818a1 1 0 0 0 1.314.087L15.09 12\"/><path d=\"M16.5 21.174C15.5 20.5 14.372 20 13 20c-2.058 0-3.928 2.356-6 2-2.072-.356-2.775-3.369-1.5-4.5\"/><circle cx=\"16\" cy=\"7\" r=\"5\"/>","mic":"<path d=\"M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z\"/><path d=\"M19 10v2a7 7 0 0 1-14 0v-2\"/><line x1=\"12\" x2=\"12\" y1=\"19\" y2=\"22\"/>","microchip":"<path d=\"M18 12h2\"/><path d=\"M18 16h2\"/><path d=\"M18 20h2\"/><path d=\"M18 4h2\"/><path d=\"M18 8h2\"/><path d=\"M4 12h2\"/><path d=\"M4 16h2\"/><path d=\"M4 20h2\"/><path d=\"M4 4h2\"/><path d=\"M4 8h2\"/><path d=\"M8 2a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V4a2 2 0 0 0-2-2h-1.5c-.276 0-.494.227-.562.495a2 2 0 0 1-3.876 0C9.994 2.227 9.776 2 9.5 2z\"/>","microscope":"<path d=\"M6 18h8\"/><path d=\"M3 22h18\"/><path d=\"M14 22a7 7 0 1 0 0-14h-1\"/><path d=\"M9 14h2\"/><path d=\"M9 12a2 2 0 0 1-2-2V6h6v4a2 2 0 0 1-2 2Z\"/><path d=\"M12 6V3a1 1 0 0 0-1-1H9a1 1 0 0 0-1 1v3\"/>","microwave":"<rect width=\"20\" height=\"15\" x=\"2\" y=\"4\" rx=\"2\"/><rect width=\"8\" height=\"7\" x=\"6\" y=\"8\" rx=\"1\"/><path d=\"M18 8v7\"/><path d=\"M6 19v2\"/><path d=\"M18 19v2\"/>","milestone":"<path d=\"M12 13v8\"/><path d=\"M12 3v3\"/><path d=\"M4 6a1 1 0 0 0-1 1v5a1 1 0 0 0 1 1h13a2 2 0 0 0 1.152-.365l3.424-2.317a1 1 0 0 0 0-1.635l-3.424-2.318A2 2 0 0 0 17 6z\"/>","milk-off":"<path d=\"M8 2h8\"/><path d=\"M9 2v1.343M15 2v2.789a4 4 0 0 0 .672 2.219l.656.984a4 4 0 0 1 .672 2.22v1.131M7.8 7.8l-.128.192A4 4 0 0 0 7 10.212V20a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2v-3\"/><path d=\"M7 15a6.47 6.47 0 0 1 5 0 6.472 6.472 0 0 0 3.435.435\"/><line x1=\"2\" x2=\"22\" y1=\"2\" y2=\"22\"/>","milk":"<path d=\"M8 2h8\"/><path d=\"M9 2v2.789a4 4 0 0 1-.672 2.219l-.656.984A4 4 0 0 0 7 10.212V20a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2v-9.789a4 4 0 0 0-.672-2.219l-.656-.984A4 4 0 0 1 15 4.788V2\"/><path d=\"M7 15a6.472 6.472 0 0 1 5 0 6.47 6.47 0 0 0 5 0\"/>","minimize-2":"<polyline points=\"4 14 10 14 10 20\"/><polyline points=\"20 10 14 10 14 4\"/><line x1=\"14\" x2=\"21\" y1=\"10\" y2=\"3\"/><line x1=\"3\" x2=\"10\" y1=\"21\" y2=\"14\"/>","minimize":"<path d=\"M8 3v3a2 2 0 0 1-2 2H3\"/><path d=\"M21 8h-3a2 2 0 0 1-2-2V3\"/><path d=\"M3 16h3a2 2 0 0 1 2 2v3\"/><path d=\"M16 21v-3a2 2 0 0 1 2-2h3\"/>","minus":"<path d=\"M5 12h14\"/>","monitor-check":"<path d=\"m9 10 2 2 4-4\"/><rect width=\"20\" height=\"14\" x=\"2\" y=\"3\" rx=\"2\"/><path d=\"M12 17v4\"/><path d=\"M8 21h8\"/>","monitor-cog":"<path d=\"M12 17v4\"/><path d=\"m15.2 4.9-.9-.4\"/><path d=\"m15.2 7.1-.9.4\"/><path d=\"m16.9 3.2-.4-.9\"/><path d=\"m16.9 8.8-.4.9\"/><path d=\"m19.5 2.3-.4.9\"/><path d=\"m19.5 9.7-.4-.9\"/><path d=\"m21.7 4.5-.9.4\"/><path d=\"m21.7 7.5-.9-.4\"/><path d=\"M22 13v2a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h7\"/><path d=\"M8 21h8\"/><circle cx=\"18\" cy=\"6\" r=\"3\"/>","monitor-dot":"<circle cx=\"19\" cy=\"6\" r=\"3\"/><path d=\"M22 12v3a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h9\"/><path d=\"M12 17v4\"/><path d=\"M8 21h8\"/>","monitor-down":"<path d=\"M12 13V7\"/><path d=\"m15 10-3 3-3-3\"/><rect width=\"20\" height=\"14\" x=\"2\" y=\"3\" rx=\"2\"/><path d=\"M12 17v4\"/><path d=\"M8 21h8\"/>","monitor-off":"<path d=\"M17 17H4a2 2 0 0 1-2-2V5c0-1.5 1-2 1-2\"/><path d=\"M22 15V5a2 2 0 0 0-2-2H9\"/><path d=\"M8 21h8\"/><path d=\"M12 17v4\"/><path d=\"m2 2 20 20\"/>","monitor-pause":"<path d=\"M10 13V7\"/><path d=\"M14 13V7\"/><rect width=\"20\" height=\"14\" x=\"2\" y=\"3\" rx=\"2\"/><path d=\"M12 17v4\"/><path d=\"M8 21h8\"/>","monitor-play":"<path d=\"M10 7.75a.75.75 0 0 1 1.142-.638l3.664 2.249a.75.75 0 0 1 0 1.278l-3.664 2.25a.75.75 0 0 1-1.142-.64z\"/><path d=\"M12 17v4\"/><path d=\"M8 21h8\"/><rect x=\"2\" y=\"3\" width=\"20\" height=\"14\" rx=\"2\"/>","monitor-smartphone":"<path d=\"M18 8V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h8\"/><path d=\"M10 19v-3.96 3.15\"/><path d=\"M7 19h5\"/><rect width=\"6\" height=\"10\" x=\"16\" y=\"12\" rx=\"2\"/>","monitor-speaker":"<path d=\"M5.5 20H8\"/><path d=\"M17 9h.01\"/><rect width=\"10\" height=\"16\" x=\"12\" y=\"4\" rx=\"2\"/><path d=\"M8 6H4a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h4\"/><circle cx=\"17\" cy=\"15\" r=\"1\"/>","monitor-stop":"<path d=\"M12 17v4\"/><path d=\"M8 21h8\"/><rect x=\"2\" y=\"3\" width=\"20\" height=\"14\" rx=\"2\"/><rect x=\"9\" y=\"7\" width=\"6\" height=\"6\" rx=\"1\"/>","monitor-up":"<path d=\"m9 10 3-3 3 3\"/><path d=\"M12 13V7\"/><rect width=\"20\" height=\"14\" x=\"2\" y=\"3\" rx=\"2\"/><path d=\"M12 17v4\"/><path d=\"M8 21h8\"/>","monitor-x":"<path d=\"m14.5 12.5-5-5\"/><path d=\"m9.5 12.5 5-5\"/><rect width=\"20\" height=\"14\" x=\"2\" y=\"3\" rx=\"2\"/><path d=\"M12 17v4\"/><path d=\"M8 21h8\"/>","monitor":"<rect width=\"20\" height=\"14\" x=\"2\" y=\"3\" rx=\"2\"/><line x1=\"8\" x2=\"16\" y1=\"21\" y2=\"21\"/><line x1=\"12\" x2=\"12\" y1=\"17\" y2=\"21\"/>","moon-star":"<path d=\"M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9\"/><path d=\"M20 3v4\"/><path d=\"M22 5h-4\"/>","moon":"<path d=\"M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z\"/>","mountain-snow":"<path d=\"m8 3 4 8 5-5 5 15H2L8 3z\"/><path d=\"M4.14 15.08c2.62-1.57 5.24-1.43 7.86.42 2.74 1.94 5.49 2 8.23.19\"/>","mountain":"<path d=\"m8 3 4 8 5-5 5 15H2L8 3z\"/>","mouse-off":"<path d=\"M12 6v.343\"/><path d=\"M18.218 18.218A7 7 0 0 1 5 15V9a7 7 0 0 1 .782-3.218\"/><path d=\"M19 13.343V9A7 7 0 0 0 8.56 2.902\"/><path d=\"M22 22 2 2\"/>","mouse-pointer-2":"<path d=\"M4.037 4.688a.495.495 0 0 1 .651-.651l16 6.5a.5.5 0 0 1-.063.947l-6.124 1.58a2 2 0 0 0-1.438 1.435l-1.579 6.126a.5.5 0 0 1-.947.063z\"/>","mouse-pointer-ban":"<path d=\"M2.034 2.681a.498.498 0 0 1 .647-.647l9 3.5a.5.5 0 0 1-.033.944L8.204 7.545a1 1 0 0 0-.66.66l-1.066 3.443a.5.5 0 0 1-.944.033z\"/><circle cx=\"16\" cy=\"16\" r=\"6\"/><path d=\"m11.8 11.8 8.4 8.4\"/>","mouse-pointer-click":"<path d=\"M14 4.1 12 6\"/><path d=\"m5.1 8-2.9-.8\"/><path d=\"m6 12-1.9 2\"/><path d=\"M7.2 2.2 8 5.1\"/><path d=\"M9.037 9.69a.498.498 0 0 1 .653-.653l11 4.5a.5.5 0 0 1-.074.949l-4.349 1.041a1 1 0 0 0-.74.739l-1.04 4.35a.5.5 0 0 1-.95.074z\"/>","mouse-pointer":"<path d=\"M12.586 12.586 19 19\"/><path d=\"M3.688 3.037a.497.497 0 0 0-.651.651l6.5 15.999a.501.501 0 0 0 .947-.062l1.569-6.083a2 2 0 0 1 1.448-1.479l6.124-1.579a.5.5 0 0 0 .063-.947z\"/>","mouse":"<rect x=\"5\" y=\"2\" width=\"14\" height=\"20\" rx=\"7\"/><path d=\"M12 6v4\"/>","move-3d":"<path d=\"M5 3v16h16\"/><path d=\"m5 19 6-6\"/><path d=\"m2 6 3-3 3 3\"/><path d=\"m18 16 3 3-3 3\"/>","move-diagonal-2":"<path d=\"M19 13v6h-6\"/><path d=\"M5 11V5h6\"/><path d=\"m5 5 14 14\"/>","move-diagonal":"<path d=\"M11 19H5v-6\"/><path d=\"M13 5h6v6\"/><path d=\"M19 5 5 19\"/>","move-down-left":"<path d=\"M11 19H5V13\"/><path d=\"M19 5L5 19\"/>","move-down-right":"<path d=\"M19 13V19H13\"/><path d=\"M5 5L19 19\"/>","move-down":"<path d=\"M8 18L12 22L16 18\"/><path d=\"M12 2V22\"/>","move-horizontal":"<path d=\"m18 8 4 4-4 4\"/><path d=\"M2 12h20\"/><path d=\"m6 8-4 4 4 4\"/>","move-left":"<path d=\"M6 8L2 12L6 16\"/><path d=\"M2 12H22\"/>","move-right":"<path d=\"M18 8L22 12L18 16\"/><path d=\"M2 12H22\"/>","move-up-left":"<path d=\"M5 11V5H11\"/><path d=\"M5 5L19 19\"/>","move-up-right":"<path d=\"M13 5H19V11\"/><path d=\"M19 5L5 19\"/>","move-up":"<path d=\"M8 6L12 2L16 6\"/><path d=\"M12 2V22\"/>","move-vertical":"<path d=\"M12 2v20\"/><path d=\"m8 18 4 4 4-4\"/><path d=\"m8 6 4-4 4 4\"/>","move":"<path d=\"M12 2v20\"/><path d=\"m15 19-3 3-3-3\"/><path d=\"m19 9 3 3-3 3\"/><path d=\"M2 12h20\"/><path d=\"m5 9-3 3 3 3\"/><path d=\"m9 5 3-3 3 3\"/>","music-2":"<circle cx=\"8\" cy=\"18\" r=\"4\"/><path d=\"M12 18V2l7 4\"/>","music-3":"<circle cx=\"12\" cy=\"18\" r=\"4\"/><path d=\"M16 18V2\"/>","music-4":"<path d=\"M9 18V5l12-2v13\"/><path d=\"m9 9 12-2\"/><circle cx=\"6\" cy=\"18\" r=\"3\"/><circle cx=\"18\" cy=\"16\" r=\"3\"/>","music":"<path d=\"M9 18V5l12-2v13\"/><circle cx=\"6\" cy=\"18\" r=\"3\"/><circle cx=\"18\" cy=\"16\" r=\"3\"/>","navigation-2-off":"<path d=\"M9.31 9.31 5 21l7-4 7 4-1.17-3.17\"/><path d=\"M14.53 8.88 12 2l-1.17 3.17\"/><line x1=\"2\" x2=\"22\" y1=\"2\" y2=\"22\"/>","navigation-2":"<polygon points=\"12 2 19 21 12 17 5 21 12 2\"/>","navigation-off":"<path d=\"M8.43 8.43 3 11l8 2 2 8 2.57-5.43\"/><path d=\"M17.39 11.73 22 2l-9.73 4.61\"/><line x1=\"2\" x2=\"22\" y1=\"2\" y2=\"22\"/>","navigation":"<polygon points=\"3 11 22 2 13 21 11 13 3 11\"/>","network":"<rect x=\"16\" y=\"16\" width=\"6\" height=\"6\" rx=\"1\"/><rect x=\"2\" y=\"16\" width=\"6\" height=\"6\" rx=\"1\"/><rect x=\"9\" y=\"2\" width=\"6\" height=\"6\" rx=\"1\"/><path d=\"M5 16v-3a1 1 0 0 1 1-1h12a1 1 0 0 1 1 1v3\"/><path d=\"M12 12V8\"/>","newspaper":"<path d=\"M4 22h16a2 2 0 0 0 2-2V4a2 2 0 0 0-2-2H8a2 2 0 0 0-2 2v16a2 2 0 0 1-2 2Zm0 0a2 2 0 0 1-2-2v-9c0-1.1.9-2 2-2h2\"/><path d=\"M18 14h-8\"/><path d=\"M15 18h-5\"/><path d=\"M10 6h8v4h-8V6Z\"/>","nfc":"<path d=\"M6 8.32a7.43 7.43 0 0 1 0 7.36\"/><path d=\"M9.46 6.21a11.76 11.76 0 0 1 0 11.58\"/><path d=\"M12.91 4.1a15.91 15.91 0 0 1 .01 15.8\"/><path d=\"M16.37 2a20.16 20.16 0 0 1 0 20\"/>","notebook-pen":"<path d=\"M13.4 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7.4\"/><path d=\"M2 6h4\"/><path d=\"M2 10h4\"/><path d=\"M2 14h4\"/><path d=\"M2 18h4\"/><path d=\"M21.378 5.626a1 1 0 1 0-3.004-3.004l-5.01 5.012a2 2 0 0 0-.506.854l-.837 2.87a.5.5 0 0 0 .62.62l2.87-.837a2 2 0 0 0 .854-.506z\"/>","notebook-tabs":"<path d=\"M2 6h4\"/><path d=\"M2 10h4\"/><path d=\"M2 14h4\"/><path d=\"M2 18h4\"/><rect width=\"16\" height=\"20\" x=\"4\" y=\"2\" rx=\"2\"/><path d=\"M15 2v20\"/><path d=\"M15 7h5\"/><path d=\"M15 12h5\"/><path d=\"M15 17h5\"/>","notebook-text":"<path d=\"M2 6h4\"/><path d=\"M2 10h4\"/><path d=\"M2 14h4\"/><path d=\"M2 18h4\"/><rect width=\"16\" height=\"20\" x=\"4\" y=\"2\" rx=\"2\"/><path d=\"M9.5 8h5\"/><path d=\"M9.5 12H16\"/><path d=\"M9.5 16H14\"/>","notebook":"<path d=\"M2 6h4\"/><path d=\"M2 10h4\"/><path d=\"M2 14h4\"/><path d=\"M2 18h4\"/><rect width=\"16\" height=\"20\" x=\"4\" y=\"2\" rx=\"2\"/><path d=\"M16 2v20\"/>","notepad-text-dashed":"<path d=\"M8 2v4\"/><path d=\"M12 2v4\"/><path d=\"M16 2v4\"/><path d=\"M16 4h2a2 2 0 0 1 2 2v2\"/><path d=\"M20 12v2\"/><path d=\"M20 18v2a2 2 0 0 1-2 2h-1\"/><path d=\"M13 22h-2\"/><path d=\"M7 22H6a2 2 0 0 1-2-2v-2\"/><path d=\"M4 14v-2\"/><path d=\"M4 8V6a2 2 0 0 1 2-2h2\"/><path d=\"M8 10h6\"/><path d=\"M8 14h8\"/><path d=\"M8 18h5\"/>","notepad-text":"<path d=\"M8 2v4\"/><path d=\"M12 2v4\"/><path d=\"M16 2v4\"/><rect width=\"16\" height=\"18\" x=\"4\" y=\"4\" rx=\"2\"/><path d=\"M8 10h6\"/><path d=\"M8 14h8\"/><path d=\"M8 18h5\"/>","nut-off":"<path d=\"M12 4V2\"/><path d=\"M5 10v4a7.004 7.004 0 0 0 5.277 6.787c.412.104.802.292 1.102.592L12 22l.621-.621c.3-.3.69-.488 1.102-.592a7.01 7.01 0 0 0 4.125-2.939\"/><path d=\"M19 10v3.343\"/><path d=\"M12 12c-1.349-.573-1.905-1.005-2.5-2-.546.902-1.048 1.353-2.5 2-1.018-.644-1.46-1.08-2-2-1.028.71-1.69.918-3 1 1.081-1.048 1.757-2.03 2-3 .194-.776.84-1.551 1.79-2.21m11.654 5.997c.887-.457 1.28-.891 1.556-1.787 1.032.916 1.683 1.157 3 1-1.297-1.036-1.758-2.03-2-3-.5-2-4-4-8-4-.74 0-1.461.068-2.15.192\"/><line x1=\"2\" x2=\"22\" y1=\"2\" y2=\"22\"/>","nut":"<path d=\"M12 4V2\"/><path d=\"M5 10v4a7.004 7.004 0 0 0 5.277 6.787c.412.104.802.292 1.102.592L12 22l.621-.621c.3-.3.69-.488 1.102-.592A7.003 7.003 0 0 0 19 14v-4\"/><path d=\"M12 4C8 4 4.5 6 4 8c-.243.97-.919 1.952-2 3 1.31-.082 1.972-.29 3-1 .54.92.982 1.356 2 2 1.452-.647 1.954-1.098 2.5-2 .595.995 1.151 1.427 2.5 2 1.31-.621 1.862-1.058 2.5-2 .629.977 1.162 1.423 2.5 2 1.209-.548 1.68-.967 2-2 1.032.916 1.683 1.157 3 1-1.297-1.036-1.758-2.03-2-3-.5-2-4-4-8-4Z\"/>","octagon-alert":"<path d=\"M12 16h.01\"/><path d=\"M12 8v4\"/><path d=\"M15.312 2a2 2 0 0 1 1.414.586l4.688 4.688A2 2 0 0 1 22 8.688v6.624a2 2 0 0 1-.586 1.414l-4.688 4.688a2 2 0 0 1-1.414.586H8.688a2 2 0 0 1-1.414-.586l-4.688-4.688A2 2 0 0 1 2 15.312V8.688a2 2 0 0 1 .586-1.414l4.688-4.688A2 2 0 0 1 8.688 2z\"/>","octagon-minus":"<path d=\"M2.586 16.726A2 2 0 0 1 2 15.312V8.688a2 2 0 0 1 .586-1.414l4.688-4.688A2 2 0 0 1 8.688 2h6.624a2 2 0 0 1 1.414.586l4.688 4.688A2 2 0 0 1 22 8.688v6.624a2 2 0 0 1-.586 1.414l-4.688 4.688a2 2 0 0 1-1.414.586H8.688a2 2 0 0 1-1.414-.586z\"/><path d=\"M8 12h8\"/>","octagon-pause":"<path d=\"M10 15V9\"/><path d=\"M14 15V9\"/><path d=\"M2.586 16.726A2 2 0 0 1 2 15.312V8.688a2 2 0 0 1 .586-1.414l4.688-4.688A2 2 0 0 1 8.688 2h6.624a2 2 0 0 1 1.414.586l4.688 4.688A2 2 0 0 1 22 8.688v6.624a2 2 0 0 1-.586 1.414l-4.688 4.688a2 2 0 0 1-1.414.586H8.688a2 2 0 0 1-1.414-.586z\"/>","octagon-x":"<path d=\"m15 9-6 6\"/><path d=\"M2.586 16.726A2 2 0 0 1 2 15.312V8.688a2 2 0 0 1 .586-1.414l4.688-4.688A2 2 0 0 1 8.688 2h6.624a2 2 0 0 1 1.414.586l4.688 4.688A2 2 0 0 1 22 8.688v6.624a2 2 0 0 1-.586 1.414l-4.688 4.688a2 2 0 0 1-1.414.586H8.688a2 2 0 0 1-1.414-.586z\"/><path d=\"m9 9 6 6\"/>","octagon":"<path d=\"M2.586 16.726A2 2 0 0 1 2 15.312V8.688a2 2 0 0 1 .586-1.414l4.688-4.688A2 2 0 0 1 8.688 2h6.624a2 2 0 0 1 1.414.586l4.688 4.688A2 2 0 0 1 22 8.688v6.624a2 2 0 0 1-.586 1.414l-4.688 4.688a2 2 0 0 1-1.414.586H8.688a2 2 0 0 1-1.414-.586z\"/>","omega":"<path d=\"M3 20h4.5a.5.5 0 0 0 .5-.5v-.282a.52.52 0 0 0-.247-.437 8 8 0 1 1 8.494-.001.52.52 0 0 0-.247.438v.282a.5.5 0 0 0 .5.5H21\"/>","option":"<path d=\"M3 3h6l6 18h6\"/><path d=\"M14 3h7\"/>","orbit":"<circle cx=\"12\" cy=\"12\" r=\"3\"/><circle cx=\"19\" cy=\"5\" r=\"2\"/><circle cx=\"5\" cy=\"19\" r=\"2\"/><path d=\"M10.4 21.9a10 10 0 0 0 9.941-15.416\"/><path d=\"M13.5 2.1a10 10 0 0 0-9.841 15.416\"/>","origami":"<path d=\"M12 12V4a1 1 0 0 1 1-1h6.297a1 1 0 0 1 .651 1.759l-4.696 4.025\"/><path d=\"m12 21-7.414-7.414A2 2 0 0 1 4 12.172V6.415a1.002 1.002 0 0 1 1.707-.707L20 20.009\"/><path d=\"m12.214 3.381 8.414 14.966a1 1 0 0 1-.167 1.199l-1.168 1.163a1 1 0 0 1-.706.291H6.351a1 1 0 0 1-.625-.219L3.25 18.8a1 1 0 0 1 .631-1.781l4.165.027\"/>","package-2":"<path d=\"M3 9h18v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V9Z\"/><path d=\"m3 9 2.45-4.9A2 2 0 0 1 7.24 3h9.52a2 2 0 0 1 1.8 1.1L21 9\"/><path d=\"M12 3v6\"/>","package-check":"<path d=\"m16 16 2 2 4-4\"/><path d=\"M21 10V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l2-1.14\"/><path d=\"m7.5 4.27 9 5.15\"/><polyline points=\"3.29 7 12 12 20.71 7\"/><line x1=\"12\" x2=\"12\" y1=\"22\" y2=\"12\"/>","package-minus":"<path d=\"M16 16h6\"/><path d=\"M21 10V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l2-1.14\"/><path d=\"m7.5 4.27 9 5.15\"/><polyline points=\"3.29 7 12 12 20.71 7\"/><line x1=\"12\" x2=\"12\" y1=\"22\" y2=\"12\"/>","package-open":"<path d=\"M12 22v-9\"/><path d=\"M15.17 2.21a1.67 1.67 0 0 1 1.63 0L21 4.57a1.93 1.93 0 0 1 0 3.36L8.82 14.79a1.655 1.655 0 0 1-1.64 0L3 12.43a1.93 1.93 0 0 1 0-3.36z\"/><path d=\"M20 13v3.87a2.06 2.06 0 0 1-1.11 1.83l-6 3.08a1.93 1.93 0 0 1-1.78 0l-6-3.08A2.06 2.06 0 0 1 4 16.87V13\"/><path d=\"M21 12.43a1.93 1.93 0 0 0 0-3.36L8.83 2.2a1.64 1.64 0 0 0-1.63 0L3 4.57a1.93 1.93 0 0 0 0 3.36l12.18 6.86a1.636 1.636 0 0 0 1.63 0z\"/>","package-plus":"<path d=\"M16 16h6\"/><path d=\"M19 13v6\"/><path d=\"M21 10V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l2-1.14\"/><path d=\"m7.5 4.27 9 5.15\"/><polyline points=\"3.29 7 12 12 20.71 7\"/><line x1=\"12\" x2=\"12\" y1=\"22\" y2=\"12\"/>","package-search":"<path d=\"M21 10V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l2-1.14\"/><path d=\"m7.5 4.27 9 5.15\"/><polyline points=\"3.29 7 12 12 20.71 7\"/><line x1=\"12\" x2=\"12\" y1=\"22\" y2=\"12\"/><circle cx=\"18.5\" cy=\"15.5\" r=\"2.5\"/><path d=\"M20.27 17.27 22 19\"/>","package-x":"<path d=\"M21 10V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l2-1.14\"/><path d=\"m7.5 4.27 9 5.15\"/><polyline points=\"3.29 7 12 12 20.71 7\"/><line x1=\"12\" x2=\"12\" y1=\"22\" y2=\"12\"/><path d=\"m17 13 5 5m-5 0 5-5\"/>","package":"<path d=\"M11 21.73a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73z\"/><path d=\"M12 22V12\"/><path d=\"m3.3 7 7.703 4.734a2 2 0 0 0 1.994 0L20.7 7\"/><path d=\"m7.5 4.27 9 5.15\"/>","paint-bucket":"<path d=\"m19 11-8-8-8.6 8.6a2 2 0 0 0 0 2.8l5.2 5.2c.8.8 2 .8 2.8 0L19 11Z\"/><path d=\"m5 2 5 5\"/><path d=\"M2 13h15\"/><path d=\"M22 20a2 2 0 1 1-4 0c0-1.6 1.7-2.4 2-4 .3 1.6 2 2.4 2 4Z\"/>","paint-roller":"<rect width=\"16\" height=\"6\" x=\"2\" y=\"2\" rx=\"2\"/><path d=\"M10 16v-2a2 2 0 0 1 2-2h8a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2\"/><rect width=\"4\" height=\"6\" x=\"8\" y=\"16\" rx=\"1\"/>","paintbrush-vertical":"<path d=\"M10 2v2\"/><path d=\"M14 2v4\"/><path d=\"M17 2a1 1 0 0 1 1 1v9H6V3a1 1 0 0 1 1-1z\"/><path d=\"M6 12a1 1 0 0 0-1 1v1a2 2 0 0 0 2 2h2a1 1 0 0 1 1 1v2.9a2 2 0 1 0 4 0V17a1 1 0 0 1 1-1h2a2 2 0 0 0 2-2v-1a1 1 0 0 0-1-1\"/>","paintbrush":"<path d=\"m14.622 17.897-10.68-2.913\"/><path d=\"M18.376 2.622a1 1 0 1 1 3.002 3.002L17.36 9.643a.5.5 0 0 0 0 .707l.944.944a2.41 2.41 0 0 1 0 3.408l-.944.944a.5.5 0 0 1-.707 0L8.354 7.348a.5.5 0 0 1 0-.707l.944-.944a2.41 2.41 0 0 1 3.408 0l.944.944a.5.5 0 0 0 .707 0z\"/><path d=\"M9 8c-1.804 2.71-3.97 3.46-6.583 3.948a.507.507 0 0 0-.302.819l7.32 8.883a1 1 0 0 0 1.185.204C12.735 20.405 16 16.792 16 15\"/>","palette":"<circle cx=\"13.5\" cy=\"6.5\" r=\".5\" fill=\"currentColor\"/><circle cx=\"17.5\" cy=\"10.5\" r=\".5\" fill=\"currentColor\"/><circle cx=\"8.5\" cy=\"7.5\" r=\".5\" fill=\"currentColor\"/><circle cx=\"6.5\" cy=\"12.5\" r=\".5\" fill=\"currentColor\"/><path d=\"M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.926 0 1.648-.746 1.648-1.688 0-.437-.18-.835-.437-1.125-.29-.289-.438-.652-.438-1.125a1.64 1.64 0 0 1 1.668-1.668h1.996c3.051 0 5.555-2.503 5.555-5.554C21.965 6.012 17.461 2 12 2z\"/>","panel-bottom-close":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"M3 15h18\"/><path d=\"m15 8-3 3-3-3\"/>","panel-bottom-dashed":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"M14 15h1\"/><path d=\"M19 15h2\"/><path d=\"M3 15h2\"/><path d=\"M9 15h1\"/>","panel-bottom-open":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"M3 15h18\"/><path d=\"m9 10 3-3 3 3\"/>","panel-bottom":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"M3 15h18\"/>","panel-left-close":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"M9 3v18\"/><path d=\"m16 15-3-3 3-3\"/>","panel-left-dashed":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"M9 14v1\"/><path d=\"M9 19v2\"/><path d=\"M9 3v2\"/><path d=\"M9 9v1\"/>","panel-left-open":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"M9 3v18\"/><path d=\"m14 9 3 3-3 3\"/>","panel-left":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"M9 3v18\"/>","panel-right-close":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"M15 3v18\"/><path d=\"m8 9 3 3-3 3\"/>","panel-right-dashed":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"M15 14v1\"/><path d=\"M15 19v2\"/><path d=\"M15 3v2\"/><path d=\"M15 9v1\"/>","panel-right-open":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"M15 3v18\"/><path d=\"m10 15-3-3 3-3\"/>","panel-right":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"M15 3v18\"/>","panel-top-close":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"M3 9h18\"/><path d=\"m9 16 3-3 3 3\"/>","panel-top-dashed":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"M14 9h1\"/><path d=\"M19 9h2\"/><path d=\"M3 9h2\"/><path d=\"M9 9h1\"/>","panel-top-open":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"M3 9h18\"/><path d=\"m15 14-3 3-3-3\"/>","panel-top":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"M3 9h18\"/>","panels-left-bottom":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"M9 3v18\"/><path d=\"M9 15h12\"/>","panels-right-bottom":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"M3 15h12\"/><path d=\"M15 3v18\"/>","panels-top-left":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"M3 9h18\"/><path d=\"M9 21V9\"/>","paperclip":"<path d=\"m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48\"/>","parentheses":"<path d=\"M8 21s-4-3-4-9 4-9 4-9\"/><path d=\"M16 3s4 3 4 9-4 9-4 9\"/>","parking-meter":"<path d=\"M11 15h2\"/><path d=\"M12 12v3\"/><path d=\"M12 19v3\"/><path d=\"M15.282 19a1 1 0 0 0 .948-.68l2.37-6.988a7 7 0 1 0-13.2 0l2.37 6.988a1 1 0 0 0 .948.68z\"/><path d=\"M9 9a3 3 0 1 1 6 0\"/>","party-popper":"<path d=\"M5.8 11.3 2 22l10.7-3.79\"/><path d=\"M4 3h.01\"/><path d=\"M22 8h.01\"/><path d=\"M15 2h.01\"/><path d=\"M22 20h.01\"/><path d=\"m22 2-2.24.75a2.9 2.9 0 0 0-1.96 3.12c.1.86-.57 1.63-1.45 1.63h-.38c-.86 0-1.6.6-1.76 1.44L14 10\"/><path d=\"m22 13-.82-.33c-.86-.34-1.82.2-1.98 1.11c-.11.7-.72 1.22-1.43 1.22H17\"/><path d=\"m11 2 .33.82c.34.86-.2 1.82-1.11 1.98C9.52 4.9 9 5.52 9 6.23V7\"/><path d=\"M11 13c1.93 1.93 2.83 4.17 2 5-.83.83-3.07-.07-5-2-1.93-1.93-2.83-4.17-2-5 .83-.83 3.07.07 5 2Z\"/>","pause":"<rect x=\"14\" y=\"4\" width=\"4\" height=\"16\" rx=\"1\"/><rect x=\"6\" y=\"4\" width=\"4\" height=\"16\" rx=\"1\"/>","paw-print":"<circle cx=\"11\" cy=\"4\" r=\"2\"/><circle cx=\"18\" cy=\"8\" r=\"2\"/><circle cx=\"20\" cy=\"16\" r=\"2\"/><path d=\"M9 10a5 5 0 0 1 5 5v3.5a3.5 3.5 0 0 1-6.84 1.045Q6.52 17.48 4.46 16.84A3.5 3.5 0 0 1 5.5 10Z\"/>","pc-case":"<rect width=\"14\" height=\"20\" x=\"5\" y=\"2\" rx=\"2\"/><path d=\"M15 14h.01\"/><path d=\"M9 6h6\"/><path d=\"M9 10h6\"/>","pen-line":"<path d=\"M12 20h9\"/><path d=\"M16.376 3.622a1 1 0 0 1 3.002 3.002L7.368 18.635a2 2 0 0 1-.855.506l-2.872.838a.5.5 0 0 1-.62-.62l.838-2.872a2 2 0 0 1 .506-.854z\"/>","pen-off":"<path d=\"m10 10-6.157 6.162a2 2 0 0 0-.5.833l-1.322 4.36a.5.5 0 0 0 .622.624l4.358-1.323a2 2 0 0 0 .83-.5L14 13.982\"/><path d=\"m12.829 7.172 4.359-4.346a1 1 0 1 1 3.986 3.986l-4.353 4.353\"/><path d=\"m2 2 20 20\"/>","pen-tool":"<path d=\"M15.707 21.293a1 1 0 0 1-1.414 0l-1.586-1.586a1 1 0 0 1 0-1.414l5.586-5.586a1 1 0 0 1 1.414 0l1.586 1.586a1 1 0 0 1 0 1.414z\"/><path d=\"m18 13-1.375-6.874a1 1 0 0 0-.746-.776L3.235 2.028a1 1 0 0 0-1.207 1.207L5.35 15.879a1 1 0 0 0 .776.746L13 18\"/><path d=\"m2.3 2.3 7.286 7.286\"/><circle cx=\"11\" cy=\"11\" r=\"2\"/>","pen":"<path d=\"M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z\"/>","pencil-line":"<path d=\"M12 20h9\"/><path d=\"M16.376 3.622a1 1 0 0 1 3.002 3.002L7.368 18.635a2 2 0 0 1-.855.506l-2.872.838a.5.5 0 0 1-.62-.62l.838-2.872a2 2 0 0 1 .506-.854z\"/><path d=\"m15 5 3 3\"/>","pencil-off":"<path d=\"m10 10-6.157 6.162a2 2 0 0 0-.5.833l-1.322 4.36a.5.5 0 0 0 .622.624l4.358-1.323a2 2 0 0 0 .83-.5L14 13.982\"/><path d=\"m12.829 7.172 4.359-4.346a1 1 0 1 1 3.986 3.986l-4.353 4.353\"/><path d=\"m15 5 4 4\"/><path d=\"m2 2 20 20\"/>","pencil-ruler":"<path d=\"M13 7 8.7 2.7a2.41 2.41 0 0 0-3.4 0L2.7 5.3a2.41 2.41 0 0 0 0 3.4L7 13\"/><path d=\"m8 6 2-2\"/><path d=\"m18 16 2-2\"/><path d=\"m17 11 4.3 4.3c.94.94.94 2.46 0 3.4l-2.6 2.6c-.94.94-2.46.94-3.4 0L11 17\"/><path d=\"M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z\"/><path d=\"m15 5 4 4\"/>","pencil":"<path d=\"M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z\"/><path d=\"m15 5 4 4\"/>","pentagon":"<path d=\"M10.83 2.38a2 2 0 0 1 2.34 0l8 5.74a2 2 0 0 1 .73 2.25l-3.04 9.26a2 2 0 0 1-1.9 1.37H7.04a2 2 0 0 1-1.9-1.37L2.1 10.37a2 2 0 0 1 .73-2.25z\"/>","percent":"<line x1=\"19\" x2=\"5\" y1=\"5\" y2=\"19\"/><circle cx=\"6.5\" cy=\"6.5\" r=\"2.5\"/><circle cx=\"17.5\" cy=\"17.5\" r=\"2.5\"/>","person-standing":"<circle cx=\"12\" cy=\"5\" r=\"1\"/><path d=\"m9 20 3-6 3 6\"/><path d=\"m6 8 6 2 6-2\"/><path d=\"M12 10v4\"/>","philippine-peso":"<path d=\"M20 11H4\"/><path d=\"M20 7H4\"/><path d=\"M7 21V4a1 1 0 0 1 1-1h4a1 1 0 0 1 0 12H7\"/>","phone-call":"<path d=\"M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z\"/><path d=\"M14.05 2a9 9 0 0 1 8 7.94\"/><path d=\"M14.05 6A5 5 0 0 1 18 10\"/>","phone-forwarded":"<polyline points=\"18 2 22 6 18 10\"/><line x1=\"14\" x2=\"22\" y1=\"6\" y2=\"6\"/><path d=\"M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z\"/>","phone-incoming":"<polyline points=\"16 2 16 8 22 8\"/><line x1=\"22\" x2=\"16\" y1=\"2\" y2=\"8\"/><path d=\"M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z\"/>","phone-missed":"<line x1=\"22\" x2=\"16\" y1=\"2\" y2=\"8\"/><line x1=\"16\" x2=\"22\" y1=\"2\" y2=\"8\"/><path d=\"M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z\"/>","phone-off":"<path d=\"M10.68 13.31a16 16 0 0 0 3.41 2.6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7 2 2 0 0 1 1.72 2v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.42 19.42 0 0 1-3.33-2.67m-2.67-3.34a19.79 19.79 0 0 1-3.07-8.63A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91\"/><line x1=\"22\" x2=\"2\" y1=\"2\" y2=\"22\"/>","phone-outgoing":"<polyline points=\"22 8 22 2 16 2\"/><line x1=\"16\" x2=\"22\" y1=\"8\" y2=\"2\"/><path d=\"M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z\"/>","phone":"<path d=\"M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z\"/>","pi":"<line x1=\"9\" x2=\"9\" y1=\"4\" y2=\"20\"/><path d=\"M4 7c0-1.7 1.3-3 3-3h13\"/><path d=\"M18 20c-1.7 0-3-1.3-3-3V4\"/>","piano":"<path d=\"M18.5 8c-1.4 0-2.6-.8-3.2-2A6.87 6.87 0 0 0 2 9v11a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-8.5C22 9.6 20.4 8 18.5 8\"/><path d=\"M2 14h20\"/><path d=\"M6 14v4\"/><path d=\"M10 14v4\"/><path d=\"M14 14v4\"/><path d=\"M18 14v4\"/>","pickaxe":"<path d=\"M14.531 12.469 6.619 20.38a1 1 0 1 1-3-3l7.912-7.912\"/><path d=\"M15.686 4.314A12.5 12.5 0 0 0 5.461 2.958 1 1 0 0 0 5.58 4.71a22 22 0 0 1 6.318 3.393\"/><path d=\"M17.7 3.7a1 1 0 0 0-1.4 0l-4.6 4.6a1 1 0 0 0 0 1.4l2.6 2.6a1 1 0 0 0 1.4 0l4.6-4.6a1 1 0 0 0 0-1.4z\"/><path d=\"M19.686 8.314a12.501 12.501 0 0 1 1.356 10.225 1 1 0 0 1-1.751-.119 22 22 0 0 0-3.393-6.319\"/>","picture-in-picture-2":"<path d=\"M21 9V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v10c0 1.1.9 2 2 2h4\"/><rect width=\"10\" height=\"7\" x=\"12\" y=\"13\" rx=\"2\"/>","picture-in-picture":"<path d=\"M8 4.5v5H3m-1-6 6 6m13 0v-3c0-1.16-.84-2-2-2h-7m-9 9v2c0 1.05.95 2 2 2h3\"/><rect width=\"10\" height=\"7\" x=\"12\" y=\"13.5\" ry=\"2\"/>","piggy-bank":"<path d=\"M19 5c-1.5 0-2.8 1.4-3 2-3.5-1.5-11-.3-11 5 0 1.8 0 3 2 4.5V20h4v-2h3v2h4v-4c1-.5 1.7-1 2-2h2v-4h-2c0-1-.5-1.5-1-2V5z\"/><path d=\"M2 9v1c0 1.1.9 2 2 2h1\"/><path d=\"M16 11h.01\"/>","pilcrow-left":"<path d=\"M14 3v11\"/><path d=\"M14 9h-3a3 3 0 0 1 0-6h9\"/><path d=\"M18 3v11\"/><path d=\"M22 18H2l4-4\"/><path d=\"m6 22-4-4\"/>","pilcrow-right":"<path d=\"M10 3v11\"/><path d=\"M10 9H7a1 1 0 0 1 0-6h8\"/><path d=\"M14 3v11\"/><path d=\"m18 14 4 4H2\"/><path d=\"m22 18-4 4\"/>","pilcrow":"<path d=\"M13 4v16\"/><path d=\"M17 4v16\"/><path d=\"M19 4H9.5a4.5 4.5 0 0 0 0 9H13\"/>","pill-bottle":"<path d=\"M18 11h-4a1 1 0 0 0-1 1v5a1 1 0 0 0 1 1h4\"/><path d=\"M6 7v13a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V7\"/><rect width=\"16\" height=\"5\" x=\"4\" y=\"2\" rx=\"1\"/>","pill":"<path d=\"m10.5 20.5 10-10a4.95 4.95 0 1 0-7-7l-10 10a4.95 4.95 0 1 0 7 7Z\"/><path d=\"m8.5 8.5 7 7\"/>","pin-off":"<path d=\"M12 17v5\"/><path d=\"M15 9.34V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H7.89\"/><path d=\"m2 2 20 20\"/><path d=\"M9 9v1.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h11\"/>","pin":"<path d=\"M12 17v5\"/><path d=\"M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z\"/>","pipette":"<path d=\"m2 22 1-1h3l9-9\"/><path d=\"M3 21v-3l9-9\"/><path d=\"m15 6 3.4-3.4a2.1 2.1 0 1 1 3 3L18 9l.4.4a2.1 2.1 0 1 1-3 3l-3.8-3.8a2.1 2.1 0 1 1 3-3l.4.4Z\"/>","pizza":"<path d=\"m12 14-1 1\"/><path d=\"m13.75 18.25-1.25 1.42\"/><path d=\"M17.775 5.654a15.68 15.68 0 0 0-12.121 12.12\"/><path d=\"M18.8 9.3a1 1 0 0 0 2.1 7.7\"/><path d=\"M21.964 20.732a1 1 0 0 1-1.232 1.232l-18-5a1 1 0 0 1-.695-1.232A19.68 19.68 0 0 1 15.732 2.037a1 1 0 0 1 1.232.695z\"/>","plane-landing":"<path d=\"M2 22h20\"/><path d=\"M3.77 10.77 2 9l2-4.5 1.1.55c.55.28.9.84.9 1.45s.35 1.17.9 1.45L8 8.5l3-6 1.05.53a2 2 0 0 1 1.09 1.52l.72 5.4a2 2 0 0 0 1.09 1.52l4.4 2.2c.42.22.78.55 1.01.96l.6 1.03c.49.88-.06 1.98-1.06 2.1l-1.18.15c-.47.06-.95-.02-1.37-.24L4.29 11.15a2 2 0 0 1-.52-.38Z\"/>","plane-takeoff":"<path d=\"M2 22h20\"/><path d=\"M6.36 17.4 4 17l-2-4 1.1-.55a2 2 0 0 1 1.8 0l.17.1a2 2 0 0 0 1.8 0L8 12 5 6l.9-.45a2 2 0 0 1 2.09.2l4.02 3a2 2 0 0 0 2.1.2l4.19-2.06a2.41 2.41 0 0 1 1.73-.17L21 7a1.4 1.4 0 0 1 .87 1.99l-.38.76c-.23.46-.6.84-1.07 1.08L7.58 17.2a2 2 0 0 1-1.22.18Z\"/>","plane":"<path d=\"M17.8 19.2 16 11l3.5-3.5C21 6 21.5 4 21 3c-1-.5-3 0-4.5 1.5L13 8 4.8 6.2c-.5-.1-.9.1-1.1.5l-.3.5c-.2.5-.1 1 .3 1.3L9 12l-2 3H4l-1 1 3 2 2 3 1-1v-3l3-2 3.5 5.3c.3.4.8.5 1.3.3l.5-.2c.4-.3.6-.7.5-1.2z\"/>","play":"<polygon points=\"6 3 20 12 6 21 6 3\"/>","plug-2":"<path d=\"M9 2v6\"/><path d=\"M15 2v6\"/><path d=\"M12 17v5\"/><path d=\"M5 8h14\"/><path d=\"M6 11V8h12v3a6 6 0 1 1-12 0Z\"/>","plug-zap":"<path d=\"M6.3 20.3a2.4 2.4 0 0 0 3.4 0L12 18l-6-6-2.3 2.3a2.4 2.4 0 0 0 0 3.4Z\"/><path d=\"m2 22 3-3\"/><path d=\"M7.5 13.5 10 11\"/><path d=\"M10.5 16.5 13 14\"/><path d=\"m18 3-4 4h6l-4 4\"/>","plug":"<path d=\"M12 22v-5\"/><path d=\"M9 8V2\"/><path d=\"M15 8V2\"/><path d=\"M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z\"/>","plus":"<path d=\"M5 12h14\"/><path d=\"M12 5v14\"/>","pocket-knife":"<path d=\"M3 2v1c0 1 2 1 2 2S3 6 3 7s2 1 2 2-2 1-2 2 2 1 2 2\"/><path d=\"M18 6h.01\"/><path d=\"M6 18h.01\"/><path d=\"M20.83 8.83a4 4 0 0 0-5.66-5.66l-12 12a4 4 0 1 0 5.66 5.66Z\"/><path d=\"M18 11.66V22a4 4 0 0 0 4-4V6\"/>","pocket":"<path d=\"M4 3h16a2 2 0 0 1 2 2v6a10 10 0 0 1-10 10A10 10 0 0 1 2 11V5a2 2 0 0 1 2-2z\"/><polyline points=\"8 10 12 14 16 10\"/>","podcast":"<path d=\"M16.85 18.58a9 9 0 1 0-9.7 0\"/><path d=\"M8 14a5 5 0 1 1 8 0\"/><circle cx=\"12\" cy=\"11\" r=\"1\"/><path d=\"M13 17a1 1 0 1 0-2 0l.5 4.5a.5.5 0 1 0 1 0Z\"/>","pointer-off":"<path d=\"M10 4.5V4a2 2 0 0 0-2.41-1.957\"/><path d=\"M13.9 8.4a2 2 0 0 0-1.26-1.295\"/><path d=\"M21.7 16.2A8 8 0 0 0 22 14v-3a2 2 0 1 0-4 0v-1a2 2 0 0 0-3.63-1.158\"/><path d=\"m7 15-1.8-1.8a2 2 0 0 0-2.79 2.86L6 19.7a7.74 7.74 0 0 0 6 2.3h2a8 8 0 0 0 5.657-2.343\"/><path d=\"M6 6v8\"/><path d=\"m2 2 20 20\"/>","pointer":"<path d=\"M22 14a8 8 0 0 1-8 8\"/><path d=\"M18 11v-1a2 2 0 0 0-2-2a2 2 0 0 0-2 2\"/><path d=\"M14 10V9a2 2 0 0 0-2-2a2 2 0 0 0-2 2v1\"/><path d=\"M10 9.5V4a2 2 0 0 0-2-2a2 2 0 0 0-2 2v10\"/><path d=\"M18 11a2 2 0 1 1 4 0v3a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15\"/>","popcorn":"<path d=\"M18 8a2 2 0 0 0 0-4 2 2 0 0 0-4 0 2 2 0 0 0-4 0 2 2 0 0 0-4 0 2 2 0 0 0 0 4\"/><path d=\"M10 22 9 8\"/><path d=\"m14 22 1-14\"/><path d=\"M20 8c.5 0 .9.4.8 1l-2.6 12c-.1.5-.7 1-1.2 1H7c-.6 0-1.1-.4-1.2-1L3.2 9c-.1-.6.3-1 .8-1Z\"/>","popsicle":"<path d=\"M18.6 14.4c.8-.8.8-2 0-2.8l-8.1-8.1a4.95 4.95 0 1 0-7.1 7.1l8.1 8.1c.9.7 2.1.7 2.9-.1Z\"/><path d=\"m22 22-5.5-5.5\"/>","pound-sterling":"<path d=\"M18 7c0-5.333-8-5.333-8 0\"/><path d=\"M10 7v14\"/><path d=\"M6 21h12\"/><path d=\"M6 13h10\"/>","power-off":"<path d=\"M18.36 6.64A9 9 0 0 1 20.77 15\"/><path d=\"M6.16 6.16a9 9 0 1 0 12.68 12.68\"/><path d=\"M12 2v4\"/><path d=\"m2 2 20 20\"/>","power":"<path d=\"M12 2v10\"/><path d=\"M18.4 6.6a9 9 0 1 1-12.77.04\"/>","presentation":"<path d=\"M2 3h20\"/><path d=\"M21 3v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V3\"/><path d=\"m7 21 5-5 5 5\"/>","printer-check":"<path d=\"M13.5 22H7a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v.5\"/><path d=\"m16 19 2 2 4-4\"/><path d=\"M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v2\"/><path d=\"M6 9V3a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v6\"/>","printer":"<path d=\"M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2\"/><path d=\"M6 9V3a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v6\"/><rect x=\"6\" y=\"14\" width=\"12\" height=\"8\" rx=\"1\"/>","projector":"<path d=\"M5 7 3 5\"/><path d=\"M9 6V3\"/><path d=\"m13 7 2-2\"/><circle cx=\"9\" cy=\"13\" r=\"3\"/><path d=\"M11.83 12H20a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-4a2 2 0 0 1 2-2h2.17\"/><path d=\"M16 16h2\"/>","proportions":"<rect width=\"20\" height=\"16\" x=\"2\" y=\"4\" rx=\"2\"/><path d=\"M12 9v11\"/><path d=\"M2 9h13a2 2 0 0 1 2 2v9\"/>","puzzle":"<path d=\"M15.39 4.39a1 1 0 0 0 1.68-.474 2.5 2.5 0 1 1 3.014 3.015 1 1 0 0 0-.474 1.68l1.683 1.682a2.414 2.414 0 0 1 0 3.414L19.61 15.39a1 1 0 0 1-1.68-.474 2.5 2.5 0 1 0-3.014 3.015 1 1 0 0 1 .474 1.68l-1.683 1.682a2.414 2.414 0 0 1-3.414 0L8.61 19.61a1 1 0 0 0-1.68.474 2.5 2.5 0 1 1-3.014-3.015 1 1 0 0 0 .474-1.68l-1.683-1.682a2.414 2.414 0 0 1 0-3.414L4.39 8.61a1 1 0 0 1 1.68.474 2.5 2.5 0 1 0 3.014-3.015 1 1 0 0 1-.474-1.68l1.683-1.682a2.414 2.414 0 0 1 3.414 0z\"/>","pyramid":"<path d=\"M2.5 16.88a1 1 0 0 1-.32-1.43l9-13.02a1 1 0 0 1 1.64 0l9 13.01a1 1 0 0 1-.32 1.44l-8.51 4.86a2 2 0 0 1-1.98 0Z\"/><path d=\"M12 2v20\"/>","qr-code":"<rect width=\"5\" height=\"5\" x=\"3\" y=\"3\" rx=\"1\"/><rect width=\"5\" height=\"5\" x=\"16\" y=\"3\" rx=\"1\"/><rect width=\"5\" height=\"5\" x=\"3\" y=\"16\" rx=\"1\"/><path d=\"M21 16h-3a2 2 0 0 0-2 2v3\"/><path d=\"M21 21v.01\"/><path d=\"M12 7v3a2 2 0 0 1-2 2H7\"/><path d=\"M3 12h.01\"/><path d=\"M12 3h.01\"/><path d=\"M12 16v.01\"/><path d=\"M16 12h1\"/><path d=\"M21 12v.01\"/><path d=\"M12 21v-1\"/>","quote":"<path d=\"M16 3a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2 1 1 0 0 1 1 1v1a2 2 0 0 1-2 2 1 1 0 0 0-1 1v2a1 1 0 0 0 1 1 6 6 0 0 0 6-6V5a2 2 0 0 0-2-2z\"/><path d=\"M5 3a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2 1 1 0 0 1 1 1v1a2 2 0 0 1-2 2 1 1 0 0 0-1 1v2a1 1 0 0 0 1 1 6 6 0 0 0 6-6V5a2 2 0 0 0-2-2z\"/>","rabbit":"<path d=\"M13 16a3 3 0 0 1 2.24 5\"/><path d=\"M18 12h.01\"/><path d=\"M18 21h-8a4 4 0 0 1-4-4 7 7 0 0 1 7-7h.2L9.6 6.4a1 1 0 1 1 2.8-2.8L15.8 7h.2c3.3 0 6 2.7 6 6v1a2 2 0 0 1-2 2h-1a3 3 0 0 0-3 3\"/><path d=\"M20 8.54V4a2 2 0 1 0-4 0v3\"/><path d=\"M7.612 12.524a3 3 0 1 0-1.6 4.3\"/>","radar":"<path d=\"M19.07 4.93A10 10 0 0 0 6.99 3.34\"/><path d=\"M4 6h.01\"/><path d=\"M2.29 9.62A10 10 0 1 0 21.31 8.35\"/><path d=\"M16.24 7.76A6 6 0 1 0 8.23 16.67\"/><path d=\"M12 18h.01\"/><path d=\"M17.99 11.66A6 6 0 0 1 15.77 16.67\"/><circle cx=\"12\" cy=\"12\" r=\"2\"/><path d=\"m13.41 10.59 5.66-5.66\"/>","radiation":"<path d=\"M12 12h.01\"/><path d=\"M7.5 4.2c-.3-.5-.9-.7-1.3-.4C3.9 5.5 2.3 8.1 2 11c-.1.5.4 1 1 1h5c0-1.5.8-2.8 2-3.4-1.1-1.9-2-3.5-2.5-4.4z\"/><path d=\"M21 12c.6 0 1-.4 1-1-.3-2.9-1.8-5.5-4.1-7.1-.4-.3-1.1-.2-1.3.3-.6.9-1.5 2.5-2.6 4.3 1.2.7 2 2 2 3.5h5z\"/><path d=\"M7.5 19.8c-.3.5-.1 1.1.4 1.3 2.6 1.2 5.6 1.2 8.2 0 .5-.2.7-.8.4-1.3-.5-.9-1.4-2.5-2.5-4.3-1.2.7-2.8.7-4 0-1.1 1.8-2 3.4-2.5 4.3z\"/>","radical":"<path d=\"M3 12h3.28a1 1 0 0 1 .948.684l2.298 7.934a.5.5 0 0 0 .96-.044L13.82 4.771A1 1 0 0 1 14.792 4H21\"/>","radio-receiver":"<path d=\"M5 16v2\"/><path d=\"M19 16v2\"/><rect width=\"20\" height=\"8\" x=\"2\" y=\"8\" rx=\"2\"/><path d=\"M18 12h.01\"/>","radio-tower":"<path d=\"M4.9 16.1C1 12.2 1 5.8 4.9 1.9\"/><path d=\"M7.8 4.7a6.14 6.14 0 0 0-.8 7.5\"/><circle cx=\"12\" cy=\"9\" r=\"2\"/><path d=\"M16.2 4.8c2 2 2.26 5.11.8 7.47\"/><path d=\"M19.1 1.9a9.96 9.96 0 0 1 0 14.1\"/><path d=\"M9.5 18h5\"/><path d=\"m8 22 4-11 4 11\"/>","radio":"<path d=\"M4.9 19.1C1 15.2 1 8.8 4.9 4.9\"/><path d=\"M7.8 16.2c-2.3-2.3-2.3-6.1 0-8.5\"/><circle cx=\"12\" cy=\"12\" r=\"2\"/><path d=\"M16.2 7.8c2.3 2.3 2.3 6.1 0 8.5\"/><path d=\"M19.1 4.9C23 8.8 23 15.1 19.1 19\"/>","radius":"<path d=\"M20.34 17.52a10 10 0 1 0-2.82 2.82\"/><circle cx=\"19\" cy=\"19\" r=\"2\"/><path d=\"m13.41 13.41 4.18 4.18\"/><circle cx=\"12\" cy=\"12\" r=\"2\"/>","rail-symbol":"<path d=\"M5 15h14\"/><path d=\"M5 9h14\"/><path d=\"m14 20-5-5 6-6-5-5\"/>","rainbow":"<path d=\"M22 17a10 10 0 0 0-20 0\"/><path d=\"M6 17a6 6 0 0 1 12 0\"/><path d=\"M10 17a2 2 0 0 1 4 0\"/>","rat":"<path d=\"M17 5c0-1.7-1.3-3-3-3s-3 1.3-3 3c0 .8.3 1.5.8 2H11c-3.9 0-7 3.1-7 7c0 2.2 1.8 4 4 4\"/><path d=\"M16.8 3.9c.3-.3.6-.5 1-.7 1.5-.6 3.3.1 3.9 1.6.6 1.5-.1 3.3-1.6 3.9l1.6 2.8c.2.3.2.7.2 1-.2.8-.9 1.2-1.7 1.1 0 0-1.6-.3-2.7-.6H17c-1.7 0-3 1.3-3 3\"/><path d=\"M13.2 18a3 3 0 0 0-2.2-5\"/><path d=\"M13 22H4a2 2 0 0 1 0-4h12\"/><path d=\"M16 9h.01\"/>","ratio":"<rect width=\"12\" height=\"20\" x=\"6\" y=\"2\" rx=\"2\"/><rect width=\"20\" height=\"12\" x=\"2\" y=\"6\" rx=\"2\"/>","receipt-cent":"<path d=\"M4 2v20l2-1 2 1 2-1 2 1 2-1 2 1 2-1 2 1V2l-2 1-2-1-2 1-2-1-2 1-2-1-2 1Z\"/><path d=\"M12 6.5v11\"/><path d=\"M15 9.4a4 4 0 1 0 0 5.2\"/>","receipt-euro":"<path d=\"M4 2v20l2-1 2 1 2-1 2 1 2-1 2 1 2-1 2 1V2l-2 1-2-1-2 1-2-1-2 1-2-1-2 1Z\"/><path d=\"M8 12h5\"/><path d=\"M16 9.5a4 4 0 1 0 0 5.2\"/>","receipt-indian-rupee":"<path d=\"M4 2v20l2-1 2 1 2-1 2 1 2-1 2 1 2-1 2 1V2l-2 1-2-1-2 1-2-1-2 1-2-1-2 1Z\"/><path d=\"M8 7h8\"/><path d=\"M12 17.5 8 15h1a4 4 0 0 0 0-8\"/><path d=\"M8 11h8\"/>","receipt-japanese-yen":"<path d=\"M4 2v20l2-1 2 1 2-1 2 1 2-1 2 1 2-1 2 1V2l-2 1-2-1-2 1-2-1-2 1-2-1-2 1Z\"/><path d=\"m12 10 3-3\"/><path d=\"m9 7 3 3v7.5\"/><path d=\"M9 11h6\"/><path d=\"M9 15h6\"/>","receipt-pound-sterling":"<path d=\"M4 2v20l2-1 2 1 2-1 2 1 2-1 2 1 2-1 2 1V2l-2 1-2-1-2 1-2-1-2 1-2-1-2 1Z\"/><path d=\"M8 13h5\"/><path d=\"M10 17V9.5a2.5 2.5 0 0 1 5 0\"/><path d=\"M8 17h7\"/>","receipt-russian-ruble":"<path d=\"M4 2v20l2-1 2 1 2-1 2 1 2-1 2 1 2-1 2 1V2l-2 1-2-1-2 1-2-1-2 1-2-1-2 1Z\"/><path d=\"M8 15h5\"/><path d=\"M8 11h5a2 2 0 1 0 0-4h-3v10\"/>","receipt-swiss-franc":"<path d=\"M4 2v20l2-1 2 1 2-1 2 1 2-1 2 1 2-1 2 1V2l-2 1-2-1-2 1-2-1-2 1-2-1-2 1Z\"/><path d=\"M10 17V7h5\"/><path d=\"M10 11h4\"/><path d=\"M8 15h5\"/>","receipt-text":"<path d=\"M4 2v20l2-1 2 1 2-1 2 1 2-1 2 1 2-1 2 1V2l-2 1-2-1-2 1-2-1-2 1-2-1-2 1Z\"/><path d=\"M14 8H8\"/><path d=\"M16 12H8\"/><path d=\"M13 16H8\"/>","receipt":"<path d=\"M4 2v20l2-1 2 1 2-1 2 1 2-1 2 1 2-1 2 1V2l-2 1-2-1-2 1-2-1-2 1-2-1-2 1Z\"/><path d=\"M16 8h-6a2 2 0 1 0 0 4h4a2 2 0 1 1 0 4H8\"/><path d=\"M12 17.5v-11\"/>","rectangle-ellipsis":"<rect width=\"20\" height=\"12\" x=\"2\" y=\"6\" rx=\"2\"/><path d=\"M12 12h.01\"/><path d=\"M17 12h.01\"/><path d=\"M7 12h.01\"/>","rectangle-horizontal":"<rect width=\"20\" height=\"12\" x=\"2\" y=\"6\" rx=\"2\"/>","rectangle-vertical":"<rect width=\"12\" height=\"20\" x=\"6\" y=\"2\" rx=\"2\"/>","recycle":"<path d=\"M7 19H4.815a1.83 1.83 0 0 1-1.57-.881 1.785 1.785 0 0 1-.004-1.784L7.196 9.5\"/><path d=\"M11 19h8.203a1.83 1.83 0 0 0 1.556-.89 1.784 1.784 0 0 0 0-1.775l-1.226-2.12\"/><path d=\"m14 16-3 3 3 3\"/><path d=\"M8.293 13.596 7.196 9.5 3.1 10.598\"/><path d=\"m9.344 5.811 1.093-1.892A1.83 1.83 0 0 1 11.985 3a1.784 1.784 0 0 1 1.546.888l3.943 6.843\"/><path d=\"m13.378 9.633 4.096 1.098 1.097-4.096\"/>","redo-2":"<path d=\"m15 14 5-5-5-5\"/><path d=\"M20 9H9.5A5.5 5.5 0 0 0 4 14.5A5.5 5.5 0 0 0 9.5 20H13\"/>","redo-dot":"<circle cx=\"12\" cy=\"17\" r=\"1\"/><path d=\"M21 7v6h-6\"/><path d=\"M3 17a9 9 0 0 1 9-9 9 9 0 0 1 6 2.3l3 2.7\"/>","redo":"<path d=\"M21 7v6h-6\"/><path d=\"M3 17a9 9 0 0 1 9-9 9 9 0 0 1 6 2.3l3 2.7\"/>","refresh-ccw-dot":"<path d=\"M3 2v6h6\"/><path d=\"M21 12A9 9 0 0 0 6 5.3L3 8\"/><path d=\"M21 22v-6h-6\"/><path d=\"M3 12a9 9 0 0 0 15 6.7l3-2.7\"/><circle cx=\"12\" cy=\"12\" r=\"1\"/>","refresh-ccw":"<path d=\"M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8\"/><path d=\"M3 3v5h5\"/><path d=\"M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16\"/><path d=\"M16 16h5v5\"/>","refresh-cw-off":"<path d=\"M21 8L18.74 5.74A9.75 9.75 0 0 0 12 3C11 3 10.03 3.16 9.13 3.47\"/><path d=\"M8 16H3v5\"/><path d=\"M3 12C3 9.51 4 7.26 5.64 5.64\"/><path d=\"m3 16 2.26 2.26A9.75 9.75 0 0 0 12 21c2.49 0 4.74-1 6.36-2.64\"/><path d=\"M21 12c0 1-.16 1.97-.47 2.87\"/><path d=\"M21 3v5h-5\"/><path d=\"M22 22 2 2\"/>","refresh-cw":"<path d=\"M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8\"/><path d=\"M21 3v5h-5\"/><path d=\"M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16\"/><path d=\"M8 16H3v5\"/>","refrigerator":"<path d=\"M5 6a4 4 0 0 1 4-4h6a4 4 0 0 1 4 4v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6Z\"/><path d=\"M5 10h14\"/><path d=\"M15 7v6\"/>","regex":"<path d=\"M17 3v10\"/><path d=\"m12.67 5.5 8.66 5\"/><path d=\"m12.67 10.5 8.66-5\"/><path d=\"M9 17a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v2a2 2 0 0 0 2 2h2a2 2 0 0 0 2-2v-2z\"/>","remove-formatting":"<path d=\"M4 7V4h16v3\"/><path d=\"M5 20h6\"/><path d=\"M13 4 8 20\"/><path d=\"m15 15 5 5\"/><path d=\"m20 15-5 5\"/>","repeat-1":"<path d=\"m17 2 4 4-4 4\"/><path d=\"M3 11v-1a4 4 0 0 1 4-4h14\"/><path d=\"m7 22-4-4 4-4\"/><path d=\"M21 13v1a4 4 0 0 1-4 4H3\"/><path d=\"M11 10h1v4\"/>","repeat-2":"<path d=\"m2 9 3-3 3 3\"/><path d=\"M13 18H7a2 2 0 0 1-2-2V6\"/><path d=\"m22 15-3 3-3-3\"/><path d=\"M11 6h6a2 2 0 0 1 2 2v10\"/>","repeat":"<path d=\"m17 2 4 4-4 4\"/><path d=\"M3 11v-1a4 4 0 0 1 4-4h14\"/><path d=\"m7 22-4-4 4-4\"/><path d=\"M21 13v1a4 4 0 0 1-4 4H3\"/>","replace-all":"<path d=\"M14 14a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2\"/><path d=\"M14 4a2 2 0 0 1 2-2\"/><path d=\"M16 10a2 2 0 0 1-2-2\"/><path d=\"M20 14a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2\"/><path d=\"M20 2a2 2 0 0 1 2 2\"/><path d=\"M22 8a2 2 0 0 1-2 2\"/><path d=\"m3 7 3 3 3-3\"/><path d=\"M6 10V5a 3 3 0 0 1 3-3h1\"/><rect x=\"2\" y=\"14\" width=\"8\" height=\"8\" rx=\"2\"/>","replace":"<path d=\"M14 4a2 2 0 0 1 2-2\"/><path d=\"M16 10a2 2 0 0 1-2-2\"/><path d=\"M20 2a2 2 0 0 1 2 2\"/><path d=\"M22 8a2 2 0 0 1-2 2\"/><path d=\"m3 7 3 3 3-3\"/><path d=\"M6 10V5a3 3 0 0 1 3-3h1\"/><rect x=\"2\" y=\"14\" width=\"8\" height=\"8\" rx=\"2\"/>","reply-all":"<polyline points=\"7 17 2 12 7 7\"/><polyline points=\"12 17 7 12 12 7\"/><path d=\"M22 18v-2a4 4 0 0 0-4-4H7\"/>","reply":"<polyline points=\"9 17 4 12 9 7\"/><path d=\"M20 18v-2a4 4 0 0 0-4-4H4\"/>","rewind":"<polygon points=\"11 19 2 12 11 5 11 19\"/><polygon points=\"22 19 13 12 22 5 22 19\"/>","ribbon":"<path d=\"M12 11.22C11 9.997 10 9 10 8a2 2 0 0 1 4 0c0 1-.998 2.002-2.01 3.22\"/><path d=\"m12 18 2.57-3.5\"/><path d=\"M6.243 9.016a7 7 0 0 1 11.507-.009\"/><path d=\"M9.35 14.53 12 11.22\"/><path d=\"M9.35 14.53C7.728 12.246 6 10.221 6 7a6 5 0 0 1 12 0c-.005 3.22-1.778 5.235-3.43 7.5l3.557 4.527a1 1 0 0 1-.203 1.43l-1.894 1.36a1 1 0 0 1-1.384-.215L12 18l-2.679 3.593a1 1 0 0 1-1.39.213l-1.865-1.353a1 1 0 0 1-.203-1.422z\"/>","rocket":"<path d=\"M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09z\"/><path d=\"m12 15-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2z\"/><path d=\"M9 12H4s.55-3.03 2-4c1.62-1.08 5 0 5 0\"/><path d=\"M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5\"/>","rocking-chair":"<polyline points=\"3.5 2 6.5 12.5 18 12.5\"/><line x1=\"9.5\" x2=\"5.5\" y1=\"12.5\" y2=\"20\"/><line x1=\"15\" x2=\"18.5\" y1=\"12.5\" y2=\"20\"/><path d=\"M2.75 18a13 13 0 0 0 18.5 0\"/>","roller-coaster":"<path d=\"M6 19V5\"/><path d=\"M10 19V6.8\"/><path d=\"M14 19v-7.8\"/><path d=\"M18 5v4\"/><path d=\"M18 19v-6\"/><path d=\"M22 19V9\"/><path d=\"M2 19V9a4 4 0 0 1 4-4c2 0 4 1.33 6 4s4 4 6 4a4 4 0 1 0-3-6.65\"/>","rotate-3d":"<path d=\"M16.466 7.5C15.643 4.237 13.952 2 12 2 9.239 2 7 6.477 7 12s2.239 10 5 10c.342 0 .677-.069 1-.2\"/><path d=\"m15.194 13.707 3.814 1.86-1.86 3.814\"/><path d=\"M19 15.57c-1.804.885-4.274 1.43-7 1.43-5.523 0-10-2.239-10-5s4.477-5 10-5c4.838 0 8.873 1.718 9.8 4\"/>","rotate-ccw-square":"<path d=\"M20 9V7a2 2 0 0 0-2-2h-6\"/><path d=\"m15 2-3 3 3 3\"/><path d=\"M20 13v5a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h2\"/>","rotate-ccw":"<path d=\"M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8\"/><path d=\"M3 3v5h5\"/>","rotate-cw-square":"<path d=\"M12 5H6a2 2 0 0 0-2 2v3\"/><path d=\"m9 8 3-3-3-3\"/><path d=\"M4 14v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2\"/>","rotate-cw":"<path d=\"M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8\"/><path d=\"M21 3v5h-5\"/>","route-off":"<circle cx=\"6\" cy=\"19\" r=\"3\"/><path d=\"M9 19h8.5c.4 0 .9-.1 1.3-.2\"/><path d=\"M5.2 5.2A3.5 3.53 0 0 0 6.5 12H12\"/><path d=\"m2 2 20 20\"/><path d=\"M21 15.3a3.5 3.5 0 0 0-3.3-3.3\"/><path d=\"M15 5h-4.3\"/><circle cx=\"18\" cy=\"5\" r=\"3\"/>","route":"<circle cx=\"6\" cy=\"19\" r=\"3\"/><path d=\"M9 19h8.5a3.5 3.5 0 0 0 0-7h-11a3.5 3.5 0 0 1 0-7H15\"/><circle cx=\"18\" cy=\"5\" r=\"3\"/>","router":"<rect width=\"20\" height=\"8\" x=\"2\" y=\"14\" rx=\"2\"/><path d=\"M6.01 18H6\"/><path d=\"M10.01 18H10\"/><path d=\"M15 10v4\"/><path d=\"M17.84 7.17a4 4 0 0 0-5.66 0\"/><path d=\"M20.66 4.34a8 8 0 0 0-11.31 0\"/>","rows-2":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"M3 12h18\"/>","rows-3":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"M21 9H3\"/><path d=\"M21 15H3\"/>","rows-4":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"M21 7.5H3\"/><path d=\"M21 12H3\"/><path d=\"M21 16.5H3\"/>","rss":"<path d=\"M4 11a9 9 0 0 1 9 9\"/><path d=\"M4 4a16 16 0 0 1 16 16\"/><circle cx=\"5\" cy=\"19\" r=\"1\"/>","ruler":"<path d=\"M21.3 15.3a2.4 2.4 0 0 1 0 3.4l-2.6 2.6a2.4 2.4 0 0 1-3.4 0L2.7 8.7a2.41 2.41 0 0 1 0-3.4l2.6-2.6a2.41 2.41 0 0 1 3.4 0Z\"/><path d=\"m14.5 12.5 2-2\"/><path d=\"m11.5 9.5 2-2\"/><path d=\"m8.5 6.5 2-2\"/><path d=\"m17.5 15.5 2-2\"/>","russian-ruble":"<path d=\"M6 11h8a4 4 0 0 0 0-8H9v18\"/><path d=\"M6 15h8\"/>","sailboat":"<path d=\"M22 18H2a4 4 0 0 0 4 4h12a4 4 0 0 0 4-4Z\"/><path d=\"M21 14 10 2 3 14h18Z\"/><path d=\"M10 2v16\"/>","salad":"<path d=\"M7 21h10\"/><path d=\"M12 21a9 9 0 0 0 9-9H3a9 9 0 0 0 9 9Z\"/><path d=\"M11.38 12a2.4 2.4 0 0 1-.4-4.77 2.4 2.4 0 0 1 3.2-2.77 2.4 2.4 0 0 1 3.47-.63 2.4 2.4 0 0 1 3.37 3.37 2.4 2.4 0 0 1-1.1 3.7 2.51 2.51 0 0 1 .03 1.1\"/><path d=\"m13 12 4-4\"/><path d=\"M10.9 7.25A3.99 3.99 0 0 0 4 10c0 .73.2 1.41.54 2\"/>","sandwich":"<path d=\"m2.37 11.223 8.372-6.777a2 2 0 0 1 2.516 0l8.371 6.777\"/><path d=\"M21 15a1 1 0 0 1 1 1v2a1 1 0 0 1-1 1h-5.25\"/><path d=\"M3 15a1 1 0 0 0-1 1v2a1 1 0 0 0 1 1h9\"/><path d=\"m6.67 15 6.13 4.6a2 2 0 0 0 2.8-.4l3.15-4.2\"/><rect width=\"20\" height=\"4\" x=\"2\" y=\"11\" rx=\"1\"/>","satellite-dish":"<path d=\"M4 10a7.31 7.31 0 0 0 10 10Z\"/><path d=\"m9 15 3-3\"/><path d=\"M17 13a6 6 0 0 0-6-6\"/><path d=\"M21 13A10 10 0 0 0 11 3\"/>","satellite":"<path d=\"M13 7 9 3 5 7l4 4\"/><path d=\"m17 11 4 4-4 4-4-4\"/><path d=\"m8 12 4 4 6-6-4-4Z\"/><path d=\"m16 8 3-3\"/><path d=\"M9 21a6 6 0 0 0-6-6\"/>","save-all":"<path d=\"M10 2v3a1 1 0 0 0 1 1h5\"/><path d=\"M18 18v-6a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6\"/><path d=\"M18 22H4a2 2 0 0 1-2-2V6\"/><path d=\"M8 18a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9.172a2 2 0 0 1 1.414.586l2.828 2.828A2 2 0 0 1 22 6.828V16a2 2 0 0 1-2.01 2z\"/>","save-off":"<path d=\"M13 13H8a1 1 0 0 0-1 1v7\"/><path d=\"M14 8h1\"/><path d=\"M17 21v-4\"/><path d=\"m2 2 20 20\"/><path d=\"M20.41 20.41A2 2 0 0 1 19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 .59-1.41\"/><path d=\"M29.5 11.5s5 5 4 5\"/><path d=\"M9 3h6.2a2 2 0 0 1 1.4.6l3.8 3.8a2 2 0 0 1 .6 1.4V15\"/>","save":"<path d=\"M15.2 3a2 2 0 0 1 1.4.6l3.8 3.8a2 2 0 0 1 .6 1.4V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z\"/><path d=\"M17 21v-7a1 1 0 0 0-1-1H8a1 1 0 0 0-1 1v7\"/><path d=\"M7 3v4a1 1 0 0 0 1 1h7\"/>","scale-3d":"<circle cx=\"19\" cy=\"19\" r=\"2\"/><circle cx=\"5\" cy=\"5\" r=\"2\"/><path d=\"M5 7v12h12\"/><path d=\"m5 19 6-6\"/>","scale":"<path d=\"m16 16 3-8 3 8c-.87.65-1.92 1-3 1s-2.13-.35-3-1Z\"/><path d=\"m2 16 3-8 3 8c-.87.65-1.92 1-3 1s-2.13-.35-3-1Z\"/><path d=\"M7 21h10\"/><path d=\"M12 3v18\"/><path d=\"M3 7h2c2 0 5-1 7-2 2 1 5 2 7 2h2\"/>","scaling":"<path d=\"M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7\"/><path d=\"M14 15H9v-5\"/><path d=\"M16 3h5v5\"/><path d=\"M21 3 9 15\"/>","scan-barcode":"<path d=\"M3 7V5a2 2 0 0 1 2-2h2\"/><path d=\"M17 3h2a2 2 0 0 1 2 2v2\"/><path d=\"M21 17v2a2 2 0 0 1-2 2h-2\"/><path d=\"M7 21H5a2 2 0 0 1-2-2v-2\"/><path d=\"M8 7v10\"/><path d=\"M12 7v10\"/><path d=\"M17 7v10\"/>","scan-eye":"<path d=\"M3 7V5a2 2 0 0 1 2-2h2\"/><path d=\"M17 3h2a2 2 0 0 1 2 2v2\"/><path d=\"M21 17v2a2 2 0 0 1-2 2h-2\"/><path d=\"M7 21H5a2 2 0 0 1-2-2v-2\"/><circle cx=\"12\" cy=\"12\" r=\"1\"/><path d=\"M18.944 12.33a1 1 0 0 0 0-.66 7.5 7.5 0 0 0-13.888 0 1 1 0 0 0 0 .66 7.5 7.5 0 0 0 13.888 0\"/>","scan-face":"<path d=\"M3 7V5a2 2 0 0 1 2-2h2\"/><path d=\"M17 3h2a2 2 0 0 1 2 2v2\"/><path d=\"M21 17v2a2 2 0 0 1-2 2h-2\"/><path d=\"M7 21H5a2 2 0 0 1-2-2v-2\"/><path d=\"M8 14s1.5 2 4 2 4-2 4-2\"/><path d=\"M9 9h.01\"/><path d=\"M15 9h.01\"/>","scan-line":"<path d=\"M3 7V5a2 2 0 0 1 2-2h2\"/><path d=\"M17 3h2a2 2 0 0 1 2 2v2\"/><path d=\"M21 17v2a2 2 0 0 1-2 2h-2\"/><path d=\"M7 21H5a2 2 0 0 1-2-2v-2\"/><path d=\"M7 12h10\"/>","scan-qr-code":"<path d=\"M17 12v4a1 1 0 0 1-1 1h-4\"/><path d=\"M17 3h2a2 2 0 0 1 2 2v2\"/><path d=\"M17 8V7\"/><path d=\"M21 17v2a2 2 0 0 1-2 2h-2\"/><path d=\"M3 7V5a2 2 0 0 1 2-2h2\"/><path d=\"M7 17h.01\"/><path d=\"M7 21H5a2 2 0 0 1-2-2v-2\"/><rect x=\"7\" y=\"7\" width=\"5\" height=\"5\" rx=\"1\"/>","scan-search":"<path d=\"M3 7V5a2 2 0 0 1 2-2h2\"/><path d=\"M17 3h2a2 2 0 0 1 2 2v2\"/><path d=\"M21 17v2a2 2 0 0 1-2 2h-2\"/><path d=\"M7 21H5a2 2 0 0 1-2-2v-2\"/><circle cx=\"12\" cy=\"12\" r=\"3\"/><path d=\"m16 16-1.9-1.9\"/>","scan-text":"<path d=\"M3 7V5a2 2 0 0 1 2-2h2\"/><path d=\"M17 3h2a2 2 0 0 1 2 2v2\"/><path d=\"M21 17v2a2 2 0 0 1-2 2h-2\"/><path d=\"M7 21H5a2 2 0 0 1-2-2v-2\"/><path d=\"M7 8h8\"/><path d=\"M7 12h10\"/><path d=\"M7 16h6\"/>","scan":"<path d=\"M3 7V5a2 2 0 0 1 2-2h2\"/><path d=\"M17 3h2a2 2 0 0 1 2 2v2\"/><path d=\"M21 17v2a2 2 0 0 1-2 2h-2\"/><path d=\"M7 21H5a2 2 0 0 1-2-2v-2\"/>","school":"<path d=\"M14 22v-4a2 2 0 1 0-4 0v4\"/><path d=\"m18 10 3.447 1.724a1 1 0 0 1 .553.894V20a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-7.382a1 1 0 0 1 .553-.894L6 10\"/><path d=\"M18 5v17\"/><path d=\"m4 6 7.106-3.553a2 2 0 0 1 1.788 0L20 6\"/><path d=\"M6 5v17\"/><circle cx=\"12\" cy=\"9\" r=\"2\"/>","scissors-line-dashed":"<path d=\"M5.42 9.42 8 12\"/><circle cx=\"4\" cy=\"8\" r=\"2\"/><path d=\"m14 6-8.58 8.58\"/><circle cx=\"4\" cy=\"16\" r=\"2\"/><path d=\"M10.8 14.8 14 18\"/><path d=\"M16 12h-2\"/><path d=\"M22 12h-2\"/>","scissors":"<circle cx=\"6\" cy=\"6\" r=\"3\"/><path d=\"M8.12 8.12 12 12\"/><path d=\"M20 4 8.12 15.88\"/><circle cx=\"6\" cy=\"18\" r=\"3\"/><path d=\"M14.8 14.8 20 20\"/>","screen-share-off":"<path d=\"M13 3H4a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-3\"/><path d=\"M8 21h8\"/><path d=\"M12 17v4\"/><path d=\"m22 3-5 5\"/><path d=\"m17 3 5 5\"/>","screen-share":"<path d=\"M13 3H4a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-3\"/><path d=\"M8 21h8\"/><path d=\"M12 17v4\"/><path d=\"m17 8 5-5\"/><path d=\"M17 3h5v5\"/>","scroll-text":"<path d=\"M15 12h-5\"/><path d=\"M15 8h-5\"/><path d=\"M19 17V5a2 2 0 0 0-2-2H4\"/><path d=\"M8 21h12a2 2 0 0 0 2-2v-1a1 1 0 0 0-1-1H11a1 1 0 0 0-1 1v1a2 2 0 1 1-4 0V5a2 2 0 1 0-4 0v2a1 1 0 0 0 1 1h3\"/>","scroll":"<path d=\"M19 17V5a2 2 0 0 0-2-2H4\"/><path d=\"M8 21h12a2 2 0 0 0 2-2v-1a1 1 0 0 0-1-1H11a1 1 0 0 0-1 1v1a2 2 0 1 1-4 0V5a2 2 0 1 0-4 0v2a1 1 0 0 0 1 1h3\"/>","search-check":"<path d=\"m8 11 2 2 4-4\"/><circle cx=\"11\" cy=\"11\" r=\"8\"/><path d=\"m21 21-4.3-4.3\"/>","search-code":"<path d=\"m13 13.5 2-2.5-2-2.5\"/><path d=\"m21 21-4.3-4.3\"/><path d=\"M9 8.5 7 11l2 2.5\"/><circle cx=\"11\" cy=\"11\" r=\"8\"/>","search-slash":"<path d=\"m13.5 8.5-5 5\"/><circle cx=\"11\" cy=\"11\" r=\"8\"/><path d=\"m21 21-4.3-4.3\"/>","search-x":"<path d=\"m13.5 8.5-5 5\"/><path d=\"m8.5 8.5 5 5\"/><circle cx=\"11\" cy=\"11\" r=\"8\"/><path d=\"m21 21-4.3-4.3\"/>","search":"<circle cx=\"11\" cy=\"11\" r=\"8\"/><path d=\"m21 21-4.3-4.3\"/>","section":"<path d=\"M16 5a4 3 0 0 0-8 0c0 4 8 3 8 7a4 3 0 0 1-8 0\"/><path d=\"M8 19a4 3 0 0 0 8 0c0-4-8-3-8-7a4 3 0 0 1 8 0\"/>","send-horizontal":"<path d=\"M3.714 3.048a.498.498 0 0 0-.683.627l2.843 7.627a2 2 0 0 1 0 1.396l-2.842 7.627a.498.498 0 0 0 .682.627l18-8.5a.5.5 0 0 0 0-.904z\"/><path d=\"M6 12h16\"/>","send-to-back":"<rect x=\"14\" y=\"14\" width=\"8\" height=\"8\" rx=\"2\"/><rect x=\"2\" y=\"2\" width=\"8\" height=\"8\" rx=\"2\"/><path d=\"M7 14v1a2 2 0 0 0 2 2h1\"/><path d=\"M14 7h1a2 2 0 0 1 2 2v1\"/>","send":"<path d=\"M14.536 21.686a.5.5 0 0 0 .937-.024l6.5-19a.496.496 0 0 0-.635-.635l-19 6.5a.5.5 0 0 0-.024.937l7.93 3.18a2 2 0 0 1 1.112 1.11z\"/><path d=\"m21.854 2.147-10.94 10.939\"/>","separator-horizontal":"<line x1=\"3\" x2=\"21\" y1=\"12\" y2=\"12\"/><polyline points=\"8 8 12 4 16 8\"/><polyline points=\"16 16 12 20 8 16\"/>","separator-vertical":"<line x1=\"12\" x2=\"12\" y1=\"3\" y2=\"21\"/><polyline points=\"8 8 4 12 8 16\"/><polyline points=\"16 16 20 12 16 8\"/>","server-cog":"<circle cx=\"12\" cy=\"12\" r=\"3\"/><path d=\"M4.5 10H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2h-.5\"/><path d=\"M4.5 14H4a2 2 0 0 0-2 2v4a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-4a2 2 0 0 0-2-2h-.5\"/><path d=\"M6 6h.01\"/><path d=\"M6 18h.01\"/><path d=\"m15.7 13.4-.9-.3\"/><path d=\"m9.2 10.9-.9-.3\"/><path d=\"m10.6 15.7.3-.9\"/><path d=\"m13.6 15.7-.4-1\"/><path d=\"m10.8 9.3-.4-1\"/><path d=\"m8.3 13.6 1-.4\"/><path d=\"m14.7 10.8 1-.4\"/><path d=\"m13.4 8.3-.3.9\"/>","server-crash":"<path d=\"M6 10H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2h-2\"/><path d=\"M6 14H4a2 2 0 0 0-2 2v4a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-4a2 2 0 0 0-2-2h-2\"/><path d=\"M6 6h.01\"/><path d=\"M6 18h.01\"/><path d=\"m13 6-4 6h6l-4 6\"/>","server-off":"<path d=\"M7 2h13a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2h-5\"/><path d=\"M10 10 2.5 2.5C2 2 2 2.5 2 5v3a2 2 0 0 0 2 2h6z\"/><path d=\"M22 17v-1a2 2 0 0 0-2-2h-1\"/><path d=\"M4 14a2 2 0 0 0-2 2v4a2 2 0 0 0 2 2h16.5l1-.5.5.5-8-8H4z\"/><path d=\"M6 18h.01\"/><path d=\"m2 2 20 20\"/>","server":"<rect width=\"20\" height=\"8\" x=\"2\" y=\"2\" rx=\"2\" ry=\"2\"/><rect width=\"20\" height=\"8\" x=\"2\" y=\"14\" rx=\"2\" ry=\"2\"/><line x1=\"6\" x2=\"6.01\" y1=\"6\" y2=\"6\"/><line x1=\"6\" x2=\"6.01\" y1=\"18\" y2=\"18\"/>","settings-2":"<path d=\"M20 7h-9\"/><path d=\"M14 17H5\"/><circle cx=\"17\" cy=\"17\" r=\"3\"/><circle cx=\"7\" cy=\"7\" r=\"3\"/>","settings":"<path d=\"M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z\"/><circle cx=\"12\" cy=\"12\" r=\"3\"/>","shapes":"<path d=\"M8.3 10a.7.7 0 0 1-.626-1.079L11.4 3a.7.7 0 0 1 1.198-.043L16.3 8.9a.7.7 0 0 1-.572 1.1Z\"/><rect x=\"3\" y=\"14\" width=\"7\" height=\"7\" rx=\"1\"/><circle cx=\"17.5\" cy=\"17.5\" r=\"3.5\"/>","share-2":"<circle cx=\"18\" cy=\"5\" r=\"3\"/><circle cx=\"6\" cy=\"12\" r=\"3\"/><circle cx=\"18\" cy=\"19\" r=\"3\"/><line x1=\"8.59\" x2=\"15.42\" y1=\"13.51\" y2=\"17.49\"/><line x1=\"15.41\" x2=\"8.59\" y1=\"6.51\" y2=\"10.49\"/>","share":"<path d=\"M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8\"/><polyline points=\"16 6 12 2 8 6\"/><line x1=\"12\" x2=\"12\" y1=\"2\" y2=\"15\"/>","sheet":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\" ry=\"2\"/><line x1=\"3\" x2=\"21\" y1=\"9\" y2=\"9\"/><line x1=\"3\" x2=\"21\" y1=\"15\" y2=\"15\"/><line x1=\"9\" x2=\"9\" y1=\"9\" y2=\"21\"/><line x1=\"15\" x2=\"15\" y1=\"9\" y2=\"21\"/>","shell":"<path d=\"M14 11a2 2 0 1 1-4 0 4 4 0 0 1 8 0 6 6 0 0 1-12 0 8 8 0 0 1 16 0 10 10 0 1 1-20 0 11.93 11.93 0 0 1 2.42-7.22 2 2 0 1 1 3.16 2.44\"/>","shield-alert":"<path d=\"M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z\"/><path d=\"M12 8v4\"/><path d=\"M12 16h.01\"/>","shield-ban":"<path d=\"M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z\"/><path d=\"m4.243 5.21 14.39 12.472\"/>","shield-check":"<path d=\"M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z\"/><path d=\"m9 12 2 2 4-4\"/>","shield-ellipsis":"<path d=\"M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z\"/><path d=\"M8 12h.01\"/><path d=\"M12 12h.01\"/><path d=\"M16 12h.01\"/>","shield-half":"<path d=\"M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z\"/><path d=\"M12 22V2\"/>","shield-minus":"<path d=\"M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z\"/><path d=\"M9 12h6\"/>","shield-off":"<path d=\"m2 2 20 20\"/><path d=\"M5 5a1 1 0 0 0-1 1v7c0 5 3.5 7.5 7.67 8.94a1 1 0 0 0 .67.01c2.35-.82 4.48-1.97 5.9-3.71\"/><path d=\"M9.309 3.652A12.252 12.252 0 0 0 11.24 2.28a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1v7a9.784 9.784 0 0 1-.08 1.264\"/>","shield-plus":"<path d=\"M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z\"/><path d=\"M9 12h6\"/><path d=\"M12 9v6\"/>","shield-question":"<path d=\"M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z\"/><path d=\"M9.1 9a3 3 0 0 1 5.82 1c0 2-3 3-3 3\"/><path d=\"M12 17h.01\"/>","shield-x":"<path d=\"M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z\"/><path d=\"m14.5 9.5-5 5\"/><path d=\"m9.5 9.5 5 5\"/>","shield":"<path d=\"M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z\"/>","ship-wheel":"<circle cx=\"12\" cy=\"12\" r=\"8\"/><path d=\"M12 2v7.5\"/><path d=\"m19 5-5.23 5.23\"/><path d=\"M22 12h-7.5\"/><path d=\"m19 19-5.23-5.23\"/><path d=\"M12 14.5V22\"/><path d=\"M10.23 13.77 5 19\"/><path d=\"M9.5 12H2\"/><path d=\"M10.23 10.23 5 5\"/><circle cx=\"12\" cy=\"12\" r=\"2.5\"/>","ship":"<path d=\"M2 21c.6.5 1.2 1 2.5 1 2.5 0 2.5-2 5-2 1.3 0 1.9.5 2.5 1 .6.5 1.2 1 2.5 1 2.5 0 2.5-2 5-2 1.3 0 1.9.5 2.5 1\"/><path d=\"M19.38 20A11.6 11.6 0 0 0 21 14l-9-4-9 4c0 2.9.94 5.34 2.81 7.76\"/><path d=\"M19 13V7a2 2 0 0 0-2-2H7a2 2 0 0 0-2 2v6\"/><path d=\"M12 10v4\"/><path d=\"M12 2v3\"/>","shirt":"<path d=\"M20.38 3.46 16 2a4 4 0 0 1-8 0L3.62 3.46a2 2 0 0 0-1.34 2.23l.58 3.47a1 1 0 0 0 .99.84H6v10c0 1.1.9 2 2 2h8a2 2 0 0 0 2-2V10h2.15a1 1 0 0 0 .99-.84l.58-3.47a2 2 0 0 0-1.34-2.23z\"/>","shopping-bag":"<path d=\"M6 2 3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4Z\"/><path d=\"M3 6h18\"/><path d=\"M16 10a4 4 0 0 1-8 0\"/>","shopping-basket":"<path d=\"m15 11-1 9\"/><path d=\"m19 11-4-7\"/><path d=\"M2 11h20\"/><path d=\"m3.5 11 1.6 7.4a2 2 0 0 0 2 1.6h9.8a2 2 0 0 0 2-1.6l1.7-7.4\"/><path d=\"M4.5 15.5h15\"/><path d=\"m5 11 4-7\"/><path d=\"m9 11 1 9\"/>","shopping-cart":"<circle cx=\"8\" cy=\"21\" r=\"1\"/><circle cx=\"19\" cy=\"21\" r=\"1\"/><path d=\"M2.05 2.05h2l2.66 12.42a2 2 0 0 0 2 1.58h9.78a2 2 0 0 0 1.95-1.57l1.65-7.43H5.12\"/>","shovel":"<path d=\"M2 22v-5l5-5 5 5-5 5z\"/><path d=\"M9.5 14.5 16 8\"/><path d=\"m17 2 5 5-.5.5a3.53 3.53 0 0 1-5 0s0 0 0 0a3.53 3.53 0 0 1 0-5L17 2\"/>","shower-head":"<path d=\"m4 4 2.5 2.5\"/><path d=\"M13.5 6.5a4.95 4.95 0 0 0-7 7\"/><path d=\"M15 5 5 15\"/><path d=\"M14 17v.01\"/><path d=\"M10 16v.01\"/><path d=\"M13 13v.01\"/><path d=\"M16 10v.01\"/><path d=\"M11 20v.01\"/><path d=\"M17 14v.01\"/><path d=\"M20 11v.01\"/>","shrink":"<path d=\"m15 15 6 6m-6-6v4.8m0-4.8h4.8\"/><path d=\"M9 19.8V15m0 0H4.2M9 15l-6 6\"/><path d=\"M15 4.2V9m0 0h4.8M15 9l6-6\"/><path d=\"M9 4.2V9m0 0H4.2M9 9 3 3\"/>","shrub":"<path d=\"M12 22v-7l-2-2\"/><path d=\"M17 8v.8A6 6 0 0 1 13.8 20H10A6.5 6.5 0 0 1 7 8a5 5 0 0 1 10 0Z\"/><path d=\"m14 14-2 2\"/>","shuffle":"<path d=\"M2 18h1.4c1.3 0 2.5-.6 3.3-1.7l6.1-8.6c.7-1.1 2-1.7 3.3-1.7H22\"/><path d=\"m18 2 4 4-4 4\"/><path d=\"M2 6h1.9c1.5 0 2.9.9 3.6 2.2\"/><path d=\"M22 18h-5.9c-1.3 0-2.6-.7-3.3-1.8l-.5-.8\"/><path d=\"m18 14 4 4-4 4\"/>","sigma":"<path d=\"M18 7V5a1 1 0 0 0-1-1H6.5a.5.5 0 0 0-.4.8l4.5 6a2 2 0 0 1 0 2.4l-4.5 6a.5.5 0 0 0 .4.8H17a1 1 0 0 0 1-1v-2\"/>","signal-high":"<path d=\"M2 20h.01\"/><path d=\"M7 20v-4\"/><path d=\"M12 20v-8\"/><path d=\"M17 20V8\"/>","signal-low":"<path d=\"M2 20h.01\"/><path d=\"M7 20v-4\"/>","signal-medium":"<path d=\"M2 20h.01\"/><path d=\"M7 20v-4\"/><path d=\"M12 20v-8\"/>","signal-zero":"<path d=\"M2 20h.01\"/>","signal":"<path d=\"M2 20h.01\"/><path d=\"M7 20v-4\"/><path d=\"M12 20v-8\"/><path d=\"M17 20V8\"/><path d=\"M22 4v16\"/>","signature":"<path d=\"m21 17-2.156-1.868A.5.5 0 0 0 18 15.5v.5a1 1 0 0 1-1 1h-2a1 1 0 0 1-1-1c0-2.545-3.991-3.97-8.5-4a1 1 0 0 0 0 5c4.153 0 4.745-11.295 5.708-13.5a2.5 2.5 0 1 1 3.31 3.284\"/><path d=\"M3 21h18\"/>","signpost-big":"<path d=\"M10 9H4L2 7l2-2h6\"/><path d=\"M14 5h6l2 2-2 2h-6\"/><path d=\"M10 22V4a2 2 0 1 1 4 0v18\"/><path d=\"M8 22h8\"/>","signpost":"<path d=\"M12 13v8\"/><path d=\"M12 3v3\"/><path d=\"M18 6a2 2 0 0 1 1.387.56l2.307 2.22a1 1 0 0 1 0 1.44l-2.307 2.22A2 2 0 0 1 18 13H6a2 2 0 0 1-1.387-.56l-2.306-2.22a1 1 0 0 1 0-1.44l2.306-2.22A2 2 0 0 1 6 6z\"/>","siren":"<path d=\"M7 18v-6a5 5 0 1 1 10 0v6\"/><path d=\"M5 21a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-1a2 2 0 0 0-2-2H7a2 2 0 0 0-2 2z\"/><path d=\"M21 12h1\"/><path d=\"M18.5 4.5 18 5\"/><path d=\"M2 12h1\"/><path d=\"M12 2v1\"/><path d=\"m4.929 4.929.707.707\"/><path d=\"M12 12v6\"/>","skip-back":"<polygon points=\"19 20 9 12 19 4 19 20\"/><line x1=\"5\" x2=\"5\" y1=\"19\" y2=\"5\"/>","skip-forward":"<polygon points=\"5 4 15 12 5 20 5 4\"/><line x1=\"19\" x2=\"19\" y1=\"5\" y2=\"19\"/>","skull":"<path d=\"m12.5 17-.5-1-.5 1h1z\"/><path d=\"M15 22a1 1 0 0 0 1-1v-1a2 2 0 0 0 1.56-3.25 8 8 0 1 0-11.12 0A2 2 0 0 0 8 20v1a1 1 0 0 0 1 1z\"/><circle cx=\"15\" cy=\"12\" r=\"1\"/><circle cx=\"9\" cy=\"12\" r=\"1\"/>","slack":"<rect width=\"3\" height=\"8\" x=\"13\" y=\"2\" rx=\"1.5\"/><path d=\"M19 8.5V10h1.5A1.5 1.5 0 1 0 19 8.5\"/><rect width=\"3\" height=\"8\" x=\"8\" y=\"14\" rx=\"1.5\"/><path d=\"M5 15.5V14H3.5A1.5 1.5 0 1 0 5 15.5\"/><rect width=\"8\" height=\"3\" x=\"14\" y=\"13\" rx=\"1.5\"/><path d=\"M15.5 19H14v1.5a1.5 1.5 0 1 0 1.5-1.5\"/><rect width=\"8\" height=\"3\" x=\"2\" y=\"8\" rx=\"1.5\"/><path d=\"M8.5 5H10V3.5A1.5 1.5 0 1 0 8.5 5\"/>","slash":"<path d=\"M22 2 2 22\"/>","slice":"<path d=\"M11 16.586V19a1 1 0 0 1-1 1H2L18.37 3.63a1 1 0 1 1 3 3l-9.663 9.663a1 1 0 0 1-1.414 0L8 14\"/>","sliders-horizontal":"<line x1=\"21\" x2=\"14\" y1=\"4\" y2=\"4\"/><line x1=\"10\" x2=\"3\" y1=\"4\" y2=\"4\"/><line x1=\"21\" x2=\"12\" y1=\"12\" y2=\"12\"/><line x1=\"8\" x2=\"3\" y1=\"12\" y2=\"12\"/><line x1=\"21\" x2=\"16\" y1=\"20\" y2=\"20\"/><line x1=\"12\" x2=\"3\" y1=\"20\" y2=\"20\"/><line x1=\"14\" x2=\"14\" y1=\"2\" y2=\"6\"/><line x1=\"8\" x2=\"8\" y1=\"10\" y2=\"14\"/><line x1=\"16\" x2=\"16\" y1=\"18\" y2=\"22\"/>","sliders-vertical":"<line x1=\"4\" x2=\"4\" y1=\"21\" y2=\"14\"/><line x1=\"4\" x2=\"4\" y1=\"10\" y2=\"3\"/><line x1=\"12\" x2=\"12\" y1=\"21\" y2=\"12\"/><line x1=\"12\" x2=\"12\" y1=\"8\" y2=\"3\"/><line x1=\"20\" x2=\"20\" y1=\"21\" y2=\"16\"/><line x1=\"20\" x2=\"20\" y1=\"12\" y2=\"3\"/><line x1=\"2\" x2=\"6\" y1=\"14\" y2=\"14\"/><line x1=\"10\" x2=\"14\" y1=\"8\" y2=\"8\"/><line x1=\"18\" x2=\"22\" y1=\"16\" y2=\"16\"/>","smartphone-charging":"<rect width=\"14\" height=\"20\" x=\"5\" y=\"2\" rx=\"2\" ry=\"2\"/><path d=\"M12.667 8 10 12h4l-2.667 4\"/>","smartphone-nfc":"<rect width=\"7\" height=\"12\" x=\"2\" y=\"6\" rx=\"1\"/><path d=\"M13 8.32a7.43 7.43 0 0 1 0 7.36\"/><path d=\"M16.46 6.21a11.76 11.76 0 0 1 0 11.58\"/><path d=\"M19.91 4.1a15.91 15.91 0 0 1 .01 15.8\"/>","smartphone":"<rect width=\"14\" height=\"20\" x=\"5\" y=\"2\" rx=\"2\" ry=\"2\"/><path d=\"M12 18h.01\"/>","smile-plus":"<path d=\"M22 11v1a10 10 0 1 1-9-10\"/><path d=\"M8 14s1.5 2 4 2 4-2 4-2\"/><line x1=\"9\" x2=\"9.01\" y1=\"9\" y2=\"9\"/><line x1=\"15\" x2=\"15.01\" y1=\"9\" y2=\"9\"/><path d=\"M16 5h6\"/><path d=\"M19 2v6\"/>","smile":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><path d=\"M8 14s1.5 2 4 2 4-2 4-2\"/><line x1=\"9\" x2=\"9.01\" y1=\"9\" y2=\"9\"/><line x1=\"15\" x2=\"15.01\" y1=\"9\" y2=\"9\"/>","snail":"<path d=\"M2 13a6 6 0 1 0 12 0 4 4 0 1 0-8 0 2 2 0 0 0 4 0\"/><circle cx=\"10\" cy=\"13\" r=\"8\"/><path d=\"M2 21h12c4.4 0 8-3.6 8-8V7a2 2 0 1 0-4 0v6\"/><path d=\"M18 3 19.1 5.2\"/><path d=\"M22 3 20.9 5.2\"/>","snowflake":"<line x1=\"2\" x2=\"22\" y1=\"12\" y2=\"12\"/><line x1=\"12\" x2=\"12\" y1=\"2\" y2=\"22\"/><path d=\"m20 16-4-4 4-4\"/><path d=\"m4 8 4 4-4 4\"/><path d=\"m16 4-4 4-4-4\"/><path d=\"m8 20 4-4 4 4\"/>","sofa":"<path d=\"M20 9V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v3\"/><path d=\"M2 16a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-5a2 2 0 0 0-4 0v1.5a.5.5 0 0 1-.5.5h-11a.5.5 0 0 1-.5-.5V11a2 2 0 0 0-4 0z\"/><path d=\"M4 18v2\"/><path d=\"M20 18v2\"/><path d=\"M12 4v9\"/>","soup":"<path d=\"M12 21a9 9 0 0 0 9-9H3a9 9 0 0 0 9 9Z\"/><path d=\"M7 21h10\"/><path d=\"M19.5 12 22 6\"/><path d=\"M16.25 3c.27.1.8.53.75 1.36-.06.83-.93 1.2-1 2.02-.05.78.34 1.24.73 1.62\"/><path d=\"M11.25 3c.27.1.8.53.74 1.36-.05.83-.93 1.2-.98 2.02-.06.78.33 1.24.72 1.62\"/><path d=\"M6.25 3c.27.1.8.53.75 1.36-.06.83-.93 1.2-1 2.02-.05.78.34 1.24.74 1.62\"/>","space":"<path d=\"M22 17v1c0 .5-.5 1-1 1H3c-.5 0-1-.5-1-1v-1\"/>","spade":"<path d=\"M5 9c-1.5 1.5-3 3.2-3 5.5A5.5 5.5 0 0 0 7.5 20c1.8 0 3-.5 4.5-2 1.5 1.5 2.7 2 4.5 2a5.5 5.5 0 0 0 5.5-5.5c0-2.3-1.5-4-3-5.5l-7-7-7 7Z\"/><path d=\"M12 18v4\"/>","sparkle":"<path d=\"M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z\"/>","sparkles":"<path d=\"M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z\"/><path d=\"M20 3v4\"/><path d=\"M22 5h-4\"/><path d=\"M4 17v2\"/><path d=\"M5 18H3\"/>","speaker":"<rect width=\"16\" height=\"20\" x=\"4\" y=\"2\" rx=\"2\"/><path d=\"M12 6h.01\"/><circle cx=\"12\" cy=\"14\" r=\"4\"/><path d=\"M12 14h.01\"/>","speech":"<path d=\"M8.8 20v-4.1l1.9.2a2.3 2.3 0 0 0 2.164-2.1V8.3A5.37 5.37 0 0 0 2 8.25c0 2.8.656 3.054 1 4.55a5.77 5.77 0 0 1 .029 2.758L2 20\"/><path d=\"M19.8 17.8a7.5 7.5 0 0 0 .003-10.603\"/><path d=\"M17 15a3.5 3.5 0 0 0-.025-4.975\"/>","spell-check-2":"<path d=\"m6 16 6-12 6 12\"/><path d=\"M8 12h8\"/><path d=\"M4 21c1.1 0 1.1-1 2.3-1s1.1 1 2.3 1c1.1 0 1.1-1 2.3-1 1.1 0 1.1 1 2.3 1 1.1 0 1.1-1 2.3-1 1.1 0 1.1 1 2.3 1 1.1 0 1.1-1 2.3-1\"/>","spell-check":"<path d=\"m6 16 6-12 6 12\"/><path d=\"M8 12h8\"/><path d=\"m16 20 2 2 4-4\"/>","spline":"<circle cx=\"19\" cy=\"5\" r=\"2\"/><circle cx=\"5\" cy=\"19\" r=\"2\"/><path d=\"M5 17A12 12 0 0 1 17 5\"/>","split":"<path d=\"M16 3h5v5\"/><path d=\"M8 3H3v5\"/><path d=\"M12 22v-8.3a4 4 0 0 0-1.172-2.872L3 3\"/><path d=\"m15 9 6-6\"/>","spray-can":"<path d=\"M3 3h.01\"/><path d=\"M7 5h.01\"/><path d=\"M11 7h.01\"/><path d=\"M3 7h.01\"/><path d=\"M7 9h.01\"/><path d=\"M3 11h.01\"/><rect width=\"4\" height=\"4\" x=\"15\" y=\"5\"/><path d=\"m19 9 2 2v10c0 .6-.4 1-1 1h-6c-.6 0-1-.4-1-1V11l2-2\"/><path d=\"m13 14 8-2\"/><path d=\"m13 19 8-2\"/>","sprout":"<path d=\"M7 20h10\"/><path d=\"M10 20c5.5-2.5.8-6.4 3-10\"/><path d=\"M9.5 9.4c1.1.8 1.8 2.2 2.3 3.7-2 .4-3.5.4-4.8-.3-1.2-.6-2.3-1.9-3-4.2 2.8-.5 4.4 0 5.5.8z\"/><path d=\"M14.1 6a7 7 0 0 0-1.1 4c1.9-.1 3.3-.6 4.3-1.4 1-1 1.6-2.3 1.7-4.6-2.7.1-4 1-4.9 2z\"/>","square-activity":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"M17 12h-2l-2 5-2-10-2 5H7\"/>","square-arrow-down-left":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"m16 8-8 8\"/><path d=\"M16 16H8V8\"/>","square-arrow-down-right":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"m8 8 8 8\"/><path d=\"M16 8v8H8\"/>","square-arrow-down":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"M12 8v8\"/><path d=\"m8 12 4 4 4-4\"/>","square-arrow-left":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"m12 8-4 4 4 4\"/><path d=\"M16 12H8\"/>","square-arrow-out-down-left":"<path d=\"M13 21h6a2 2 0 0 0 2-2V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v6\"/><path d=\"m3 21 9-9\"/><path d=\"M9 21H3v-6\"/>","square-arrow-out-down-right":"<path d=\"M21 11V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h6\"/><path d=\"m21 21-9-9\"/><path d=\"M21 15v6h-6\"/>","square-arrow-out-up-left":"<path d=\"M13 3h6a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-6\"/><path d=\"m3 3 9 9\"/><path d=\"M3 9V3h6\"/>","square-arrow-out-up-right":"<path d=\"M21 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h6\"/><path d=\"m21 3-9 9\"/><path d=\"M15 3h6v6\"/>","square-arrow-right":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"M8 12h8\"/><path d=\"m12 16 4-4-4-4\"/>","square-arrow-up-left":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"M8 16V8h8\"/><path d=\"M16 16 8 8\"/>","square-arrow-up-right":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"M8 8h8v8\"/><path d=\"m8 16 8-8\"/>","square-arrow-up":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"m16 12-4-4-4 4\"/><path d=\"M12 16V8\"/>","square-asterisk":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"M12 8v8\"/><path d=\"m8.5 14 7-4\"/><path d=\"m8.5 10 7 4\"/>","square-bottom-dashed-scissors":"<path d=\"M4 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2\"/><path d=\"M10 22H8\"/><path d=\"M16 22h-2\"/><circle cx=\"8\" cy=\"8\" r=\"2\"/><path d=\"M9.414 9.414 12 12\"/><path d=\"M14.8 14.8 18 18\"/><circle cx=\"8\" cy=\"16\" r=\"2\"/><path d=\"m18 6-8.586 8.586\"/>","square-chart-gantt":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"M9 8h7\"/><path d=\"M8 12h6\"/><path d=\"M11 16h5\"/>","square-check-big":"<path d=\"M21 10.5V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h12.5\"/><path d=\"m9 11 3 3L22 4\"/>","square-check":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"m9 12 2 2 4-4\"/>","square-chevron-down":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"m16 10-4 4-4-4\"/>","square-chevron-left":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"m14 16-4-4 4-4\"/>","square-chevron-right":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"m10 8 4 4-4 4\"/>","square-chevron-up":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"m8 14 4-4 4 4\"/>","square-code":"<path d=\"M10 9.5 8 12l2 2.5\"/><path d=\"m14 9.5 2 2.5-2 2.5\"/><rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/>","square-dashed-bottom-code":"<path d=\"M10 9.5 8 12l2 2.5\"/><path d=\"M14 21h1\"/><path d=\"m14 9.5 2 2.5-2 2.5\"/><path d=\"M5 21a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2\"/><path d=\"M9 21h1\"/>","square-dashed-bottom":"<path d=\"M5 21a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2\"/><path d=\"M9 21h1\"/><path d=\"M14 21h1\"/>","square-dashed-kanban":"<path d=\"M8 7v7\"/><path d=\"M12 7v4\"/><path d=\"M16 7v9\"/><path d=\"M5 3a2 2 0 0 0-2 2\"/><path d=\"M9 3h1\"/><path d=\"M14 3h1\"/><path d=\"M19 3a2 2 0 0 1 2 2\"/><path d=\"M21 9v1\"/><path d=\"M21 14v1\"/><path d=\"M21 19a2 2 0 0 1-2 2\"/><path d=\"M14 21h1\"/><path d=\"M9 21h1\"/><path d=\"M5 21a2 2 0 0 1-2-2\"/><path d=\"M3 14v1\"/><path d=\"M3 9v1\"/>","square-dashed-mouse-pointer":"<path d=\"M12.034 12.681a.498.498 0 0 1 .647-.647l9 3.5a.5.5 0 0 1-.033.943l-3.444 1.068a1 1 0 0 0-.66.66l-1.067 3.443a.5.5 0 0 1-.943.033z\"/><path d=\"M5 3a2 2 0 0 0-2 2\"/><path d=\"M19 3a2 2 0 0 1 2 2\"/><path d=\"M5 21a2 2 0 0 1-2-2\"/><path d=\"M9 3h1\"/><path d=\"M9 21h2\"/><path d=\"M14 3h1\"/><path d=\"M3 9v1\"/><path d=\"M21 9v2\"/><path d=\"M3 14v1\"/>","square-dashed":"<path d=\"M5 3a2 2 0 0 0-2 2\"/><path d=\"M19 3a2 2 0 0 1 2 2\"/><path d=\"M21 19a2 2 0 0 1-2 2\"/><path d=\"M5 21a2 2 0 0 1-2-2\"/><path d=\"M9 3h1\"/><path d=\"M9 21h1\"/><path d=\"M14 3h1\"/><path d=\"M14 21h1\"/><path d=\"M3 9v1\"/><path d=\"M21 9v1\"/><path d=\"M3 14v1\"/><path d=\"M21 14v1\"/>","square-divide":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\" ry=\"2\"/><line x1=\"8\" x2=\"16\" y1=\"12\" y2=\"12\"/><line x1=\"12\" x2=\"12\" y1=\"16\" y2=\"16\"/><line x1=\"12\" x2=\"12\" y1=\"8\" y2=\"8\"/>","square-dot":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><circle cx=\"12\" cy=\"12\" r=\"1\"/>","square-equal":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"M7 10h10\"/><path d=\"M7 14h10\"/>","square-function":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\" ry=\"2\"/><path d=\"M9 17c2 0 2.8-1 2.8-2.8V10c0-2 1-3.3 3.2-3\"/><path d=\"M9 11.2h5.7\"/>","square-kanban":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"M8 7v7\"/><path d=\"M12 7v4\"/><path d=\"M16 7v9\"/>","square-library":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"M7 7v10\"/><path d=\"M11 7v10\"/><path d=\"m15 7 2 10\"/>","square-m":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"M8 16V8l4 4 4-4v8\"/>","square-menu":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"M7 8h10\"/><path d=\"M7 12h10\"/><path d=\"M7 16h10\"/>","square-minus":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"M8 12h8\"/>","square-mouse-pointer":"<path d=\"M12.034 12.681a.498.498 0 0 1 .647-.647l9 3.5a.5.5 0 0 1-.033.943l-3.444 1.068a1 1 0 0 0-.66.66l-1.067 3.443a.5.5 0 0 1-.943.033z\"/><path d=\"M21 11V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h6\"/>","square-parking-off":"<path d=\"M3.6 3.6A2 2 0 0 1 5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-.59 1.41\"/><path d=\"M3 8.7V19a2 2 0 0 0 2 2h10.3\"/><path d=\"m2 2 20 20\"/><path d=\"M13 13a3 3 0 1 0 0-6H9v2\"/><path d=\"M9 17v-2.3\"/>","square-parking":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"M9 17V7h4a3 3 0 0 1 0 6H9\"/>","square-pen":"<path d=\"M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7\"/><path d=\"M18.375 2.625a1 1 0 0 1 3 3l-9.013 9.014a2 2 0 0 1-.853.505l-2.873.84a.5.5 0 0 1-.62-.62l.84-2.873a2 2 0 0 1 .506-.852z\"/>","square-percent":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"m15 9-6 6\"/><path d=\"M9 9h.01\"/><path d=\"M15 15h.01\"/>","square-pi":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"M7 7h10\"/><path d=\"M10 7v10\"/><path d=\"M16 17a2 2 0 0 1-2-2V7\"/>","square-pilcrow":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"M12 12H9.5a2.5 2.5 0 0 1 0-5H17\"/><path d=\"M12 7v10\"/><path d=\"M16 7v10\"/>","square-play":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"m9 8 6 4-6 4Z\"/>","square-plus":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"M8 12h8\"/><path d=\"M12 8v8\"/>","square-power":"<path d=\"M12 7v4\"/><path d=\"M7.998 9.003a5 5 0 1 0 8-.005\"/><rect x=\"3\" y=\"3\" width=\"18\" height=\"18\" rx=\"2\"/>","square-radical":"<path d=\"M7 12h2l2 5 2-10h4\"/><rect x=\"3\" y=\"3\" width=\"18\" height=\"18\" rx=\"2\"/>","square-scissors":"<rect width=\"20\" height=\"20\" x=\"2\" y=\"2\" rx=\"2\"/><circle cx=\"8\" cy=\"8\" r=\"2\"/><path d=\"M9.414 9.414 12 12\"/><path d=\"M14.8 14.8 18 18\"/><circle cx=\"8\" cy=\"16\" r=\"2\"/><path d=\"m18 6-8.586 8.586\"/>","square-sigma":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"M16 8.9V7H8l4 5-4 5h8v-1.9\"/>","square-slash":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><line x1=\"9\" x2=\"15\" y1=\"15\" y2=\"9\"/>","square-split-horizontal":"<path d=\"M8 19H5c-1 0-2-1-2-2V7c0-1 1-2 2-2h3\"/><path d=\"M16 5h3c1 0 2 1 2 2v10c0 1-1 2-2 2h-3\"/><line x1=\"12\" x2=\"12\" y1=\"4\" y2=\"20\"/>","square-split-vertical":"<path d=\"M5 8V5c0-1 1-2 2-2h10c1 0 2 1 2 2v3\"/><path d=\"M19 16v3c0 1-1 2-2 2H7c-1 0-2-1-2-2v-3\"/><line x1=\"4\" x2=\"20\" y1=\"12\" y2=\"12\"/>","square-square":"<rect x=\"3\" y=\"3\" width=\"18\" height=\"18\" rx=\"2\"/><rect x=\"8\" y=\"8\" width=\"8\" height=\"8\" rx=\"1\"/>","square-stack":"<path d=\"M4 10c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h4c1.1 0 2 .9 2 2\"/><path d=\"M10 16c-1.1 0-2-.9-2-2v-4c0-1.1.9-2 2-2h4c1.1 0 2 .9 2 2\"/><rect width=\"8\" height=\"8\" x=\"14\" y=\"14\" rx=\"2\"/>","square-terminal":"<path d=\"m7 11 2-2-2-2\"/><path d=\"M11 13h4\"/><rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\" ry=\"2\"/>","square-user-round":"<path d=\"M18 21a6 6 0 0 0-12 0\"/><circle cx=\"12\" cy=\"11\" r=\"4\"/><rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/>","square-user":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><circle cx=\"12\" cy=\"10\" r=\"3\"/><path d=\"M7 21v-2a2 2 0 0 1 2-2h6a2 2 0 0 1 2 2v2\"/>","square-x":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\" ry=\"2\"/><path d=\"m15 9-6 6\"/><path d=\"m9 9 6 6\"/>","square":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/>","squircle":"<path d=\"M12 3c7.2 0 9 1.8 9 9s-1.8 9-9 9-9-1.8-9-9 1.8-9 9-9\"/>","squirrel":"<path d=\"M15.236 22a3 3 0 0 0-2.2-5\"/><path d=\"M16 20a3 3 0 0 1 3-3h1a2 2 0 0 0 2-2v-2a4 4 0 0 0-4-4V4\"/><path d=\"M18 13h.01\"/><path d=\"M18 6a4 4 0 0 0-4 4 7 7 0 0 0-7 7c0-5 4-5 4-10.5a4.5 4.5 0 1 0-9 0 2.5 2.5 0 0 0 5 0C7 10 3 11 3 17c0 2.8 2.2 5 5 5h10\"/>","stamp":"<path d=\"M5 22h14\"/><path d=\"M19.27 13.73A2.5 2.5 0 0 0 17.5 13h-11A2.5 2.5 0 0 0 4 15.5V17a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-1.5c0-.66-.26-1.3-.73-1.77Z\"/><path d=\"M14 13V8.5C14 7 15 7 15 5a3 3 0 0 0-3-3c-1.66 0-3 1-3 3s1 2 1 3.5V13\"/>","star-half":"<path d=\"M12 18.338a2.1 2.1 0 0 0-.987.244L6.396 21.01a.53.53 0 0 1-.77-.56l.881-5.139a2.12 2.12 0 0 0-.611-1.879L2.16 9.795a.53.53 0 0 1 .294-.906l5.165-.755a2.12 2.12 0 0 0 1.597-1.16l2.309-4.679A.53.53 0 0 1 12 2\"/>","star-off":"<path d=\"M8.34 8.34 2 9.27l5 4.87L5.82 21 12 17.77 18.18 21l-.59-3.43\"/><path d=\"M18.42 12.76 22 9.27l-6.91-1L12 2l-1.44 2.91\"/><line x1=\"2\" x2=\"22\" y1=\"2\" y2=\"22\"/>","star":"<path d=\"M11.525 2.295a.53.53 0 0 1 .95 0l2.31 4.679a2.123 2.123 0 0 0 1.595 1.16l5.166.756a.53.53 0 0 1 .294.904l-3.736 3.638a2.123 2.123 0 0 0-.611 1.878l.882 5.14a.53.53 0 0 1-.771.56l-4.618-2.428a2.122 2.122 0 0 0-1.973 0L6.396 21.01a.53.53 0 0 1-.77-.56l.881-5.139a2.122 2.122 0 0 0-.611-1.879L2.16 9.795a.53.53 0 0 1 .294-.906l5.165-.755a2.122 2.122 0 0 0 1.597-1.16z\"/>","step-back":"<line x1=\"18\" x2=\"18\" y1=\"20\" y2=\"4\"/><polygon points=\"14,20 4,12 14,4\"/>","step-forward":"<line x1=\"6\" x2=\"6\" y1=\"4\" y2=\"20\"/><polygon points=\"10,4 20,12 10,20\"/>","stethoscope":"<path d=\"M11 2v2\"/><path d=\"M5 2v2\"/><path d=\"M5 3H4a2 2 0 0 0-2 2v4a6 6 0 0 0 12 0V5a2 2 0 0 0-2-2h-1\"/><path d=\"M8 15a6 6 0 0 0 12 0v-3\"/><circle cx=\"20\" cy=\"10\" r=\"2\"/>","sticker":"<path d=\"M15.5 3H5a2 2 0 0 0-2 2v14c0 1.1.9 2 2 2h14a2 2 0 0 0 2-2V8.5L15.5 3Z\"/><path d=\"M14 3v4a2 2 0 0 0 2 2h4\"/><path d=\"M8 13h.01\"/><path d=\"M16 13h.01\"/><path d=\"M10 16s.8 1 2 1c1.3 0 2-1 2-1\"/>","sticky-note":"<path d=\"M16 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V8Z\"/><path d=\"M15 3v4a2 2 0 0 0 2 2h4\"/>","store":"<path d=\"m2 7 4.41-4.41A2 2 0 0 1 7.83 2h8.34a2 2 0 0 1 1.42.59L22 7\"/><path d=\"M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8\"/><path d=\"M15 22v-4a2 2 0 0 0-2-2h-2a2 2 0 0 0-2 2v4\"/><path d=\"M2 7h20\"/><path d=\"M22 7v3a2 2 0 0 1-2 2a2.7 2.7 0 0 1-1.59-.63.7.7 0 0 0-.82 0A2.7 2.7 0 0 1 16 12a2.7 2.7 0 0 1-1.59-.63.7.7 0 0 0-.82 0A2.7 2.7 0 0 1 12 12a2.7 2.7 0 0 1-1.59-.63.7.7 0 0 0-.82 0A2.7 2.7 0 0 1 8 12a2.7 2.7 0 0 1-1.59-.63.7.7 0 0 0-.82 0A2.7 2.7 0 0 1 4 12a2 2 0 0 1-2-2V7\"/>","stretch-horizontal":"<rect width=\"20\" height=\"6\" x=\"2\" y=\"4\" rx=\"2\"/><rect width=\"20\" height=\"6\" x=\"2\" y=\"14\" rx=\"2\"/>","stretch-vertical":"<rect width=\"6\" height=\"20\" x=\"4\" y=\"2\" rx=\"2\"/><rect width=\"6\" height=\"20\" x=\"14\" y=\"2\" rx=\"2\"/>","strikethrough":"<path d=\"M16 4H9a3 3 0 0 0-2.83 4\"/><path d=\"M14 12a4 4 0 0 1 0 8H6\"/><line x1=\"4\" x2=\"20\" y1=\"12\" y2=\"12\"/>","subscript":"<path d=\"m4 5 8 8\"/><path d=\"m12 5-8 8\"/><path d=\"M20 19h-4c0-1.5.44-2 1.5-2.5S20 15.33 20 14c0-.47-.17-.93-.48-1.29a2.11 2.11 0 0 0-2.62-.44c-.42.24-.74.62-.9 1.07\"/>","sun-dim":"<circle cx=\"12\" cy=\"12\" r=\"4\"/><path d=\"M12 4h.01\"/><path d=\"M20 12h.01\"/><path d=\"M12 20h.01\"/><path d=\"M4 12h.01\"/><path d=\"M17.657 6.343h.01\"/><path d=\"M17.657 17.657h.01\"/><path d=\"M6.343 17.657h.01\"/><path d=\"M6.343 6.343h.01\"/>","sun-medium":"<circle cx=\"12\" cy=\"12\" r=\"4\"/><path d=\"M12 3v1\"/><path d=\"M12 20v1\"/><path d=\"M3 12h1\"/><path d=\"M20 12h1\"/><path d=\"m18.364 5.636-.707.707\"/><path d=\"m6.343 17.657-.707.707\"/><path d=\"m5.636 5.636.707.707\"/><path d=\"m17.657 17.657.707.707\"/>","sun-moon":"<path d=\"M12 8a2.83 2.83 0 0 0 4 4 4 4 0 1 1-4-4\"/><path d=\"M12 2v2\"/><path d=\"M12 20v2\"/><path d=\"m4.9 4.9 1.4 1.4\"/><path d=\"m17.7 17.7 1.4 1.4\"/><path d=\"M2 12h2\"/><path d=\"M20 12h2\"/><path d=\"m6.3 17.7-1.4 1.4\"/><path d=\"m19.1 4.9-1.4 1.4\"/>","sun-snow":"<path d=\"M10 9a3 3 0 1 0 0 6\"/><path d=\"M2 12h1\"/><path d=\"M14 21V3\"/><path d=\"M10 4V3\"/><path d=\"M10 21v-1\"/><path d=\"m3.64 18.36.7-.7\"/><path d=\"m4.34 6.34-.7-.7\"/><path d=\"M14 12h8\"/><path d=\"m17 4-3 3\"/><path d=\"m14 17 3 3\"/><path d=\"m21 15-3-3 3-3\"/>","sun":"<circle cx=\"12\" cy=\"12\" r=\"4\"/><path d=\"M12 2v2\"/><path d=\"M12 20v2\"/><path d=\"m4.93 4.93 1.41 1.41\"/><path d=\"m17.66 17.66 1.41 1.41\"/><path d=\"M2 12h2\"/><path d=\"M20 12h2\"/><path d=\"m6.34 17.66-1.41 1.41\"/><path d=\"m19.07 4.93-1.41 1.41\"/>","sunrise":"<path d=\"M12 2v8\"/><path d=\"m4.93 10.93 1.41 1.41\"/><path d=\"M2 18h2\"/><path d=\"M20 18h2\"/><path d=\"m19.07 10.93-1.41 1.41\"/><path d=\"M22 22H2\"/><path d=\"m8 6 4-4 4 4\"/><path d=\"M16 18a4 4 0 0 0-8 0\"/>","sunset":"<path d=\"M12 10V2\"/><path d=\"m4.93 10.93 1.41 1.41\"/><path d=\"M2 18h2\"/><path d=\"M20 18h2\"/><path d=\"m19.07 10.93-1.41 1.41\"/><path d=\"M22 22H2\"/><path d=\"m16 6-4 4-4-4\"/><path d=\"M16 18a4 4 0 0 0-8 0\"/>","superscript":"<path d=\"m4 19 8-8\"/><path d=\"m12 19-8-8\"/><path d=\"M20 12h-4c0-1.5.442-2 1.5-2.5S20 8.334 20 7.002c0-.472-.17-.93-.484-1.29a2.105 2.105 0 0 0-2.617-.436c-.42.239-.738.614-.899 1.06\"/>","swatch-book":"<path d=\"M11 17a4 4 0 0 1-8 0V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2Z\"/><path d=\"M16.7 13H19a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2H7\"/><path d=\"M 7 17h.01\"/><path d=\"m11 8 2.3-2.3a2.4 2.4 0 0 1 3.404.004L18.6 7.6a2.4 2.4 0 0 1 .026 3.434L9.9 19.8\"/>","swiss-franc":"<path d=\"M10 21V3h8\"/><path d=\"M6 16h9\"/><path d=\"M10 9.5h7\"/>","switch-camera":"<path d=\"M11 19H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h5\"/><path d=\"M13 5h7a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-5\"/><circle cx=\"12\" cy=\"12\" r=\"3\"/><path d=\"m18 22-3-3 3-3\"/><path d=\"m6 2 3 3-3 3\"/>","sword":"<polyline points=\"14.5 17.5 3 6 3 3 6 3 17.5 14.5\"/><line x1=\"13\" x2=\"19\" y1=\"19\" y2=\"13\"/><line x1=\"16\" x2=\"20\" y1=\"16\" y2=\"20\"/><line x1=\"19\" x2=\"21\" y1=\"21\" y2=\"19\"/>","swords":"<polyline points=\"14.5 17.5 3 6 3 3 6 3 17.5 14.5\"/><line x1=\"13\" x2=\"19\" y1=\"19\" y2=\"13\"/><line x1=\"16\" x2=\"20\" y1=\"16\" y2=\"20\"/><line x1=\"19\" x2=\"21\" y1=\"21\" y2=\"19\"/><polyline points=\"14.5 6.5 18 3 21 3 21 6 17.5 9.5\"/><line x1=\"5\" x2=\"9\" y1=\"14\" y2=\"18\"/><line x1=\"7\" x2=\"4\" y1=\"17\" y2=\"20\"/><line x1=\"3\" x2=\"5\" y1=\"19\" y2=\"21\"/>","syringe":"<path d=\"m18 2 4 4\"/><path d=\"m17 7 3-3\"/><path d=\"M19 9 8.7 19.3c-1 1-2.5 1-3.4 0l-.6-.6c-1-1-1-2.5 0-3.4L15 5\"/><path d=\"m9 11 4 4\"/><path d=\"m5 19-3 3\"/><path d=\"m14 4 6 6\"/>","table-2":"<path d=\"M9 3H5a2 2 0 0 0-2 2v4m6-6h10a2 2 0 0 1 2 2v4M9 3v18m0 0h10a2 2 0 0 0 2-2V9M9 21H5a2 2 0 0 1-2-2V9m0 0h18\"/>","table-cells-merge":"<path d=\"M12 21v-6\"/><path d=\"M12 9V3\"/><path d=\"M3 15h18\"/><path d=\"M3 9h18\"/><rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/>","table-cells-split":"<path d=\"M12 15V9\"/><path d=\"M3 15h18\"/><path d=\"M3 9h18\"/><rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/>","table-columns-split":"<path d=\"M14 14v2\"/><path d=\"M14 20v2\"/><path d=\"M14 2v2\"/><path d=\"M14 8v2\"/><path d=\"M2 15h8\"/><path d=\"M2 3h6a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H2\"/><path d=\"M2 9h8\"/><path d=\"M22 15h-4\"/><path d=\"M22 3h-2a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h2\"/><path d=\"M22 9h-4\"/><path d=\"M5 3v18\"/>","table-of-contents":"<path d=\"M16 12H3\"/><path d=\"M16 18H3\"/><path d=\"M16 6H3\"/><path d=\"M21 12h.01\"/><path d=\"M21 18h.01\"/><path d=\"M21 6h.01\"/>","table-properties":"<path d=\"M15 3v18\"/><rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"M21 9H3\"/><path d=\"M21 15H3\"/>","table-rows-split":"<path d=\"M14 10h2\"/><path d=\"M15 22v-8\"/><path d=\"M15 2v4\"/><path d=\"M2 10h2\"/><path d=\"M20 10h2\"/><path d=\"M3 19h18\"/><path d=\"M3 22v-6a2 2 135 0 1 2-2h14a2 2 45 0 1 2 2v6\"/><path d=\"M3 2v2a2 2 45 0 0 2 2h14a2 2 135 0 0 2-2V2\"/><path d=\"M8 10h2\"/><path d=\"M9 22v-8\"/><path d=\"M9 2v4\"/>","table":"<path d=\"M12 3v18\"/><rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"M3 9h18\"/><path d=\"M3 15h18\"/>","tablet-smartphone":"<rect width=\"10\" height=\"14\" x=\"3\" y=\"8\" rx=\"2\"/><path d=\"M5 4a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2h-2.4\"/><path d=\"M8 18h.01\"/>","tablet":"<rect width=\"16\" height=\"20\" x=\"4\" y=\"2\" rx=\"2\" ry=\"2\"/><line x1=\"12\" x2=\"12.01\" y1=\"18\" y2=\"18\"/>","tablets":"<circle cx=\"7\" cy=\"7\" r=\"5\"/><circle cx=\"17\" cy=\"17\" r=\"5\"/><path d=\"M12 17h10\"/><path d=\"m3.46 10.54 7.08-7.08\"/>","tag":"<path d=\"M12.586 2.586A2 2 0 0 0 11.172 2H4a2 2 0 0 0-2 2v7.172a2 2 0 0 0 .586 1.414l8.704 8.704a2.426 2.426 0 0 0 3.42 0l6.58-6.58a2.426 2.426 0 0 0 0-3.42z\"/><circle cx=\"7.5\" cy=\"7.5\" r=\".5\" fill=\"currentColor\"/>","tags":"<path d=\"m15 5 6.3 6.3a2.4 2.4 0 0 1 0 3.4L17 19\"/><path d=\"M9.586 5.586A2 2 0 0 0 8.172 5H3a1 1 0 0 0-1 1v5.172a2 2 0 0 0 .586 1.414L8.29 18.29a2.426 2.426 0 0 0 3.42 0l3.58-3.58a2.426 2.426 0 0 0 0-3.42z\"/><circle cx=\"6.5\" cy=\"9.5\" r=\".5\" fill=\"currentColor\"/>","tally-1":"<path d=\"M4 4v16\"/>","tally-2":"<path d=\"M4 4v16\"/><path d=\"M9 4v16\"/>","tally-3":"<path d=\"M4 4v16\"/><path d=\"M9 4v16\"/><path d=\"M14 4v16\"/>","tally-4":"<path d=\"M4 4v16\"/><path d=\"M9 4v16\"/><path d=\"M14 4v16\"/><path d=\"M19 4v16\"/>","tally-5":"<path d=\"M4 4v16\"/><path d=\"M9 4v16\"/><path d=\"M14 4v16\"/><path d=\"M19 4v16\"/><path d=\"M22 6 2 18\"/>","tangent":"<circle cx=\"17\" cy=\"4\" r=\"2\"/><path d=\"M15.59 5.41 5.41 15.59\"/><circle cx=\"4\" cy=\"17\" r=\"2\"/><path d=\"M12 22s-4-9-1.5-11.5S22 12 22 12\"/>","target":"<circle cx=\"12\" cy=\"12\" r=\"10\"/><circle cx=\"12\" cy=\"12\" r=\"6\"/><circle cx=\"12\" cy=\"12\" r=\"2\"/>","telescope":"<path d=\"m10.065 12.493-6.18 1.318a.934.934 0 0 1-1.108-.702l-.537-2.15a1.07 1.07 0 0 1 .691-1.265l13.504-4.44\"/><path d=\"m13.56 11.747 4.332-.924\"/><path d=\"m16 21-3.105-6.21\"/><path d=\"M16.485 5.94a2 2 0 0 1 1.455-2.425l1.09-.272a1 1 0 0 1 1.212.727l1.515 6.06a1 1 0 0 1-.727 1.213l-1.09.272a2 2 0 0 1-2.425-1.455z\"/><path d=\"m6.158 8.633 1.114 4.456\"/><path d=\"m8 21 3.105-6.21\"/><circle cx=\"12\" cy=\"13\" r=\"2\"/>","tent-tree":"<circle cx=\"4\" cy=\"4\" r=\"2\"/><path d=\"m14 5 3-3 3 3\"/><path d=\"m14 10 3-3 3 3\"/><path d=\"M17 14V2\"/><path d=\"M17 14H7l-5 8h20Z\"/><path d=\"M8 14v8\"/><path d=\"m9 14 5 8\"/>","tent":"<path d=\"M3.5 21 14 3\"/><path d=\"M20.5 21 10 3\"/><path d=\"M15.5 21 12 15l-3.5 6\"/><path d=\"M2 21h20\"/>","terminal":"<polyline points=\"4 17 10 11 4 5\"/><line x1=\"12\" x2=\"20\" y1=\"19\" y2=\"19\"/>","test-tube-diagonal":"<path d=\"M21 7 6.82 21.18a2.83 2.83 0 0 1-3.99-.01a2.83 2.83 0 0 1 0-4L17 3\"/><path d=\"m16 2 6 6\"/><path d=\"M12 16H4\"/>","test-tube":"<path d=\"M14.5 2v17.5c0 1.4-1.1 2.5-2.5 2.5c-1.4 0-2.5-1.1-2.5-2.5V2\"/><path d=\"M8.5 2h7\"/><path d=\"M14.5 16h-5\"/>","test-tubes":"<path d=\"M9 2v17.5A2.5 2.5 0 0 1 6.5 22A2.5 2.5 0 0 1 4 19.5V2\"/><path d=\"M20 2v17.5a2.5 2.5 0 0 1-2.5 2.5a2.5 2.5 0 0 1-2.5-2.5V2\"/><path d=\"M3 2h7\"/><path d=\"M14 2h7\"/><path d=\"M9 16H4\"/><path d=\"M20 16h-5\"/>","text-cursor-input":"<path d=\"M5 4h1a3 3 0 0 1 3 3 3 3 0 0 1 3-3h1\"/><path d=\"M13 20h-1a3 3 0 0 1-3-3 3 3 0 0 1-3 3H5\"/><path d=\"M5 16H4a2 2 0 0 1-2-2v-4a2 2 0 0 1 2-2h1\"/><path d=\"M13 8h7a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2h-7\"/><path d=\"M9 7v10\"/>","text-cursor":"<path d=\"M17 22h-1a4 4 0 0 1-4-4V6a4 4 0 0 1 4-4h1\"/><path d=\"M7 22h1a4 4 0 0 0 4-4v-1\"/><path d=\"M7 2h1a4 4 0 0 1 4 4v1\"/>","text-quote":"<path d=\"M17 6H3\"/><path d=\"M21 12H8\"/><path d=\"M21 18H8\"/><path d=\"M3 12v6\"/>","text-search":"<path d=\"M21 6H3\"/><path d=\"M10 12H3\"/><path d=\"M10 18H3\"/><circle cx=\"17\" cy=\"15\" r=\"3\"/><path d=\"m21 19-1.9-1.9\"/>","text-select":"<path d=\"M5 3a2 2 0 0 0-2 2\"/><path d=\"M19 3a2 2 0 0 1 2 2\"/><path d=\"M21 19a2 2 0 0 1-2 2\"/><path d=\"M5 21a2 2 0 0 1-2-2\"/><path d=\"M9 3h1\"/><path d=\"M9 21h1\"/><path d=\"M14 3h1\"/><path d=\"M14 21h1\"/><path d=\"M3 9v1\"/><path d=\"M21 9v1\"/><path d=\"M3 14v1\"/><path d=\"M21 14v1\"/><line x1=\"7\" x2=\"15\" y1=\"8\" y2=\"8\"/><line x1=\"7\" x2=\"17\" y1=\"12\" y2=\"12\"/><line x1=\"7\" x2=\"13\" y1=\"16\" y2=\"16\"/>","text":"<path d=\"M17 6.1H3\"/><path d=\"M21 12.1H3\"/><path d=\"M15.1 18H3\"/>","theater":"<path d=\"M2 10s3-3 3-8\"/><path d=\"M22 10s-3-3-3-8\"/><path d=\"M10 2c0 4.4-3.6 8-8 8\"/><path d=\"M14 2c0 4.4 3.6 8 8 8\"/><path d=\"M2 10s2 2 2 5\"/><path d=\"M22 10s-2 2-2 5\"/><path d=\"M8 15h8\"/><path d=\"M2 22v-1a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v1\"/><path d=\"M14 22v-1a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v1\"/>","thermometer-snowflake":"<path d=\"M2 12h10\"/><path d=\"M9 4v16\"/><path d=\"m3 9 3 3-3 3\"/><path d=\"M12 6 9 9 6 6\"/><path d=\"m6 18 3-3 1.5 1.5\"/><path d=\"M20 4v10.54a4 4 0 1 1-4 0V4a2 2 0 0 1 4 0Z\"/>","thermometer-sun":"<path d=\"M12 9a4 4 0 0 0-2 7.5\"/><path d=\"M12 3v2\"/><path d=\"m6.6 18.4-1.4 1.4\"/><path d=\"M20 4v10.54a4 4 0 1 1-4 0V4a2 2 0 0 1 4 0Z\"/><path d=\"M4 13H2\"/><path d=\"M6.34 7.34 4.93 5.93\"/>","thermometer":"<path d=\"M14 4v10.54a4 4 0 1 1-4 0V4a2 2 0 0 1 4 0Z\"/>","thumbs-down":"<path d=\"M17 14V2\"/><path d=\"M9 18.12 10 14H4.17a2 2 0 0 1-1.92-2.56l2.33-8A2 2 0 0 1 6.5 2H20a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-2.76a2 2 0 0 0-1.79 1.11L12 22a3.13 3.13 0 0 1-3-3.88Z\"/>","thumbs-up":"<path d=\"M7 10v12\"/><path d=\"M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88Z\"/>","ticket-check":"<path d=\"M2 9a3 3 0 0 1 0 6v2a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-2a3 3 0 0 1 0-6V7a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2Z\"/><path d=\"m9 12 2 2 4-4\"/>","ticket-minus":"<path d=\"M2 9a3 3 0 0 1 0 6v2a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-2a3 3 0 0 1 0-6V7a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2Z\"/><path d=\"M9 12h6\"/>","ticket-percent":"<path d=\"M2 9a3 3 0 1 1 0 6v2a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-2a3 3 0 1 1 0-6V7a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2Z\"/><path d=\"M9 9h.01\"/><path d=\"m15 9-6 6\"/><path d=\"M15 15h.01\"/>","ticket-plus":"<path d=\"M2 9a3 3 0 0 1 0 6v2a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-2a3 3 0 0 1 0-6V7a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2Z\"/><path d=\"M9 12h6\"/><path d=\"M12 9v6\"/>","ticket-slash":"<path d=\"M2 9a3 3 0 0 1 0 6v2a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-2a3 3 0 0 1 0-6V7a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2Z\"/><path d=\"m9.5 14.5 5-5\"/>","ticket-x":"<path d=\"M2 9a3 3 0 0 1 0 6v2a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-2a3 3 0 0 1 0-6V7a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2Z\"/><path d=\"m9.5 14.5 5-5\"/><path d=\"m9.5 9.5 5 5\"/>","ticket":"<path d=\"M2 9a3 3 0 0 1 0 6v2a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-2a3 3 0 0 1 0-6V7a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2Z\"/><path d=\"M13 5v2\"/><path d=\"M13 17v2\"/><path d=\"M13 11v2\"/>","tickets-plane":"<path d=\"M10.5 17h1.227a2 2 0 0 0 1.345-.52L18 12\"/><path d=\"m12 13.5 3.75.5\"/><path d=\"m4.5 8 10.58-5.06a1 1 0 0 1 1.342.488L18.5 8\"/><path d=\"M6 10V8\"/><path d=\"M6 14v1\"/><path d=\"M6 19v2\"/><rect x=\"2\" y=\"8\" width=\"20\" height=\"13\" rx=\"2\"/>","tickets":"<path d=\"m4.5 8 10.58-5.06a1 1 0 0 1 1.342.488L18.5 8\"/><path d=\"M6 10V8\"/><path d=\"M6 14v1\"/><path d=\"M6 19v2\"/><rect x=\"2\" y=\"8\" width=\"20\" height=\"13\" rx=\"2\"/>","timer-off":"<path d=\"M10 2h4\"/><path d=\"M4.6 11a8 8 0 0 0 1.7 8.7 8 8 0 0 0 8.7 1.7\"/><path d=\"M7.4 7.4a8 8 0 0 1 10.3 1 8 8 0 0 1 .9 10.2\"/><path d=\"m2 2 20 20\"/><path d=\"M12 12v-2\"/>","timer-reset":"<path d=\"M10 2h4\"/><path d=\"M12 14v-4\"/><path d=\"M4 13a8 8 0 0 1 8-7 8 8 0 1 1-5.3 14L4 17.6\"/><path d=\"M9 17H4v5\"/>","timer":"<line x1=\"10\" x2=\"14\" y1=\"2\" y2=\"2\"/><line x1=\"12\" x2=\"15\" y1=\"14\" y2=\"11\"/><circle cx=\"12\" cy=\"14\" r=\"8\"/>","toggle-left":"<rect width=\"20\" height=\"12\" x=\"2\" y=\"6\" rx=\"6\" ry=\"6\"/><circle cx=\"8\" cy=\"12\" r=\"2\"/>","toggle-right":"<rect width=\"20\" height=\"12\" x=\"2\" y=\"6\" rx=\"6\" ry=\"6\"/><circle cx=\"16\" cy=\"12\" r=\"2\"/>","toilet":"<path d=\"M7 12h13a1 1 0 0 1 1 1 5 5 0 0 1-5 5h-.598a.5.5 0 0 0-.424.765l1.544 2.47a.5.5 0 0 1-.424.765H5.402a.5.5 0 0 1-.424-.765L7 18\"/><path d=\"M8 18a5 5 0 0 1-5-5V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v8\"/>","tornado":"<path d=\"M21 4H3\"/><path d=\"M18 8H6\"/><path d=\"M19 12H9\"/><path d=\"M16 16h-6\"/><path d=\"M11 20H9\"/>","torus":"<ellipse cx=\"12\" cy=\"11\" rx=\"3\" ry=\"2\"/><ellipse cx=\"12\" cy=\"12.5\" rx=\"10\" ry=\"8.5\"/>","touchpad-off":"<path d=\"M4 4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16\"/><path d=\"M2 14h12\"/><path d=\"M22 14h-2\"/><path d=\"M12 20v-6\"/><path d=\"m2 2 20 20\"/><path d=\"M22 16V6a2 2 0 0 0-2-2H10\"/>","touchpad":"<rect width=\"20\" height=\"16\" x=\"2\" y=\"4\" rx=\"2\"/><path d=\"M2 14h20\"/><path d=\"M12 20v-6\"/>","tower-control":"<path d=\"M18.2 12.27 20 6H4l1.8 6.27a1 1 0 0 0 .95.73h10.5a1 1 0 0 0 .96-.73Z\"/><path d=\"M8 13v9\"/><path d=\"M16 22v-9\"/><path d=\"m9 6 1 7\"/><path d=\"m15 6-1 7\"/><path d=\"M12 6V2\"/><path d=\"M13 2h-2\"/>","toy-brick":"<rect width=\"18\" height=\"12\" x=\"3\" y=\"8\" rx=\"1\"/><path d=\"M10 8V5c0-.6-.4-1-1-1H6a1 1 0 0 0-1 1v3\"/><path d=\"M19 8V5c0-.6-.4-1-1-1h-3a1 1 0 0 0-1 1v3\"/>","tractor":"<path d=\"m10 11 11 .9a1 1 0 0 1 .8 1.1l-.665 4.158a1 1 0 0 1-.988.842H20\"/><path d=\"M16 18h-5\"/><path d=\"M18 5a1 1 0 0 0-1 1v5.573\"/><path d=\"M3 4h8.129a1 1 0 0 1 .99.863L13 11.246\"/><path d=\"M4 11V4\"/><path d=\"M7 15h.01\"/><path d=\"M8 10.1V4\"/><circle cx=\"18\" cy=\"18\" r=\"2\"/><circle cx=\"7\" cy=\"15\" r=\"5\"/>","traffic-cone":"<path d=\"M9.3 6.2a4.55 4.55 0 0 0 5.4 0\"/><path d=\"M7.9 10.7c.9.8 2.4 1.3 4.1 1.3s3.2-.5 4.1-1.3\"/><path d=\"M13.9 3.5a1.93 1.93 0 0 0-3.8-.1l-3 10c-.1.2-.1.4-.1.6 0 1.7 2.2 3 5 3s5-1.3 5-3c0-.2 0-.4-.1-.5Z\"/><path d=\"m7.5 12.2-4.7 2.7c-.5.3-.8.7-.8 1.1s.3.8.8 1.1l7.6 4.5c.9.5 2.1.5 3 0l7.6-4.5c.7-.3 1-.7 1-1.1s-.3-.8-.8-1.1l-4.7-2.8\"/>","train-front-tunnel":"<path d=\"M2 22V12a10 10 0 1 1 20 0v10\"/><path d=\"M15 6.8v1.4a3 2.8 0 1 1-6 0V6.8\"/><path d=\"M10 15h.01\"/><path d=\"M14 15h.01\"/><path d=\"M10 19a4 4 0 0 1-4-4v-3a6 6 0 1 1 12 0v3a4 4 0 0 1-4 4Z\"/><path d=\"m9 19-2 3\"/><path d=\"m15 19 2 3\"/>","train-front":"<path d=\"M8 3.1V7a4 4 0 0 0 8 0V3.1\"/><path d=\"m9 15-1-1\"/><path d=\"m15 15 1-1\"/><path d=\"M9 19c-2.8 0-5-2.2-5-5v-4a8 8 0 0 1 16 0v4c0 2.8-2.2 5-5 5Z\"/><path d=\"m8 19-2 3\"/><path d=\"m16 19 2 3\"/>","train-track":"<path d=\"M2 17 17 2\"/><path d=\"m2 14 8 8\"/><path d=\"m5 11 8 8\"/><path d=\"m8 8 8 8\"/><path d=\"m11 5 8 8\"/><path d=\"m14 2 8 8\"/><path d=\"M7 22 22 7\"/>","tram-front":"<rect width=\"16\" height=\"16\" x=\"4\" y=\"3\" rx=\"2\"/><path d=\"M4 11h16\"/><path d=\"M12 3v8\"/><path d=\"m8 19-2 3\"/><path d=\"m18 22-2-3\"/><path d=\"M8 15h.01\"/><path d=\"M16 15h.01\"/>","trash-2":"<path d=\"M3 6h18\"/><path d=\"M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6\"/><path d=\"M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2\"/><line x1=\"10\" x2=\"10\" y1=\"11\" y2=\"17\"/><line x1=\"14\" x2=\"14\" y1=\"11\" y2=\"17\"/>","trash":"<path d=\"M3 6h18\"/><path d=\"M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6\"/><path d=\"M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2\"/>","tree-deciduous":"<path d=\"M8 19a4 4 0 0 1-2.24-7.32A3.5 3.5 0 0 1 9 6.03V6a3 3 0 1 1 6 0v.04a3.5 3.5 0 0 1 3.24 5.65A4 4 0 0 1 16 19Z\"/><path d=\"M12 19v3\"/>","tree-palm":"<path d=\"M13 8c0-2.76-2.46-5-5.5-5S2 5.24 2 8h2l1-1 1 1h4\"/><path d=\"M13 7.14A5.82 5.82 0 0 1 16.5 6c3.04 0 5.5 2.24 5.5 5h-3l-1-1-1 1h-3\"/><path d=\"M5.89 9.71c-2.15 2.15-2.3 5.47-.35 7.43l4.24-4.25.7-.7.71-.71 2.12-2.12c-1.95-1.96-5.27-1.8-7.42.35\"/><path d=\"M11 15.5c.5 2.5-.17 4.5-1 6.5h4c2-5.5-.5-12-1-14\"/>","tree-pine":"<path d=\"m17 14 3 3.3a1 1 0 0 1-.7 1.7H4.7a1 1 0 0 1-.7-1.7L7 14h-.3a1 1 0 0 1-.7-1.7L9 9h-.2A1 1 0 0 1 8 7.3L12 3l4 4.3a1 1 0 0 1-.8 1.7H15l3 3.3a1 1 0 0 1-.7 1.7H17Z\"/><path d=\"M12 22v-3\"/>","trees":"<path d=\"M10 10v.2A3 3 0 0 1 8.9 16H5a3 3 0 0 1-1-5.8V10a3 3 0 0 1 6 0Z\"/><path d=\"M7 16v6\"/><path d=\"M13 19v3\"/><path d=\"M12 19h8.3a1 1 0 0 0 .7-1.7L18 14h.3a1 1 0 0 0 .7-1.7L16 9h.2a1 1 0 0 0 .8-1.7L13 3l-1.4 1.5\"/>","trello":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\" ry=\"2\"/><rect width=\"3\" height=\"9\" x=\"7\" y=\"7\"/><rect width=\"3\" height=\"5\" x=\"14\" y=\"7\"/>","trending-down":"<polyline points=\"22 17 13.5 8.5 8.5 13.5 2 7\"/><polyline points=\"16 17 22 17 22 11\"/>","trending-up-down":"<path d=\"M14.828 14.828 21 21\"/><path d=\"M21 16v5h-5\"/><path d=\"m21 3-9 9-4-4-6 6\"/><path d=\"M21 8V3h-5\"/>","trending-up":"<polyline points=\"22 7 13.5 15.5 8.5 10.5 2 17\"/><polyline points=\"16 7 22 7 22 13\"/>","triangle-alert":"<path d=\"m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3\"/><path d=\"M12 9v4\"/><path d=\"M12 17h.01\"/>","triangle-right":"<path d=\"M22 18a2 2 0 0 1-2 2H3c-1.1 0-1.3-.6-.4-1.3L20.4 4.3c.9-.7 1.6-.4 1.6.7Z\"/>","triangle":"<path d=\"M13.73 4a2 2 0 0 0-3.46 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z\"/>","trophy":"<path d=\"M6 9H4.5a2.5 2.5 0 0 1 0-5H6\"/><path d=\"M18 9h1.5a2.5 2.5 0 0 0 0-5H18\"/><path d=\"M4 22h16\"/><path d=\"M10 14.66V17c0 .55-.47.98-.97 1.21C7.85 18.75 7 20.24 7 22\"/><path d=\"M14 14.66V17c0 .55.47.98.97 1.21C16.15 18.75 17 20.24 17 22\"/><path d=\"M18 2H6v7a6 6 0 0 0 12 0V2Z\"/>","truck":"<path d=\"M14 18V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v11a1 1 0 0 0 1 1h2\"/><path d=\"M15 18H9\"/><path d=\"M19 18h2a1 1 0 0 0 1-1v-3.65a1 1 0 0 0-.22-.624l-3.48-4.35A1 1 0 0 0 17.52 8H14\"/><circle cx=\"17\" cy=\"18\" r=\"2\"/><circle cx=\"7\" cy=\"18\" r=\"2\"/>","turtle":"<path d=\"m12 10 2 4v3a1 1 0 0 0 1 1h2a1 1 0 0 0 1-1v-3a8 8 0 1 0-16 0v3a1 1 0 0 0 1 1h2a1 1 0 0 0 1-1v-3l2-4h4Z\"/><path d=\"M4.82 7.9 8 10\"/><path d=\"M15.18 7.9 12 10\"/><path d=\"M16.93 10H20a2 2 0 0 1 0 4H2\"/>","tv-minimal-play":"<path d=\"M10 7.75a.75.75 0 0 1 1.142-.638l3.664 2.249a.75.75 0 0 1 0 1.278l-3.664 2.25a.75.75 0 0 1-1.142-.64z\"/><path d=\"M7 21h10\"/><rect width=\"20\" height=\"14\" x=\"2\" y=\"3\" rx=\"2\"/>","tv-minimal":"<path d=\"M7 21h10\"/><rect width=\"20\" height=\"14\" x=\"2\" y=\"3\" rx=\"2\"/>","tv":"<rect width=\"20\" height=\"15\" x=\"2\" y=\"7\" rx=\"2\" ry=\"2\"/><polyline points=\"17 2 12 7 7 2\"/>","twitch":"<path d=\"M21 2H3v16h5v4l4-4h5l4-4V2zm-10 9V7m5 4V7\"/>","twitter":"<path d=\"M22 4s-.7 2.1-2 3.4c1.6 10-9.4 17.3-18 11.6 2.2.1 4.4-.6 6-2C3 15.5.5 9.6 3 5c2.2 2.6 5.6 4.1 9 4-.9-4.2 4-6.6 7-3.8 1.1 0 3-1.2 3-1.2z\"/>","type-outline":"<path d=\"M14 16.5a.5.5 0 0 0 .5.5h.5a2 2 0 0 1 0 4H9a2 2 0 0 1 0-4h.5a.5.5 0 0 0 .5-.5v-9a.5.5 0 0 0-.5-.5h-3a.5.5 0 0 0-.5.5V8a2 2 0 0 1-4 0V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v3a2 2 0 0 1-4 0v-.5a.5.5 0 0 0-.5-.5h-3a.5.5 0 0 0-.5.5Z\"/>","type":"<polyline points=\"4 7 4 4 20 4 20 7\"/><line x1=\"9\" x2=\"15\" y1=\"20\" y2=\"20\"/><line x1=\"12\" x2=\"12\" y1=\"4\" y2=\"20\"/>","umbrella-off":"<path d=\"M12 2v1\"/><path d=\"M15.5 21a1.85 1.85 0 0 1-3.5-1v-8H2a10 10 0 0 1 3.428-6.575\"/><path d=\"M17.5 12H22A10 10 0 0 0 9.004 3.455\"/><path d=\"m2 2 20 20\"/>","umbrella":"<path d=\"M22 12a10.06 10.06 1 0 0-20 0Z\"/><path d=\"M12 12v8a2 2 0 0 0 4 0\"/><path d=\"M12 2v1\"/>","underline":"<path d=\"M6 4v6a6 6 0 0 0 12 0V4\"/><line x1=\"4\" x2=\"20\" y1=\"20\" y2=\"20\"/>","undo-2":"<path d=\"M9 14 4 9l5-5\"/><path d=\"M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5a5.5 5.5 0 0 1-5.5 5.5H11\"/>","undo-dot":"<path d=\"M21 17a9 9 0 0 0-15-6.7L3 13\"/><path d=\"M3 7v6h6\"/><circle cx=\"12\" cy=\"17\" r=\"1\"/>","undo":"<path d=\"M3 7v6h6\"/><path d=\"M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13\"/>","unfold-horizontal":"<path d=\"M16 12h6\"/><path d=\"M8 12H2\"/><path d=\"M12 2v2\"/><path d=\"M12 8v2\"/><path d=\"M12 14v2\"/><path d=\"M12 20v2\"/><path d=\"m19 15 3-3-3-3\"/><path d=\"m5 9-3 3 3 3\"/>","unfold-vertical":"<path d=\"M12 22v-6\"/><path d=\"M12 8V2\"/><path d=\"M4 12H2\"/><path d=\"M10 12H8\"/><path d=\"M16 12h-2\"/><path d=\"M22 12h-2\"/><path d=\"m15 19-3 3-3-3\"/><path d=\"m15 5-3-3-3 3\"/>","ungroup":"<rect width=\"8\" height=\"6\" x=\"5\" y=\"4\" rx=\"1\"/><rect width=\"8\" height=\"6\" x=\"11\" y=\"14\" rx=\"1\"/>","university":"<circle cx=\"12\" cy=\"10\" r=\"1\"/><path d=\"M22 20V8h-4l-6-4-6 4H2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2\"/><path d=\"M6 17v.01\"/><path d=\"M6 13v.01\"/><path d=\"M18 17v.01\"/><path d=\"M18 13v.01\"/><path d=\"M14 22v-5a2 2 0 0 0-2-2a2 2 0 0 0-2 2v5\"/>","unlink-2":"<path d=\"M15 7h2a5 5 0 0 1 0 10h-2m-6 0H7A5 5 0 0 1 7 7h2\"/>","unlink":"<path d=\"m18.84 12.25 1.72-1.71h-.02a5.004 5.004 0 0 0-.12-7.07 5.006 5.006 0 0 0-6.95 0l-1.72 1.71\"/><path d=\"m5.17 11.75-1.71 1.71a5.004 5.004 0 0 0 .12 7.07 5.006 5.006 0 0 0 6.95 0l1.71-1.71\"/><line x1=\"8\" x2=\"8\" y1=\"2\" y2=\"5\"/><line x1=\"2\" x2=\"5\" y1=\"8\" y2=\"8\"/><line x1=\"16\" x2=\"16\" y1=\"19\" y2=\"22\"/><line x1=\"19\" x2=\"22\" y1=\"16\" y2=\"16\"/>","unplug":"<path d=\"m19 5 3-3\"/><path d=\"m2 22 3-3\"/><path d=\"M6.3 20.3a2.4 2.4 0 0 0 3.4 0L12 18l-6-6-2.3 2.3a2.4 2.4 0 0 0 0 3.4Z\"/><path d=\"M7.5 13.5 10 11\"/><path d=\"M10.5 16.5 13 14\"/><path d=\"m12 6 6 6 2.3-2.3a2.4 2.4 0 0 0 0-3.4l-2.6-2.6a2.4 2.4 0 0 0-3.4 0Z\"/>","upload":"<path d=\"M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4\"/><polyline points=\"17 8 12 3 7 8\"/><line x1=\"12\" x2=\"12\" y1=\"3\" y2=\"15\"/>","usb":"<circle cx=\"10\" cy=\"7\" r=\"1\"/><circle cx=\"4\" cy=\"20\" r=\"1\"/><path d=\"M4.7 19.3 19 5\"/><path d=\"m21 3-3 1 2 2Z\"/><path d=\"M9.26 7.68 5 12l2 5\"/><path d=\"m10 14 5 2 3.5-3.5\"/><path d=\"m18 12 1-1 1 1-1 1Z\"/>","user-check":"<path d=\"M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2\"/><circle cx=\"9\" cy=\"7\" r=\"4\"/><polyline points=\"16 11 18 13 22 9\"/>","user-cog":"<circle cx=\"18\" cy=\"15\" r=\"3\"/><circle cx=\"9\" cy=\"7\" r=\"4\"/><path d=\"M10 15H6a4 4 0 0 0-4 4v2\"/><path d=\"m21.7 16.4-.9-.3\"/><path d=\"m15.2 13.9-.9-.3\"/><path d=\"m16.6 18.7.3-.9\"/><path d=\"m19.1 12.2.3-.9\"/><path d=\"m19.6 18.7-.4-1\"/><path d=\"m16.8 12.3-.4-1\"/><path d=\"m14.3 16.6 1-.4\"/><path d=\"m20.7 13.8 1-.4\"/>","user-minus":"<path d=\"M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2\"/><circle cx=\"9\" cy=\"7\" r=\"4\"/><line x1=\"22\" x2=\"16\" y1=\"11\" y2=\"11\"/>","user-pen":"<path d=\"M11.5 15H7a4 4 0 0 0-4 4v2\"/><path d=\"M21.378 16.626a1 1 0 0 0-3.004-3.004l-4.01 4.012a2 2 0 0 0-.506.854l-.837 2.87a.5.5 0 0 0 .62.62l2.87-.837a2 2 0 0 0 .854-.506z\"/><circle cx=\"10\" cy=\"7\" r=\"4\"/>","user-plus":"<path d=\"M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2\"/><circle cx=\"9\" cy=\"7\" r=\"4\"/><line x1=\"19\" x2=\"19\" y1=\"8\" y2=\"14\"/><line x1=\"22\" x2=\"16\" y1=\"11\" y2=\"11\"/>","user-round-check":"<path d=\"M2 21a8 8 0 0 1 13.292-6\"/><circle cx=\"10\" cy=\"8\" r=\"5\"/><path d=\"m16 19 2 2 4-4\"/>","user-round-cog":"<path d=\"M2 21a8 8 0 0 1 10.434-7.62\"/><circle cx=\"10\" cy=\"8\" r=\"5\"/><circle cx=\"18\" cy=\"18\" r=\"3\"/><path d=\"m19.5 14.3-.4.9\"/><path d=\"m16.9 20.8-.4.9\"/><path d=\"m21.7 19.5-.9-.4\"/><path d=\"m15.2 16.9-.9-.4\"/><path d=\"m21.7 16.5-.9.4\"/><path d=\"m15.2 19.1-.9.4\"/><path d=\"m19.5 21.7-.4-.9\"/><path d=\"m16.9 15.2-.4-.9\"/>","user-round-minus":"<path d=\"M2 21a8 8 0 0 1 13.292-6\"/><circle cx=\"10\" cy=\"8\" r=\"5\"/><path d=\"M22 19h-6\"/>","user-round-pen":"<path d=\"M2 21a8 8 0 0 1 10.821-7.487\"/><path d=\"M21.378 16.626a1 1 0 0 0-3.004-3.004l-4.01 4.012a2 2 0 0 0-.506.854l-.837 2.87a.5.5 0 0 0 .62.62l2.87-.837a2 2 0 0 0 .854-.506z\"/><circle cx=\"10\" cy=\"8\" r=\"5\"/>","user-round-plus":"<path d=\"M2 21a8 8 0 0 1 13.292-6\"/><circle cx=\"10\" cy=\"8\" r=\"5\"/><path d=\"M19 16v6\"/><path d=\"M22 19h-6\"/>","user-round-search":"<circle cx=\"10\" cy=\"8\" r=\"5\"/><path d=\"M2 21a8 8 0 0 1 10.434-7.62\"/><circle cx=\"18\" cy=\"18\" r=\"3\"/><path d=\"m22 22-1.9-1.9\"/>","user-round-x":"<path d=\"M2 21a8 8 0 0 1 11.873-7\"/><circle cx=\"10\" cy=\"8\" r=\"5\"/><path d=\"m17 17 5 5\"/><path d=\"m22 17-5 5\"/>","user-round":"<circle cx=\"12\" cy=\"8\" r=\"5\"/><path d=\"M20 21a8 8 0 0 0-16 0\"/>","user-search":"<circle cx=\"10\" cy=\"7\" r=\"4\"/><path d=\"M10.3 15H7a4 4 0 0 0-4 4v2\"/><circle cx=\"17\" cy=\"17\" r=\"3\"/><path d=\"m21 21-1.9-1.9\"/>","user-x":"<path d=\"M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2\"/><circle cx=\"9\" cy=\"7\" r=\"4\"/><line x1=\"17\" x2=\"22\" y1=\"8\" y2=\"13\"/><line x1=\"22\" x2=\"17\" y1=\"8\" y2=\"13\"/>","user":"<path d=\"M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2\"/><circle cx=\"12\" cy=\"7\" r=\"4\"/>","users-round":"<path d=\"M18 21a8 8 0 0 0-16 0\"/><circle cx=\"10\" cy=\"8\" r=\"5\"/><path d=\"M22 20c0-3.37-2-6.5-4-8a5 5 0 0 0-.45-8.3\"/>","users":"<path d=\"M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2\"/><circle cx=\"9\" cy=\"7\" r=\"4\"/><path d=\"M22 21v-2a4 4 0 0 0-3-3.87\"/><path d=\"M16 3.13a4 4 0 0 1 0 7.75\"/>","utensils-crossed":"<path d=\"m16 2-2.3 2.3a3 3 0 0 0 0 4.2l1.8 1.8a3 3 0 0 0 4.2 0L22 8\"/><path d=\"M15 15 3.3 3.3a4.2 4.2 0 0 0 0 6l7.3 7.3c.7.7 2 .7 2.8 0L15 15Zm0 0 7 7\"/><path d=\"m2.1 21.8 6.4-6.3\"/><path d=\"m19 5-7 7\"/>","utensils":"<path d=\"M3 2v7c0 1.1.9 2 2 2h4a2 2 0 0 0 2-2V2\"/><path d=\"M7 2v20\"/><path d=\"M21 15V2a5 5 0 0 0-5 5v6c0 1.1.9 2 2 2h3Zm0 0v7\"/>","utility-pole":"<path d=\"M12 2v20\"/><path d=\"M2 5h20\"/><path d=\"M3 3v2\"/><path d=\"M7 3v2\"/><path d=\"M17 3v2\"/><path d=\"M21 3v2\"/><path d=\"m19 5-7 7-7-7\"/>","variable":"<path d=\"M8 21s-4-3-4-9 4-9 4-9\"/><path d=\"M16 3s4 3 4 9-4 9-4 9\"/><line x1=\"15\" x2=\"9\" y1=\"9\" y2=\"15\"/><line x1=\"9\" x2=\"15\" y1=\"9\" y2=\"15\"/>","vault":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><circle cx=\"7.5\" cy=\"7.5\" r=\".5\" fill=\"currentColor\"/><path d=\"m7.9 7.9 2.7 2.7\"/><circle cx=\"16.5\" cy=\"7.5\" r=\".5\" fill=\"currentColor\"/><path d=\"m13.4 10.6 2.7-2.7\"/><circle cx=\"7.5\" cy=\"16.5\" r=\".5\" fill=\"currentColor\"/><path d=\"m7.9 16.1 2.7-2.7\"/><circle cx=\"16.5\" cy=\"16.5\" r=\".5\" fill=\"currentColor\"/><path d=\"m13.4 13.4 2.7 2.7\"/><circle cx=\"12\" cy=\"12\" r=\"2\"/>","vegan":"<path d=\"M16 8q6 0 6-6-6 0-6 6\"/><path d=\"M17.41 3.59a10 10 0 1 0 3 3\"/><path d=\"M2 2a26.6 26.6 0 0 1 10 20c.9-6.82 1.5-9.5 4-14\"/>","venetian-mask":"<path d=\"M2 12a5 5 0 0 0 5 5 8 8 0 0 1 5 2 8 8 0 0 1 5-2 5 5 0 0 0 5-5V7h-5a8 8 0 0 0-5 2 8 8 0 0 0-5-2H2Z\"/><path d=\"M6 11c1.5 0 3 .5 3 2-2 0-3 0-3-2Z\"/><path d=\"M18 11c-1.5 0-3 .5-3 2 2 0 3 0 3-2Z\"/>","vibrate-off":"<path d=\"m2 8 2 2-2 2 2 2-2 2\"/><path d=\"m22 8-2 2 2 2-2 2 2 2\"/><path d=\"M8 8v10c0 .55.45 1 1 1h6c.55 0 1-.45 1-1v-2\"/><path d=\"M16 10.34V6c0-.55-.45-1-1-1h-4.34\"/><line x1=\"2\" x2=\"22\" y1=\"2\" y2=\"22\"/>","vibrate":"<path d=\"m2 8 2 2-2 2 2 2-2 2\"/><path d=\"m22 8-2 2 2 2-2 2 2 2\"/><rect width=\"8\" height=\"14\" x=\"8\" y=\"5\" rx=\"1\"/>","video-off":"<path d=\"M10.66 6H14a2 2 0 0 1 2 2v2.5l5.248-3.062A.5.5 0 0 1 22 7.87v8.196\"/><path d=\"M16 16a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h2\"/><path d=\"m2 2 20 20\"/>","video":"<path d=\"m16 13 5.223 3.482a.5.5 0 0 0 .777-.416V7.87a.5.5 0 0 0-.752-.432L16 10.5\"/><rect x=\"2\" y=\"6\" width=\"14\" height=\"12\" rx=\"2\"/>","videotape":"<rect width=\"20\" height=\"16\" x=\"2\" y=\"4\" rx=\"2\"/><path d=\"M2 8h20\"/><circle cx=\"8\" cy=\"14\" r=\"2\"/><path d=\"M8 12h8\"/><circle cx=\"16\" cy=\"14\" r=\"2\"/>","view":"<path d=\"M21 17v2a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-2\"/><path d=\"M21 7V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v2\"/><circle cx=\"12\" cy=\"12\" r=\"1\"/><path d=\"M18.944 12.33a1 1 0 0 0 0-.66 7.5 7.5 0 0 0-13.888 0 1 1 0 0 0 0 .66 7.5 7.5 0 0 0 13.888 0\"/>","voicemail":"<circle cx=\"6\" cy=\"12\" r=\"4\"/><circle cx=\"18\" cy=\"12\" r=\"4\"/><line x1=\"6\" x2=\"18\" y1=\"16\" y2=\"16\"/>","volleyball":"<path d=\"M11.1 7.1a16.55 16.55 0 0 1 10.9 4\"/><path d=\"M12 12a12.6 12.6 0 0 1-8.7 5\"/><path d=\"M16.8 13.6a16.55 16.55 0 0 1-9 7.5\"/><path d=\"M20.7 17a12.8 12.8 0 0 0-8.7-5 13.3 13.3 0 0 1 0-10\"/><path d=\"M6.3 3.8a16.55 16.55 0 0 0 1.9 11.5\"/><circle cx=\"12\" cy=\"12\" r=\"10\"/>","volume-1":"<path d=\"M11 4.702a.705.705 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.705.705 0 0 0 11 19.298z\"/><path d=\"M16 9a5 5 0 0 1 0 6\"/>","volume-2":"<path d=\"M11 4.702a.705.705 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.705.705 0 0 0 11 19.298z\"/><path d=\"M16 9a5 5 0 0 1 0 6\"/><path d=\"M19.364 18.364a9 9 0 0 0 0-12.728\"/>","volume-off":"<path d=\"M16 9a5 5 0 0 1 .95 2.293\"/><path d=\"M19.364 5.636a9 9 0 0 1 1.889 9.96\"/><path d=\"m2 2 20 20\"/><path d=\"m7 7-.587.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.705.705 0 0 0 11 19.298V11\"/><path d=\"M9.828 4.172A.686.686 0 0 1 11 4.657v.686\"/>","volume-x":"<path d=\"M11 4.702a.705.705 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.705.705 0 0 0 11 19.298z\"/><line x1=\"22\" x2=\"16\" y1=\"9\" y2=\"15\"/><line x1=\"16\" x2=\"22\" y1=\"9\" y2=\"15\"/>","volume":"<path d=\"M11 4.702a.705.705 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.705.705 0 0 0 11 19.298z\"/>","vote":"<path d=\"m9 12 2 2 4-4\"/><path d=\"M5 7c0-1.1.9-2 2-2h10a2 2 0 0 1 2 2v12H5V7Z\"/><path d=\"M22 19H2\"/>","wallet-cards":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"M3 9a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2\"/><path d=\"M3 11h3c.8 0 1.6.3 2.1.9l1.1.9c1.6 1.6 4.1 1.6 5.7 0l1.1-.9c.5-.5 1.3-.9 2.1-.9H21\"/>","wallet-minimal":"<path d=\"M17 14h.01\"/><path d=\"M7 7h12a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h14\"/>","wallet":"<path d=\"M19 7V4a1 1 0 0 0-1-1H5a2 2 0 0 0 0 4h15a1 1 0 0 1 1 1v4h-3a2 2 0 0 0 0 4h3a1 1 0 0 0 1-1v-2a1 1 0 0 0-1-1\"/><path d=\"M3 5v14a2 2 0 0 0 2 2h15a1 1 0 0 0 1-1v-4\"/>","wallpaper":"<circle cx=\"8\" cy=\"9\" r=\"2\"/><path d=\"m9 17 6.1-6.1a2 2 0 0 1 2.81.01L22 15V5a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2\"/><path d=\"M8 21h8\"/><path d=\"M12 17v4\"/>","wand-sparkles":"<path d=\"m21.64 3.64-1.28-1.28a1.21 1.21 0 0 0-1.72 0L2.36 18.64a1.21 1.21 0 0 0 0 1.72l1.28 1.28a1.2 1.2 0 0 0 1.72 0L21.64 5.36a1.2 1.2 0 0 0 0-1.72\"/><path d=\"m14 7 3 3\"/><path d=\"M5 6v4\"/><path d=\"M19 14v4\"/><path d=\"M10 2v2\"/><path d=\"M7 8H3\"/><path d=\"M21 16h-4\"/><path d=\"M11 3H9\"/>","wand":"<path d=\"M15 4V2\"/><path d=\"M15 16v-2\"/><path d=\"M8 9h2\"/><path d=\"M20 9h2\"/><path d=\"M17.8 11.8 19 13\"/><path d=\"M15 9h.01\"/><path d=\"M17.8 6.2 19 5\"/><path d=\"m3 21 9-9\"/><path d=\"M12.2 6.2 11 5\"/>","warehouse":"<path d=\"M22 8.35V20a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V8.35A2 2 0 0 1 3.26 6.5l8-3.2a2 2 0 0 1 1.48 0l8 3.2A2 2 0 0 1 22 8.35Z\"/><path d=\"M6 18h12\"/><path d=\"M6 14h12\"/><rect width=\"12\" height=\"12\" x=\"6\" y=\"10\"/>","washing-machine":"<path d=\"M3 6h3\"/><path d=\"M17 6h.01\"/><rect width=\"18\" height=\"20\" x=\"3\" y=\"2\" rx=\"2\"/><circle cx=\"12\" cy=\"13\" r=\"5\"/><path d=\"M12 18a2.5 2.5 0 0 0 0-5 2.5 2.5 0 0 1 0-5\"/>","watch":"<circle cx=\"12\" cy=\"12\" r=\"6\"/><polyline points=\"12 10 12 12 13 13\"/><path d=\"m16.13 7.66-.81-4.05a2 2 0 0 0-2-1.61h-2.68a2 2 0 0 0-2 1.61l-.78 4.05\"/><path d=\"m7.88 16.36.8 4a2 2 0 0 0 2 1.61h2.72a2 2 0 0 0 2-1.61l.81-4.05\"/>","waves":"<path d=\"M2 6c.6.5 1.2 1 2.5 1C7 7 7 5 9.5 5c2.6 0 2.4 2 5 2 2.5 0 2.5-2 5-2 1.3 0 1.9.5 2.5 1\"/><path d=\"M2 12c.6.5 1.2 1 2.5 1 2.5 0 2.5-2 5-2 2.6 0 2.4 2 5 2 2.5 0 2.5-2 5-2 1.3 0 1.9.5 2.5 1\"/><path d=\"M2 18c.6.5 1.2 1 2.5 1 2.5 0 2.5-2 5-2 2.6 0 2.4 2 5 2 2.5 0 2.5-2 5-2 1.3 0 1.9.5 2.5 1\"/>","waypoints":"<circle cx=\"12\" cy=\"4.5\" r=\"2.5\"/><path d=\"m10.2 6.3-3.9 3.9\"/><circle cx=\"4.5\" cy=\"12\" r=\"2.5\"/><path d=\"M7 12h10\"/><circle cx=\"19.5\" cy=\"12\" r=\"2.5\"/><path d=\"m13.8 17.7 3.9-3.9\"/><circle cx=\"12\" cy=\"19.5\" r=\"2.5\"/>","webcam":"<circle cx=\"12\" cy=\"10\" r=\"8\"/><circle cx=\"12\" cy=\"10\" r=\"3\"/><path d=\"M7 22h10\"/><path d=\"M12 22v-4\"/>","webhook-off":"<path d=\"M17 17h-5c-1.09-.02-1.94.92-2.5 1.9A3 3 0 1 1 2.57 15\"/><path d=\"M9 3.4a4 4 0 0 1 6.52.66\"/><path d=\"m6 17 3.1-5.8a2.5 2.5 0 0 0 .057-2.05\"/><path d=\"M20.3 20.3a4 4 0 0 1-2.3.7\"/><path d=\"M18.6 13a4 4 0 0 1 3.357 3.414\"/><path d=\"m12 6 .6 1\"/><path d=\"m2 2 20 20\"/>","webhook":"<path d=\"M18 16.98h-5.99c-1.1 0-1.95.94-2.48 1.9A4 4 0 0 1 2 17c.01-.7.2-1.4.57-2\"/><path d=\"m6 17 3.13-5.78c.53-.97.1-2.18-.5-3.1a4 4 0 1 1 6.89-4.06\"/><path d=\"m12 6 3.13 5.73C15.66 12.7 16.9 13 18 13a4 4 0 0 1 0 8\"/>","weight":"<circle cx=\"12\" cy=\"5\" r=\"3\"/><path d=\"M6.5 8a2 2 0 0 0-1.905 1.46L2.1 18.5A2 2 0 0 0 4 21h16a2 2 0 0 0 1.925-2.54L19.4 9.5A2 2 0 0 0 17.48 8Z\"/>","wheat-off":"<path d=\"m2 22 10-10\"/><path d=\"m16 8-1.17 1.17\"/><path d=\"M3.47 12.53 5 11l1.53 1.53a3.5 3.5 0 0 1 0 4.94L5 19l-1.53-1.53a3.5 3.5 0 0 1 0-4.94Z\"/><path d=\"m8 8-.53.53a3.5 3.5 0 0 0 0 4.94L9 15l1.53-1.53c.55-.55.88-1.25.98-1.97\"/><path d=\"M10.91 5.26c.15-.26.34-.51.56-.73L13 3l1.53 1.53a3.5 3.5 0 0 1 .28 4.62\"/><path d=\"M20 2h2v2a4 4 0 0 1-4 4h-2V6a4 4 0 0 1 4-4Z\"/><path d=\"M11.47 17.47 13 19l-1.53 1.53a3.5 3.5 0 0 1-4.94 0L5 19l1.53-1.53a3.5 3.5 0 0 1 4.94 0Z\"/><path d=\"m16 16-.53.53a3.5 3.5 0 0 1-4.94 0L9 15l1.53-1.53a3.49 3.49 0 0 1 1.97-.98\"/><path d=\"M18.74 13.09c.26-.15.51-.34.73-.56L21 11l-1.53-1.53a3.5 3.5 0 0 0-4.62-.28\"/><line x1=\"2\" x2=\"22\" y1=\"2\" y2=\"22\"/>","wheat":"<path d=\"M2 22 16 8\"/><path d=\"M3.47 12.53 5 11l1.53 1.53a3.5 3.5 0 0 1 0 4.94L5 19l-1.53-1.53a3.5 3.5 0 0 1 0-4.94Z\"/><path d=\"M7.47 8.53 9 7l1.53 1.53a3.5 3.5 0 0 1 0 4.94L9 15l-1.53-1.53a3.5 3.5 0 0 1 0-4.94Z\"/><path d=\"M11.47 4.53 13 3l1.53 1.53a3.5 3.5 0 0 1 0 4.94L13 11l-1.53-1.53a3.5 3.5 0 0 1 0-4.94Z\"/><path d=\"M20 2h2v2a4 4 0 0 1-4 4h-2V6a4 4 0 0 1 4-4Z\"/><path d=\"M11.47 17.47 13 19l-1.53 1.53a3.5 3.5 0 0 1-4.94 0L5 19l1.53-1.53a3.5 3.5 0 0 1 4.94 0Z\"/><path d=\"M15.47 13.47 17 15l-1.53 1.53a3.5 3.5 0 0 1-4.94 0L9 15l1.53-1.53a3.5 3.5 0 0 1 4.94 0Z\"/><path d=\"M19.47 9.47 21 11l-1.53 1.53a3.5 3.5 0 0 1-4.94 0L13 11l1.53-1.53a3.5 3.5 0 0 1 4.94 0Z\"/>","whole-word":"<circle cx=\"7\" cy=\"12\" r=\"3\"/><path d=\"M10 9v6\"/><circle cx=\"17\" cy=\"12\" r=\"3\"/><path d=\"M14 7v8\"/><path d=\"M22 17v1c0 .5-.5 1-1 1H3c-.5 0-1-.5-1-1v-1\"/>","wifi-high":"<path d=\"M12 20h.01\"/><path d=\"M5 12.859a10 10 0 0 1 14 0\"/><path d=\"M8.5 16.429a5 5 0 0 1 7 0\"/>","wifi-low":"<path d=\"M12 20h.01\"/><path d=\"M8.5 16.429a5 5 0 0 1 7 0\"/>","wifi-off":"<path d=\"M12 20h.01\"/><path d=\"M8.5 16.429a5 5 0 0 1 7 0\"/><path d=\"M5 12.859a10 10 0 0 1 5.17-2.69\"/><path d=\"M19 12.859a10 10 0 0 0-2.007-1.523\"/><path d=\"M2 8.82a15 15 0 0 1 4.177-2.643\"/><path d=\"M22 8.82a15 15 0 0 0-11.288-3.764\"/><path d=\"m2 2 20 20\"/>","wifi-zero":"<path d=\"M12 20h.01\"/>","wifi":"<path d=\"M12 20h.01\"/><path d=\"M2 8.82a15 15 0 0 1 20 0\"/><path d=\"M5 12.859a10 10 0 0 1 14 0\"/><path d=\"M8.5 16.429a5 5 0 0 1 7 0\"/>","wind-arrow-down":"<path d=\"M10 2v8\"/><path d=\"M12.8 21.6A2 2 0 1 0 14 18H2\"/><path d=\"M17.5 10a2.5 2.5 0 1 1 2 4H2\"/><path d=\"m6 6 4 4 4-4\"/>","wind":"<path d=\"M12.8 19.6A2 2 0 1 0 14 16H2\"/><path d=\"M17.5 8a2.5 2.5 0 1 1 2 4H2\"/><path d=\"M9.8 4.4A2 2 0 1 1 11 8H2\"/>","wine-off":"<path d=\"M8 22h8\"/><path d=\"M7 10h3m7 0h-1.343\"/><path d=\"M12 15v7\"/><path d=\"M7.307 7.307A12.33 12.33 0 0 0 7 10a5 5 0 0 0 7.391 4.391M8.638 2.981C8.75 2.668 8.872 2.34 9 2h6c1.5 4 2 6 2 8 0 .407-.05.809-.145 1.198\"/><line x1=\"2\" x2=\"22\" y1=\"2\" y2=\"22\"/>","wine":"<path d=\"M8 22h8\"/><path d=\"M7 10h10\"/><path d=\"M12 15v7\"/><path d=\"M12 15a5 5 0 0 0 5-5c0-2-.5-4-2-8H9c-1.5 4-2 6-2 8a5 5 0 0 0 5 5Z\"/>","workflow":"<rect width=\"8\" height=\"8\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"M7 11v4a2 2 0 0 0 2 2h4\"/><rect width=\"8\" height=\"8\" x=\"13\" y=\"13\" rx=\"2\"/>","worm":"<path d=\"m19 12-1.5 3\"/><path d=\"M19.63 18.81 22 20\"/><path d=\"M6.47 8.23a1.68 1.68 0 0 1 2.44 1.93l-.64 2.08a6.76 6.76 0 0 0 10.16 7.67l.42-.27a1 1 0 1 0-2.73-4.21l-.42.27a1.76 1.76 0 0 1-2.63-1.99l.64-2.08A6.66 6.66 0 0 0 3.94 3.9l-.7.4a1 1 0 1 0 2.55 4.34z\"/>","wrap-text":"<line x1=\"3\" x2=\"21\" y1=\"6\" y2=\"6\"/><path d=\"M3 12h15a3 3 0 1 1 0 6h-4\"/><polyline points=\"16 16 14 18 16 20\"/><line x1=\"3\" x2=\"10\" y1=\"18\" y2=\"18\"/>","wrench":"<path d=\"M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z\"/>","x":"<path d=\"M18 6 6 18\"/><path d=\"m6 6 12 12\"/>","youtube":"<path d=\"M2.5 17a24.12 24.12 0 0 1 0-10 2 2 0 0 1 1.4-1.4 49.56 49.56 0 0 1 16.2 0A2 2 0 0 1 21.5 7a24.12 24.12 0 0 1 0 10 2 2 0 0 1-1.4 1.4 49.55 49.55 0 0 1-16.2 0A2 2 0 0 1 2.5 17\"/><path d=\"m10 15 5-3-5-3z\"/>","zap-off":"<path d=\"M10.513 4.856 13.12 2.17a.5.5 0 0 1 .86.46l-1.377 4.317\"/><path d=\"M15.656 10H20a1 1 0 0 1 .78 1.63l-1.72 1.773\"/><path d=\"M16.273 16.273 10.88 21.83a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14H4a1 1 0 0 1-.78-1.63l4.507-4.643\"/><path d=\"m2 2 20 20\"/>","zap":"<path d=\"M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z\"/>","zoom-in":"<circle cx=\"11\" cy=\"11\" r=\"8\"/><line x1=\"21\" x2=\"16.65\" y1=\"21\" y2=\"16.65\"/><line x1=\"11\" x2=\"11\" y1=\"8\" y2=\"14\"/><line x1=\"8\" x2=\"14\" y1=\"11\" y2=\"11\"/>","zoom-out":"<circle cx=\"11\" cy=\"11\" r=\"8\"/><line x1=\"21\" x2=\"16.65\" y1=\"21\" y2=\"16.65\"/><line x1=\"8\" x2=\"14\" y1=\"11\" y2=\"11\"/>"},"aliases":{"activity-square":"square-activity","alarm-check":"alarm-clock-check","alarm-minus":"alarm-clock-minus","alarm-plus":"alarm-clock-plus","alert-circle":"circle-alert","alert-octagon":"octagon-alert","alert-triangle":"triangle-alert","area-chart":"chart-area","arrow-down-01":"arrow-down-0-1","arrow-down-10":"arrow-down-1-0","arrow-down-az":"arrow-down-a-z","arrow-down-circle":"circle-arrow-down","arrow-down-left-from-circle":"circle-arrow-out-down-left","arrow-down-left-from-square":"square-arrow-out-down-left","arrow-down-left-square":"square-arrow-down-left","arrow-down-right-from-circle":"circle-arrow-out-down-right","arrow-down-right-from-square":"square-arrow-out-down-right","arrow-down-right-square":"square-arrow-down-right","arrow-down-square":"square-arrow-down","arrow-down-za":"arrow-down-z-a","arrow-left-circle":"circle-arrow-left","arrow-left-square":"square-arrow-left","arrow-right-circle":"circle-arrow-right","arrow-right-square":"square-arrow-right","arrow-up-01":"arrow-up-0-1","arrow-up-10":"arrow-up-1-0","arrow-up-az":"arrow-up-a-z","arrow-up-circle":"circle-arrow-up","arrow-up-left-from-circle":"circle-arrow-out-up-left","arrow-up-left-from-square":"square-arrow-out-up-left","arrow-up-left-square":"square-arrow-up-left","arrow-up-right-from-circle":"circle-arrow-out-up-right","arrow-up-right-from-square":"square-arrow-out-up-right","arrow-up-right-square":"square-arrow-up-right","arrow-up-square":"square-arrow-up","arrow-up-za":"arrow-up-z-a","asterisk-square":"square-asterisk","axis-3-d":"axis-3d","bar-chart":"chart-no-axes-column-increasing","bar-chart-2":"chart-no-axes-column","bar-chart-3":"chart-column","bar-chart-4":"chart-column-increasing","bar-chart-big":"chart-column-big","bar-chart-horizontal":"chart-bar","bar-chart-horizontal-big":"chart-bar-big","between-horizonal-end":"between-horizontal-end","between-horizonal-start":"between-horizontal-start","book-template":"book-dashed","box-select":"square-dashed","candlestick-chart":"chart-candlestick","check-circle":"circle-check-big","check-circle-2":"circle-check","check-square":"square-check-big","check-square-2":"square-check","chevron-down-circle":"circle-chevron-down","chevron-down-square":"square-chevron-down","chevron-left-circle":"circle-chevron-left","chevron-left-square":"square-chevron-left","chevron-right-circle":"circle-chevron-right","chevron-right-square":"square-chevron-right","chevron-up-circle":"circle-chevron-up","chevron-up-square":"square-chevron-up","circle-slashed":"circle-slash-2","clipboard-edit":"clipboard-pen","clipboard-signature":"clipboard-pen-line","code-2":"code-xml","code-square":"square-code","columns":"columns-2","contact-2":"contact-round","curly-braces":"braces","divide-circle":"circle-divide","divide-square":"square-divide","dot-square":"square-dot","download-cloud":"cloud-download","edit":"square-pen","edit-2":"pen","edit-3":"pen-line","equal-square":"square-equal","file-axis-3-d":"file-axis-3d","file-bar-chart":"file-chart-column-increasing","file-bar-chart-2":"file-chart-column","file-cog-2":"file-cog","file-edit":"file-pen","file-line-chart":"file-chart-line","file-pie-chart":"file-chart-pie","file-signature":"file-pen-line","folder-cog-2":"folder-cog","folder-edit":"folder-pen","fork-knife":"utensils","fork-knife-crossed":"utensils-crossed","form-input":"rectangle-ellipsis","function-square":"square-function","gantt-chart":"chart-no-axes-gantt","gantt-chart-square":"square-chart-gantt","gauge-circle":"circle-gauge","git-commit":"git-commit-horizontal","globe-2":"earth","grid":"grid-3x3","grid-2-x-2":"grid-2x2","grid-2-x-2-plus":"grid-2x2-plus","grid-2x-2":"grid-2x2","grid-2x-2-check":"grid-2x2-check","grid-2x-2-plus":"grid-2x2-plus","grid-2x-2-x":"grid-2x2-x","grid-3-x-3":"grid-3x3","grid-3x-3":"grid-3x3","help-circle":"circle-help","helping-hand":"hand-helping","home":"house","ice-cream":"ice-cream-cone","ice-cream-2":"ice-cream-bowl","indent":"indent-increase","inspect":"square-mouse-pointer","kanban-square":"square-kanban","kanban-square-dashed":"square-dashed-kanban","laptop-2":"laptop-minimal","layout":"panels-top-left","library-square":"square-library","line-chart":"chart-line","loader-2":"loader-circle","m-square":"square-m","menu-square":"square-menu","mic-2":"mic-vocal","minus-circle":"circle-minus","minus-square":"square-minus","more-horizontal":"ellipsis","more-vertical":"ellipsis-vertical","mouse-pointer-square-dashed":"square-dashed-mouse-pointer","move-3-d":"move-3d","outdent":"indent-decrease","paintbrush-2":"paintbrush-vertical","palmtree":"tree-palm","panel-bottom-inactive":"panel-bottom-dashed","panel-left-inactive":"panel-left-dashed","panel-right-inactive":"panel-right-dashed","panel-top-inactive":"panel-top-dashed","panels-left-right":"columns-3","panels-top-bottom":"rows-3","parking-circle":"circle-parking","parking-circle-off":"circle-parking-off","parking-square":"square-parking","parking-square-off":"square-parking-off","pause-circle":"circle-pause","pause-octagon":"octagon-pause","pen-box":"square-pen","pen-square":"square-pen","percent-circle":"circle-percent","percent-diamond":"diamond-percent","percent-square":"square-percent","pi-square":"square-pi","pie-chart":"chart-pie","pilcrow-square":"square-pilcrow","play-circle":"circle-play","play-square":"square-play","plug-zap-2":"plug-zap","plus-circle":"circle-plus","plus-square":"square-plus","power-circle":"circle-power","power-square":"square-power","rotate-3-d":"rotate-3d","rows":"rows-2","scale-3-d":"scale-3d","scatter-chart":"chart-scatter","school-2":"university","scissors-square":"square-scissors","scissors-square-dashed-bottom":"square-bottom-dashed-scissors","send-horizonal":"send-horizontal","shield-close":"shield-x","sidebar":"panel-left","sidebar-close":"panel-left-close","sidebar-open":"panel-left-open","sigma-square":"square-sigma","slash-square":"square-slash","sliders":"sliders-vertical","sort-asc":"arrow-up-narrow-wide","sort-desc":"arrow-down-wide-narrow","split-square-horizontal":"square-split-horizontal","split-square-vertical":"square-split-vertical","square-gantt-chart":"square-chart-gantt","stars":"sparkles","stop-circle":"circle-stop","subtitles":"captions","terminal-square":"square-terminal","test-tube-2":"test-tube-diagonal","text-selection":"text-select","train":"tram-front","tv-2":"tv-minimal","unlock":"lock-open","unlock-keyhole":"lock-keyhole-open","upload-cloud":"cloud-upload","user-2":"user-round","user-check-2":"user-round-check","user-circle":"circle-user","user-circle-2":"circle-user-round","user-cog-2":"user-round-cog","user-minus-2":"user-round-minus","user-plus-2":"user-round-plus","user-square":"square-user","user-square-2":"square-user-round","user-x-2":"user-round-x","users-2":"users-round","verified":"badge-check","wallet-2":"wallet-minimal","wand-2":"wand-sparkles","x-circle":"circle-x","x-octagon":"octagon-x","x-square":"square-x"}};
// 同梱した Lucide のアイコンを、名前（"fa:user"・"lucide:house"・"house" など）から引く
function makeIconLookup(data, candidates) {
  return (name) => {
    for (const c of candidates(name)) {
      const k = Object.prototype.hasOwnProperty.call(data.aliases, c) ? data.aliases[c] : c;
      if (Object.prototype.hasOwnProperty.call(data.icons, k)) return data.icons[k];
    }
    return null;
  };
}

// Markdown プレビューの中で動く部分。```jp_uml の箱（.jp-uml-block）を図に描きかえる
// （scripts/build.js が、この前に描画エンジン engine を付けて media/jp-uml-preview.js にまとめる）

// 文字幅は canvas で実際に測る（プレビューの文字の形に合わせる）
let ctx2d = null;
const FS = 14;
function makeMeasure() {
  if (!ctx2d) ctx2d = document.createElement('canvas').getContext('2d');
  const block = document.querySelector('.jp-uml-block') || document.body;
  const family = getComputedStyle(block).getPropertyValue('--jp-uml-font').trim() || getComputedStyle(document.body).fontFamily || 'sans-serif';
  ctx2d.font = `${FS}px ${family}`;
  const cache = new Map();
  return (t) => { let w = cache.get(t); if (w == null) { w = ctx2d.measureText(t).width; cache.set(t, w); } return w; };
}

// ---------------------------------------------------------------- コピー用の SVG（画面の色をそのまま属性に書き出す）
const COLOR_RE = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/;
const splitColor = (v) => {
  const m = COLOR_RE.exec(String(v).trim());
  if (!m) return { c: v, a: 1 };
  const a = m[4] == null ? 1 : m[4].endsWith('%') ? parseFloat(m[4]) / 100 : parseFloat(m[4]);
  return { c: `rgb(${Math.round(+m[1])},${Math.round(+m[2])},${Math.round(+m[3])})`, a };
};
const PLAIN = ['stroke-width', 'stroke-dasharray', 'stroke-linecap', 'stroke-linejoin', 'font-family', 'font-size', 'font-weight', 'font-style'];
const SKIP = new Set(['style', 'title', 'desc', 'defs', 'filter', 'fefilter']);
function bake(live, out) {
  if (!live || !out || live.nodeType !== 1) return;
  const tag = live.tagName.toLowerCase();
  if (SKIP.has(tag)) return;
  const c = getComputedStyle(live);
  for (const p of ['fill', 'stroke']) {
    const v = c.getPropertyValue(p).trim();
    if (!v) continue;
    if (v === 'none') { out.setAttribute(p, 'none'); out.removeAttribute(`${p}-opacity`); continue; }
    const col = splitColor(v); const base = parseFloat(c.getPropertyValue(`${p}-opacity`));
    const op = (Number.isFinite(base) ? base : 1) * col.a;
    out.setAttribute(p, col.c);
    if (op < 0.999) out.setAttribute(`${p}-opacity`, String(+op.toFixed(3))); else out.removeAttribute(`${p}-opacity`);
  }
  for (const p of PLAIN) {
    const v = c.getPropertyValue(p).trim();
    if (v && v !== 'none' && v !== 'normal') out.setAttribute(p, p === 'font-family' ? v : v.replace(/(\d)px\b/g, '$1')); else if (p === 'stroke-dasharray') out.removeAttribute(p);
  }
  const op = parseFloat(c.opacity);
  if (Number.isFinite(op) && op < 0.999) out.setAttribute('opacity', String(op));
  const td = c.getPropertyValue('text-decoration-line').trim();
  if (td && td !== 'none') out.setAttribute('text-decoration', td);
  out.removeAttribute('style'); out.removeAttribute('class');
  const lc = live.children; const oc = out.children;
  for (let i = 0; i < lc.length; i++) bake(lc[i], oc[i]);
}
function standaloneSvg(node) {
  const cs = getComputedStyle(node);
  const clone = node.cloneNode(true);
  const bg = splitColor(cs.getPropertyValue('--jp-uml-bg').trim() || '#ffffff').c;
  for (let i = 0; i < node.children.length; i++) bake(node.children[i], clone.children[i]);
  clone.querySelectorAll('style').forEach((el) => el.remove());
  clone.removeAttribute('style'); clone.removeAttribute('class');
  clone.setAttribute('style', `background:${bg}`);
  const vb = (clone.getAttribute('viewBox') || '').split(/[\s,]+/).map(Number);
  if (vb.length === 4 && vb.every(Number.isFinite)) {
    const r = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    r.setAttribute('x', vb[0]); r.setAttribute('y', vb[1]); r.setAttribute('width', vb[2]); r.setAttribute('height', vb[3]);
    r.setAttribute('fill', bg);
    const after = [...clone.children].find((x) => !['title', 'desc', 'defs'].includes(x.tagName.toLowerCase()));
    clone.insertBefore(r, after || null);
  }
  if (!clone.getAttribute('xmlns')) clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  return `<?xml version="1.0" encoding="UTF-8"?>\n${new XMLSerializer().serializeToString(clone)}\n`;
}

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch (_) { /* 下の方法を試す */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch (_) { return false; }
}

// ---------------------------------------------------------------- 描画
const iconOf = makeIconLookup(ICONS, engine.iconCandidates);
function renderBlock(el, measure) {
  const srcEl = el.querySelector(':scope > .jp-uml-src');
  if (!srcEl) return;
  const src = srcEl.textContent;
  if (el.dataset.jpUmlDone === src) return; // 変わっていなければ描き直さない
  el.querySelectorAll(':scope > :not(.jp-uml-src)').forEach((x) => x.remove());
  el.dataset.jpUmlDone = src;
  try {
    const { svg, warnings } = engine.render(src, { measure, icon: iconOf });
    const doc = new DOMParser().parseFromString(svg, 'image/svg+xml');
    const node = document.importNode(doc.documentElement, true);
    el.appendChild(node);
    // click のリンク: URL だけ開く
    node.querySelectorAll('a.jp-uml-link').forEach((a) => {
      const href = a.getAttribute('data-href') || '';
      if (/^https?:/i.test(href)) a.setAttribute('href', href);
    });
    const tools = document.createElement('div');
    tools.className = 'jp-uml-tools';
    const btn = document.createElement('button');
    btn.textContent = 'SVGをコピー';
    btn.title = '保存するときは、エディタのブロックの上の「SVG で保存」を使ってください';
    btn.addEventListener('click', async () => {
      const ok = await copyText(standaloneSvg(node));
      btn.textContent = ok ? 'コピーしました' : 'コピーできませんでした';
      setTimeout(() => { btn.textContent = 'SVGをコピー'; }, 1500);
    });
    tools.appendChild(btn);
    el.appendChild(tools);
    if (warnings.length) {
      const w = document.createElement('div');
      w.className = 'jp-uml-warn';
      w.textContent = warnings.map((x) => `⚠ ${x}`).join('\n');
      el.appendChild(w);
    }
  } catch (e) {
    const pre = document.createElement('pre');
    pre.className = 'jp-uml-error';
    pre.textContent = `jp_uml: ${e instanceof engine.JpUmlError ? e.message : `描画に失敗しました（${e && e.message}）`}`;
    el.appendChild(pre);
    if (!(e instanceof engine.JpUmlError)) console.error(e);
  }
}

function renderAll() {
  const blocks = document.querySelectorAll('.jp-uml-block');
  if (!blocks.length) return;
  const measure = makeMeasure();
  blocks.forEach((el) => renderBlock(el, measure));
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', renderAll); else renderAll();
// プレビューの中身が書きかわったとき（VS Code が送るイベント）
window.addEventListener('vscode.markdown.updateContent', renderAll);

})();
