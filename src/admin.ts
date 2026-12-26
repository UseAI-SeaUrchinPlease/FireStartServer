// 管理者画面(README.md の「管理者画面」)
//   GET    /admin                 画面(HTML 1 枚)
//   GET    /admin/api/runs        一覧(?season=1&env=main)
//   DELETE /admin/api/runs/<id>   1 件消す
//   POST   /admin/api/clear       選んだシーズン・環境をまとめて消す({ season, env, confirm: env })
// 合言葉 ADMIN_TOKEN(wrangler secret)を Authorization: Bearer で送る。ADMIN_TOKEN がなければすべて 404。

import type { Env } from "./index";

const ENVS = ["main", "dev", "local"];
const MIN_TOKEN_LENGTH = 32;

export function adminEnabled(env: Env): boolean {
  return typeof env.ADMIN_TOKEN === "string" && env.ADMIN_TOKEN.length >= MIN_TOKEN_LENGTH;
}

export async function handleAdmin(request: Request, env: Env, url: URL): Promise<Response> {
  if (!adminEnabled(env)) return new Response("not found", { status: 404 });

  if (url.pathname === "/admin" || url.pathname === "/admin/") {
    if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405);
    return adminPage();
  }
  if (!url.pathname.startsWith("/admin/api/")) return new Response("not found", { status: 404 });

  // ゲーム用の CORS とは別。よそのページからは呼ばせない(同じ Origin の画面だけ)
  const origin = request.headers.get("Origin");
  if (origin && origin !== url.origin) return json({ error: "forbidden_origin" }, 403);

  // 合言葉が合っているかに関係なく、IP ごとに 1 分 20 回まで
  if (env.ADMIN_LIMITER) {
    const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
    const { success } = await env.ADMIN_LIMITER.limit({ key: `admin:${ip}` });
    if (!success) return json({ error: "rate_limited" }, 429);
  }
  if (!(await tokenMatches(request, env))) return json({ error: "unauthorized" }, 401);

  const path = url.pathname.slice("/admin/api".length);
  if (path === "/runs" && request.method === "GET") return listRuns(url, env);
  const m = /^\/runs\/(\d{1,15})$/.exec(path);
  if (m && request.method === "DELETE") return deleteRun(Number(m[1]), env);
  if (path === "/clear" && request.method === "POST") return clearRuns(request, env);
  return json({ error: "not_found" }, 404);
}

async function tokenMatches(request: Request, env: Env): Promise<boolean> {
  const m = /^Bearer (.{1,256})$/.exec(request.headers.get("Authorization") ?? "");
  if (!m) return false;
  // 長さの違いも漏らさないよう、ハッシュにそろえてから時間差の出ない方法で比べる
  const [a, b] = await Promise.all([sha256(m[1]), sha256(env.ADMIN_TOKEN!)]);
  return crypto.subtle.timingSafeEqual(a, b);
}

async function sha256(s: string): Promise<ArrayBuffer> {
  return crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
}

function parseBoard(season: unknown, runEnv: unknown): { season: number; env: string } | null {
  const n = typeof season === "string" ? Number(season) : season;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > 9999) return null;
  if (typeof runEnv !== "string" || !ENVS.includes(runEnv)) return null;
  return { season: n, env: runEnv };
}

async function listRuns(url: URL, env: Env): Promise<Response> {
  const board = parseBoard(url.searchParams.get("season") ?? "1", url.searchParams.get("env") ?? "main");
  if (!board) return json({ error: "invalid" }, 400);
  const { results } = await env.DB.prepare(
    `SELECT id, mode, name, phase, temperature, time_ms, cause, version, created_at, user_id,
       ROW_NUMBER() OVER (PARTITION BY mode ORDER BY
         CASE WHEN mode = 'endless' THEN phase END DESC,
         CASE WHEN mode = 'endless' THEN temperature END DESC,
         CASE WHEN mode = 'time_attack' THEN time_ms END ASC,
         created_at ASC, id ASC) AS rank FROM runs
     WHERE season = ? AND env = ?
     ORDER BY mode ASC, rank ASC`,
  )
    .bind(board.season, board.env)
    .all();
  return json({ ...board, runs: results });
}

async function deleteRun(id: number, env: Env): Promise<Response> {
  const res = await env.DB.prepare(`DELETE FROM runs WHERE id = ?`).bind(id).run();
  if (!res.meta.changes) return json({ error: "not_found" }, 404);
  console.log("admin: deleted run", id);
  return json({ deleted: res.meta.changes });
}

