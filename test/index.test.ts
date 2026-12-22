import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { normalizeName, type Env } from "../src/index";

const PAGES = "https://naoto-anzai.github.io";

// レート制限はテストでは外す(制限そのものは別のテストで確かめる)
const testEnv = (over: Partial<Env> = {}): Env => ({ ...(env as unknown as Env), REGISTER_LIMITER: undefined, ...over });

function call(path: string, init: RequestInit & { origin?: string | null } = {}, e = testEnv()) {
  const headers = new Headers(init.headers);
  const origin = init.origin === undefined ? PAGES : init.origin;
  if (origin) headers.set("Origin", origin);
  return worker.fetch(new Request(`https://api.example${path}`, { ...init, headers }), e);
}

beforeEach(async () => {
  const db = (env as unknown as Env).DB;
  await db.exec("DELETE FROM runs");
  await db.exec("DELETE FROM sessions");
  await db.exec("DELETE FROM users");
});
afterEach(() => vi.restoreAllMocks());

const b64url = (o: unknown) => btoa(JSON.stringify(o)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fakeIdToken = (claims: Record<string, unknown>) => `${b64url({ alg: "RS256" })}.${b64url(claims)}.sig`;

// Google の同意画面を飛ばし、/auth/google → /auth/callback を通して登録券を得る
async function loginFlow(opts: { sub?: string; claims?: Record<string, unknown>; stateOverride?: string; cookie?: string | null; origin?: string } = {}) {
  const e = testEnv();
  const start = await worker.fetch(new Request(`https://api.example/auth/google?origin=${encodeURIComponent(opts.origin ?? PAGES)}`), e);
  const google = new URL(start.headers.get("Location")!);
  const cookie = start.headers.get("Set-Cookie")!.split(";")[0];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    expect(String(input)).toBe("https://oauth2.googleapis.com/token");
    return Response.json({
      id_token: fakeIdToken({
        iss: "https://accounts.google.com",
        aud: e.GOOGLE_CLIENT_ID,
        sub: opts.sub ?? "google-sub-1",
        exp: Math.floor(Date.now() / 1000) + 600,
        nonce: google.searchParams.get("nonce"),
        ...opts.claims,
      }),
    });
  });
  const headers = new Headers();
  const c = opts.cookie === undefined ? cookie : opts.cookie;
  if (c) headers.set("Cookie", c);
  const state = opts.stateOverride ?? google.searchParams.get("state");
  const res = await worker.fetch(new Request(`https://api.example/auth/callback?code=abc&state=${state}`, { headers }), e);
  const html = await res.text();
  const token = /"token":"([^"]+)"/.exec(html)?.[1] ?? null;
  return { start, google, res, html, token };
}

async function login(sub = "google-sub-1") {
  const { token } = await loginFlow({ sub });
  vi.restoreAllMocks();
  return token!;
}

const run = (over: Record<string, unknown> = {}) => ({
  season: 1,
  env: "main",
  name: "たろう",
  phase: 3,
  temperature: 120,
  time_ms: 90_000,
  cause: "frozen",
  version: "abc1234",
  ...over,
});

let token = "";
beforeEach(async () => {
  token = await login();
});

const post = (body: unknown, origin?: string, t: string | null = token) =>
  call("/runs", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json", ...(t ? { Authorization: `Bearer ${t}` } : {}) },
    origin,
  });

describe("Origin と CORS", () => {
  it("許可した Origin には CORS ヘッダーを返す", async () => {
    const res = await call("/runs?season=1&env=main");
    expect(res.status).toBe(200);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(PAGES);
  });

  it("ほかの Origin・Origin なしは 403 で、CORS ヘッダーを返さない", async () => {
    for (const origin of ["https://evil.example", "https://naoto-anzai.github.io.evil.example", null]) {
      const res = await call("/runs", { origin });
      expect(res.status).toBe(403);
      expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
    }
  });

  it("localhost は ALLOW_LOCALHOST のときだけ許可する", async () => {
    expect((await call("/runs", { origin: "http://localhost:8000" })).status).toBe(200);
    expect((await call("/runs", { origin: "http://localhost:8000" }, testEnv({ ALLOW_LOCALHOST: "false" }))).status).toBe(403);
    expect((await call("/runs", { origin: "https://localhost:8000" })).status).toBe(403);
  });

  it("プリフライトに 204 を返す", async () => {
    const res = await call("/runs", { method: "OPTIONS" });
    expect(res.status).toBe(204);
    expect(res.headers.get("Access-Control-Allow-Methods")).toContain("POST");
  });
});

