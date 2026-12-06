#!/usr/bin/env node
// JP UML Diagrams のリリース用ツール（Obsidian 版と VS Code 版の両方）
//
//   node scripts/release.mjs check                 いまの状態を確かめる（バージョン・未 push・タグ・リリース・公開先）
//   node scripts/release.mjs bump 1.5.0            両方のバージョンを書きかえる（コミットはしない）
//   node scripts/release.mjs changes               コミットしていない変更を見る
//   node scripts/release.mjs commit "メッセージ"     変更をすべてコミットする（変更のあるリポジトリだけ。push はしない）
//   node scripts/release.mjs release [--dry-run]   確認 → テスト → push とタグ → GitHub Actions を待つ → リリースを確かめる
//     --only obsidian | --only vscode              片方だけ
//     --yes                                        「push してよいか」の確認を省く
//
// 環境変数 GITHUB_TOKEN があれば GitHub API に使う（なくても公開リポジトリなら動く。1時間に60回まで）
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const VSCODE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OBSIDIAN_DIR = process.env.JP_UML_OBSIDIAN_DIR || path.join(process.env.HOME, 'Documents/Obsidian Vault/.obsidian/plugins/jp-uml');

const TARGETS = {
  obsidian: {
    label: 'Obsidian 版', dir: OBSIDIAN_DIR, repo: '0510utree/jp-uml',
    assets: () => ['main.js', 'manifest.json', 'styles.css'],
  },
  vscode: {
    label: 'VS Code 版', dir: VSCODE_DIR, repo: '0510utree/jp-uml-vscode',
    assets: (v) => [`jp-uml-${v}.vsix`],
  },
};

// ---------------------------------------------------------------- 表示
const C = process.stdout.isTTY ? { ok: '\x1b[32m', ng: '\x1b[31m', warn: '\x1b[33m', dim: '\x1b[2m', b: '\x1b[1m', end: '\x1b[0m' } : { ok: '', ng: '', warn: '', dim: '', b: '', end: '' };
// 結果は「出来事」として出す。ターミナルでは色付きの文字に、Web 画面（release-gui.mjs）では画面の行になる
let failed = 0;
let sink = null;
const PRINT = {
  head: (t) => `\n${C.b}${t}${C.end}`, sub: (t) => `  ${C.b}${t}${C.end}`, ok: (t) => `  ${C.ok}✔${C.end} ${t}`,
  ng: (t) => `  ${C.ng}✘ ${t}${C.end}`, warn: (t) => `  ${C.warn}△ ${t}${C.end}`, info: (t) => `  ${C.dim}${t}${C.end}`,
  step: (t) => `  ${t}`, done: (t) => `\n${C.ok}${t}${C.end}`, fail: (t) => `\n${C.ng}${t}${C.end}`,
};
const emit = (type, text) => { if (sink) sink({ type, text }); else console.log(PRINT[type](text)); };
const ok = (s) => emit('ok', s);
const ng = (s) => { failed++; emit('ng', s); };
const warn = (s) => emit('warn', s);
const info = (s) => emit('info', s);
const head = (s) => emit('head', s);
const sub = (s) => emit('sub', s);
class Stop extends Error {}
const die = (s) => { throw new Stop(s); };

