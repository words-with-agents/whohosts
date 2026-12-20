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
      if (records) eachKey(bytes, index, records, wanted, (key) => keys.push(key));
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

  it("throws on another version", () => {
    expect(() => reduce(19)).toThrow();
    expect(() => reduce("17")).toThrow();
  });
});
