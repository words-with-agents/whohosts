import { describe, expect, it } from "vite-plus/test";
import {
  eachKey,
  indexScanCache,
  keyHash,
  parseRecords,
  type CacheIndex,
} from "../../src/t3code/cache-bytes.ts";
import { openScanCache, reduceScanCache } from "../../src/t3code/cache.ts";

// Every path and key below is invented for these tests.

const CLAUDE_FILE = /\/projects\/([^/]+)\/([^/]+?)(?:\.jsonl|(\/subagents\/.+\.jsonl))$/u;
const claudeCacheFile = (path: string) => {
  const match = CLAUDE_FILE.exec(path);
  return match
    ? { id: match[2]!, session: match[2]!, subagent: match[3] !== undefined, dir: match[1]! }
    : undefined;
};
const gap = (previous: number | undefined, now: number) =>
  previous !== undefined && now > previous && now - previous <= 300_000
    ? Math.round((now - previous) / 1000)
    : 0;

const bytesOf = (text: string) => new TextEncoder().encode(text);

/** Strings a scanner that counts brackets or quotes naively would trip on. */
const TRICKY = [
  "plain",
  'quote " inside',
  "braces { and } and [ ] inside",
  "backslash \\ inside",
  'escaped \\" quote',
  "comma, colon: and both,:",
  "tab\tnew line\nreturn\r",
  "unicode é € 😀",
  "\u0000\u001f control",
  "",
];

const record = (key: unknown, at = 1_763_000_000_000) => [at, 0, 0, 1, 2, 3, 4, 0, key, null, 0];

const cache = (files: Record<string, unknown>, version: unknown = 17) => ({
  files,
  version,
  models: ["claude-x"],
  sessions: ["s"],
});

/** Every key `eachKey` passes for the records, with every hash wanted. */
const keysOf = (bytes: Uint8Array, index: CacheIndex, wanted: ReadonlySet<number>) => {
  const keys: string[] = [];
  for (const entry of index.entries ?? []) {
    for (const records of [entry.r, entry.t]) {
      if (records) eachKey(bytes, records, wanted, (key) => keys.push(key));
    }
  }
  return keys;
};