// ---------------------------------------------------------------- 道具
const git = (dir, ...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const tryGit = (dir, ...args) => { try { return git(dir, ...args); } catch (e) { return null; } };
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function gh(pathname) {
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'jp-uml-release-tool' };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const res = await fetch(`https://api.github.com${pathname}`, { headers });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GitHub API ${res.status}: ${pathname}（${res.status === 403 ? '回数の上限かもしれません。GITHUB_TOKEN を設定すると増えます' : await res.text()}）`);
  return res.json();
}

// VS Code マーケットプレイスに公開されている版（公開情報の問い合わせ）
async function marketplaceVersion(id) {
  try {
    const res = await fetch('https://marketplace.visualstudio.com/_apis/public/gallery/extensionquery', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json;api-version=3.0-preview.1', 'User-Agent': 'jp-uml-release-tool' },
      body: JSON.stringify({ filters: [{ criteria: [{ filterType: 7, value: id }] }], flags: 0x1 | 0x200 }),
    });
    const d = await res.json();
    const ext = d.results?.[0]?.extensions?.[0];
    return ext ? ext.versions?.[0]?.version || null : null;
  } catch (_) { return undefined; }
}

// Obsidian のコミュニティプラグイン一覧に載っているか
async function obsidianListed(id) {
  try {
    const res = await fetch('https://raw.githubusercontent.com/obsidianmd/obsidian-releases/master/community-plugins.json');
    return (await res.json()).some((p) => p.id === id);
  } catch (_) { return undefined; }
}

// ---------------------------------------------------------------- バージョン
// 各ファイルに書いてあるバージョンを集める
function versionsOf(key) {
  if (key === 'obsidian') {
    const d = OBSIDIAN_DIR;
    const m = /const VERSION = '([^']+)'/.exec(fs.readFileSync(path.join(d, 'main.js'), 'utf8'));
    const versions = readJson(path.join(d, 'versions.json'));
    const manifest = readJson(path.join(d, 'manifest.json'));
    return {
      'manifest.json': manifest.version,
      'main.js（VERSION）': m && m[1],
      'versions.json': Object.prototype.hasOwnProperty.call(versions, manifest.version) ? manifest.version : `（${manifest.version} がない）`,
    };
  }
  const pkg = readJson(path.join(VSCODE_DIR, 'package.json'));
  const eng = /const VERSION = '([^']+)'/.exec(fs.readFileSync(path.join(VSCODE_DIR, 'engine/jp-uml.js'), 'utf8'));
  const log = fs.readFileSync(path.join(VSCODE_DIR, 'CHANGELOG.md'), 'utf8');
  return {
    'package.json': pkg.version,
    'engine/jp-uml.js（エンジン）': eng && eng[1],
    'CHANGELOG.md': new RegExp(`^## ${pkg.version.replace(/\./g, '\\.')}\\s*$`, 'm').test(log) ? pkg.version : `（## ${pkg.version} がない）`,
  };
}

function checkVersions(key, want) {
  const vs = versionsOf(key);
  const values = Object.values(vs);
  const v = want || values[0];
  for (const [file, x] of Object.entries(vs)) (x === v ? ok : ng)(`${file}: ${x}`);
  return v;
}

function engineInSync() {
  const a = fs.readFileSync(path.join(OBSIDIAN_DIR, 'main.js'));
  const b = fs.readFileSync(path.join(VSCODE_DIR, 'engine/jp-uml.js'));
  return a.equals(b);
}

// ---------------------------------------------------------------- git の状態
async function checkGit(t, v, { forRelease }) {
  const dir = t.dir;
  const branch = tryGit(dir, 'rev-parse', '--abbrev-ref', 'HEAD');
  (branch === 'main' ? ok : ng)(`ブランチ: ${branch}`);
  const dirty = tryGit(dir, 'status', '--porcelain');
  if (dirty) ng(`コミットしていない変更があります:\n${dirty.split('\n').map((l) => `      ${l}`).join('\n')}`); else ok('コミットしていない変更はありません');
  tryGit(dir, 'fetch', '--quiet', '--tags', 'origin');
  const ahead = tryGit(dir, 'rev-list', '--count', 'origin/main..HEAD');
  const behind = tryGit(dir, 'rev-list', '--count', 'HEAD..origin/main');
  if (behind && behind !== '0') ng(`GitHub の方が ${behind} 件進んでいます（先に git pull が必要です）`);
  if (ahead && ahead !== '0') (forRelease ? info : warn)(`まだ push していないコミット: ${ahead} 件`);
  else ok('GitHub と同じです');
  const remoteTag = tryGit(dir, 'ls-remote', '--tags', 'origin', `refs/tags/${v}`);
  const localTag = tryGit(dir, 'tag', '--list', v);
  if (forRelease) {
    if (remoteTag || localTag) ng(`タグ ${v} はもうあります（バージョンを上げてください: bump）`); else ok(`タグ ${v} はまだありません`);
  } else {
    info(`タグ ${v}: ${remoteTag ? 'GitHub にあり' : localTag ? 'ローカルだけにあり' : 'なし'}`);
  }
}

