import { defineConfig } from "vitest/config";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";

export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            // テストは本番の設定と別に、ログインあり・試験ページの Origin・localhost を許可して動かす
            ALLOWED_ORIGINS: "https://naoto-anzai.github.io",
            ALLOW_LOCALHOST: "true",
            REQUIRE_LOGIN: "true",
            ADMIN_TOKEN: "test-admin-token-0123456789abcdef0123456789abcdef",
            GOOGLE_CLIENT_SECRET: "test-client-secret",
            AUTH_SECRET: "test-auth-secret-0123456789abcdef0123456789",
          },
        },
      }),
    ],
    test: { setupFiles: ["./test/apply-migrations.ts"] },
  };
});