describe("登録と読み取り", () => {
  it("登録して順位が返り、一覧が決めた順に並ぶ", async () => {
    expect((await post(run({ name: "A", phase: 2, temperature: 500 }))).status).toBe(201);
    expect((await post(run({ name: "B", phase: 3, temperature: 100 }))).status).toBe(201);
    expect((await post(run({ name: "C", phase: 3, temperature: 200 }))).status).toBe(201);
    const d = await post(run({ name: "D", phase: 3, temperature: 100 }));
    // D は B と同点で後から登録したので B の下
    expect(await d.json()).toMatchObject({ rank: 3, env: "main" });

    const res = await call("/runs?season=1&env=main");
    const body = (await res.json()) as { runs: { name: string; rank: number }[] };
    expect(body.runs.map((r) => r.name)).toEqual(["C", "B", "D", "A"]);
    expect(body.runs.map((r) => r.rank)).toEqual([1, 2, 3, 4]);
  });

  it("シーズンと env で分ける。localhost からの登録は local になる", async () => {
    await post(run({ name: "S2", season: 2 }));
    const local = await post(run({ name: "L", env: "main" }), "http://localhost:8000");
    expect(await local.json()).toMatchObject({ env: "local" });

    const main = (await (await call("/runs?season=1&env=main")).json()) as { runs: unknown[] };
    expect(main.runs).toHaveLength(0);
    const loc = (await (await call("/runs?season=1&env=local")).json()) as { runs: { name: string }[] };
    expect(loc.runs.map((r) => r.name)).toEqual(["L"]);
  });

  it("limit で件数を絞る。最大 10 件", async () => {
    for (let i = 0; i < 3; i++) await post(run({ name: `n${i}`, phase: i }));
    const body = (await (await call("/runs?env=main&limit=2")).json()) as { runs: unknown[] };
    expect(body.runs).toHaveLength(2);
    expect((await call("/runs?limit=11")).status).toBe(400);
  });
});

describe("値の確かめ", () => {
  it.each([
    ["phase が負", { phase: -1 }],
    ["phase が小数", { phase: 1.5 }],
    ["温度が文字列", { temperature: "100" }],
    ["温度が上限超え", { temperature: 1_000_000_001 }],
    ["時間が 24 時間超え", { time_ms: 86_400_001 }],
    ["season が 0", { season: 0 }],
    ["env が不正", { env: "prod" }],
    ["cause に大文字", { cause: "Frozen" }],
    ["version に空白", { version: "abc 123" }],
    ["名前が空", { name: "   " }],
    ["名前が 17 文字", { name: "あ".repeat(17) }],
    ["名前に改行", { name: "a\nb" }],
    ["名前にゼロ幅文字", { name: "a\u200bb" }],
    ["名前に向きの上書き", { name: "a\u202eb" }],
  ])("%s は 400", async (_, over) => {
    const res = await post(run(over));
    expect(res.status).toBe(400);
  });

  it("JSON でない・大きすぎる本文は弾く", async () => {
    const bad = await call("/runs", { method: "POST", body: "{", headers: { Authorization: `Bearer ${token}` } });
    expect(bad.status).toBe(400);
    const big = await post(run({ pad: "x".repeat(3000) }));
    expect(big.status).toBe(413);
  });

  it("名前は前後の空白を除き、絵文字も 1 文字と数える", () => {
    expect(normalizeName("  ひの  ")).toBe("ひの");
    expect(normalizeName("🔥".repeat(16))).toBe("🔥".repeat(16));
  });
});

describe("連続登録の制限", () => {
  it("制限にかかったら 429", async () => {
    const limited = testEnv({ REGISTER_LIMITER: { limit: async () => ({ success: false }) } as unknown as RateLimit });
    const res = await call("/runs", { method: "POST", body: JSON.stringify(run()), headers: { Authorization: `Bearer ${token}` } }, limited);
    expect(res.status).toBe(429);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(PAGES);
  });
});

