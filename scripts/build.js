'use strict';
// プレビュー用のスクリプトを作る: 描画エンジン（engine/jp-uml.js）＋ media/preview-client.js → media/jp-uml-preview.js
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const engineSrc = fs.readFileSync(path.join(root, 'engine/jp-uml.js'), 'utf8');
const client = fs.readFileSync(path.join(root, 'media/preview-client.js'), 'utf8');
const icons = require('./build-icons.js');
const lookup = fs.readFileSync(path.join(root, 'src/icons.js'), 'utf8').replace(/^'use strict';\n/, '').replace(/module\.exports[^\n]*\n?/, '');
const out = `/* JP UML Diagrams — Markdown プレビュー用（scripts/build.js が作るファイル。直接書きかえない） */
(function () {
'use strict';
const engine = (function () {
  const module = { exports: {} };
  const require = () => { throw new Error('no require'); };
${engineSrc.replace(/^'use strict';\n/, '')}
  return module.exports;
})();
const ICONS = ${JSON.stringify({ icons: icons.icons, aliases: icons.aliases })};
${lookup}
${client}
})();
`;
fs.writeFileSync(path.join(root, 'media/jp-uml-preview.js'), out);
console.log(`media/jp-uml-preview.js (${Math.round(out.length / 1024)} KB、アイコン ${Object.keys(icons.icons).length} 個: Lucide ${icons.version})`);
