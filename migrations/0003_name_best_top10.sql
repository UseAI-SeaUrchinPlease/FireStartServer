-- 同じシーズン・環境で、同じ名前の記録は最高の 1 件だけにする。10 位より下は残さない

-- 名前が重なっていれば、いちばん良い 1 件を残す
DELETE FROM runs WHERE id IN (
  SELECT id FROM (
    SELECT id, ROW_NUMBER() OVER (
      PARTITION BY season, env, name
      ORDER BY phase DESC, temperature DESC, created_at ASC, id ASC
    ) AS rn
    FROM runs
  ) WHERE rn > 1
);

-- 10 位より下を消す
DELETE FROM runs WHERE id IN (
  SELECT id FROM (
    SELECT id, ROW_NUMBER() OVER (
      PARTITION BY season, env
      ORDER BY phase DESC, temperature DESC, created_at ASC, id ASC
    ) AS rn
    FROM runs
  ) WHERE rn > 10
);

CREATE UNIQUE INDEX runs_name ON runs (season, env, name);
