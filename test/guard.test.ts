import { readdirSync, readFileSync } from "node:fs";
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
  it("names T3 Code only in src/t3code and two lines of src/adapters.ts", () => {
    const hits = files(src)
      .filter((file) => !file.startsWith(join(src, "t3code") + "/"))
      .flatMap((file) =>
        readFileSync(file, "utf8")
          .split("\n")
          .filter((line) => adapter.test(line))
          .map((line) => `${file.slice(src.length + 1)}: ${line.trim()}`),
      );
    expect(hits).toEqual([
      'adapters.ts: import { t3codeAdapter } from "./t3code/index.ts";',
      "adapters.ts: export const adapters: readonly Adapter[] = [t3codeAdapter];",
    ]);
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
