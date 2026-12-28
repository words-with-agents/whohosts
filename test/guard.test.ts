import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vite-plus/test";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = join(root, "src");

const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? files(join(dir, entry.name)) : [join(dir, entry.name)],
  );

const adapter = /t3code|t3-code|\.t3\/|T3CODE|t3[-_]oom|\bT3 Code\b/i;

describe("the adapter stays in its folder", () => {
  it("names T3 Code only in src/t3code, src/adapters.ts, and src/index.ts", () => {
    const hits = files(src)
      .filter((file) => !file.startsWith(join(src, "t3code") + "/"))
      .sort()
      .flatMap((file) =>
        readFileSync(file, "utf8")
          .split("\n")
          .filter((line) => adapter.test(line))
          .map((line) => `${file.slice(src.length + 1)}: ${line.trim()}`),
      );
    expect(hits).toEqual([
      'adapters.ts: import { t3codeAdapter } from "./t3code/index.ts";',
      "adapters.ts: export const adapters: readonly Adapter[] = [t3codeAdapter];",
      'index.ts: import { t3code } from "./t3code/host.ts";',
      'index.ts: import { t3HostPaths } from "./t3code/paths.ts";',
      "index.ts: export const allHosts: readonly Host[] = [...hosts, t3code];",
      "index.ts: { host: t3code, paths: t3HostPaths, state: true, sessions: true },",
    ]);
  });

  it("keeps the root entry free of T3 SQLite queries and scan-cache code", () => {
    const rootClosure = closure(join(src, "index.ts")).map((file) => file.slice(src.length + 1));
    expect(rootClosure.sort()).toEqual([
      "detect.ts",
      "host.ts",
      "index.ts",
      "t3code/host.ts",
      "t3code/paths.ts",
    ]);

    const distEntry = join(root, "dist", "index.mjs");
    if (existsSync(distEntry)) {
      const distFiles = closure(distEntry);
      const bundled = distFiles.map((file) => readFileSync(file, "utf8")).join("\n");
      expect(bundled).not.toMatch(
        /lineageQuery|pullsQuery|pullKeysQuery|orchestration_v2_projection_|indexScanCache|reduceScanCache/,
      );
    }
  });
});

/** The specifiers each file imports, from the file's own text. */
const imports = (file: string) =>
  [...readFileSync(file, "utf8").matchAll(/(?:import|export)[^"';]*?from\s+"([^"]+)"/g)].map(
    (match) => match[1]!,
  );

const closure = (entry: string): string[] => {
  const seen = new Set<string>();
  const walk = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const specifier of imports(file)) {
      if (specifier.startsWith(".")) walk(join(dirname(file), specifier));
    }
  };
  walk(entry);
  return [...seen];
};

describe("no runtime dependencies", () => {
  it("lists none in package.json", () => {
    const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    expect(manifest.dependencies).toBeUndefined();
    expect(manifest.peerDependencies).toBeUndefined();
  });

  it.each(["index.ts", "t3code/index.ts", "paths/index.ts", "hooks/index.ts", "adapters.ts"])(
    "imports nothing but its own files from %s",
    (entry) => {
      for (const file of closure(join(src, entry))) {
        expect(
          imports(file).filter((specifier) => !specifier.startsWith(".")),
          file,
        ).toEqual([]);
      }
    },
  );
});