describe("indexScanCache", () => {
  it("finds each entry and its records where JSON.parse does, whatever their strings hold", () => {
    const files: Record<string, unknown> = {};
    TRICKY.forEach((text, place) => {
      files[`/home/me/.claude/projects/-app/${text}-${place}.jsonl`] = {
        s: 1,
        p: place % 2 ? "codex" : "claude",
        r: [record(text), record(`key-${place}`), [1, { nested: [text, "]"] }]],
        t: [record({ not: "a key" })],
        o: { [text]: [text] },
      };
    });
    const text = JSON.stringify(cache(files), null, 2);
    const bytes = bytesOf(text);
    const index = indexScanCache(bytes);
    const document = JSON.parse(text) as ReturnType<typeof cache>;

    expect(index.version).toBe(17);
    expect(index.models).toEqual(["claude-x"]);
    expect(index.entries?.map((entry) => entry.path)).toEqual(Object.keys(document.files));
    for (const entry of index.entries ?? []) {
      const parsed = document.files[entry.path] as { p: string; r: unknown[]; t: unknown[] };
      expect(entry.provider).toBe(parsed.p);
      expect(parseRecords(bytes, entry.r!)).toEqual(parsed.r);
      expect(parseRecords(bytes, entry.t!)).toEqual(parsed.t);
    }
    const keys = TRICKY.flatMap((key, place) => [key, `key-${place}`]);
    expect(keysOf(bytes, index, new Set(keys.map(keyHash)))).toEqual(keys);
  });

  it("decodes only the keys asked for, and always one with a \\u escape", () => {
    const text = `{"files":{"/a.jsonl":{"p":"claude","r":[${JSON.stringify(record("wanted"))},${JSON.stringify(
      record("other"),
    )},[1,0,0,0,0,0,0,0,"\\u00e9t\\u00e9",null,0]]}},"version":17,"models":[]}`;
    const bytes = bytesOf(text);
    expect(keysOf(bytes, indexScanCache(bytes), new Set([keyHash("wanted")]))).toEqual([
      "wanted",
      "été",
    ]);
  });

  it("keeps a path given twice in its first place with its last value, as JSON.parse does", () => {
    const text =
      '{"files":{"/a.jsonl":{"p":"claude","r":[]},"/b.jsonl":{"p":"codex"},"/a.jsonl":{"p":"grok"}},"version":18,"models":[]}';
    const index = indexScanCache(bytesOf(text));
    expect(index.version).toBe(18);
    expect(index.entries?.map(({ path, provider, r }) => [path, provider, r])).toEqual([
      ["/a.jsonl", "grok", undefined],
      ["/b.jsonl", "codex", undefined],
    ]);
  });

  it("leaves out an entry that is not an object, and a record array that is not an array", () => {
    const text =
      '{"files":{"/a.jsonl":[1],"/b.jsonl":{"p":3,"r":{"0":[]},"t":"x"}},"version":17,"models":[]}';
    expect(indexScanCache(bytesOf(text)).entries).toEqual([
      { path: "/b.jsonl", provider: undefined, r: undefined, t: undefined },
    ]);
    expect(indexScanCache(bytesOf('{"files":[],"version":17}')).entries).toBeUndefined();
  });

  it("throws on every truncation of a cache and on bytes that are not JSON", () => {
    const text = JSON.stringify(
      cache({ "/x/{a}.jsonl": { p: "claude", r: [record('k"]}'), record("k2")], t: [] } }),
    );
    const bytes = bytesOf(text);
    expect(() => indexScanCache(bytes)).not.toThrow();
    for (let length = 0; length < bytes.length; length += 1) {
      expect(() => indexScanCache(bytes.subarray(0, length)), `cut at ${length}`).toThrow();
    }
    for (const broken of [
      `${text}}`,
      `${text} x`,
      text.replace("[[", "[{"),
      text.replace('"k2"', '"k2\n"'),
      text.replace("null", "nul@"),
      '["files"]',
    ]) {
      expect(() => indexScanCache(bytesOf(broken))).toThrow();
    }
  });

  it.each([
    "[1,]",
    "[1 2]",
    "[1:2]",
    "[-]",
    "[01]",
    "[1.]",
    "[1e+]",
    "[truefalse]",
    "[nul]",
    '{"x":1,}',
    '{"x" 1}',
    '{"x":}',
    "{1:2}",
    '["\\q"]',
    '["\\u123x"]',
    '[[0,0,0,0,0,0,0,0,"\\q"]]',
  ])("rejects invalid JSON in skipped data: %s", (value) => {
    const text = `{"files":{"sample":{"r":${value}}}}`;
    expect(() => JSON.parse(text)).toThrow();
    expect(() => indexScanCache(bytesOf(text))).toThrow();
  });

  it("accepts JSON number forms and escapes in skipped data", () => {
    const text =
      '{"files":{"sample":{"r":[-0,0.25,-12.34E-5,3e+4,true,false,null,{"key":"\\/\\b\\f\\uD800"}]}}}';
    expect(() => indexScanCache(bytesOf(text))).not.toThrow();
  });
});