// ---------------------------------------------------------------- テスト
function runTests(key) {
  if (key === 'vscode') {
    const r = spawnSync('npm', ['test', '--silent'], { cwd: VSCODE_DIR, encoding: 'utf8' });
    if (r.status === 0) ok(`テスト: ${r.stdout.trim().split('\n').pop()}`); else ng(`テストに失敗しました:\n${(r.stdout + r.stderr).trim()}`);
    return;
  }
  // Obsidian 版: エンジンを読みこんで、図の種類ごとに描けるか
  const samples = [
    'フロー\n  A[開始] --> B{判断}\n  B --> C\n  B --> D',
    'シーケンス\n  U=利用者 A=受付\n  U->>A: 依頼\n  alt 成功\n    A-->>U: 完了\n  end',
    'クラス図\n  動物 <|-- 犬\n  動物 : +int 年齢',
    'ツリー\nsrc/\n  main.ts # 入口\n  .md: 紫',
  ];
  try {
    delete require.cache[path.join(OBSIDIAN_DIR, 'main.js')];
    const zu = require(path.join(OBSIDIAN_DIR, 'main.js'));
    for (const s of samples) {
      const r = zu.render(s);
      if (!/^<svg/.test(r.svg) || r.warnings.length) throw new Error(`「${s.split('\n')[0]}」: ${r.warnings.join(' / ') || 'SVG になりません'}`);
    }
    ok(`テスト: 4種類の図が描けます（エンジン ${zu.VERSION}）`);
  } catch (e) { ng(`テストに失敗しました: ${e.message}`); }
}

// ---------------------------------------------------------------- GitHub のリリース
async function checkRelease(t, v, { quiet } = {}) {
  const rel = await gh(`/repos/${t.repo}/releases/tags/${v}`);
  if (!rel) { (quiet ? info : warn)(`GitHub のリリース ${v}: まだありません`); return false; }
  const names = rel.assets.map((a) => a.name);
  const missing = t.assets(v).filter((a) => !names.includes(a));
  if (rel.draft) ng(`リリース ${v} は下書き（draft）のままです`);
  else if (missing.length) ng(`リリース ${v} に足りないファイル: ${missing.join('、')}`);
  else ok(`GitHub のリリース ${v}: 公開済み（${names.join('、')}）`);
  info(rel.html_url);
  return !rel.draft && !missing.length;
}

async function waitRun(t, v) {
  info(`GitHub Actions を待っています（${t.repo}）…`);
  let last = '';
  for (let i = 0; i < 90; i++) {
    const d = await gh(`/repos/${t.repo}/actions/runs?per_page=10`);
    const run = (d?.workflow_runs || []).find((r) => r.head_branch === v);
    if (run) {
      const s = `${run.status}${run.conclusion ? ` / ${run.conclusion}` : ''}`;
      if (s !== last) { info(`  ${s}`); last = s; }
      if (run.status === 'completed') {
        if (run.conclusion === 'success') ok('GitHub Actions: 成功'); else ng(`GitHub Actions: ${run.conclusion}（${run.html_url}）`);
        return run.conclusion === 'success';
      }
    }
    await sleep(i < 6 ? 5000 : 10000);
  }
  ng('GitHub Actions が15分たっても終わりません');
  return false;
}

// ---------------------------------------------------------------- 公開先
async function checkStores(keys, v) {
  if (keys.includes('obsidian')) {
    const id = readJson(path.join(OBSIDIAN_DIR, 'manifest.json')).id;
    const listed = await obsidianListed(id);
    if (listed === undefined) warn('Obsidian のコミュニティ一覧を確かめられませんでした');
    else (listed ? ok : warn)(`Obsidian のコミュニティ一覧: ${listed ? '掲載あり' : '掲載なし'}（新しい版は、community.obsidian.md の「Check for new releases」で反映）`);
  }
  if (keys.includes('vscode')) {
    const pkg = readJson(path.join(VSCODE_DIR, 'package.json'));
    const id = `${pkg.publisher}.${pkg.name}`;
    const mv = await marketplaceVersion(id);
    if (mv === undefined) warn('VS Code マーケットプレイスを確かめられませんでした');
    else if (mv === v) ok(`VS Code マーケットプレイス: ${mv}（最新）`);
    else {
      warn(`VS Code マーケットプレイス: ${mv || '未公開'}（${v} はまだです。確認中なら数分で反映されます）`);
      return { marketplaceBehind: true, id };
    }
  }
  return {};
}

