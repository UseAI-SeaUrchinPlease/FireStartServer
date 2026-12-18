# FireStartServer

FireStartBeta のリーダーボード用サーバー（Cloudflare Workers + D1）

## 引き継ぎ（[FireStartBeta #154](https://github.com/UseAI-SeaUrchinPlease/FireStartBeta/issues/154) より）

FireStartBeta の #154（リーダーボード）の話し合いを、このリポジトリに移した。ここからはこちらで決める。

### ゲーム側の今の作り

- Godot 4.7.2 で、出力は Web だけ。GitHub Pages で公開している（`https://useai-seaurchinplease.github.io/FireStartBeta/`、dev は `/dev/`）
- ゲームに通信のコードはまだない
- ゲームオーバーの時点で分かる値: 原因・到達フェーズ・集めた温度・時間・デッキ（カード id と Lv）・版（コミットの短いハッシュ）
- 数値設定で数値を変えたランと、デッキを直したランは見分けられる

### 決めたこと

- サーバーはこのリポジトリに置き、naoto-anzai の Cloudflare アカウントで Workers と D1 を使って動かす

- 小窓のログイン画面（入口・戻り先）は、Worker が返す HTML としてこのリポジトリに置く（OAuth を入れるステップで作る）
- まずはログインなしの最小の形（ステップ 1）を作り、GitHub Pages の試験ページから試す。OAuth はその後のステップに回す

## ステップ 1: ログインなしの最小の形（2026-12-19 合意）

### 試験ページ（`pages/`）

- このリポジトリの GitHub Pages（`https://naoto-anzai.github.io/FireStartServer/`）に置く
- Godot ではなく、HTML と JS で作る。ゲームオーバーの画面をまねて、次を置く
  - 原因・到達フェーズ・温度・時間の入力欄と、それをランダムに作るボタン
  - 名前の入力欄と登録ボタン
  - リーダーボード（上位 N 件）
  - 送れなかったとき・読めなかったときの表示

### Worker と D1（`src/`・`migrations/`）

- `POST /runs`: ランを 1 件登録する
- `GET /runs?season=…&env=…`: 上位を返す。到達フェーズで並べ、同じなら温度、それも同じなら先に登録した方を上にする
- D1 のテーブルは `runs` だけ。ログインがないので、送られたランをすべて並べる

### 守り方（ステップ 1）

- **Origin の許可リスト**: `https://naoto-anzai.github.io` と `http://localhost:*`・`http://127.0.0.1:*` だけ。ほかの Origin には CORS ヘッダーを返さず、403 を返す
  - これが効くのはブラウザ経由だけ。`curl` などで Origin を偽れば通るので、ずる対策にはならない。よそのサイトに組み込まれるのを防ぐためのもの
  - `naoto-anzai.github.io` は naoto-anzai のどのリポジトリの Pages でも同じ Origin になる。リポジトリ単位では絞れない
- **値の確かめ**: 型と範囲を確かめる。名前は 1〜16 文字で、改行と制御文字は入れられない
- **連続登録の制限**: 同じ IP から 1 分に 5 件まで（Cloudflare の Rate Limiting binding）
- 管理用 API はまだ作らない。記録を消すときは `wrangler d1 execute` で直接消す

### 動かし方

```sh
npm install
npm run db:migrate:local   # ローカルの D1 にテーブルを作る
npm run dev                # Worker: http://localhost:8787
npm run pages              # 試験ページ: http://localhost:8000/（記録は env=local に入る）
npm test                   # Worker のテスト
```

試験ページは `?api=https://…` を付けると、その Worker につなぐ。

### 公開の手順（まだやっていない）

1. `npx wrangler d1 create firestart` で D1 を作り、出てきた `database_id` を `wrangler.jsonc` に書く
2. `npx wrangler d1 migrations apply firestart --remote`
3. `npx wrangler deploy`。出てきた `*.workers.dev` の URL を `pages/config.js` の `DEPLOYED_API` に書く
4. GitHub の Settings → Pages で、Source を「GitHub Actions」にする
5. main に push すると、`.github/workflows/pages.yml` が `pages/` を公開する

### 検討中（まだ決めていない）

- **守り方**: Origin の確かめと CORS、値の範囲の確かめ、連続登録の制限を入れる。管理用 API（記録を消すなど）は `wrangler secret` に置いたシークレットで守る。Web のビルドに入れた鍵は誰でも読めるので、ゲームに秘密の値は持たせない
- **Google OAuth**: 登録するときだけログインを求める。流れは次のとおり
  1. ゲームが Worker の `/auth/google` を小窓で開く
  2. `/auth/callback` で、Worker が自分のセッションのトークンを作る
  3. 小窓が `postMessage` でトークンを Pages に渡す
- **OAuth で残すもの**: Google の `sub` だけ。表示名は自分で決める。ランキングには、アカウントごとにいちばん良い記録だけを出す。ログインを入れるなら Turnstile は入れない
- **順位**: 到達フェーズで並べる。同じなら温度、それも同じなら先に登録した方を上にする
- **分け方**: シーズンの番号と main / dev / local で記録を分ける

### PoC で確かめたいこと

- Godot の Web から、小窓でログインしてトークンを受け取れるか
- 登録と読み取りが通るか

### まだ話していない論点

#154 の「始める前に決めること」のうち、次のもの。

- 載せる項目
- 名前の決まり
- 登録できるラン（あきらめたラン・数値を変えたラン）
- どこで見るか
- 通信できないときの表示
- テストの仕方
