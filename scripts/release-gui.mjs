#!/usr/bin/env node
// JP UML Diagrams のリリース用ツール（Web 画面版）
//   npm run release:gui        ブラウザで画面が開く（このパソコンの中だけ: http://127.0.0.1:4317）
//   PORT=5000 npm run release:gui    ポートを変える
//   npm run release:gui -- --no-open ブラウザを自動で開かない
// 中身は scripts/release.mjs と同じ（check / changes / commit / bump / release）。止めるときは Ctrl+C
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCommand, currentVersions, pendingChanges } from './release.mjs';

const PORT = Number(process.env.PORT) || 4317;
const HOST = '127.0.0.1';
// ほかのサイトから操作されないための合言葉（起動のたびに変わる。開いた画面だけが知っている）
const TOKEN = crypto.randomBytes(18).toString('base64url');
let busy = null;
// 開いている画面の URL を書いておく場所（2回目に起動したときは、新しく立ち上げずにこの画面を開く）
const URL_FILE = path.join(os.tmpdir(), `jp-uml-release-gui-${PORT}.url`);
const openBrowser = (url) => { if (!process.argv.includes('--no-open')) spawn('open', [url], { stdio: 'ignore', detached: true }).on('error', () => {}).unref(); };

const PAGE = String.raw`<!doctype html>
<html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>JP UML リリース</title>
<style>
:root{--bg:#f6f7f9;--card:#fff;--text:#1f2329;--muted:#6b7280;--line:#e3e6eb;--ok:#1f9d55;--ng:#d93f3f;--warn:#b7791f;--accent:#2563eb;--accent-text:#fff;--code:#f0f2f5}
@media (prefers-color-scheme:dark){:root{--bg:#17191c;--card:#202328;--text:#e6e8eb;--muted:#9aa1ab;--line:#30343a;--ok:#4cc38a;--ng:#f2555a;--warn:#e0a63a;--accent:#4c8dff;--accent-text:#fff;--code:#2a2e34}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:14px/1.6 -apple-system,"Hiragino Sans","Noto Sans JP",sans-serif}
header{display:flex;align-items:center;gap:12px;padding:16px 24px;border-bottom:1px solid var(--line);background:var(--card);position:sticky;top:0;z-index:1}
header{flex-wrap:wrap}header h1{font-size:18px;margin:0;flex:1;white-space:nowrap}
header .ver{color:var(--muted);font-size:13px}
main{max-width:980px;margin:0 auto;padding:20px 24px 60px}
.panel{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:16px;margin-bottom:16px}
.row{display:flex;flex-wrap:wrap;align-items:center;gap:10px}
.row+.row{margin-top:12px;padding-top:12px;border-top:1px solid var(--line)}
label{color:var(--muted);font-size:13px}
select,input{font:inherit;color:var(--text);background:var(--bg);border:1px solid var(--line);border-radius:6px;padding:6px 10px}
input{width:110px}
input.wide{flex:1;min-width:220px}
button{font:inherit;border:1px solid var(--line);background:var(--bg);color:var(--text);border-radius:6px;padding:6px 14px;cursor:pointer}
button:hover:not(:disabled){border-color:var(--accent)}
button.primary{background:var(--accent);border-color:var(--accent);color:var(--accent-text);font-weight:600}
button:disabled{opacity:.5;cursor:default}
.hint{color:var(--muted);font-size:12px}
#status{display:flex;align-items:center;gap:8px;font-size:13px;color:var(--muted);min-height:20px}
.spin{width:14px;height:14px;border:2px solid var(--line);border-top-color:var(--accent);border-radius:50%;animation:s .8s linear infinite}
@keyframes s{to{transform:rotate(360deg)}}
#out .sec{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:12px 16px;margin-bottom:12px}
#out h2{font-size:15px;margin:0 0 6px}
#out h3{font-size:13px;margin:10px 0 4px;color:var(--muted)}
.ln{display:flex;gap:8px;padding:2px 0;white-space:pre-wrap;word-break:break-all}
.ln .i{width:16px;flex:none;text-align:center;font-weight:bold}
.ok .i{color:var(--ok)}.ng{color:var(--ng)}.ng .i{color:var(--ng)}.warn{color:var(--warn)}.warn .i{color:var(--warn)}
.info{color:var(--muted);font-size:13px}
.step{font-family:ui-monospace,Menlo,monospace;font-size:13px}
a{color:var(--accent)}
.banner{border-radius:10px;padding:12px 16px;font-weight:600;margin-bottom:12px}
.banner.done{background:color-mix(in srgb,var(--ok) 15%,transparent);color:var(--ok)}
.banner.fail{background:color-mix(in srgb,var(--ng) 15%,transparent);color:var(--ng)}
dialog{border:1px solid var(--line);border-radius:12px;background:var(--card);color:var(--text);padding:20px;max-width:440px}
dialog::backdrop{background:rgba(0,0,0,.4)}
dialog h3{margin:0 0 8px}
dialog .btns{display:flex;justify-content:flex-end;gap:8px;margin-top:16px}
@media (max-width:600px){header,main{padding-left:16px;padding-right:16px}}
</style></head><body>
<header><h1>JP UML リリース</h1><span class="ver" id="vers"></span></header>
<main>
  <div class="panel">
    <div class="row">
      <label for="only">対象</label>
      <select id="only"><option value="">両方</option><option value="obsidian">Obsidian 版</option><option value="vscode">VS Code 版</option></select>
      <button id="bCheck">状態を確認</button>
      <button id="bDry">リリースできるか確認</button>
      <button id="bRelease" class="primary">リリース…</button>
    </div>
    <div class="row">
      <label for="msg">コミットのメッセージ</label>
      <input id="msg" class="wide" placeholder="例: ツリー図の色を直す" maxlength="2000">
      <button id="bChanges">変更を見る</button>
      <button id="bCommit">コミット…</button>
      <span class="hint">変更のあるリポジトリで、変更をすべてコミットします（push はリリースのときに行います）</span>
    </div>
    <div class="row">
      <label for="ver">新しいバージョン</label>
      <input id="ver" placeholder="1.5.0" pattern="\d+\.\d+\.\d+">
      <button id="bBump">バージョンを上げる</button>
      <span class="hint">ファイルの番号を書きかえるだけで、コミットはしません。CHANGELOG.md に変更点を書いてからコミットしてください</span>
    </div>
  </div>
  <div id="status"></div>
  <div id="out"></div>
</main>
<dialog id="dlg"><h3 id="dlgTitle"></h3><p id="dlgText"></p><p class="hint" id="dlgHint"></p>
<div class="btns"><button id="dNo">やめる</button><button id="dYes" class="primary"></button></div></dialog>
<script>
const TOKEN = new URLSearchParams(location.search).get('t') || '';
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
const link = (s) => esc(s).replace(/https?:\/\/[^\s）」、]+/g, (u) => '<a href="' + u + '" target="_blank" rel="noopener">' + u + '</a>');
const ICON = { ok: '✔', ng: '✘', warn: '△', info: '', step: '' };
let versions = {};
async function api(path, body) {
  const res = await fetch(path, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', 'X-Token': TOKEN }, body: body ? JSON.stringify(body) : undefined });
  if (!res.ok) throw new Error(await res.text());
  return res;
}
async function loadVersions() {
  try { versions = await (await api('/api/versions')).json(); $('vers').textContent = 'Obsidian 版 ' + versions.obsidian + ' ／ VS Code 版 ' + versions.vscode; } catch (e) { $('vers').textContent = e.message; }
}
function setBusy(text) {
  for (const b of document.querySelectorAll('button:not(#dNo):not(#dYes)')) b.disabled = !!text;
  $('status').innerHTML = text ? '<span class="spin"></span>' + esc(text) : '';
}
async function run(body, title) {
  setBusy(title + '…');
  const out = $('out'); out.innerHTML = '';
  let sec = null;
  const section = (t) => { sec = document.createElement('div'); sec.className = 'sec'; if (t) sec.innerHTML = '<h2>' + esc(t) + '</h2>'; out.appendChild(sec); };
  const add = (ev) => {
    if (ev.type === 'end') return;
    if (ev.type === 'head') return section(ev.text);
    if (ev.type === 'done' || ev.type === 'fail') { const d = document.createElement('div'); d.className = 'banner ' + ev.type; d.textContent = ev.text; out.prepend(d); return; }
    if (!sec) section('');
    if (ev.type === 'sub') { sec.insertAdjacentHTML('beforeend', '<h3>' + esc(ev.text) + '</h3>'); return; }
    sec.insertAdjacentHTML('beforeend', '<div class="ln ' + ev.type + '"><span class="i">' + (ICON[ev.type] || '') + '</span><span>' + link(ev.text) + '</span></div>');
  };
  try {
    const res = await api('/api/run', body);
    const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (line) add(JSON.parse(line)); }
    }
  } catch (e) { add({ type: 'fail', text: e.message }); }
  setBusy('');
  loadVersions();
}
const only = () => $('only').value || null;
$('bCheck').onclick = () => run({ cmd: 'check', only: only() }, '状態を確認しています');
$('bDry').onclick = () => run({ cmd: 'release', only: only(), dryRun: true }, 'リリースできるか確認しています');
$('bBump').onclick = () => {
  const v = $('ver').value.trim();
  if (!/^\d+\.\d+\.\d+$/.test(v)) { alert('バージョンは 1.5.0 のような形で入れてください'); return; }
  run({ cmd: 'bump', rest: [v], only: only() }, 'バージョンを書きかえています');
};
let onYes = null;
function confirmBox(title, text, hint, yesLabel, fn) {
  $('dlgTitle').textContent = title; $('dlgText').textContent = text; $('dlgHint').textContent = hint; $('dYes').textContent = yesLabel;
  onYes = fn; $('dlg').showModal();
}
$('bRelease').onclick = () => {
  const o = only();
  const what = o === 'obsidian' ? 'Obsidian 版 ' + versions.obsidian : o === 'vscode' ? 'VS Code 版 ' + versions.vscode : 'Obsidian 版 ' + versions.obsidian + ' と VS Code 版 ' + versions.vscode;
  confirmBox('リリースしますか？', what + ' をリリースします。先に確認とテストを行い、問題があれば push せずに止まります。',
    'GitHub に push してタグを付けます。これは取り消しにくい操作です。', 'リリースする',
    () => run({ cmd: 'release', only: only(), yes: true }, 'リリースしています（GitHub Actions の完了まで数分かかります）'));
};
$('bChanges').onclick = () => run({ cmd: 'changes', only: only() }, '変更を調べています');
$('bCommit').onclick = async () => {
  const msg = $('msg').value.trim();
  if (!msg) { alert('コミットのメッセージを入れてください'); $('msg').focus(); return; }
  let n = null;
  try { n = await (await api('/api/changes')).json(); } catch (e) { alert(e.message); return; }
  const o = only();
  const parts = [];
  if (o !== 'vscode') parts.push('Obsidian 版 ' + n.obsidian + ' 件');
  if (o !== 'obsidian') parts.push('VS Code 版 ' + n.vscode + ' 件');
  const total = (o !== 'vscode' ? n.obsidian : 0) + (o !== 'obsidian' ? n.vscode : 0);
  if (!total) { run({ cmd: 'changes', only: o }, '変更を調べています'); return; }
  confirmBox('コミットしますか？', '「' + msg + '」として、変更（' + parts.join('、') + '）をすべてコミットします。',
    'コミットは手元だけです。GitHub への push は、リリースのときに行います。', 'コミットする',
    () => run({ cmd: 'commit', only: o, message: msg, yes: true }, 'コミットしています').then(() => { $('msg').value = ''; }));
};
$('dNo').onclick = () => $('dlg').close();
$('dYes').onclick = () => { $('dlg').close(); if (onYes) onYes(); };
loadVersions();
if (!TOKEN) $('out').innerHTML = '<div class="banner fail">ターミナルに表示された URL から開いてください</div>'; else $('bCheck').click();
</script></body></html>`;

