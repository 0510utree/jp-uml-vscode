'use strict';
// ```jp_uml ブロックの中の入力補完。中身はエンジン（Obsidian 版と共通）の completionsAt
const engine = require('../engine/jp-uml.js');

/**
 * @param {string} src ブロックの中身（全部）
 * @param {number} line ブロックの中の行（0 から）
 * @param {string} before カーソルより前の、その行の文字
 */
function completionsAt(src, line, before) { return engine.completionsAt(src, line, before); }

module.exports = { completionsAt, kindOf: engine.diagramKind };
