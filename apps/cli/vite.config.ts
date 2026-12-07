import { defineConfig } from "vite-plus";

export default defineConfig({
  pack: {
    entry: ["src/main.ts"],
    platform: "node",
    format: "esm",
    dts: false,
    sourcemap: true,
    // Ship a self-contained bundle: workspace packages are TypeScript sources and
    // the runtime image has no node_modules. Subpath imports (e.g. `hono/ws`)
    // must match too, and `onlyImport: []` fails the build if any package
    // import is left external (Node built-ins are always allowed).
    deps: {
      alwaysBundle: [/^@flare-cd\//, /^zod(\/|$)/, /^yaml(\/|$)/, /^hono(\/|$)/, /^@hono\//],
      onlyBundle: false,
      onlyImport: [],
    },
  },
  test: {
    passWithNoTests: true,
  },
});