function nextSteps(keys, v, store) {
  head('残っている手作業');
  let n = 0;
  if (keys.includes('obsidian')) emit('step', `${++n}. community.obsidian.md で「Check for new releases」を押す`);
  if (keys.includes('vscode') && store.marketplaceBehind) {
    emit('step', `${++n}. VS Code マーケットプレイスに .vsix を上げる（Trusted Publishing を登録していれば自動です。登録済みなら GitHub Actions の「Publish to Visual Studio Marketplace」の記録を見てください）`);
    emit('step', `   ダウンロード: https://github.com/${TARGETS.vscode.repo}/releases/download/${v}/jp-uml-${v}.vsix`);
    emit('step', '   https://marketplace.visualstudio.com/manage →「JP UML Diagrams」の ⋮ →「Update」');
  }
  if (!n) emit('step', 'なし');
}

// ---------------------------------------------------------------- 変更とコミット
const STATUS = { M: '変更', A: '追加', D: '削除', R: '名前変更', C: 'コピー', '?': '新しいファイル', U: '衝突' };
function changesOf(dir) {
  let out;
  // 行頭の空白に意味があるので、前後を削らずに読む
  try { out = execFileSync('git', ['-c', 'core.quotepath=false', 'status', '--porcelain', '--untracked-files=all'], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); } catch (_) { return []; }
  if (!out.trim()) return [];
  return out.split('\n').filter(Boolean).map((l) => {
    const code = (l[0] !== ' ' && l[0] !== '?' ? l[0] : l[1]) || '?';
    return { what: STATUS[code] || code, file: l.slice(3).replace(/^"(.*)"$/, '$1') };
  });
}

function cmdChanges(o) {
  const keys = o.only ? [o.only] : ['obsidian', 'vscode'];
  let total = 0;
  for (const key of keys) {
    const t = TARGETS[key];
    head(`${t.label}（${t.dir}）`);
    const ch = changesOf(t.dir);
    total += ch.length;
    if (!ch.length) ok('コミットしていない変更はありません');
    for (const c of ch) emit('step', `${c.what.padEnd(4, '　')}  ${c.file}`);
    const ahead = tryGit(t.dir, 'rev-list', '--count', 'origin/main..HEAD');
    if (ahead && ahead !== '0') info(`まだ push していないコミット: ${ahead} 件（リリースで push されます）`);
  }
  emit('done', total ? `コミットしていない変更が ${total} 件あります` : 'コミットしていない変更はありません');
}

function cmdCommit(o) {
  const msg = String(o.message != null ? o.message : o.rest.join(' ')).trim();
  if (!msg) die('コミットのメッセージを書いてください（例: node scripts/release.mjs commit "ツリー図の色を直す"）');
  if (msg.length > 2000) die('メッセージが長すぎます（2000文字まで）');
  const keys = o.only ? [o.only] : ['obsidian', 'vscode'];
  let done = 0;
  for (const key of keys) {
    const t = TARGETS[key];
    head(t.label);
    const branch = tryGit(t.dir, 'rev-parse', '--abbrev-ref', 'HEAD');
    if (branch !== 'main') { ng(`ブランチが main ではありません（${branch}）。コミットしません`); continue; }
    const ch = changesOf(t.dir);
    if (!ch.length) { info('変更がないので、コミットしません'); continue; }
    for (const c of ch) emit('step', `${c.what.padEnd(4, '　')}  ${c.file}`);
    try {
      git(t.dir, 'add', '-A');
      git(t.dir, 'commit', '-q', '-m', msg);
      ok(`コミットしました: ${git(t.dir, 'log', '-1', '--format=%h %s')}（${ch.length} 件）`);
      done++;
    } catch (e) { ng(`コミットできませんでした: ${(e.stderr || e.message || '').toString().trim()}`); }
  }
  if (failed) emit('fail', `うまくいかなかったリポジトリがあります`);
  else emit('done', done ? `${done} 個のリポジトリでコミットしました（push はリリースのときに行います）` : 'コミットする変更はありませんでした');
}

// ---------------------------------------------------------------- コマンド
function parseArgs(argv) {
  const o = { cmd: argv[0], rest: [], only: null, dryRun: false, yes: false, message: null };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--only') o.only = argv[++i];
    else if (a === '--dry-run') o.dryRun = true;
    else if (a === '--yes' || a === '-y') o.yes = true;
    else if (a === '-m' || a === '--message') o.message = argv[++i];
    else o.rest.push(a);
  }
  if (o.only && !TARGETS[o.only]) { console.error(`--only には obsidian か vscode を指定してください（「${o.only}」）`); process.exit(1); }
  return o;
}

