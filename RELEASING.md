# リリースの手順（Obsidian 版・VS Code 版）

リリース用ツール `scripts/release.mjs` で、両方の版をまとめて確認・リリースできます。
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

## 新しい版を出す

1. バージョンを上げる（両方まとめて。VS Code 版のエンジンも取りこみます）

   ```bash
   node scripts/release.mjs bump 1.5.0
   ```

2. `CHANGELOG.md` の「（変更点を書いてください）」を書きかえて、両方のリポジトリでコミットする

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
