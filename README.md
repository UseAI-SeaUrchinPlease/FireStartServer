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
- 本流のリポジトリは `UseAI-SeaUrchinPlease/FireStartServer`（2026-12-22）。最初に作った `naoto-anzai/FireStartServer` は、ステップ 1 の試験ページ（`https://naoto-anzai.github.io/FireStartServer/`）を出すのに使っている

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
- `GET /runs?season=…&env=…`: 上位 10 件を返す。到達フェーズで並べ、同じなら温度、それも同じなら先に登録した方を上にする
- D1 のテーブルは `runs` だけ

### 10 位以内・同じ名前は最高の 1 件だけ（2026-12-22 合意）

- 残すのは、シーズン・環境（main / dev / local）ごとに上位 10 件だけ。10 位以内に入らない記録は 409（`not_top10`）。10 位と同点は入らない
- 同じシーズン・環境で同じ名前の記録は 1 件だけ。前より良ければ置き換え、同じか悪ければ 409（`not_personal_best`）。良さは順位と同じく、到達フェーズ → 温度で比べる
- 名前は前後の空白を除いて、完全に一致するときだけ同じと見なす（大文字と小文字は別）
- 入った記録に押し出された 11 位以下は消す
- ゲームは、ゲームオーバーで上位 10 件を読み、10 位以内に入るときだけ名前を入れる画面を出す（FireStartBeta 側で作る）

### seed を残す（2026-12-26 合意）

- `runs` に `seed`（整数・任意）の列を足す（`migrations/0004_seed.sql`）。`POST /runs` の `seed` を、安全な整数（±2^53 未満）のときだけ受け付け、送られなければ NULL
- 置き換えのときは新しい記録の seed に入れ替える。`GET /runs` には出さない（表示しない）。管理画面にも出していない

### モード（2026-12-26 合意の仮）

- `runs` に `mode` を足す（`migrations/0005_mode.sql`）。`endless` と `time_attack` の 2 種類。既存の記録はすべて `endless` になる
- `POST /runs` の本文と `GET /runs` のクエリで `mode` を選ぶ。省略は `endless`、不正な値は 400（`fields: ["mode"]`）。GET の返す JSON にも `mode` を含める
- `endless` は到達フェーズ → 温度、`time_attack` はフェーズ 10 への到達時間（`time_ms` が 1 以上、`phase` が 10 以上）の短い順。同点は先に登録した方を上にする
- シーズン・環境・モードごとに上位 10 件を残し、同じ名前は最高の 1 件だけ。自己ベストの更新はそれぞれのモードの良さで比べ、seed なども新しい記録のものにする。10 位圏外や自己ベスト以下は今までどおり 409（`not_top10` / `not_personal_best`）
- 管理画面は両モードの一覧をモードごとの順位つきで表示する。まとめて消す操作は選んだシーズン・環境の両モードが対象

### 守り方（ステップ 1）

- **Origin の許可リスト**: `https://naoto-anzai.github.io` と `http://localhost:*`・`http://127.0.0.1:*` だけ。ほかの Origin には CORS ヘッダーを返さず、403 を返す
  - これが効くのはブラウザ経由だけ。`curl` などで Origin を偽れば通るので、ずる対策にはならない。よそのサイトに組み込まれるのを防ぐためのもの
  - `naoto-anzai.github.io` は naoto-anzai のどのリポジトリの Pages でも同じ Origin になる。リポジトリ単位では絞れない
- **値の確かめ**: 型と範囲を確かめる。名前は 1〜16 文字で、改行と制御文字は入れられない
- **連続登録の制限**: 1 分に 3 件まで（Cloudflare の Rate Limiting binding。データセンターごとに数えるので、おおまか）。ステップ 2 でログインを入れたので、IP ではなくアカウントごとに数える
- 管理用 API はまだ作らない。記録を消すときは `wrangler d1 execute` で直接消す

## 本番の今の設定（2026-12-22）

- 許可する Origin は FireStartBeta の GitHub Pages（`https://useai-seaurchinplease.github.io`）だけ。localhost と naoto-anzai.github.io の試験ページからは使えない
- ログインはいったん切っている（`REQUIRE_LOGIN` が `"false"`。`/auth/*` は 404）。連続登録の制限は IP ごとに 1 分 3 件
- `useai-seaurchinplease.github.io` は、UseAI-SeaUrchinPlease のどのリポジトリの Pages でも同じ Origin になる
- ローカルの `npm run dev` は localhost を許可して起動する

## ステップ 2: Google でログイン（2026-12-19 合意。今は切っている）

まずは普通の Google OAuth（PC で小窓を開いてログイン）。会場の共有 PC 向けに、QR を出してスマホでログインする形は次のステップで足す（PC が Worker に問い合わせて登録券を受け取るポーリング方式）。

### 流れ

