import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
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
  await (env as unknown as Env).DB.exec("DELETE FROM runs");
});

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

const post = (body: unknown, origin?: string) =>
  call("/runs", { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" }, origin });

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

  it("limit で件数を絞る", async () => {
    for (let i = 0; i < 3; i++) await post(run({ phase: i }));
    const body = (await (await call("/runs?env=main&limit=2")).json()) as { runs: unknown[] };
    expect(body.runs).toHaveLength(2);
    expect((await call("/runs?limit=101")).status).toBe(400);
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
    const bad = await call("/runs", { method: "POST", body: "{" });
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
    const res = await call("/runs", { method: "POST", body: JSON.stringify(run()) }, limited);
    expect(res.status).toBe(429);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(PAGES);
  });
});
