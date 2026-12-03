'use strict';
// プレビューの見た目をブラウザで確かめるための HTML を test-out/preview.html に作る（VS Code のプレビューをまねたもの）
//   node scripts/preview-test.js [dark]
const fs = require('fs');
const path = require('path');
const Module = require('module');
const origLoad = Module._load;
Module._load = function (req, ...rest) { return req === 'vscode' ? {} : origLoad.call(this, req, ...rest); };
const { markdownItPlugin } = require('../src/extension.js');
const md = markdownItPlugin(new (require('markdown-it'))());
const src = fs.readFileSync(path.join(__dirname, '../test/sample.md'), 'utf8');
const dark = process.argv[2] === 'dark';
const html = `<!doctype html><html><head><meta charset="utf-8">
<style>body{font-family:-apple-system,"Hiragino Sans",sans-serif;padding:16px 26px;--vscode-editor-background:${dark ? '#1f1f1f' : '#ffffff'};--vscode-editor-foreground:${dark ? '#cccccc' : '#3b3b3b'};background:var(--vscode-editor-background);color:var(--vscode-editor-foreground)}</style>
<link rel="stylesheet" href="../media/jp-uml-preview.css"></head>
<body class="${dark ? 'vscode-dark' : 'vscode-light'}">${md.render(src)}
<script src="../media/jp-uml-preview.js"></script></body></html>`;
fs.mkdirSync(path.join(__dirname, '../test-out'), { recursive: true });
fs.writeFileSync(path.join(__dirname, `../test-out/preview${dark ? '-dark' : ''}.html`), html);
