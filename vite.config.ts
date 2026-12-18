import { defineConfig } from "vite-plus";

export default defineConfig({
  // ESM only, no dependencies. publint fails the build on a broken package.json.
  pack: {
    entry: {
      index: "src/index.ts",
      paths: "src/paths/index.ts",
      hooks: "src/hooks/index.ts",
      adapters: "src/adapters.ts",
      t3code: "src/t3code/index.ts",
    },
    format: ["esm"],
    platform: "node",
    dts: true,
    fixedExtension: true,
    clean: true,
    publint: true,
  },
  test: { include: ["test/**/*.test.ts"] },
  staged: { "*": "vp check --fix" },
  fmt: { ignorePatterns: ["**/dist/**"] },
  lint: {
    ignorePatterns: ["**/dist/**"],
    options: { typeAware: true, typeCheck: false },
  },
});
