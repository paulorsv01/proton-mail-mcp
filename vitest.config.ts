import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // A file's first request also compiles the whole Worker.
  test: { testTimeout: 30_000 },
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          SESSION_SECRET: "a-session-secret-only-for-these-tests",
          OIDC_ISSUER: "https://auth.example.com",
          OIDC_CLIENT_ID: "proton",
          OWNER_ID: "42",
        },
      },
    }),
  ],
});
