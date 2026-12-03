'use strict';
// Lucide のアイコン（lucide-static）を、名前 → SVG の中身 の表にする → media/lucide-icons.json
// 古い名前（alert-triangle など）は、今の名前（triangle-alert）への読み替えとして持つ
const fs = require('fs');
const path = require('path');
const dir = path.dirname(require.resolve('lucide-static/package.json'));
const inner = (s) => s.replace(/<!--[\s\S]*?-->/g, '').replace(/^[\s\S]*?<svg[^>]*>/, '').replace(/<\/svg>\s*$/, '')
  .replace(/\s*\n\s*/g, '').replace(/\s*\/>/g, '/>').trim();
const icons = {}; const bySvg = new Map();
for (const f of fs.readdirSync(path.join(dir, 'icons')).filter((x) => x.endsWith('.svg')).sort()) {
  const name = f.slice(0, -4);
  icons[name] = inner(fs.readFileSync(path.join(dir, 'icons', f), 'utf8'));
  if (!bySvg.has(icons[name])) bySvg.set(icons[name], name);
}
const kebab = (k) => k.replace(/([A-Z])([A-Z][a-z])/g, '$1-$2').replace(/([a-z0-9])([A-Z])/g, '$1-$2').replace(/([a-zA-Z])(\d)/g, '$1-$2').toLowerCase();
const aliases = {};
const L = require('lucide-static');
for (const [k, v] of Object.entries(L)) {
  if (typeof v !== 'string') continue;
  // 元のアイコンの名前は class="lucide lucide-名前" から読む
  const cm = /class="lucide lucide-([\w-]+)"/.exec(v);
  const alias = kebab(k); const canon = cm && icons[cm[1]] ? cm[1] : bySvg.get(inner(v));
  if (canon && alias !== canon && !icons[alias]) aliases[alias] = canon;
}
const version = require('lucide-static/package.json').version;
const out = { version, icons, aliases };
fs.writeFileSync(path.join(__dirname, '../media/lucide-icons.json'), JSON.stringify(out));
module.exports = out;
