import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // CI runners are several times slower than a laptop, and some tests write months of history.
  test: { testTimeout: 20_000 },
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: { bindings: { ADMIN_TOKEN: "test-operator-token", PUBLIC_SLUG: "acme", PUBLIC_CACHE_SECONDS: "0" } },
    }),
  ],
});