async function cmdCheck(o) {
  const keys = o.only ? [o.only] : ['obsidian', 'vscode'];
  for (const key of keys) {
    const t = TARGETS[key];
    head(`${t.label}（${t.dir}）`);
    const v = checkVersions(key);
    await checkGit(t, v, { forRelease: false });
    await checkRelease(t, v, { quiet: true });
  }
  if (keys.length === 2) {
    head('両方の版');
    (engineInSync() ? ok : warn)(engineInSync() ? 'VS Code 版のエンジンは Obsidian 版の main.js と同じです' : 'VS Code 版のエンジンが Obsidian 版と違います（npm run sync で取りこめます）');
  }
  head('公開先');
  const cv = keys.includes('vscode') ? versionsOf('vscode')['package.json'] : versionsOf('obsidian')['manifest.json'];
  const store = await checkStores(keys, cv);
  if (store.marketplaceBehind) nextSteps(['vscode'], cv, store);
  if (failed) emit('fail', `直すところが ${failed} 件あります`); else emit('done', '問題はありません');
}

function cmdBump(o) {
  const v = o.rest[0];
  if (!/^\d+\.\d+\.\d+$/.test(v || '')) die('バージョンは 1.5.0 のような形で指定してください');
  const keys = o.only ? [o.only] : ['obsidian', 'vscode'];
  if (keys.includes('obsidian')) {
    const d = OBSIDIAN_DIR;
    const mainPath = path.join(d, 'main.js');
    fs.writeFileSync(mainPath, fs.readFileSync(mainPath, 'utf8').replace(/const VERSION = '[^']+'/, `const VERSION = '${v}'`));
    const mp = path.join(d, 'manifest.json'); const m = readJson(mp);
    fs.writeFileSync(mp, fs.readFileSync(mp, 'utf8').replace(`"version": "${m.version}"`, `"version": "${v}"`));
    const vp = path.join(d, 'versions.json'); const vs = readJson(vp);
    vs[v] = m.minAppVersion; fs.writeFileSync(vp, `${JSON.stringify(vs, null, 2)}\n`);
    ok(`Obsidian 版: main.js・manifest.json・versions.json を ${v} にしました`);
  }
  if (keys.includes('vscode')) {
    const pp = path.join(VSCODE_DIR, 'package.json'); const p = readJson(pp);
    fs.writeFileSync(pp, fs.readFileSync(pp, 'utf8').replace(`"version": "${p.version}"`, `"version": "${v}"`));
    const lockPath = path.join(VSCODE_DIR, 'package-lock.json');
    if (fs.existsSync(lockPath)) {
      const lock = readJson(lockPath); lock.version = v; if (lock.packages && lock.packages['']) lock.packages[''].version = v;
      fs.writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
    }
    if (keys.includes('obsidian') || o.rest.includes('--sync')) fs.copyFileSync(path.join(OBSIDIAN_DIR, 'main.js'), path.join(VSCODE_DIR, 'engine/jp-uml.js'));
    const cl = path.join(VSCODE_DIR, 'CHANGELOG.md'); const log = fs.readFileSync(cl, 'utf8');
    let placeholder = false;
    if (!new RegExp(`^## ${v.replace(/\./g, '\\.')}\\s*$`, 'm').test(log)) {
      if (/^## 未リリース\s*$/m.test(log)) fs.writeFileSync(cl, log.replace(/^## 未リリース\s*$/m, `## ${v}`));
      else { fs.writeFileSync(cl, log.replace(/^# Changelog\n/, `# Changelog\n\n## ${v}\n\n- （変更点を書いてください）\n`)); placeholder = true; }
    }
    ok(`VS Code 版: package.json・CHANGELOG.md を ${v} にしました${keys.includes('obsidian') ? '（エンジンも取りこみました）' : ''}`);
    if (placeholder) warn('CHANGELOG.md の「（変更点を書いてください）」を書きかえてください');
  }
  info('コミットはしていません。変更点を確かめてからコミットしてください');
}

async function cmdRelease(o) {
  const keys = o.only ? [o.only] : ['obsidian', 'vscode'];
  const ver = {};
  head('1. リリース前の確認');
  for (const key of keys) {
    const t = TARGETS[key];
    sub(t.label);
    ver[key] = checkVersions(key);
    await checkGit(t, ver[key], { forRelease: true });
    if (key === 'vscode' && fs.readFileSync(path.join(VSCODE_DIR, 'CHANGELOG.md'), 'utf8').includes('（変更点を書いてください）')) ng('CHANGELOG.md に「（変更点を書いてください）」が残っています');
    runTests(key);
  }
  if (keys.length === 2) {
    if (ver.obsidian !== ver.vscode) ng(`両方のバージョンが違います（Obsidian 版 ${ver.obsidian}、VS Code 版 ${ver.vscode}）`);
    (engineInSync() ? ok : ng)(engineInSync() ? 'VS Code 版のエンジンは Obsidian 版と同じです' : 'VS Code 版のエンジンが Obsidian 版と違います（npm run sync してコミットしてください）');
  }
  if (failed) die(`直すところが ${failed} 件あるので、リリースしません`);
  const plan = keys.map((k) => `${TARGETS[k].label} ${ver[k]}`).join('、');
  if (o.dryRun) { emit('done', `確認だけしました（dry-run）。リリースできる状態です: ${plan}`); return; }
  if (!o.yes) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const a = (await rl.question(`\n${plan} を push してタグを付けます。よろしいですか？ [y/N] `)).trim().toLowerCase();
    rl.close();
    if (a !== 'y' && a !== 'yes') die('やめました');
  }
  head('2. push とタグ');
  for (const key of keys) {
    const t = TARGETS[key]; const v = ver[key];
    git(t.dir, 'push', 'origin', 'main');
    git(t.dir, 'tag', v);
    git(t.dir, 'push', 'origin', v);
    ok(`${t.label}: main と タグ ${v} を push しました`);
  }
  head('3. GitHub Actions とリリース');
  for (const key of keys) {
    const t = TARGETS[key];
    sub(t.label);
    if (await waitRun(t, ver[key])) await checkRelease(t, ver[key]);
  }
  head('4. 公開先');
  if (keys.includes('vscode')) { info('マーケットプレイスへの自動公開を少し待ちます…'); await sleep(20000); }
  const store = await checkStores(keys, ver.vscode || ver.obsidian);
  nextSteps(keys, ver.vscode || ver.obsidian, store);
  if (failed) emit('fail', `問題が ${failed} 件ありました`); else emit('done', `リリースが終わりました: ${plan}`);
}

/**
 * コマンドを1つ実行する（Web 画面からも使う）
 * @param {{ cmd: string, rest?: string[], only?: string|null, dryRun?: boolean, yes?: boolean }} opts
 * @param {(ev: { type: string, text: string }) => void} [onEvent] 結果の出来事を受け取る。なければターミナルに表示
 * @returns {Promise<{ failed: number, stopped?: string }>}
 */
export async function runCommand(opts, onEvent) {
  const o = { rest: [], only: null, dryRun: false, yes: false, ...opts };
  if (o.only && !TARGETS[o.only]) throw new Error(`only には obsidian か vscode を指定してください（「${o.only}」）`);
  failed = 0; sink = onEvent || null;
  try {
    if (o.cmd === 'check') await cmdCheck(o);
    else if (o.cmd === 'bump') cmdBump(o);
    else if (o.cmd === 'changes') cmdChanges(o);
    else if (o.cmd === 'commit') cmdCommit(o);
    else if (o.cmd === 'release') await cmdRelease(o);
    else throw new Stop(`「${o.cmd}」というコマンドはありません（check / changes / commit / bump / release）`);
    return { failed };
  } catch (e) {
    const msg = e instanceof Stop ? e.message : `思わぬ失敗: ${e && e.message}`;
    emit('fail', msg);
    return { failed: failed || 1, stopped: msg };
  } finally { sink = null; }
}

// いまの各ファイルのバージョン（Web 画面の入力欄の初期値に使う）
export function pendingChanges() {
  return { obsidian: changesOf(OBSIDIAN_DIR).length, vscode: changesOf(VSCODE_DIR).length };
}

export function currentVersions() {
  return { obsidian: versionsOf('obsidian')['manifest.json'], vscode: versionsOf('vscode')['package.json'] };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const o = parseArgs(process.argv.slice(2));
  if (!o.cmd) {
    console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 12).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'));
  } else {
    const r = await runCommand(o);
    process.exit(r.failed ? 1 : 0);
  }
}
