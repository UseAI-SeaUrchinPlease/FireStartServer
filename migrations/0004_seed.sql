-- ランの盤面の seed を残す列を足す。古い記録と、seed を送らないクライアントのぶんは NULL
ALTER TABLE runs ADD COLUMN seed INTEGER;
