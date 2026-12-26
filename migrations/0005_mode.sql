-- モードごとに順位表を分ける。古い記録は endless のまま残す
ALTER TABLE runs ADD COLUMN mode TEXT NOT NULL DEFAULT 'endless';

DROP INDEX runs_name;
CREATE UNIQUE INDEX runs_name ON runs (season, env, mode, name);