1. ページが小窓で Worker の `/auth/google?origin=…` を開く。`origin` は Origin の許可リストにあるものだけ受け付ける
2. Worker は state・PKCE・nonce を作り、署名付きの短命 Cookie（`Path=/auth`・HttpOnly・SameSite=Lax・10 分）に入れて Google へ送る。`scope=openid`、`prompt=select_account`（毎回アカウントを選ばせる）
3. `/auth/callback` で state を照合し、code を交換する。id_token の `iss`・`aud`・`exp`・`nonce` を確かめ、`sub` を取り出す（Google から TLS で直接受け取るので署名の確認は省く）
4. Worker は登録券（ランダム 32 バイト）を作り、D1 には SHA-256 のハッシュだけを置く。有効期限は 30 日
5. 小窓は `postMessage` で、開いたページの origin だけに登録券を送って閉じる
6. ページは `Authorization: Bearer …` を付けて `POST /runs` を送る。登録券がないと 401。`POST /auth/logout` で登録券を無効にする

### 残すもの

- `users`: Google の `sub` だけ。メールアドレスや本名は受け取らない
- `sessions`: 登録券のハッシュ・ユーザー・期限
- `runs.user_id`: 誰の記録か。ステップ 1 の記録は NULL
- ランキングはまだ全部の記録を並べる（アカウントごとの最高記録だけにするかは、まだ決めていない）

### 試験ページ

- 「Google でログイン」と「ログアウト」を置く。ログインしていないときに登録を押すと、その場で小窓を開く
- 「この端末にログインを残さない」: 登録券をメモリにだけ持ち、登録が済んだらログアウトする（会場の共有 PC 用）。Google 側のログインはブラウザに残るので、`prompt=select_account` と合わせても、別の人が前の人のアカウントを選べてしまう。会場では QR 方式に移る

### 設定

- Google Cloud: OAuth クライアント（ウェブ アプリケーション）。リダイレクト URI は `https://firestart-server.naotoanzai50.workers.dev/auth/callback` と `http://localhost:8787/auth/callback`。同意画面はテストモードなので、テストユーザーに入れた人しかログインできない。会場で使う前に本番に公開する
- `wrangler.jsonc` の `GOOGLE_CLIENT_ID`（秘密ではない）
- シークレット（`wrangler secret put`、ローカルは `.dev.vars`）: `GOOGLE_CLIENT_SECRET`、`AUTH_SECRET`（Cookie の署名用。32 文字以上のランダムな値）

## 管理者画面（2026-12-22 合意）

記録を見て、消すための画面。Worker が `/admin` で HTML を 1 枚返す。

### 守り方

- 合言葉 `ADMIN_TOKEN`（`wrangler secret`。32 文字以上のランダムな値。`openssl rand -hex 32` で作る）を画面で入れ、管理用 API には `Authorization: Bearer …` で送る。合言葉はタブを閉じるまで sessionStorage にだけ持つ
- 比べるときは、両方の SHA-256 を時間差の出ない方法（`crypto.subtle.timingSafeEqual`）で比べる
- 管理用 API は、合言葉が合っているかに関係なく、同じ IP から 1 分に 20 回まで（`ADMIN_LIMITER`）。Cloudflare の回数制限は止まっているかを先に確かめられないので、間違えたときだけ数える形にはしない
- `ADMIN_TOKEN` が置かれていなければ、`/admin` と管理用 API は 404
- ゲーム用の Origin の許可リストとは別に扱う。管理用 API は CORS ヘッダーを返さず、Origin が付いていて Worker 自身の Origin と違えば 403
- 画面は `frame-ancestors 'none'` でよそのページに埋め込ませない。名前などの記録は `textContent` で出し、HTML として扱わない

### できること

| 操作 | API |
|---|---|
| シーズンと環境を選んで一覧を見る（順位・名前・フェーズ・温度・時間・原因・版・登録日時） | `GET /admin/api/runs?season=1&env=main` |
| 1 件ずつ消す（確認あり） | `DELETE /admin/api/runs/<id>` |
| 選んだシーズン・環境の記録をまとめて消す（環境名を打ち込ませる） | `POST /admin/api/clear`（`{"season":1,"env":"main","confirm":"main"}`） |

名前の書き換えは、まだ入れない。

## 動かし方

```sh
npm install
npm run db:migrate:local   # ローカルの D1 にテーブルを作る
npm run dev                # Worker: http://localhost:8787
npm run pages              # 試験ページ: http://localhost:8000/（記録は env=local に入る）
npm test                   # Worker のテスト
```

試験ページは `?api=https://…` を付けると、その Worker につなぐ。

### Tailscale で別の端末から試す

開発機（Windows + WSL）の Tailscale で、tailnet の中だけに出す。

```sh
TS=https://desktop-8mkqfdd.tail4f4fea.ts.net
npx wrangler dev --port 8787 --var "ALLOWED_ORIGINS:https://naoto-anzai.github.io,$TS:18000" --var "PUBLIC_URL:$TS:18787"
npm run pages
# Windows 側で
tailscale serve --bg --https=18000 http://127.0.0.1:8000
tailscale serve --bg --https=18787 http://127.0.0.1:8787
```

- ページは `$TS:18000`。`*.ts.net` から開くと、同じ機械の 18787 番の Worker を使い、記録は env=local に入る
- Google の OAuth クライアントのリダイレクト URI に `$TS:18787/auth/callback` を足しておく
- 止めるときは `tailscale serve --https=18000 off` と `tailscale serve --https=18787 off`

## 公開の手順（2026-12-19 に実施。Worker は https://firestart-server.naotoanzai50.workers.dev）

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
