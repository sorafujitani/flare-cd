import { defineConfig } from "vite-plus";

// Packages that must stay runtime-agnostic so the controller can run on
// Node.js, Cloudflare Workers + Durable Objects, or any other JS runtime.
const universalSources = [
  "packages/core/src/**",
  "packages/cloudflare/src/**",
  "packages/controller/src/**",
  "packages/api/src/**",
  "packages/client/src/**",
  "packages/source/src/**",
  "packages/store/src/**",
];

export default defineConfig({
  fmt: {
    ignorePatterns: ["**/dist/**", "**/.wrangler/**", "pnpm-lock.yaml"],
  },
  lint: {
    plugins: ["typescript", "unicorn", "oxc", "import"],
    jsPlugins: [{ name: "vite-plus", specifier: "vite-plus/oxlint-plugin" }],
    ignorePatterns: ["**/dist/**", "**/.wrangler/**"],
    rules: {
      "vite-plus/prefer-vite-plus-imports": "error",
      "typescript/no-explicit-any": "error",
      "typescript/no-floating-promises": "error",
      "typescript/consistent-type-imports": "error",
      "no-console": "off",
    },
    options: { typeAware: true, typeCheck: true },
    overrides: [
      {
        files: universalSources,
        rules: {
          "no-restricted-imports": [
            "error",
            {
              patterns: [
                {
                  group: ["node:*"],
                  message:
                    "Universal packages must not import Node.js built-ins. Put runtime-specific code under src/node/.",
                },
              ],
            },
          ],
        },
      },
      {
        files: ["packages/*/src/node/**", "packages/*/src/**/*.test.ts", "packages/*/tests/**"],
        rules: { "no-restricted-imports": "off" },
      },
      {
        files: ["apps/ui/**"],
        plugins: ["react"],
      },
    ],
  },
  run: {
    cache: true,
  },
});