describe("Google でログイン", () => {
  it("/auth/google は Google へ送り、openid だけを求め、毎回アカウントを選ばせる", async () => {
    const { start, google } = await loginFlow();
    expect(start.status).toBe(302);
    expect(google.origin + google.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(google.searchParams.get("scope")).toBe("openid");
    expect(google.searchParams.get("prompt")).toBe("select_account");
    expect(google.searchParams.get("code_challenge_method")).toBe("S256");
    expect(google.searchParams.get("redirect_uri")).toBe("https://api.example/auth/callback");
    const setCookie = start.headers.get("Set-Cookie")!;
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain("Path=/auth");
  });

  it("許可していない origin からはログインを始めない", async () => {
    const res = await worker.fetch(new Request("https://api.example/auth/google?origin=https://evil.example"), testEnv());
    expect(res.status).toBe(403);
  });

  it("戻り先のページは、開いたページの origin だけに登録券を送る", async () => {
    const { res, html, token } = await loginFlow();
    expect(res.status).toBe(200);
    expect(token).toBeTruthy();
    expect(html).toContain(`"origin":"${PAGES}"`);
    expect(res.headers.get("Content-Security-Policy")).toContain("script-src 'nonce-");
    expect(res.headers.get("Set-Cookie")).toContain("Max-Age=0");
  });

  it("同じ Google アカウントは同じユーザーになる", async () => {
    await login("same");
    await login("same");
    await login("other");
    const { results } = await (env as unknown as Env).DB.prepare("SELECT COUNT(*) AS n FROM users").all<{ n: number }>();
    // beforeEach の google-sub-1 + same + other
    expect(results[0].n).toBe(3);
  });

  it.each([
    ["state が違う", { stateOverride: "wrong" }, "invalid_state"],
    ["Cookie がない", { cookie: null }, "session_expired"],
    ["Cookie を書き換えた", { cookie: "fs_auth=eyJ4IjoxfQ.AAAA" }, "session_expired"],
    ["aud が違う", { claims: { aud: "someone-else" } }, "invalid_token"],
    ["nonce が違う", { claims: { nonce: "x" } }, "invalid_token"],
    ["iss が違う", { claims: { iss: "https://evil.example" } }, "invalid_token"],
    ["期限切れ", { claims: { exp: 1 } }, "invalid_token"],
  ])("%s なら登録券を出さない", async (_, opts, error) => {
    const { res, html, token } = await loginFlow(opts as Parameters<typeof loginFlow>[0]);
    expect(res.status).toBe(400);
    expect(token).toBeNull();
    expect(html).toContain(error);
  });

  it("登録券がない・違う・ログアウト済みなら登録できない", async () => {
    expect((await post(run(), undefined, null)).status).toBe(401);
    expect((await post(run(), undefined, "x".repeat(43))).status).toBe(401);
    const res = await call("/auth/logout", { method: "POST", headers: { Authorization: `Bearer ${token}` } });
    expect(res.status).toBe(204);
    expect((await post(run())).status).toBe(401);
  });

  it("登録した記録にユーザーが付く", async () => {
    await post(run());
    const row = await (env as unknown as Env).DB.prepare("SELECT user_id FROM runs").first<{ user_id: number | null }>();
    expect(row?.user_id).not.toBeNull();
  });
});

describe("ログインなし(REQUIRE_LOGIN が false)", () => {
  const noLogin = () => testEnv({ REQUIRE_LOGIN: "false" });

  it("登録券なしで登録でき、記録にユーザーは付かない", async () => {
    const res = await call("/runs", { method: "POST", body: JSON.stringify(run()) }, noLogin());
    expect(res.status).toBe(201);
    const row = await (env as unknown as Env).DB.prepare("SELECT user_id FROM runs").first<{ user_id: number | null }>();
    expect(row?.user_id).toBeNull();
  });

  it("/auth/* は 404", async () => {
    for (const path of ["/auth/google?origin=https://naoto-anzai.github.io", "/auth/callback", "/auth/logout"]) {
      const res = await worker.fetch(new Request(`https://api.example${path}`, { headers: { Origin: PAGES } }), noLogin());
      expect(res.status).toBe(404);
    }
  });

  it("IP ごとに数える", async () => {
    const keys: string[] = [];
    const limiter = { limit: async ({ key }: { key: string }) => (keys.push(key), { success: true }) } as unknown as RateLimit;
    await call("/runs", { method: "POST", body: JSON.stringify(run()), headers: { "CF-Connecting-IP": "203.0.113.5" } }, testEnv({ REQUIRE_LOGIN: "false", REGISTER_LIMITER: limiter }));
    expect(keys).toEqual(["ip:203.0.113.5"]);
  });
});

describe("本番の設定(wrangler.jsonc)", () => {
  it("FireStartBeta の Pages だけを許可し、localhost とほかの Pages は弾く", async () => {
    const prod = testEnv({ ALLOWED_ORIGINS: "https://useai-seaurchinplease.github.io", ALLOW_LOCALHOST: "false", REQUIRE_LOGIN: "false" });
    expect((await call("/runs", { origin: "https://useai-seaurchinplease.github.io" }, prod)).status).toBe(200);
    for (const origin of ["https://naoto-anzai.github.io", "http://localhost:8000", "https://evil.example"]) {
      expect((await call("/runs", { origin }, prod)).status).toBe(403);
    }
  });
});

describe("同じ名前は最高の 1 件だけ", () => {
  const names = async () =>
    ((await (await call("/runs?env=main")).json()) as { runs: { name: string; phase: number; temperature: number }[] }).runs;

  it("良い記録なら置き換わり、同じか悪い記録は 409", async () => {
    expect((await post(run({ phase: 3, temperature: 100 }))).status).toBe(201);
    expect((await post(run({ phase: 3, temperature: 100 }))).status).toBe(409);
    const worse = await post(run({ phase: 2, temperature: 9999 }));
    expect(worse.status).toBe(409);
    expect(await worse.json()).toMatchObject({ error: "not_personal_best" });
    expect((await post(run({ phase: 3, temperature: 101 }))).status).toBe(201);
    expect(await names()).toEqual([expect.objectContaining({ name: "たろう", phase: 3, temperature: 101 })]);
  });

  it("前後の空白は除いて同じ名前と見なす。大文字と小文字は別", async () => {
    await post(run({ name: "Taro", phase: 1 }));
    expect((await post(run({ name: "  Taro ", phase: 1 }))).status).toBe(409);
    expect((await post(run({ name: "taro", phase: 1 }))).status).toBe(201);
  });

  it("シーズンと env が違えば別に数える", async () => {
    await post(run({ phase: 5 }));
    expect((await post(run({ phase: 1, season: 2 }))).status).toBe(201);
    expect((await post(run({ phase: 1, env: "dev" }))).status).toBe(201);
  });
});

describe("10 位以内だけ", () => {
  const fill = async () => {
    for (let i = 0; i < 10; i++) await post(run({ name: `p${i}`, phase: 5, temperature: 100 + i * 10 }));
  };
  const board = async () =>
    ((await (await call("/runs?env=main")).json()) as { runs: { name: string; rank: number }[] }).runs;

  it("10 位に届かない記録は 409 で、残らない", async () => {
    await fill();
    const res = await post(run({ name: "low", phase: 5, temperature: 50 }));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "not_top10" });
    expect((await board()).map((r) => r.name)).not.toContain("low");
  });

  it("10 位と同点は入らない(先に登録した方が上)", async () => {
    await fill();
    // 10 位は p0(温度 100)
    expect((await post(run({ name: "tie", phase: 5, temperature: 100 }))).status).toBe(409);
  });

  it("入った記録が 10 位を押し出し、一覧はいつも 10 件", async () => {
    await fill();
    const res = await post(run({ name: "top", phase: 6, temperature: 0 }));
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ rank: 1 });
    const b = await board();
    expect(b).toHaveLength(10);
    expect(b[0].name).toBe("top");
    expect(b.map((r) => r.name)).not.toContain("p0");
    const { results } = await (env as unknown as Env).DB.prepare("SELECT COUNT(*) AS n FROM runs").all<{ n: number }>();
    expect(results[0].n).toBe(10);
  });

  it("板にいる人が自分の記録を更新するときは、自分を数えない", async () => {
    await fill();
    // p0 が 10 位。自分を除けば 9 件しか上にいないので、少しでも良くなれば入る
    expect((await post(run({ name: "p0", phase: 5, temperature: 105 }))).status).toBe(201);
  });
});
