# JP UML Diagrams のサンプル

## フローチャート

```jp_uml
フロー
  開始([開始]) --> 入力[/データを入力/]
  入力 --> 判断{正しい？}
  判断 --> 保存[(保存)]
  判断 --> 入力
  赤: 判断
```

## シーケンス図

```jp_uml
シーケンス
  U=利用者 A=受付 D=DB
  U->>A: 申し込み
  A->>D: 登録
  alt 成功
    D-->>A: OK
    A-->>U: 完了
  else 失敗
    A-->>U: エラー
  end
  Note over U,D: # まとめ<br>受付は1日で終わる
  alt: 青
```

## クラス図

```jp_uml
クラス図
  動物 <|-- 犬
  動物 <|-- 猫
  動物 : +int 年齢
  動物 : +鳴く()
  飼い主 "1" --> "*" 動物 : 飼う
```

## ツリー図

```jp_uml
ツリー
my-app/
  src/          # ソースコード
    main.ts     ← 入口
  package.json
  README.md
  .md: 紫
```

## 誤りのある図

```jp_uml
フロー
  A -->
```

## アイコン

```jp_uml
フロー 横
  利用者[fa:fa-user 利用者] --> 画面[fa:fa-desktop 画面]
  画面 --> DB@{ icon: "lucide:database", label: "データベース" }
  画面 --> 通知[fa:fa-envelope メール]
```
