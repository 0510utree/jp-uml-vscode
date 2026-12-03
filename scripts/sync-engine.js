'use strict';
// Obsidian 版の main.js（描画エンジン）を engine/jp-uml.js に取りこむ
//   node scripts/sync-engine.js [Obsidian 版の main.js のパス]
const fs = require('fs');
const path = require('path');
const from = process.argv[2] || path.join(process.env.HOME, 'Documents/Obsidian Vault/.obsidian/plugins/jp-uml/main.js');
const to = path.join(__dirname, '../engine/jp-uml.js');
fs.copyFileSync(from, to);
const { VERSION } = require(to);
console.log(`engine/jp-uml.js ← ${from}（エンジン ${VERSION}）`);
