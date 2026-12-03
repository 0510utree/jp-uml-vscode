#!/bin/zsh
# ダブルクリックで、JP UML のリリース画面を起動してブラウザで開く（macOS）
# 止めるときは、開いたターミナルのウィンドウで Ctrl+C を押すか、ウィンドウを閉じる
REPO="$HOME/Documents/jp-uml-vscode"

# node を探す（ターミナルの設定 → nvm → よくある場所 の順）
if ! command -v node >/dev/null 2>&1; then
  [ -f "$HOME/.zshrc" ] && source "$HOME/.zshrc" >/dev/null 2>&1
fi
if ! command -v node >/dev/null 2>&1 && [ -s "$HOME/.nvm/nvm.sh" ]; then
  source "$HOME/.nvm/nvm.sh" >/dev/null 2>&1
fi
if ! command -v node >/dev/null 2>&1; then
  for d in /opt/homebrew/bin /usr/local/bin "$HOME"/.nvm/versions/node/*/bin(N); do
    [ -x "$d/node" ] && export PATH="$d:$PATH" && break
  done
fi
if ! command -v node >/dev/null 2>&1; then
  echo "node が見つかりません。Node.js を入れてから、もう一度開いてください。"
  read -k1 "?何かキーを押すと閉じます"
  exit 1
fi
if [ ! -f "$REPO/scripts/release-gui.mjs" ]; then
  echo "$REPO にリリース用ツールが見つかりません。"
  read -k1 "?何かキーを押すと閉じます"
  exit 1
fi

cd "$REPO" || exit 1
printf '\e]0;JP UML リリース\a'
exec node scripts/release-gui.mjs "$@"
