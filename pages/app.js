// 試験ページ: ゲームオーバーの画面から記録を登録し、リーダーボードを読む
(() => {
  const cfg = window.FIRESTART_CONFIG;
  const params = new URLSearchParams(location.search);
  const isLocal = location.hostname === "localhost" || location.hostname === "127.0.0.1";
  const API = (params.get("api") || (isLocal ? cfg.LOCAL_API : cfg.DEPLOYED_API)).replace(/\/$/, "");
  // localhost から送った記録は、サーバー側でも local に入る
  const ENV = isLocal ? "local" : "main";
  const TIMEOUT_MS = 8000;

  const $ = (id) => document.getElementById(id);
  const causeLabel = {};
  for (const o of $("cause").options) causeLabel[o.value] = o.textContent;
  let lastId = null;

  $("meta").textContent = `API: ${API} / シーズン ${cfg.SEASON} / ${ENV}`;

  function setStatus(el, text, kind) {
    el.textContent = text;
    el.className = "status" + (kind ? " " + kind : "");
  }

  async function request(path, init = {}) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(API + path, { ...init, signal: ctrl.signal });
      const body = await res.json().catch(() => ({}));
      return { ok: res.ok, status: res.status, body };
    } catch (e) {
      return { ok: false, status: 0, body: {}, timeout: e.name === "AbortError" };
    } finally {
      clearTimeout(timer);
    }
  }

  function errorText(r) {
    if (r.status === 0) return r.timeout ? "サーバーから返事がありません。時間をおいて試してください。" : "サーバーにつながりません。通信を確かめてください。";
    if (r.status === 429) return "続けて登録しすぎです。1 分ほど待ってから試してください。";
    if (r.status === 400 && r.body.fields) return "入力を確かめてください: " + r.body.fields.join(", ");
    if (r.status === 403) return "このページからは使えません(Origin が許可されていません)。";
    return `エラーが起きました(${r.status})。`;
  }

  function fmtTime(ms) {
    const s = Math.floor(ms / 1000);
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  }

  function fmtDate(ms) {
    return new Date(ms).toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
  }

  function cell(text, cls) {
    const td = document.createElement("td");
    td.textContent = text;
    if (cls) td.className = cls;
    return td;
  }

  async function loadBoard() {
    const status = $("board-status");
    $("reload").disabled = true;
    setStatus(status, "読み込み中…");
    const r = await request(`/runs?season=${cfg.SEASON}&env=${ENV}&limit=20`);
    $("reload").disabled = false;
    if (!r.ok) {
      setStatus(status, "リーダーボードを読めませんでした。" + errorText(r), "err");
      return;
    }
    const tbody = $("board-body");
    tbody.replaceChildren();
    for (const run of r.body.runs) {
      const tr = document.createElement("tr");
      if (run.id === lastId) tr.className = "mine";
      tr.append(
        cell(String(run.rank), "num"),
        cell(run.name),
        cell(String(run.phase), "num"),
        cell(run.temperature.toLocaleString("ja-JP"), "num"),
        cell(fmtTime(run.time_ms), "num"),
        cell(causeLabel[run.cause] ?? run.cause),
        cell(fmtDate(run.created_at)),
      );
      tbody.append(tr);
    }
    setStatus(status, r.body.runs.length ? "" : "まだ記録がありません。");
  }

  $("randomize").addEventListener("click", () => {
    const causes = [...$("cause").options].map((o) => o.value);
    $("cause").value = causes[Math.floor(Math.random() * causes.length)];
    $("phase").value = Math.floor(Math.random() * 10);
    $("temperature").value = Math.floor(Math.random() * 5000);
    $("time").value = 30 + Math.floor(Math.random() * 600);
  });

  $("register").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const status = $("register-status");
    const run = {
      season: cfg.SEASON,
      env: ENV,
      name: $("name").value,
      phase: Number($("phase").value),
      temperature: Number($("temperature").value),
      time_ms: Number($("time").value) * 1000,
      cause: $("cause").value,
      version: "test-page",
    };
    $("submit").disabled = true;
    setStatus(status, "送信中…");
    const r = await request("/runs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(run),
    });
    $("submit").disabled = false;
    if (!r.ok) {
      setStatus(status, "登録できませんでした。" + errorText(r), "err");
      return;
    }
    lastId = r.body.id;
    setStatus(status, `登録しました。${r.body.rank} 位です。`, "ok");
    loadBoard();
  });

  $("reload").addEventListener("click", loadBoard);
  loadBoard();
})();
