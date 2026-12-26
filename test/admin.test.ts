import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import worker, { type Env } from "../src/index";

const BASE = "https://api.example";
const base = env as unknown as Env;
const TOKEN = base.ADMIN_TOKEN!;
const testEnv = (over: Partial<Env> = {}): Env => ({ ...base, REGISTER_LIMITER: undefined, ADMIN_LIMITER: undefined, ...over });

function admin(path: string, init: RequestInit & { token?: string | null; origin?: string } = {}, e = testEnv()) {
  const headers = new Headers(init.headers);
  const token = init.token === undefined ? TOKEN : init.token;
  if (token) headers.set("Authorization", `Bearer ${token}`);
  if (init.origin) headers.set("Origin", init.origin);
  return worker.fetch(new Request(`${BASE}${path}`, { ...init, headers }), e);
}

async function seed(rows: { name: string; phase: number; season?: number; env?: string }[]) {
  for (const [i, r] of rows.entries()) {
    await base.DB.prepare(
      `INSERT INTO runs (season, env, name, phase, temperature, time_ms, cause, version, created_at) VALUES (?, ?, ?, ?, 100, 60000, 'cold', 'abc', ?)`,
    )
      .bind(r.season ?? 1, r.env ?? "main", r.name, r.phase, 1000 + i)
      .run();
  }
}
const count = async () => (await base.DB.prepare("SELECT COUNT(*) AS n FROM runs").first<{ n: number }>())!.n;

beforeEach(async () => {
  await base.DB.exec("DELETE FROM runs");
});

describe("管理者画面", () => {
  it("画面を返し、よそのページに埋め込ませない", async () => {
    const res = await admin("/admin", { token: null });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("FireStart リーダーボード 管理");
    const csp = res.headers.get("Content-Security-Policy")!;
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("script-src 'nonce-");
    expect(res.headers.get("X-Frame-Options")).toBe("DENY");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });

  it("ADMIN_TOKEN がない・短いときは、画面も API も 404", async () => {
    for (const ADMIN_TOKEN of [undefined, "short"]) {
      const e = testEnv({ ADMIN_TOKEN });
      expect((await admin("/admin", {}, e)).status).toBe(404);
      expect((await admin("/admin/api/runs", {}, e)).status).toBe(404);
    }
  });
});

describe("管理用 API の守り", () => {
  it("合言葉がない・違うと 401", async () => {
    expect((await admin("/admin/api/runs", { token: null })).status).toBe(401);
    expect((await admin("/admin/api/runs", { token: TOKEN + "x" })).status).toBe(401);
    expect((await admin("/admin/api/runs", { token: TOKEN.slice(0, -1) })).status).toBe(401);
  });

  it("よその Origin からは 403 で、CORS ヘッダーを返さない", async () => {
    const res = await admin("/admin/api/runs", { origin: "https://useai-seaurchinplease.github.io" });
    expect(res.status).toBe(403);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect((await admin("/admin/api/runs", { origin: BASE })).status).toBe(200);
  });

  it("回数制限にかかったら、合言葉が合っていても 429", async () => {
    const limited = testEnv({ ADMIN_LIMITER: { limit: async () => ({ success: false }) } as unknown as RateLimit });
    expect((await admin("/admin/api/runs", {}, limited)).status).toBe(429);
  });

  it("IP ごとに数える", async () => {
    const keys: string[] = [];
    const limiter = { limit: async ({ key }: { key: string }) => (keys.push(key), { success: true }) } as unknown as RateLimit;
    await admin("/admin/api/runs", { headers: { "CF-Connecting-IP": "203.0.113.7" }, token: "wrong" }, testEnv({ ADMIN_LIMITER: limiter }));
    expect(keys).toEqual(["admin:203.0.113.7"]);
  });
});

describe("管理用 API の操作", () => {
  it("選んだシーズン・環境の記録を、順位つきで全部返す", async () => {
    await seed([{ name: "A", phase: 1 }, { name: "B", phase: 3 }, { name: "D", phase: 9, env: "dev" }, { name: "S", phase: 9, season: 2 }]);
    const res = await admin("/admin/api/runs?season=1&env=main");
    const body = (await res.json()) as { runs: { name: string; rank: number; id: number; version: string }[] };
    expect(body.runs.map((r) => [r.rank, r.name])).toEqual([[1, "B"], [2, "A"]]);
    expect(body.runs[0]).toHaveProperty("id");
    expect(body.runs[0]).toHaveProperty("version", "abc");
    expect((await admin("/admin/api/runs?env=prod")).status).toBe(400);
  });

  it("1 件ずつ消す。ないものは 404", async () => {
    await seed([{ name: "A", phase: 1 }, { name: "B", phase: 2 }]);
    const { id } = (await base.DB.prepare("SELECT id FROM runs WHERE name = 'A'").first<{ id: number }>())!;
    expect((await admin(`/admin/api/runs/${id}`, { method: "DELETE" })).status).toBe(200);
    expect(await count()).toBe(1);
    expect((await admin(`/admin/api/runs/${id}`, { method: "DELETE" })).status).toBe(404);
    expect((await admin(`/admin/api/runs/${id}`, { method: "DELETE", token: "wrong" })).status).toBe(401);
  });

  it("両モードをそれぞれの順位つきで返す", async () => {
    await seed([{ name: "A", phase: 1 }, { name: "B", phase: 3 }]);
    await base.DB.exec("INSERT INTO runs (season, env, mode, name, phase, temperature, time_ms, cause, version, created_at) VALUES (1, 'main', 'time_attack', 'A', 10, 100, 2000, 'clear', 'abc', 1000), (1, 'main', 'time_attack', 'B', 10, 0, 1000, 'clear', 'abc', 1001)");
    const res = await admin("/admin/api/runs?season=1&env=main");
    const body = (await res.json()) as { runs: { mode: string; rank: number; name: string }[] };
    expect(body.runs.map((r) => [r.mode, r.rank, r.name])).toEqual([
      ["endless", 1, "B"], ["endless", 2, "A"], ["time_attack", 1, "B"], ["time_attack", 2, "A"],
    ]);
  });

  it("まとめて消すのは、環境名が合っているときだけ。ほかのシーズン・環境は残る", async () => {
    await seed([{ name: "A", phase: 1 }, { name: "B", phase: 2 }, { name: "D", phase: 1, env: "dev" }, { name: "S", phase: 1, season: 2 }]);
    const clear = (body: unknown) => admin("/admin/api/clear", { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } });
    expect((await clear({ season: 1, env: "main", confirm: "dev" })).status).toBe(400);
    expect((await clear({ season: 1, env: "main" })).status).toBe(400);
    expect(await count()).toBe(4);
    const res = await clear({ season: 1, env: "main", confirm: "main" });
    expect(await res.json()).toEqual({ deleted: 2 });
    const left = await base.DB.prepare("SELECT name FROM runs ORDER BY name").all<{ name: string }>();
    expect(left.results.map((r) => r.name)).toEqual(["D", "S"]);
  });

  it("ゲーム用の API には影響しない(管理者画面の Origin でも CORS は許可されない)", async () => {
    const res = await worker.fetch(new Request(`${BASE}/runs`, { headers: { Origin: BASE } }), testEnv());
    expect(res.status).toBe(403);
  });
});
