-- ステップ 1: ログインなし。送られたランをすべて残す
CREATE TABLE runs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  season      INTEGER NOT NULL,
  env         TEXT    NOT NULL CHECK (env IN ('main', 'dev', 'local')),
  name        TEXT    NOT NULL,
  phase       INTEGER NOT NULL,
  temperature INTEGER NOT NULL,
  time_ms     INTEGER NOT NULL,
  cause       TEXT    NOT NULL,
  version     TEXT    NOT NULL,
  created_at  INTEGER NOT NULL -- UNIX ミリ秒
);

-- 順位: 到達フェーズ → 温度 → 先に登録した方
CREATE INDEX runs_rank ON runs (season, env, phase DESC, temperature DESC, created_at ASC, id ASC);
