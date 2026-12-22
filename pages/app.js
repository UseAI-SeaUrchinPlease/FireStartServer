// 試験ページ: ゲームオーバーの画面から記録を登録し、リーダーボードを読む
(() => {
  const cfg = window.FIRESTART_CONFIG;
  const params = new URLSearchParams(location.search);
  const isLocalhost = location.hostname === "localhost" || location.hostname === "127.0.0.1";
  // Tailscale で開発機のページを開いたとき(https://<機械>.ts.net:18000)は、同じ機械の 18787 番の Worker を使う
  const isTailscale = location.hostname.endsWith(".ts.net");
  const isLocal = isLocalhost || isTailscale;
  const defaultApi = isLocalhost ? cfg.LOCAL_API : isTailscale ? `https://${location.hostname}:${cfg.TAILSCALE_API_PORT}` : cfg.DEPLOYED_API;
  const API = (params.get("api") || defaultApi).replace(/\/$/, "");
  // 開発機で試した記録は local に入れる(localhost からの記録は、サーバー側でも local に入る)
  const ENV = isLocal ? "local" : "main";
  const TIMEOUT_MS = 8000;
  const API_ORIGIN = new URL(API).origin;
  const TOKEN_KEY = "firestart_token";
  const KIOSK_KEY = "firestart_kiosk";

  const $ = (id) => document.getElementById(id);
  const causeLabel = {};
  for (const o of $("cause").options) causeLabel[o.value] = o.textContent;
  let lastId = null;

  // ---- ログイン ----
  // 登録券は { token, expires_at }。共有 PC モードではメモリにだけ持つ
  let session = null;
  $("kiosk").checked = localStorage.getItem(KIOSK_KEY) === "1";
  if (!$("kiosk").checked) {
    try {
      const saved = JSON.parse(localStorage.getItem(TOKEN_KEY) || "null");
      if (saved && saved.expires_at > Date.now()) session = saved;
    } catch {}
  }

  function setSession(s) {
    session = s;
    if (s && !$("kiosk").checked) localStorage.setItem(TOKEN_KEY, JSON.stringify(s));
    else localStorage.removeItem(TOKEN_KEY);
    $("account-status").textContent = s
      ? "Google でログインしています。"
      : "ログインしていません。登録するときに Google でのログインを求めます。";
    $("login").hidden = !!s;
    $("logout").hidden = !s;
  }
  setSession(session);

  $("kiosk").addEventListener("change", () => {
    localStorage.setItem(KIOSK_KEY, $("kiosk").checked ? "1" : "0");
    setSession(session);
  });

  // 小窓を開いて登録券を待つ。ブラウザに止められないよう、クリックの処理の中で同期的に呼ぶこと
  function openLogin() {
    const w = 480, h = 640;
    const popup = window.open(
      `${API}/auth/google?origin=${encodeURIComponent(location.origin)}`,
      "firestart-login",
      `popup,width=${w},height=${h},left=${Math.max(0, (screen.width - w) / 2)},top=${Math.max(0, (screen.height - h) / 2)}`,
    );
    if (!popup) return Promise.reject(new Error("ログインの窓を開けませんでした。ポップアップを許可してください。"));
    return new Promise((resolve, reject) => {
      const done = (fn, v) => {
        window.removeEventListener("message", onMessage);
        clearInterval(timer);
        fn(v);
      };
      const onMessage = (ev) => {
        if (ev.origin !== API_ORIGIN || !ev.data || ev.data.type !== "firestart-auth") return;
        if (ev.data.error) done(reject, new Error(ev.data.error === "cancelled" ? "ログインを取りやめました。" : `ログインできませんでした(${ev.data.error})。`));
        else done(resolve, { token: ev.data.token, expires_at: ev.data.expires_at });
      };
      window.addEventListener("message", onMessage);
      // 返事がないまま窓が閉じたら、取りやめと見なす(閉じる直前に届いた返事を拾えるよう少し待つ)
      const timer = setInterval(() => {
        if (!popup.closed) return;
        clearInterval(timer);
        setTimeout(() => done(reject, new Error("ログインの窓が閉じられました。")), 500);
      }, 500);
    });
  }

  async function logout() {
    const s = session;
    setSession(null);
    if (s) await request("/auth/logout", { method: "POST", headers: { Authorization: `Bearer ${s.token}` } });
  }

  $("login").addEventListener("click", async () => {
    const status = $("register-status");
    setStatus(status, "ログインの窓で Google のアカウントを選んでください…");
    try {
      setSession(await openLogin());
      setStatus(status, "ログインしました。", "ok");
    } catch (e) {
      setStatus(status, e.message, "err");
    }
  });
  $("logout").addEventListener("click", async () => {
    await logout();
    setStatus($("register-status"), "ログアウトしました。");
  });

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
    if (r.status === 401) return "ログインし直してください。";
    if (r.status === 409 && r.body.error === "not_top10") return "10 位以内に入りませんでした。";
    if (r.status === 409 && r.body.error === "not_personal_best") return "同じ名前で、これより良い記録がもう載っています。";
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
    const r = await request(`/runs?season=${cfg.SEASON}&env=${ENV}&limit=10`);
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
    // ログインがまだなら、ここで(await の前に)小窓を開く
    const loginPromise = session ? null : openLogin();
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
    try {
      if (loginPromise) {
        setStatus(status, "ログインの窓で Google のアカウントを選んでください…");
        setSession(await loginPromise);
      }
    } catch (e) {
      $("submit").disabled = false;
      setStatus(status, "登録できませんでした。" + e.message, "err");
      return;
    }
    setStatus(status, "送信中…");
    const r = await request("/runs", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.token}` },
      body: JSON.stringify(run),
    });
    $("submit").disabled = false;
    if (!r.ok) {
      if (r.status === 401) setSession(null);
      setStatus(status, "登録できませんでした。" + errorText(r), "err");
      return;
    }
    lastId = r.body.id;
    let msg = `登録しました。${r.body.rank} 位です。`;
    if ($("kiosk").checked) {
      await logout();
      msg += "この端末からはログアウトしました。";
    }
    setStatus(status, msg, "ok");
    loadBoard();
  });

  $("reload").addEventListener("click", loadBoard);
  loadBoard();
})();
