# リリースの手順（Obsidian 版・VS Code 版）

リリース用ツール `scripts/release.mjs` で、両方の版をまとめて確認・リリースできます。
## 画面で操作する（おすすめ）

```bash
npm run release:gui
```

ブラウザに画面が開きます（このパソコンの中だけで動きます。止めるときはターミナルで Ctrl+C）。

デスクトップの **「JP UML リリース.command」** をダブルクリックしても同じです（ターミナルのウィンドウが開き、ブラウザに画面が出ます）。
すでに起動しているときは、新しく立ち上げずに、その画面を開き直します。
デスクトップのファイルを消してしまったときは、`scripts/JP UML リリース.command` をデスクトップにコピーしてください。

- **状態を確認**：下の「いまの状態を見る」と同じ内容を一覧で表示します
- **リリースできるか確認**：テストまで行い、push はしません
- **リリース…**：確認画面で「リリースする」を押すと、確認 → テスト → push とタグ → GitHub Actions を待つ → リリースを確かめる まで進みます。問題があれば push せずに止まります
- **変更を見る**：コミットしていない変更（追加・変更・削除したファイル）を、リポジトリごとに表示します
- **コミット…**：メッセージを入れて押すと、確認画面のあと、変更のあるリポジトリで変更をすべてコミットします（push はしません。リリースのときに push されます）
- **バージョンを上げる**：番号を入れて押すと、両方のファイルの番号を書きかえます（コミットはしません）
- 「対象」で、片方だけにもできます

## ターミナルで操作する

Obsidian 版のフォルダは `~/Documents/Obsidian Vault/.obsidian/plugins/jp-uml` を使います（違う場所なら環境変数 `JP_UML_OBSIDIAN_DIR`）。

## いまの状態を見る

```bash
npm run release:check
```

- 各ファイルのバージョンがそろっているか（Obsidian 版: manifest.json・main.js・versions.json、VS Code 版: package.json・エンジン・CHANGELOG.md）
- コミット・push していない変更、タグの有無
- GitHub のリリースに必要なファイルが付いているか
- VS Code 版のエンジンが Obsidian 版の main.js と同じか
- 公開先（Obsidian のコミュニティ一覧、VS Code マーケットプレイスの版）

## 変更をコミットする

```bash
node scripts/release.mjs changes                       # コミットしていない変更を見る
node scripts/release.mjs commit "ツリー図の色を直す"      # 変更のあるリポジトリで、すべてコミット
```

`--only obsidian` / `--only vscode` で片方だけ。main ブランチ以外ではコミットしません。

## 新しい版を出す

1. バージョンを上げる（両方まとめて。VS Code 版のエンジンも取りこみます）

   ```bash
   node scripts/release.mjs bump 1.5.0
   ```

2. `CHANGELOG.md` の「（変更点を書いてください）」を書きかえて、コミットする（`node scripts/release.mjs commit "1.5.0"` か、画面の「コミット…」）

3. 確認だけしてみる（何も push しません）

   ```bash
   node scripts/release.mjs release --dry-run
   ```

4. リリースする

   ```bash
   npm run release
   ```

   確認 → テスト → 「push してよいか」を聞く → main とタグを push → GitHub Actions の終わりを待つ → リリースのファイルを確かめる → 公開先を確かめる、の順に進みます。
   最後に、残っている手作業（Obsidian の「Check for new releases」、マーケットプレイスへの .vsix のアップロード）を表示します。

片方だけのときは `--only obsidian` か `--only vscode` を付けます。確認を省くときは `--yes`。
GitHub の API は1時間に60回までです。足りないときは環境変数 `GITHUB_TOKEN` を設定してください。

## VS Code マーケットプレイスへの自動公開

GitHub Actions が Trusted Publishing（OIDC）でマーケットプレイスに公開します。トークンは要りません。
最初に1回だけ、https://marketplace.visualstudio.com/manage の発行者 `ueda-i` →「Trusted Publishing」→「Create」で、
Repository owner `0510utree`・Repository `jp-uml-vscode`・Workflow `release.yml`（Environment は空）を登録してください。
登録していないときは公開の手順だけが失敗し（リリース全体は止まりません）、リリース用ツールが手作業でのアップロードを知らせます。