async function clearRuns(request: Request, env: Env): Promise<Response> {
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return json({ error: "invalid_json" }, 400);
  }
  const board = parseBoard(body?.season, body?.env);
  if (!board) return json({ error: "invalid" }, 400);
  // 環境名を打ち込ませて、取り違えを防ぐ
  if (body.confirm !== board.env) return json({ error: "confirm_mismatch" }, 400);
  const res = await env.DB.prepare(`DELETE FROM runs WHERE season = ? AND env = ?`).bind(board.season, board.env).run();
  console.log("admin: cleared", board.season, board.env, res.meta.changes);
  return json({ deleted: res.meta.changes });
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

// ---- 画面 ----

function adminPage(): Response {
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
  return new Response(PAGE.replace(/__NONCE__/g, nonce), {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": `default-src 'none'; connect-src 'self'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

const PAGE = `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>FireStart リーダーボード 管理</title>
<style nonce="__NONCE__">
:root { color-scheme: dark; --bg:#17120f; --panel:#221a15; --line:#3b2e25; --text:#f3e9df; --muted:#b5a495; --fire:#ff7a2f; --ok:#7fd48a; --err:#ff8a8a; }
* { box-sizing: border-box; }
body { margin:0; background:var(--bg); color:var(--text); font-family:system-ui,"Hiragino Sans","Noto Sans JP",sans-serif; line-height:1.6; }
main { max-width:960px; margin:0 auto; padding:24px 16px 48px; }
h1 { font-size:1.25rem; margin:0 0 16px; }
h2 { font-size:1rem; margin:0 0 8px; }
section { background:var(--panel); border:1px solid var(--line); border-radius:8px; padding:16px; margin:16px 0; }
.row { display:flex; gap:8px; flex-wrap:wrap; align-items:end; }
label { display:flex; flex-direction:column; gap:4px; font-size:.875rem; color:var(--muted); }
input, select, button { font:inherit; color:inherit; }
input, select { background:var(--bg); border:1px solid var(--line); border-radius:4px; padding:6px 8px; }
#token { width:32em; max-width:100%; }
button { background:var(--fire); color:#1a0f08; border:0; border-radius:4px; padding:6px 14px; font-weight:600; cursor:pointer; }
button.secondary { background:transparent; color:var(--text); border:1px solid var(--line); font-weight:400; }
button.danger { background:#c0392b; color:#fff; }
button:disabled { opacity:.45; cursor:not-allowed; }
button:focus-visible, input:focus-visible, select:focus-visible { outline:2px solid var(--fire); outline-offset:2px; }
table { width:100%; border-collapse:collapse; font-size:.9375rem; }
th, td { text-align:left; padding:6px 8px; border-bottom:1px solid var(--line); vertical-align:middle; }
th { color:var(--muted); font-weight:400; }
td.num { text-align:right; font-variant-numeric:tabular-nums; }
.status { min-height:1.6em; margin:8px 0 0; }
.status.ok { color:var(--ok); } .status.err { color:var(--err); }
.hint { color:var(--muted); font-size:.8125rem; margin:8px 0 0; }
</style>
</head>
<body>
<main>
  <h1>FireStart リーダーボード 管理</h1>

  <section aria-labelledby="h-token">
    <h2 id="h-token">合言葉</h2>
    <div class="row">
      <label>ADMIN_TOKEN<input id="token" type="password" autocomplete="off" spellcheck="false"></label>
      <button type="button" id="forget" class="secondary">忘れる</button>
    </div>
    <p class="hint">このタブを閉じるまでだけ覚えます。</p>
  </section>

  <section aria-labelledby="h-list">
    <h2 id="h-list">記録</h2>
    <div class="row">
      <label>シーズン<input id="season" type="number" min="1" max="9999" value="1"></label>
      <label>環境<select id="env"><option>main</option><option>dev</option><option>local</option></select></label>
      <button type="button" id="load">読み込む</button>
    </div>
    <p id="list-status" class="status" role="status" aria-live="polite"></p>
    <table>
      <thead><tr><th>順位</th><th>モード</th><th>名前</th><th>フェーズ</th><th>温度</th><th>時間</th><th>原因</th><th>版</th><th>登録日時</th><th></th></tr></thead>
      <tbody id="rows"></tbody>
    </table>
  </section>

  <section aria-labelledby="h-clear">
    <h2 id="h-clear">まとめて消す</h2>
    <p>上で選んだシーズン・環境の全モードの記録を、すべて消します。元に戻せません。確かめのため、環境名を打ち込んでください。</p>
    <div class="row">
      <label><span id="clear-label">環境名</span><input id="clear-confirm" autocomplete="off" spellcheck="false"></label>
      <button type="button" id="clear" class="danger" disabled>すべて消す</button>
    </div>
    <p id="clear-status" class="status" role="status" aria-live="polite"></p>
  </section>
</main>
<script nonce="__NONCE__">
(function () {
  var $ = function (id) { return document.getElementById(id); };
  var KEY = "firestart_admin_token";
  $("token").value = sessionStorage.getItem(KEY) || "";
  $("token").addEventListener("input", function () { sessionStorage.setItem(KEY, $("token").value.trim()); });
  $("forget").addEventListener("click", function () { sessionStorage.removeItem(KEY); $("token").value = ""; });

  function board() { return { season: Number($("season").value), env: $("env").value }; }
  function setStatus(el, text, kind) { el.textContent = text; el.className = "status" + (kind ? " " + kind : ""); }

  async function api(method, path, body) {
    var headers = { Authorization: "Bearer " + $("token").value.trim() };
    if (body) headers["Content-Type"] = "application/json";
    try {
      var res = await fetch("/admin/api" + path, { method: method, headers: headers, body: body ? JSON.stringify(body) : undefined });
      var data = await res.json().catch(function () { return {}; });
      return { ok: res.ok, status: res.status, data: data };
    } catch (e) {
      return { ok: false, status: 0, data: {} };
    }
  }
  function errorText(r) {
    if (r.status === 0) return "サーバーにつながりません。";
    if (r.status === 401) return "合言葉が違います。";
    if (r.status === 429) return "続けて試しすぎです。1 分ほど待ってください。";
    if (r.status === 404) return "見つかりません(もう消えているかもしれません)。";
    if (r.data && r.data.error === "confirm_mismatch") return "打ち込んだ環境名が合っていません。";
    return "エラーが起きました(" + r.status + ")。";
  }
  function cell(text, cls) { var td = document.createElement("td"); td.textContent = text; if (cls) td.className = cls; return td; }
  function fmtTime(ms) { var s = Math.floor(ms / 1000); return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0"); }

  async function load() {
    var b = board();
    setStatus($("list-status"), "読み込み中…");
    var r = await api("GET", "/runs?season=" + encodeURIComponent(b.season) + "&env=" + encodeURIComponent(b.env));
    var tbody = $("rows");
    tbody.replaceChildren();
    if (!r.ok) { setStatus($("list-status"), errorText(r), "err"); return; }
    r.data.runs.forEach(function (run) {
      var tr = document.createElement("tr");
      var del = document.createElement("button");
      del.type = "button"; del.className = "secondary"; del.textContent = "消す";
      del.addEventListener("click", function () { removeRun(run); });
      var td = document.createElement("td"); td.append(del);
      tr.append(cell(String(run.rank), "num"), cell(run.mode), cell(run.name), cell(String(run.phase), "num"),
        cell(run.temperature.toLocaleString("ja-JP"), "num"), cell(fmtTime(run.time_ms) + (run.mode === "time_attack" ? "." + String(run.time_ms % 1000).padStart(3, "0") : ""), "num"),
        cell(run.cause), cell(run.version), cell(new Date(run.created_at).toLocaleString("ja-JP")), td);
      tbody.append(tr);
    });
    setStatus($("list-status"), r.data.runs.length + " 件(シーズン " + r.data.season + "・" + r.data.env + ")", "ok");
  }

  async function removeRun(run) {
    if (!confirm("「" + run.name + "」(" + run.mode + "・" + run.rank + " 位)の記録を消します。元に戻せません。よいですか?")) return;
    var r = await api("DELETE", "/runs/" + run.id);
    if (!r.ok) { setStatus($("list-status"), "消せませんでした。" + errorText(r), "err"); return; }
    await load();
    setStatus($("list-status"), "「" + run.name + "」を消しました。", "ok");
  }

  function syncClear() {
    var b = board();
    $("clear-label").textContent = "環境名(" + b.env + " と打つ)";
    $("clear").disabled = $("clear-confirm").value !== b.env;
  }
  $("clear-confirm").addEventListener("input", syncClear);
  $("env").addEventListener("change", function () { $("clear-confirm").value = ""; syncClear(); });
  $("clear").addEventListener("click", async function () {
    var b = board();
    var r = await api("POST", "/clear", { season: b.season, env: b.env, confirm: $("clear-confirm").value });
    if (!r.ok) { setStatus($("clear-status"), "消せませんでした。" + errorText(r), "err"); return; }
    $("clear-confirm").value = ""; syncClear();
    setStatus($("clear-status"), "シーズン " + b.season + "・" + b.env + " の記録を " + r.data.deleted + " 件消しました。", "ok");
    load();
  });
  $("load").addEventListener("click", load);
  syncClear();
})();
</script>
</body>
</html>`;
