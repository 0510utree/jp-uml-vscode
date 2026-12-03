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
