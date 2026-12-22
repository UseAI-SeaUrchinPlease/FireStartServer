-- ステップ 2: Google でログイン。Google のアカウント番号(sub)だけを残す
CREATE TABLE users (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  google_sub TEXT    NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);

-- ゲームに渡す登録券。券そのものは残さず、SHA-256 のハッシュだけを置く
CREATE TABLE sessions (
  token_hash TEXT    PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users (id),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX sessions_user ON sessions (user_id);

-- ステップ 1 の記録は user_id が NULL のまま残る
ALTER TABLE runs ADD COLUMN user_id INTEGER REFERENCES users (id);
