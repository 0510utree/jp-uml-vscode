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

const VERSION = '1.4.0';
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
  if (SEQ_WORDS.includes(word)) { lines[h] = restOfHead; return Object.assign(parseSeq(lines, h, fm, warnings), { view: fm.view }); }
  throw new JpUmlError(h + 1, `最初の行には図の種類（フロー / シーケンス / クラス図 / ツリー、または flowchart / sequenceDiagram / classDiagram / tree）を書いてください（「${lines[h].trim()}」）`);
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
    } else if (word === 'destroy') {
      warnings.push(`${ln}行目: destroy にはまだ対応していません（無視しました）`);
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
    } else if ((/^(classDef|class|style)\b/.test(word) || COLOR_LINE.test(t)) && parseStyleLine(t, ln, model)) {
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
          for (const m of list.items) { shape += textSvg([m.text], l + 10, y2 + LH / 2, { ...ts, italic: m.italic, deco: m.underline ? 'underline' : null }, 'start'); y2 += LH; }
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
    if (e.type === 'activate' || e.type === 'deactivate') return { ...e, p: col.get(e.who) };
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
        addExtent(X[e.a], xa + 44 + e.tb.w); grow(X[e.a], xa + 44 + e.tb.w);
        y = ay + loopH + 16;
      } else {
        const dir = X[e.b] > X[e.a] ? 1 : -1;
        const ay = y + (e.tb.h ? e.tb.h + 4 : 6);
        const xa = edgeX(e.a, dir);
        if (e.act === '+') activate(e.b, ay);
        const xb = edgeX(e.b, -dir);
        const hEnd = headSvg(e.head, { x: xb, y: ay }, { x: dir, y: 0 }, st.stroke, thick);
        const hStart = headSvg(e.tail, { x: xa, y: ay }, { x: -dir, y: 0 }, st.stroke, thick);
        parts.push(`<line class="jp-uml-edge" x1="${f1(xa + dir * hStart.trim)}" y1="${f1(ay)}" x2="${f1(xb - dir * hEnd.trim)}" y2="${f1(ay)}"${edgeLineStyle(e, st)}/>${hEnd.svg}${hStart.svg}`);
        if (e.tb.lines.length) front.push(hiliteSvg((xa + xb) / 2 - e.tb.w / 2 - 4, y - 1, e.tb.w + 8, e.tb.h + 2, st) + textSvg(e.tb.lines, (xa + xb) / 2, y + e.tb.h / 2, st.text ? { text: st.text } : null));
        if (e.act === '-') deactivate(e.a, ay, e.lineNo);
        addExtent(Math.min(X[e.a], X[e.b]), Math.max(X[e.a], X[e.b]));
        y = ay + 16;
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
    heads.push(`<line class="jp-uml-life" x1="${f1(X[j])}" y1="${f1(top0 + headH)}" x2="${f1(X[j])}" y2="${f1(bottom)}"${styleAttr({ stroke: lc, opacity: L && L.opacity != null ? L.opacity : lc ? 0.9 : null, 'stroke-width': (L && L.width) || (lc ? 1.4 : null), 'stroke-dasharray': L ? dashOf(L, null) : null })}/>`);
    grow(X[j] - p.w / 2, X[j] + p.w / 2);
  });
  const barSvg = bars.sort((a, b) => a.depth - b.depth).map((b) => {
    const st = P[b.p].style;
    return `<rect class="jp-uml-act" x="${f1(X[b.p] + b.depth * 5 - 5)}" y="${f1(b.y0)}" width="10" height="${f1(Math.max(4, b.y1 - b.y0))}"${styleAttr({ fill: st.fill, stroke: st.stroke })}/>`;
  });
  const people = [];
  P.forEach((p, j) => { for (const t of [top0, bottom]) people.push(participantSvg(p, X[j], t, headH)); });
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
  const svg = model.type === 'flow' ? renderFlow(model, measure) : model.type === 'tree' ? renderTree(model, measure) : renderSeq(model, measure);
  const warnings = [...model.warnings];
  if (CTX.missing.size) warnings.push(`アイコン ${[...CTX.missing].join('、')} が見つかりません${CTX.icon ? '' : '（アイコンは Obsidian の中でだけ表示します）'}`);
  return { svg, warnings: [...new Set(warnings)] };
}

const engine = { render, parse, treePaths, treeSource, JpUmlError, VERSION };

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
    const m = /^([\w-]+):(.+)$/.exec(name || '');
    const pack = m ? m[1] : ''; const raw = (m ? m[2] : name || '').replace(/^fa-/, '');
    const cands = /^fa/.test(pack) ? [ownKey(FA2LUCIDE, raw), raw] : [raw];
    let out = null;
    if (typeof obsidian.getIcon === 'function') {
      for (const c of cands.filter(Boolean)) {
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
      const name = `${safeName(base) || '図'}-${label}.svg`;
      const path = obsidian.normalizePath(folder && folder !== '/' ? `${folder}/${name}` : name);
      const data = standaloneSvg(node);
      const existing = this.app.vault.getAbstractFileByPath(path);
      if (existing instanceof obsidian.TFile) await this.app.vault.modify(existing, data);
      else await this.app.vault.create(path, data);
      return path;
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
      // ファイル一覧でフォルダを右クリック →「ツリー図としてコピー」
      this.registerEvent(this.app.workspace.on('file-menu', (menu, file) => {
        if (!(file instanceof obsidian.TFolder)) return;
        menu.addItem((item) => item.setTitle('ツリー図としてコピー').setIcon('folder-tree').onClick(() => this.copyTreeOf(file.path).catch((e) => new obsidian.Notice(`コピーできませんでした（${e && e.message}）`))));
      }));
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
function renderBlock(el, measure) {
  const srcEl = el.querySelector(':scope > .jp-uml-src');
  if (!srcEl) return;
  const src = srcEl.textContent;
  if (el.dataset.jpUmlDone === src) return; // 変わっていなければ描き直さない
  el.querySelectorAll(':scope > :not(.jp-uml-src)').forEach((x) => x.remove());
  el.dataset.jpUmlDone = src;
  try {
    const { svg, warnings } = engine.render(src, { measure });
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
