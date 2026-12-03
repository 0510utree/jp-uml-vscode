'use strict';
// 保存・コピー用の SVG を作る（ブラウザなしで動く版）。
// Excel・Word・PowerPoint などは <style> や CSS の変数（var(--…)）を読まないため、
// 図の中の <style> の規則と style 属性を、要素ごとの属性（fill="…" など）に書き出して、CSS なしで同じ見た目にする。
// Obsidian 版は画面の計算済みの色（getComputedStyle）を使うが、拡張機能の本体には画面がないので、規則を自分で当てはめる。

const PROPS = ['fill', 'stroke', 'stroke-width', 'stroke-dasharray', 'stroke-linecap', 'stroke-linejoin', 'font-family', 'font-size',
  'font-weight', 'font-style', 'opacity', 'fill-opacity', 'stroke-opacity', 'text-decoration', 'color'];

// CSS の宣言（a:b;c:d）を読む。かっこと引用符の中の ; は区切りにしない
function decls(s) {
  const out = []; let depth = 0; let q = null; let cur = '';
  for (const c of s) {
    if (q) { if (c === q) q = null; cur += c; continue; }
    if (c === '"' || c === "'") q = c;
    if (c === '(') depth++;
    if (c === ')') depth--;
    if (c === ';' && depth <= 0) { out.push(cur); cur = ''; } else cur += c;
  }
  out.push(cur);
  return out.map((d) => { const i = d.indexOf(':'); return i < 0 ? null : [d.slice(0, i).trim().toLowerCase(), d.slice(i + 1).trim()]; })
    .filter((d) => d && d[0] && d[1]);
}

