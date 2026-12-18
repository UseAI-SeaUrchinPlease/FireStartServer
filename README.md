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