describe("reduceScanCache", () => {
  const files = {
    "/home/me/.claude/projects/-app/gone.jsonl": {
      p: "claude",
      r: [record("k1", Date.UTC(2026, 10, 21, 9)), record("k2", Date.UTC(2026, 10, 21, 23, 30))],
      t: [record("k3", Date.UTC(2026, 10, 22, 0, 30))],
    },
  };
  const reduce = (
    version: unknown,
    entries: Record<string, unknown> = files,
    native = new Set<string>(),
  ) =>
    reduceScanCache(openScanCache(bytesOf(JSON.stringify(cache(entries, version)))), {
      provider: "claude",
      file: claudeCacheFile,
      gap,
      native,
      hours: true,
    });

  it("reads versions 17 and 18 alike, by UTC day and hour", () => {
    expect(reduce(18)).toEqual(reduce(17));
    const days = reduce(17).filter((row) => row.hour === undefined && !row.start);
    expect(days.map(({ day, n, u }) => [day, n, u])).toEqual([
      ["2026-11-21", 2, 2],
      ["2026-11-22", 1, 1],
    ]);
    const hours = reduce(17).filter((row) => row.hour !== undefined);
    expect(hours.map(({ day, hour }) => [day, hour])).toEqual([
      ["2026-11-21", 9],
      ["2026-11-21", 23],
      ["2026-11-22", 0],
    ]);
  });

  it("adds every daily counter across the records and tail", () => {
    const at = Date.UTC(2026, 10, 21, 9);
    const entries = {
      "/home/me/.claude/projects/-app/gone.jsonl": {
        p: "claude",
        r: [[at, 0, 0, 3, 5, 7, 11, 3, null, null, 0, null, null, 1, 2]],
        t: [[at + 300_000, 0, 0, 13, 17, 19, 23, 7, "end", null, 0, null, null, 5, 3]],
      },
    };
    const rows = reduceScanCache(openScanCache(bytesOf(JSON.stringify(cache(entries)))), {
      provider: "claude",
      file: claudeCacheFile,
      gap,
      native: new Set(),
      rewrites: true,
    });
    expect(rows.find((row) => row.model)).toMatchObject({
      u: 16,
      c: 22,
      w: 26,
      w1h: 6,
      rw: 14,
      o: 34,
      r: 10,
      n: 5,
      a: 300,
    });
  });

  it.each(["r", "t"])("drops copies even when only a listed file's %s has keys", (field) => {
    const listed = { p: "claude", r: [record(null)], t: [], [field]: [record("k2")] };
    const rows = reduce(
      18,
      {
        ...files,
        "/home/me/.claude/projects/-app/listed.jsonl": listed,
      },
      new Set(["listed"]),
    );
    expect(rows.filter((row) => row.model).map(({ day, n }) => [day, n])).toEqual([
      ["2026-11-21", 1],
      ["2026-11-22", 1],
    ]);
  });

  it("skips invalid timestamps without losing the rest of the session", () => {
    const path = "/home/me/.claude/projects/-app/gone.jsonl";
    const file = files[path];
    expect(
      reduce(18, {
        [path]: {
          ...file,
          r: [record("early", -1e18), ...file.r, record("late", 1e18)],
          t: [record("bad-tail", Date.UTC(10_000, 0, 1)), ...file.t],
        },
      }),
    ).toEqual(reduce(18));
  });

  it("reads versions 19 to 22 alike, past the root fields they add", () => {
    const read = (version: number) =>
      reduceScanCache(
        openScanCache(
          bytesOf(
            JSON.stringify({
              files,
              sources: {
                "claude\u0000/home/me/.claude/projects": { dir: "/home/me", volumeId: "v" },
              },
              coveredSince: { "claude\u0000/home/me/.claude/projects": 1_763_000_000_000 },
              version,
              grokTurnFallback: true,
              piCacheWrite1h: true,
              models: ["claude-x"],
              sessions: ["s"],
            }),
          ),
        ),
        { provider: "claude", file: claudeCacheFile, gap, native: new Set(), hours: true },
      );
    for (const version of [19, 20, 21, 22]) expect(read(version)).toEqual(reduce(18));
  });

  it("throws on another version", () => {
    expect(() => reduce(16)).toThrow();
    expect(() => reduce(23)).toThrow();
    expect(() => reduce("17")).toThrow();
  });

  it("matches JSON.parse decoding across escaped keys, scientific notation, whitespace, numbers, and optional fields", () => {
    const at = Date.UTC(2026, 10, 21, 9);
    // Raw JSON exercises fast path + fallback triggers side by side:
    // - escaped keys (\", \\, \/, \u00e9) matching unescaped copies across gone & listed files
    // - scientific notation, floats, negative counters, 16-digit counters, whitespace-formatted tuples
    // - empty-string key "" (deduplicated as a real key, not unkeyed)
    // - explicit null at field 14 (n=0) vs omitted field 14 (n=1), short tuples (<11), extra fields (15+), non-array element
    const raw = `{
      "version": 18,
      "models": ["claude-x", "<synthetic>"],
      "sessions": ["s"],
      "files": {
        "/home/me/.claude/projects/-app/gone-a.jsonl": {
          "p": "claude",
          "r": [
            [${at},0,0,10,20,30,40,5,"a/b",0.0125,"standard",0,null,4,2,"extra"],
            [${at + 1000},0,0,1e2,2.9,-5,1.5e1,0,"k\\"q\\\\s",1.2e-4,0,null,"turn_1",3.7,null],
            [${at + 2000}, 0, 0, 7, 8, 9, 10, 1, "spaced", 0.5, 0],
            [${at + 3000},0,0,1,2,3,4,0,"\\u00e9t\\u00e9",null,0],
            [${at + 4000},0,0,5,6,7,8,0,"",0,0,0,null,1],
            [${at + 5000},0,0,1000000000000000,0,0,0,0,"big-int",0,0],
            [${at + 6000},1,0,999,999,999,999,999,"synthetic-drop",0,0],
            [${at + 7000},0,0,1,2,3],
            "not-a-tuple"
          ],
          "t": [
            [${at + 8000},0,0,50,1,1,1,1,"a\\/b",0,0,0,null,2,3],
            [${at + 9000},0,0,9,9,9,9,9,"",0,0]
          ]
        },
        "/home/me/.claude/projects/-app/gone-b.jsonl": {
          "p": "claude",
          "r": [
            [${at + 10000},0,0,200,0,0,0,0,"listed-drop",0,0],
            [${at + 11000},0,0,300,0,0,0,0,"été",0,0]
          ],
          "t": []
        },
        "/home/me/.claude/projects/-app/listed.jsonl": {
          "p": "claude",
          "r": [
            [${at + 12000},0,0,1,1,1,1,1,"listed-drop",0,0],
            [${at + 13000},0,0,1,1,1,1,1,"\\u00e9t\\u00e9",0,0]
          ],
          "t": []
        }
      }
    }`;

    const compact = JSON.stringify(JSON.parse(raw));
    const pretty = JSON.stringify(JSON.parse(raw), null, 2);
    const opts = {
      provider: "claude",
      file: claudeCacheFile,
      gap,
      native: new Set(["listed"]),
      rewrites: true,
      hours: true,
    };

    const fromRaw = reduceScanCache(openScanCache(bytesOf(raw)), opts);
    const fromCompact = reduceScanCache(openScanCache(bytesOf(compact)), opts);
    const fromPretty = reduceScanCache(openScanCache(bytesOf(pretty)), opts);

    // Compact (fast path), pretty (whitespace fallback), and raw (mixed escapes/sci) must agree exactly.
    expect(fromRaw).toEqual(fromPretty);
    expect(fromCompact).toEqual(fromPretty);

    const modelRow = fromRaw.find((row) => row.model === "claude-x")!;
    // Expected merged values for gone-a (gone-b's "listed-drop" and "été" are dropped by listed.jsonl;
    // "a/b" & "a\/b" merge to max(u:50, c:20, w:30, w1h:4, o:40, r:5, n:3);
    // "k\"q\\s" has u:100, c:2, w:0, w1h:3, o:15, r:0, n:0 (explicit null at field 14);
    // "spaced" has u:7, c:8, w:9, o:10, r:1, n:1;
    // "" & "" merge to max(u:9, c:9, w:9, w1h:1, o:9, r:9, n:1);
    // "big-int" has u:1e15, n:1;
    // "<synthetic>", short tuple, and non-array are skipped.)
    expect(modelRow).toMatchObject({
      u: 50 + 100 + 7 + 9 + 1_000_000_000_000_000,
      c: 20 + 2 + 8 + 9,
      w: 30 + 0 + 9 + 9,
      w1h: 4 + 3 + 0 + 1,
      o: 40 + 15 + 10 + 9,
      r: 5 + 0 + 1 + 9,
      n: 3 + 0 + 1 + 1 + 1,
    });
  });

  it("counts a key once however its escapes are spelled, on the fast path", () => {
    const at = Date.UTC(2026, 10, 21, 9);
    const row = (offset: number, u: number, key: string) =>
      `[${at + offset},0,0,${u},0,0,0,0,"${key}",0,0]`;
    const file = (name: string, rows: string[]) =>
      `"/home/me/.claude/projects/-app/${name}.jsonl":{"p":"claude","r":[${rows.join(",")}],"t":[]}`;
    // Compact tuples, so only the `\u` keys leave the fast path. Each key's `u` is its own bit.
    const compact = `{"version":18,"models":["claude-x"],"sessions":["s"],"files":{${[
      file("gone-a", [
        row(0, 1, String.raw`a\/b`),
        row(1000, 2, String.raw`q\"x`),
        row(2000, 4, String.raw`c\/d`),
        row(3000, 8, "e/f"),
        row(4000, 16, String.raw`g\/h`),
        row(5000, 32, String.raw`i\/j`),
        row(6000, 64, String.raw`k\\l`),
        row(7000, 128, String.raw`k\/l`),
        row(8000, 256, String.raw`m\tn`),
      ]),
      file("gone-b", [
        row(10_000, 1024, "a/b"),
        row(11_000, 2, String.raw`q\"x`),
        row(12_000, 2048, String.raw`g\u002fh`),
        row(13_000, 3, "g/h"),
      ]),
      file("listed", [
        row(20_000, 1, "c/d"),
        row(21_000, 1, String.raw`e\/f`),
        row(22_000, 1, String.raw`\u0069/j`),
        row(23_000, 1, String.raw`m\u0009n`),
      ]),
    ].join(",")}}}`;
    const opts = { provider: "claude", file: claudeCacheFile, gap, native: new Set(["listed"]) };
    const rows = reduceScanCache(openScanCache(bytesOf(compact)), opts);
    // Pretty-printed, every tuple goes through `JSON.parse`.
    const pretty = JSON.stringify(JSON.parse(compact), null, 2);
    expect(rows).toEqual(reduceScanCache(openScanCache(bytesOf(pretty)), opts));
    // Kept: `a/b` and `g/h` at their highest copy, `q"x` once, `k\l` and `k/l` apart. The listed
    // file drops `c/d`, `e/f`, `i/j` and the tab key.
    expect(rows.find((found) => found.model === "claude-x")).toMatchObject({
      u: 1024 + 2 + 2048 + 64 + 128,
      n: 5,
    });
  });

  it("deduplicates unkeyed copied Codex threads identically on compact and pretty JSON", () => {
    const at = Date.UTC(2026, 10, 21, 9);
    const codexFile = (path: string) => {
      const match = /\/([^/]+)\/([^/]+)\.jsonl$/u.exec(path);
      return match
        ? { id: match[2]!, session: match[1]!, subagent: false, dir: "codex" }
        : undefined;
    };
    const entries = {
      "/codex/shared-thread/copy-1.jsonl": {
        p: "codex",
        r: [
          [at, 0, 0, 10, 20, 0, 30, 0, null, 0, 0],
          [at + 1000, 0, 0, 10, 20, 0, 30, 0, null, 0, 0],
        ],
        t: [],
      },
      "/codex/shared-thread/copy-2.jsonl": {
        p: "codex",
        r: [
          [at, 0, 0, 10, 20, 0, 30, 0, null, 0, 0],
          [at + 1000, 0, 0, 10, 20, 0, 30, 0, null, 0, 0],
          [at + 2000, 0, 0, 5, 5, 0, 5, 0, null, 0, 0],
        ],
        t: [],
      },
    };
    const opts = {
      provider: "codex",
      file: codexFile,
      gap,
      native: new Set<string>(),
      hours: true,
    };
    const compact = reduceScanCache(openScanCache(bytesOf(JSON.stringify(cache(entries)))), opts);
    const pretty = reduceScanCache(
      openScanCache(bytesOf(JSON.stringify(cache(entries), null, 2))),
      opts,
    );
    expect(compact).toEqual(pretty);
    expect(compact.find((row) => row.model)).toMatchObject({ u: 25, c: 45, o: 65, n: 3 });
  });

  it("handles out-of-order records, duplicate model entries, store growth, and 0%/50%/100% listed sets", () => {
    const base = Date.UTC(2026, 10, 21, 9, 0, 0);
    // Out-of-order records inside a file using duplicate model indices (0 and 1 both "claude-x")
    // plus >300 compact records across files to exercise RecordStore.grow() and 0%/50%/100% native sets.
    const rawFiles: Record<string, unknown> = {
      "/home/me/.claude/projects/-app/unsorted.jsonl": {
        p: "claude",
        r: [
          // 10 minutes after base, model index 1 ("claude-x"): should trigger rewrite after base (index 0)
          [base + 600_000, 1, 0, 10, 0, 100, 5, 0, "k-late", 0, 0, null, null, 20, 1],
          // Earliest record arrives second in file, model index 0 ("claude-x")
          [base, 0, 0, 5, 0, 50, 2, 0, "k-early", 0, 0, null, null, 10, 1],
          // 20 minutes after base, model index 2 ("claude-y"): different model -> no rewrite
          [base + 1_200_000, 2, 0, 7, 0, 80, 3, 0, "k-other", 0, 0, null, null, 0, 1],
        ],
        t: [],
      },
    };
    const allIds = ["unsorted"];
    for (let f = 0; f < 4; f += 1) {
      const id = `bulk-${f}`;
      allIds.push(id);
      const recs: unknown[] = [];
      for (let r = 0; r < 100; r += 1) {
        // First 10 keys of bulk-1..3 duplicate bulk-0 with higher u counter; 1 key has escaped quote
        const dup = f > 0 && r < 10;
        const key = r === 5 ? `esc"key-${dup ? 0 : f}` : `k-${dup ? 0 : f}-${r}`;
        recs.push([base + (f + 1) * 3_600_000 + r * 1000, 0, 0, f + 1, 0, 0, 1, 0, key, 0, 0]);
      }
      rawFiles[`/home/me/.claude/projects/-app/${id}.jsonl`] = { p: "claude", r: recs, t: [] };
    }

    const doc = {
      files: rawFiles,
      version: 18,
      models: ["claude-x", "claude-x", "claude-y"],
      sessions: ["s"],
    };
    const openedCompact = openScanCache(bytesOf(JSON.stringify(doc)));
    const openedPretty = openScanCache(bytesOf(JSON.stringify(doc, null, 2)));

    // 0% listed: compact and pretty agree exactly; unsorted file merges model 0 & 1 and computes rw=80
    const opts0 = {
      provider: "claude",
      file: claudeCacheFile,
      gap,
      native: new Set<string>(),
      rewrites: true,
      hours: true,
    };
    const rows0 = reduceScanCache(openedCompact, opts0);
    expect(rows0).toEqual(reduceScanCache(openedPretty, opts0));
    const unsortedX = rows0.find((r) => r.s === "unsorted" && r.model === "claude-x");
    const unsortedY = rows0.find((r) => r.s === "unsorted" && r.model === "claude-y");
    expect(unsortedX).toMatchObject({ u: 15, w: 150, w1h: 30, rw: 80, n: 2, a: 0 });
    expect(unsortedY).toMatchObject({ u: 7, w: 80, rw: 0, n: 1, a: 0 });
    // bulk-0's 10 duplicated keys merge max(u) = 4 from bulk-3, remaining 90 keys keep u = 1
    const bulk0 = rows0.find((r) => r.s === "bulk-0" && r.model === "claude-x");
    expect(bulk0).toMatchObject({ u: 10 * 4 + 90 * 1, n: 100 });

    // ~50% listed (bulk-0 and bulk-1 listed): bulk-2 and bulk-3 drop the 10 keys shared with bulk-0
    const optsHalf = { ...opts0, native: new Set(["bulk-0", "bulk-1"]) };
    const rowsHalf = reduceScanCache(openedCompact, optsHalf);
    expect(rowsHalf).toEqual(reduceScanCache(openedPretty, optsHalf));
    expect(rowsHalf.some((r) => r.s === "bulk-0" || r.s === "bulk-1")).toBe(false);
    expect(rowsHalf.find((r) => r.s === "bulk-2" && r.model === "claude-x")).toMatchObject({
      u: 90 * 3,
      n: 90,
    });
    expect(rowsHalf.find((r) => r.s === "bulk-3" && r.model === "claude-x")).toMatchObject({
      u: 90 * 4,
      n: 90,
    });

    // 100% listed: returns empty array immediately
    const rowsAll = reduceScanCache(openedCompact, { ...opts0, native: new Set(allIds) });
    expect(rowsAll).toEqual([]);
  });
});