function send(res, code, type, body) { res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' }); res.end(body); }

const server = http.createServer(async (req, res) => {
  // このパソコンの中からの、この画面からの操作だけを受けつける
  const host = req.headers.host || '';
  if (host !== `${HOST}:${PORT}` && host !== `localhost:${PORT}`) return send(res, 403, 'text/plain; charset=utf-8', '許可されていない接続です');
  const url = new URL(req.url, `http://${host}`);
  if (req.method === 'GET' && url.pathname === '/') return send(res, 200, 'text/html; charset=utf-8', PAGE);
  if (!url.pathname.startsWith('/api/')) return send(res, 404, 'text/plain; charset=utf-8', 'ありません');
  if (req.headers['x-token'] !== TOKEN) return send(res, 403, 'text/plain; charset=utf-8', '合言葉が違います。ターミナルに表示された URL から開き直してください');
  if (req.method === 'GET' && url.pathname === '/api/versions') {
    try { return send(res, 200, 'application/json', JSON.stringify(currentVersions())); } catch (e) { return send(res, 500, 'text/plain; charset=utf-8', e.message); }
  }
  if (req.method === 'GET' && url.pathname === '/api/changes') {
    try { return send(res, 200, 'application/json', JSON.stringify(pendingChanges())); } catch (e) { return send(res, 500, 'text/plain; charset=utf-8', e.message); }
  }
  if (req.method === 'POST' && url.pathname === '/api/run') {
    if (busy) return send(res, 409, 'text/plain; charset=utf-8', `ほかの操作（${busy}）の途中です`);
    let raw = '';
    for await (const c of req) { raw += c; if (raw.length > 10000) return send(res, 413, 'text/plain; charset=utf-8', '大きすぎます'); }
    let body;
    try { body = JSON.parse(raw || '{}'); } catch (_) { return send(res, 400, 'text/plain; charset=utf-8', '読めません'); }
    const opts = {
      cmd: ['check', 'changes', 'commit', 'bump', 'release'].includes(body.cmd) ? body.cmd : 'unknown',
      message: typeof body.message === 'string' ? body.message.slice(0, 2000) : null,
      rest: Array.isArray(body.rest) ? body.rest.filter((x) => /^\d+\.\d+\.\d+$/.test(x)).slice(0, 1) : [],
      only: body.only === 'obsidian' || body.only === 'vscode' ? body.only : null,
      dryRun: body.dryRun === true, yes: body.yes === true,
    };
    // リリースは画面の確認ダイアログで「リリースする」を押したときだけ（yes: true）
    if ((opts.cmd === 'release' && !opts.dryRun || opts.cmd === 'commit') && !opts.yes) return send(res, 400, 'text/plain; charset=utf-8', '確認がありません');
    busy = opts.cmd;
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store' });
    const t0 = Date.now();
    console.log(`[${new Date().toLocaleTimeString()}] ${opts.cmd}${opts.dryRun ? '（確認だけ）' : ''}${opts.only ? ` --only ${opts.only}` : ''}${opts.rest.length ? ` ${opts.rest[0]}` : ''}`);
    try {
      const r = await runCommand(opts, (ev) => res.write(`${JSON.stringify(ev)}\n`));
      res.write(`${JSON.stringify({ type: 'end', failed: r.failed })}\n`);
      console.log(`  → ${r.failed ? `問題 ${r.failed} 件` : 'OK'}（${Math.round((Date.now() - t0) / 1000)}秒）`);
    } finally { busy = null; res.end(); }
    return undefined;
  }
  return send(res, 404, 'text/plain; charset=utf-8', 'ありません');
});

server.on('error', async (e) => {
  if (e.code === 'EADDRINUSE') {
    // もう起動しているなら、その画面を開くだけにする
    try {
      const url = fs.readFileSync(URL_FILE, 'utf8').trim();
      const res = await fetch(new URL('/', url), { signal: AbortSignal.timeout(2000) });
      if (res.ok && (await res.text()).includes('JP UML リリース')) {
        console.log(`すでに起動しています。画面を開きます: ${url.replace(/t=.*/, 't=…')}`);
        openBrowser(url);
        process.exit(0);
      }
    } catch (_) { /* 別のものがポートを使っている */ }
    console.error(`ポート ${PORT} はほかのものが使っています。PORT=5000 npm run release:gui のように変えてください`);
  } else console.error(e.message);
  process.exit(1);
});
const cleanup = () => { try { if (fs.readFileSync(URL_FILE, 'utf8').includes(TOKEN)) fs.unlinkSync(URL_FILE); } catch (_) { /* もうない */ } };
process.on('exit', cleanup);
process.on('SIGINT', () => { console.log('\n止めました'); process.exit(0); });
process.on('SIGTERM', () => process.exit(0));
process.on('SIGHUP', () => process.exit(0));
server.listen(PORT, HOST, () => {
  const url = `http://${HOST}:${PORT}/?t=${TOKEN}`;
  fs.writeFileSync(URL_FILE, url, { mode: 0o600 });
  console.log(`JP UML リリースの画面: ${url}\n（止めるときは Ctrl+C か、このウィンドウを閉じる）`);
  openBrowser(url);
});
