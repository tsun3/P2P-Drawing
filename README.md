# P2P Drawing ✍️

お互いの背景を設定して、リアルタイムで落書きし合うWebアプリ（PWA）。

- 招待コードで2人をつなぐ
- 相手の画面の背景を自分が設定できる
- 描いた線がその場で相手の画面に出る（描いている途中も見える）
- 色・太さ・消しゴム・1つ戻す・全消し
- ロック画面風の時計表示

## 仕組み

| 部分 | 使っているもの |
|---|---|
| 画面 | HTML / CSS / JavaScript（ビルドなし） |
| 公開 | GitHub Pages |
| ログイン | Supabase 匿名ログイン（登録不要、端末ごとに自動でIDが作られる） |
| リアルタイム | Supabase Realtime の Broadcast（ペアの2人だけが入れる非公開チャンネル） |
| 線の保存 | Supabase データベース（`strokes` テーブル） |
| 背景画像 | Supabase Storage（非公開バケット `backgrounds`） |

## ファイル

- `index.html` … 画面の骨組み
- `style.css` … 見た目
- `app.js` … 動き（ログイン・ペアリング・お絵描き・同期）
- `config.js` … Supabase の接続先
- `sw.js` … Service Worker（毎回最新版を確認・電波が無いときは前回のファイルで起動）
- `supabase/schema.sql` … データベースとアクセスルールの設定

## Supabase の設定手順

1. Supabase で新しいプロジェクトを作る（リージョンは Tokyo がおすすめ）
2. 「SQL Editor」→ `supabase/schema.sql` を全部貼り付けて「Run」
3. 「Authentication」→「Sign In / Providers」→「Allow anonymous sign-ins」をオン
4. 「Project Settings」→「API Keys」で Project URL と Publishable key を確認し、`config.js` に書く
   - ⚠️ secret key / service_role key は絶対に書かない

## 使い方

1. iPhone の Safari でアプリのURLを開く
2. 共有ボタン →「ホーム画面に追加」
3. **ホーム画面のアイコンから開いて**、片方が「ペアを作る」、もう片方がコードで参加
   - Safari とホーム画面アプリは保存場所が別なので、ペアリングはホーム画面アプリでするのがおすすめ

## 困ったとき

- 片方がアプリを消して入れ直した等でつながらなくなったら、残っている方が「⋯」→「ペアを解除する」をして、もう一度ペアを作り直してください。