// <style> の中身を規則の一覧にする。@keyframes・@media と、:hover などの付いたセレクタは使わない
function parseRules(css) {
  const rules = []; let i = 0; let order = 0;
  while (i < css.length) {
    const open = css.indexOf('{', i);
    if (open < 0) break;
    const sel = css.slice(i, open).trim();
    // 対応する } を探す（入れ子も数える）
    let depth = 1; let j = open + 1;
    for (; j < css.length && depth; j++) { if (css[j] === '{') depth++; else if (css[j] === '}') depth--; }
    const body = css.slice(open + 1, j - 1);
    i = j;
    if (sel.startsWith('@')) continue;
    for (const one of sel.split(',')) {
      const s = one.trim();
      if (!s || /[:>+~[#*]/.test(s)) continue;
      const parts = s.split(/\s+/).map((p) => p.split('.').filter(Boolean));
      if (parts.some((p) => !p.length) || !/^\./.test(s)) continue;
      rules.push({ parts, decls: decls(body), spec: parts.reduce((a, p) => a + p.length, 0), order: order++ });
    }
  }
  return rules;
}

// 子孫セレクタ（.a .b .c）が当てはまるか。stack: 祖先から自分までのクラスの一覧
function matches(rule, stack) {
  const parts = rule.parts;
  const has = (cls, p) => p.every((c) => cls.has(c));
  if (!has(stack[stack.length - 1], parts[parts.length - 1])) return false;
  let k = parts.length - 2;
  for (let s = stack.length - 2; s >= 0 && k >= 0; s--) if (has(stack[s], parts[k])) k--;
  return k < 0;
}

// var(--名前, 代わりの値) を、図の変数（テーマの色）か代わりの値に置きかえる
function resolveVars(v, vars) {
  for (let n = 0; n < 10 && v.includes('var('); n++) {
    const i = v.lastIndexOf('var(');
    let depth = 0; let j = i + 3;
    for (; j < v.length; j++) { if (v[j] === '(') depth++; else if (v[j] === ')') { depth--; if (!depth) break; } }
    const inner = v.slice(i + 4, j);
    const c = inner.indexOf(',');
    const name = (c < 0 ? inner : inner.slice(0, c)).trim();
    const fb = c < 0 ? '' : inner.slice(c + 1).trim();
    const val = Object.prototype.hasOwnProperty.call(vars, name) ? vars[name] : fb;
    v = v.slice(0, i) + val + v.slice(j + 1);
  }
  return v.trim();
}

// 色を「色＋不透明度」に分ける（rgba() と #rrggbbaa は読めないソフトがある）
function splitColor(v) {
  let m = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/i.exec(v);
  if (m) {
    const a = m[4] == null ? 1 : m[4].endsWith('%') ? parseFloat(m[4]) / 100 : parseFloat(m[4]);
    return { c: `rgb(${Math.round(+m[1])},${Math.round(+m[2])},${Math.round(+m[3])})`, a };
  }
  m = /^#([0-9a-f]{6})([0-9a-f]{2})$/i.exec(v);
  if (m) return { c: `#${m[1]}`, a: parseInt(m[2], 16) / 255 };
  m = /^#([0-9a-f]{3})([0-9a-f])$/i.exec(v);
  if (m) return { c: `#${m[1]}`, a: parseInt(m[2] + m[2], 16) / 255 };
  return { c: v, a: 1 };
}

const escAttr = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

function readAttrs(s) {
  const attrs = []; const re = /([\w:.-]+)\s*=\s*("([^"]*)"|'([^']*)')/g; let m;
  while ((m = re.exec(s))) attrs.push([m[1], m[3] != null ? m[3] : m[4]]);
  return attrs;
}

/**
 * jp_uml が出した SVG 文字列を、CSS なしで同じ見た目になる単独の SVG にする
 * @param {string} svg
 * @param {{ background?: string }} [opt]
 */
function standaloneSvg(svg, opt = {}) {
  const styleM = /<style>([\s\S]*?)<\/style>/.exec(svg);
  const rules = styleM ? parseRules(styleM[1]) : [];
  let src = styleM ? svg.replace(styleM[0], '') : svg;
  const out = []; const stack = []; const varStack = []; const colorStack = [];
  const re = /<(\/?)([\w:-]+)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>/g;
  let last = 0; let m; let rootDone = false; let bg = opt.background || null;
  while ((m = re.exec(src))) {
    out.push(src.slice(last, m.index)); last = re.lastIndex;
    if (!m[2]) continue;
    const [, closing, tag, rest, self] = m;
    if (closing) { stack.pop(); varStack.pop(); colorStack.pop(); out.push(m[0]); continue; }
    const attrs = readAttrs(rest);
    const get = (k) => { const a = attrs.find((x) => x[0] === k); return a ? a[1] : null; };
    const cls = new Set((get('class') || '').split(/\s+/).filter(Boolean));
    const inline = decls(get('style') || '');
    // 変数（--jp-uml-…）は親から受け継ぐ
    const vars = Object.assign({}, varStack[varStack.length - 1] || {});
    for (const [k, v] of inline) if (k.startsWith('--')) vars[k] = v;
    stack.push(cls); varStack.push(vars);
    const props = {};
    rules.filter((r) => matches(r, stack)).sort((a, b) => a.spec - b.spec || a.order - b.order)
      .forEach((r) => { for (const [k, v] of r.decls) props[k] = v; });
    for (const [k, v] of inline) props[k] = v;
    const isRoot = !rootDone && tag === 'svg';
    const keep = attrs.filter(([k]) => k !== 'class' && k !== 'style' && !PROPS.includes(k) || PROPS.includes(k) && props[k] == null);
    const set = new Map(keep);
    for (const k of PROPS) {
      if (props[k] == null) continue;
      let v = resolveVars(props[k], vars).replace(/\s*!important$/, '');
      if (!v || v === 'normal' && k !== 'font-style') continue;
      if (k === 'fill' || k === 'stroke' || k === 'color') {
        if (v === 'none' || v === 'currentColor') { set.set(k, v); continue; }
        const col = splitColor(v);
        set.set(k, col.c);
        if (k !== 'color') { if (col.a < 0.999) set.set(`${k}-opacity`, String(+col.a.toFixed(3))); else set.delete(`${k}-opacity`); }
        continue;
      }
      if (k === 'font-family') v = v.replace(/"/g, "'");
      else v = v.replace(/(\d)px\b/g, '$1');
      set.set(k, v);
    }
    // currentColor（アイコンの線の色など）は、読めないソフトがあるので実際の色にする
    const cur = (set.get('color') && set.get('color') !== 'currentColor' ? set.get('color') : null) || colorStack[colorStack.length - 1] || '#1f2329';
    colorStack.push(cur);
    for (const k of ['fill', 'stroke']) if (set.get(k) === 'currentColor') set.set(k, cur);
    set.delete('color');
    if (isRoot) {
      rootDone = true;
      if (!bg) { const b = resolveVars(vars['--jp-uml-bg'] || props.background || '#ffffff', vars); bg = b && b !== 'transparent' ? splitColor(b).c : '#ffffff'; }
      set.set('style', `background:${bg}`);
      if (!set.has('xmlns')) set.set('xmlns', 'http://www.w3.org/2000/svg');
    }
    const attrText = [...set].map(([k, v]) => ` ${k}="${escAttr(v)}"`).join('');
    out.push(`<${tag}${attrText}${self ? '/' : ''}>`);
    if (self) { stack.pop(); varStack.pop(); colorStack.pop(); }
    if (isRoot) {
      // 背景を四角でも敷く（style の背景を無視するソフトがあるため）
      const vb = (get('viewBox') || '').split(/[\s,]+/).map(Number);
      if (vb.length === 4 && vb.every(Number.isFinite)) out.push(`<rect x="${vb[0]}" y="${vb[1]}" width="${vb[2]}" height="${vb[3]}" fill="${escAttr(bg)}"/>`);
    }
  }
  out.push(src.slice(last));
  return `<?xml version="1.0" encoding="UTF-8"?>\n${out.join('')}\n`;
}

module.exports = { standaloneSvg, parseRules, resolveVars, splitColor };
