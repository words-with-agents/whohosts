// Decoding and merging adapted from T3 Code (vite-hub/t3code, apps/server/src/usage/
// usageScanCache.ts and usageAggregation.ts), MIT License, Copyright (c) 2026 T3 Tools Inc.
//
// T3 Code's usage cache, `~/.t3/userdata/usage-scan-cache-v<N>.json`: T3's own reading of each
// transcript file it scanned, one entry per file, kept after the file is deleted. Its root is
// `{ files: { <absolute path>: { p, r, t, ... } }, version, models, sessions }`; `p` is the
// provider, and `r` and `t` (the unterminated tail, which T3 counts too) are records:
//
//   [timestampMs, modelIndex, sessionIndex, uncachedInput, cachedInput, cacheCreation, output,
//    reasoning, dedupeKey, reportedCostUsd, speed, rateModelIndex?, unresolvedServiceTierTurnId?,
//    cacheCreation1h?, modelCalls?]
//
// T3 keeps the same record layout in v17 and v18 (v18 re-reads Grok's files only); any other
// version throws, so that the store reading it is listed as unread rather than guessed at.
//
// `reduceScanCache` keeps the files of one provider that no listed transcript file holds, and sums
// their records per session, file kind, UTC day and model, with the seconds of work before each
// record (`activeGap` between the file's records in time order). A file counts from its own transcript
// when this scan listed it, else from the cache: a session whose main transcript is gone and whose
// subagents' remain takes its main conversation from here and its subagents from theirs. T3 counts a dedupe key once
// across every file, since Claude copies a session's requests into the transcript that resumes
// it: copies keep each counter's maximum, in the first copy's file. A key a listed transcript
// also holds counts there, so its copies here are dropped. The rows hold session ids and the
// project folder's name, so they are bound into a store's query and never reach a Fact.
import {
  decodeUtf8Slice,
  eachKeySpan,
  ESCAPED_HASH,
  forEachRecord,
  indexScanCache,
  keyHash,
  stringAt,
  type CacheIndex,
  type Records,
} from "./cache-bytes.ts";

type Day = string;

const count = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;

/** Daily token totals, hourly request counts, or a conversation start. */
export interface ScanCacheRow {
  /** The session id: the main transcript's name, which `$native` holds when it is listed. */
  readonly s: string;
  /** 1 for a subagent's file. */
  readonly sub: 0 | 1;
  /** The project folder the harness filed the transcript under, such as Claude's `-home-me-app`. */
  readonly dir: string;
  readonly day: Day;
  /** Only on a row holding requests by UTC hour, separate from the daily token totals. */
  readonly hour?: number;
  /** Only on the row that says a file is a conversation: its first request's day is `day`. */
  readonly start?: 1;
  readonly model?: string;
  /** Uncached input. */
  readonly u?: number;
  /** Read from the cache. */
  readonly c?: number;
  /** Written to the cache, of which `w1h` for an hour and `rw` again within the hour. */
  readonly w?: number;
  readonly w1h?: number;
  readonly rw?: number;
  /** Output, reasoning included. */
  readonly o?: number;
  readonly r?: number;
  /** Requests. */
  readonly n?: number;
  /** Seconds of work before the requests. */
  readonly a?: number;
}

/** SQL that selects `fields` of a JSON cache row `value` as columns of the same names. */
export const cachedColumns = (fields: readonly (keyof ScanCacheRow)[]) =>
  fields.map((field) => `json_extract(value, '$.${field}') AS ${field}`).join(", ");

/** The cache rows without any enrichment from a companion database. */
export const standaloneCacheRows = (
  value: unknown,
  sinceMs: number,
  provider: string,
): Record<string, string | number | null>[] => {
  if (!Array.isArray(value)) return [];
  const since = new Date(sinceMs).toISOString().slice(0, 10);
  return (value as ScanCacheRow[]) // `value` is what reduceScanCache returned, as `read` gave it.
    .filter(({ day }) => day >= since)
    .map((row) => ({
      kind: row.start ? "thread" : row.hour === undefined ? "cached" : "hour",
      at: row.day,
      hour: row.hour ?? null,
      subagent: row.sub,
      model: row.model ?? null,
      input: row.u ?? null,
      cacheRead: row.c ?? null,
      cacheWrite: row.w ?? null,
      cacheWrite1h: row.w1h ?? null,
      cacheRewrite: row.rw ?? null,
      output: row.o ?? null,
      reasoning: row.r ?? null,
      requests: row.n ?? null,
      active: row.a ?? null,
      threadId: row.s,
      provider,
    }));
};

/** Where a file's records go: its session, whether it is a subagent's, and its project folder. */
export interface CacheFile {
  /** The file's id as the harness's `sessionId` names its transcript, which `native` holds when listed. */
  readonly id: string;
  readonly session: string;
  readonly subagent: boolean;
  readonly dir: string;
}

export interface ScanCacheOptions {
  /** T3's provider id, such as `claude`. */
  readonly provider: string;
  /** A file's session, or undefined to leave it out. */
  readonly file: (path: string) => CacheFile | undefined;
  /** The ids of the transcript files this scan listed, which count from their transcripts. */
  readonly native: ReadonlySet<string>;
  /**
   * Whether a request's 5-minute cache write is counted again as `rw` when it comes 5 to 60
   * minutes after the file's previous request on the same model, as Claude Code's reader does.
   */
  readonly rewrites?: boolean;
  readonly hours?: boolean;
  /** The seconds of work between a file's previous record time (undefined for its first) and this one. */
  readonly gap: (previous: number | undefined, now: number) => number;
}

interface Usage {
  at: number;
  model: string;
  /** 30-bit FNV-1a hash of the dedupe key, or -1 when unkeyed. */
  kh: number;
  /** Byte span `[ks, ke)` in `bytes` for unescaped fast-path keys, or -1 for fallback keys. */
  ks: number;
  ke: number;
  /** Decoded dedupe key when created via the fallback path (or lazily decoded on cross-path compare). */
  key: string | undefined;
  u: number;
  c: number;
  w: number;
  w1h: number;
  o: number;
  r: number;
  n: number;
  rw: number;
  /** Seconds of work since the file's previous record. */
  a: number;
  file: CacheFile;
}

type Counter = "u" | "c" | "w" | "w1h" | "rw" | "o" | "r" | "n";
const usageSignature = (record: Usage) =>
  JSON.stringify([
    record.at,
    record.model,
    record.u,
    record.c,
    record.w,
    record.w1h,
    record.rw,
    record.o,
    record.r,
    record.n,
  ]);
type Sum = Pick<ScanCacheRow, "s" | "sub" | "dir" | "day" | "model"> &
  Record<Counter | "a", number>;

const REWRITE_MINUTES = [5, 60] as const;
const MINUTE_MS = 60_000;
// The first ten ISO characters form a UTC day only for four-digit years.
const FIRST_DAY_MS = Date.parse("0000-01-01");
const AFTER_LAST_DAY_MS = Date.UTC(10_000, 0, 1);
/** Claude Code's model for local placeholders that never reached the API; T3 drops them. */
const SYNTHETIC = "<synthetic>";

/** A record as T3 decodes it, or undefined for one it would reject. */
const decode = (
  row: unknown,
  models: readonly unknown[],
  file: CacheFile,
  provider: string,
): Usage | undefined => {
  if (!Array.isArray(row) || row.length < 11) return undefined;
  const fields: readonly unknown[] = row;
  const [at, modelIndex, , u, c, w, o, r, key, , , , , w1h, calls] = fields;
  const model = typeof modelIndex === "number" ? models[modelIndex] : undefined;
  if (typeof at !== "number" || typeof model !== "string") return undefined;
  if (!(at >= FIRST_DAY_MS && at < AFTER_LAST_DAY_MS)) return undefined;
  if (provider === "claude" && model === SYNTHETIC) return undefined;
  const decodedKey = typeof key === "string" ? key : undefined;
  return {
    at,
    model,
    kh: decodedKey === undefined ? -1 : keyHash(decodedKey),
    ks: -1,
    ke: -1,
    key: decodedKey,
    u: count(u),
    c: count(c),
    w: count(w),
    w1h: count(w1h),
    o: count(o),
    r: count(r),
    n: calls === undefined ? 1 : count(calls),
    rw: 0,
    a: 0,
    file,
  };
};

/** T3's `mergeUsageCopies`: each counter's maximum, in the held copy's place. */
const merge = (held: Usage, copy: Usage) => {
  if (copy.u > held.u) held.u = copy.u;
  if (copy.c > held.c) held.c = copy.c;
  if (copy.w > held.w) held.w = copy.w;
  if (copy.w1h > held.w1h) held.w1h = copy.w1h;
  if (copy.o > held.o) held.o = copy.o;
  if (copy.r > held.r) held.r = copy.r;
  if (copy.n > held.n) held.n = copy.n;
};

const bytesEqual = (bytes: Uint8Array, s1: number, e1: number, s2: number, e2: number): boolean => {
  const len = e1 - s1;
  if (len !== e2 - s2) return false;
  for (let i = 0; i < len; i += 1) {
    if (bytes[s1 + i] !== bytes[s2 + i]) return false;
  }
  return true;
};

const keyStringOf = (bytes: Uint8Array, record: Usage): string => {
  if (record.key === undefined) record.key = decodeUtf8Slice(bytes, record.ks, record.ke);
  return record.key;
};

const sameRecordKey = (bytes: Uint8Array, a: Usage, b: Usage): boolean => {
  if (a.ks >= 0 && b.ks >= 0) return bytesEqual(bytes, a.ks, a.ke, b.ks, b.ke);
  return keyStringOf(bytes, a) === keyStringOf(bytes, b);
};

/**
 * Open-addressed `Int32Array` hash table mapping dedupe keys to their first `Usage` copy without
 * allocating JS strings for unescaped keys. Preserves insertion order in `items`.
 */
class HeldKeyTable {
  readonly items: (Usage | undefined)[] = [];
  alive = 0;
  private table: Int32Array;
  private mask: number;

  constructor(expectedKeys: number) {
    let cap = 1024;
    const minCap = expectedKeys * 2;
    while (cap < minCap) cap <<= 1;
    this.table = new Int32Array(cap);
    this.mask = cap - 1;
  }

  addOrMerge(bytes: Uint8Array, record: Usage) {
    if ((this.items.length + 1) * 2 > this.table.length) this.grow();
    const table = this.table;
    const mask = this.mask;
    const hash = record.kh;
    let slot = hash & mask;
    for (;;) {
      const entry = table[slot]!;
      if (entry === 0) {
        this.items.push(record);
        table[slot] = this.items.length;
        this.alive += 1;
        return;
      }
      const existing = this.items[entry - 1]!;
      if (existing.kh === hash && sameRecordKey(bytes, existing, record)) {
        merge(existing, record);
        return;
      }
      slot = (slot + 1) & mask;
    }
  }

  deleteSpan(
    bytes: Uint8Array,
    hash: number,
    openQuote: number,
    closeQuote: number,
    escaped: boolean,
  ) {
    if (hash === ESCAPED_HASH) {
      const decoded = stringAt(bytes, openQuote, closeQuote);
      this.deleteString(bytes, keyHash(decoded), decoded);
      return;
    }
    const table = this.table;
    const mask = this.mask;
    let slot = hash & mask;
    const start = openQuote + 1;
    let decoded: string | undefined;
    for (;;) {
      const entry = table[slot]!;
      if (entry === 0) return;
      const existing = this.items[entry - 1];
      if (existing !== undefined && existing.kh === hash) {
        const match =
          !escaped && existing.ks >= 0
            ? bytesEqual(bytes, existing.ks, existing.ke, start, closeQuote)
            : (decoded ??= stringAt(bytes, openQuote, closeQuote)) === keyStringOf(bytes, existing);
        if (match) {
          this.items[entry - 1] = undefined;
          this.alive -= 1;
          return;
        }
      }
      slot = (slot + 1) & mask;
    }
  }

  private deleteString(bytes: Uint8Array, hash: number, key: string) {
    const table = this.table;
    const mask = this.mask;
    let slot = hash & mask;
    for (;;) {
      const entry = table[slot]!;
      if (entry === 0) return;
      const existing = this.items[entry - 1];
      if (existing !== undefined && existing.kh === hash && keyStringOf(bytes, existing) === key) {
        this.items[entry - 1] = undefined;
        this.alive -= 1;
        return;
      }
      slot = (slot + 1) & mask;
    }
  }

  private grow() {
    const cap = this.table.length * 2;
    const next = new Int32Array(cap);
    const mask = cap - 1;
    const items = this.items;
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!;
      let slot = item.kh & mask;
      while (next[slot] !== 0) slot = (slot + 1) & mask;
      next[slot] = i + 1;
    }
    this.table = next;
    this.mask = mask;
  }
}

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

/** T3 Code's usage cache as `openScanCache` opened it: its bytes and where its parts sit. */
export interface OpenedScanCache {
  readonly bytes: Uint8Array;
  readonly index: CacheIndex;
}

/**
 * Opens the cache from its bytes, for kit to run once per scan however many stores read it; throws
 * where the bytes are not one JSON object.
 */
export const openScanCache = (bytes: Uint8Array): OpenedScanCache => ({
  bytes,
  index: indexScanCache(bytes),
});

/** The cache versions whose records this reads. */
const VERSIONS: readonly unknown[] = [17, 18];

/**
 * The records of the files gone from this scan, each copy counted once: a keyed record merged into
 * its first copy, and an unkeyed one of a copied Codex thread only past the times an earlier file
 * of it holds it. With each file's first record, or each Codex thread's, which marks its start.
 */
const countOnce = (bytes: Uint8Array, gone: Usage[][], options: ScanCacheOptions) => {
  // The first copy of a key holds it, so the earliest file is where a copied request counts.
  gone.sort((a, b) => a[0]!.at - b[0]!.at);
  let totalRecords = 0;
  for (const records of gone) totalRecords += records.length;
  const held = new HeldKeyTable(totalRecords);
  const kept: Usage[] = [];
  const starts = new Map<CacheFile | string, Usage>();
  const copiedThreads = new Map<string, Map<string, number>>();
  for (const records of gone) {
    const first = records[0]!;
    const id = options.provider === "codex" ? first.file.session : first.file;
    if (!starts.has(id)) starts.set(id, first);
    else if (typeof id === "string" && !copiedThreads.has(id)) copiedThreads.set(id, new Map());
  }
  for (const records of gone) {
    const maxOccurrences = copiedThreads.get(records[0]!.file.session);
    const occurrences = maxOccurrences && new Map<string, number>();
    for (const record of records) {
      if (record.kh < 0) {
        if (maxOccurrences && occurrences) {
          const signature = usageSignature(record);
          const times = (occurrences.get(signature) ?? 0) + 1;
          occurrences.set(signature, times);
          if (times <= (maxOccurrences.get(signature) ?? 0)) continue;
          maxOccurrences.set(signature, times);
        }
        kept.push(record);
        continue;
      }
      held.addOrMerge(bytes, record);
    }
  }
  return { held, kept, starts: starts.values() };
};

interface FilePlace {
  readonly sums: Map<number, Map<string, Sum>>;
  readonly hours: Map<number, Omit<ScanCacheRow, "n"> & { n: number }>;
}

/** `records` as rows per file place, UTC day and model, by hour when asked; and a row per start. */
const sumRows = (
  kept: readonly Usage[],
  heldItems: readonly (Usage | undefined)[],
  starts: Iterable<Usage>,
  options: ScanCacheOptions,
): ScanCacheRow[] => {
  // Records are summed per file place (session, kind and folder), then UTC day and model; each
  // part is looked up as a number or a string already hashed, and each day string made once.
  const days = new Map<number, Day>();
  const utcDay = (dayNumber: number, ms: number): Day => {
    let day = days.get(dayNumber);
    if (day === undefined) {
      day = new Date(ms).toISOString().slice(0, 10);
      days.set(dayNumber, day);
    }
    return day;
  };
  const byFile = new Map<CacheFile, FilePlace>();
  const byPlace = new Map<string, FilePlace>();
  const sums: Sum[] = [];
  const hours: (Omit<ScanCacheRow, "n"> & { n: number })[] = [];
  let lastFile: CacheFile | undefined;
  let lastPlace: FilePlace | undefined;
  let lastDayNumber = NaN;
  let lastDay: Day = "";
  let lastModels: Map<string, Sum> | undefined;
  let lastModel: string | undefined;
  let lastSum: Sum | undefined;
  let lastHourKey = NaN;
  let lastHourRow: (Omit<ScanCacheRow, "n"> & { n: number }) | undefined;
  const add = (record: Usage) => {
    const { file } = record;
    let place: FilePlace;
    if (file === lastFile) {
      place = lastPlace!;
    } else {
      let existingPlace = byFile.get(file);
      if (!existingPlace) {
        const id = JSON.stringify([file.session, file.subagent, file.dir]);
        existingPlace = byPlace.get(id);
        if (!existingPlace) {
          existingPlace = { sums: new Map(), hours: new Map() };
          byPlace.set(id, existingPlace);
        }
        byFile.set(file, existingPlace);
      }
      place = existingPlace;
      lastFile = file;
      lastPlace = place;
      lastDayNumber = NaN;
      lastModel = undefined;
      lastHourKey = NaN;
    }
    // Date truncates a fractional time toward zero.
    const time = Math.trunc(record.at);
    const dayNumber = Math.floor(time / DAY_MS);
    let models: Map<string, Sum>;
    let day: Day;
    if (dayNumber === lastDayNumber) {
      models = lastModels!;
      day = lastDay;
    } else {
      day = utcDay(dayNumber, time);
      let existingModels = place.sums.get(dayNumber);
      if (!existingModels) {
        existingModels = new Map();
        place.sums.set(dayNumber, existingModels);
      }
      models = existingModels;
      lastDayNumber = dayNumber;
      lastDay = day;
      lastModels = models;
      lastModel = undefined;
    }
    let sum: Sum;
    if (record.model === lastModel) {
      sum = lastSum!;
    } else {
      let existingSum = models.get(record.model);
      if (!existingSum) {
        existingSum = {
          s: file.session,
          sub: file.subagent ? 1 : 0,
          dir: file.dir,
          day,
          model: record.model,
          u: 0,
          c: 0,
          w: 0,
          w1h: 0,
          rw: 0,
          o: 0,
          r: 0,
          n: 0,
          a: 0,
        };
        models.set(record.model, existingSum);
        sums.push(existingSum);
      }
      sum = existingSum;
      lastModel = record.model;
      lastSum = sum;
    }
    sum.u += record.u;
    sum.c += record.c;
    sum.w += record.w;
    sum.w1h += record.w1h;
    sum.rw += record.rw;
    sum.o += record.o;
    sum.r += record.r;
    sum.n += record.n;
    sum.a += record.a;
    if (options.hours && record.n > 0) {
      const hour = Math.floor((time - dayNumber * DAY_MS) / HOUR_MS);
      const hourKey = dayNumber * 24 + hour;
      if (hourKey === lastHourKey) {
        lastHourRow!.n += record.n;
      } else {
        let existing = place.hours.get(hourKey);
        if (existing) existing.n += record.n;
        else {
          existing = {
            s: file.session,
            sub: file.subagent ? 1 : 0,
            dir: file.dir,
            day,
            hour,
            n: record.n,
          };
          place.hours.set(hourKey, existing);
          hours.push(existing);
        }
        lastHourKey = hourKey;
        lastHourRow = existing;
      }
    }
  };
  for (const record of kept) add(record);
  for (const record of heldItems) {
    if (record !== undefined) add(record);
  }
  const rows: ScanCacheRow[] = [...sums, ...hours];
  for (const { file, at } of starts) {
    const time = Math.trunc(at);
    rows.push({
      s: file.session,
      sub: file.subagent ? 1 : 0,
      dir: file.dir,
      day: utcDay(Math.floor(time / DAY_MS), time),
      start: 1,
    });
  }
  return rows;
};

/**
 * The provider's files in T3 Code's usage cache that this scan did not list, as rows per session,
 * file kind, day and model, plus one `start` row per Codex thread or Claude file. It decodes only
 * the records of the files it counts, one file at a time, and scans listed files' keys lazily only
 * when there are held keys to deduplicate. A record it cannot read gives no rows; a document of
 * another version or shape throws.
 */
export const reduceScanCache = (
  { bytes, index }: OpenedScanCache,
  options: ScanCacheOptions,
): ScanCacheRow[] => {
  const { version, models, entries } = index;
  if (!VERSIONS.includes(version)) throw new Error("not a T3 Code usage cache of a known version");
  if (!entries || !Array.isArray(models)) throw new Error("not a T3 Code usage cache");
  const modelNames = Array.from(models, (m) =>
    typeof m === "string" && !(options.provider === "claude" && m === SYNTHETIC) ? m : undefined,
  );
  const gone: Usage[][] = [];
  const listed: Records[] = [];

  // Reused per-file state so V8 compiles one monomorphic callback pair across all files.
  let currentFile!: CacheFile;
  let currentRecords!: Usage[];
  let sorted = true;
  let lastAt = -Infinity;
  const onFast = (
    at: number,
    modelIndex: number,
    u: number,
    c: number,
    w: number,
    o: number,
    rCount: number,
    kh: number,
    ks: number,
    ke: number,
    w1h: number,
    n: number,
  ) => {
    const model = modelNames[modelIndex];
    if (model === undefined || !(at >= FIRST_DAY_MS && at < AFTER_LAST_DAY_MS)) return;
    if (at < lastAt) sorted = false;
    lastAt = at;
    currentRecords.push({
      at,
      model,
      kh,
      ks,
      ke,
      key: undefined,
      u,
      c,
      w,
      w1h,
      o,
      r: rCount,
      n,
      rw: 0,
      a: 0,
      file: currentFile,
    });
  };
  const onFallback = (row: unknown) => {
    const record = decode(row, models, currentFile, options.provider);
    if (!record) return;
    if (record.at < lastAt) sorted = false;
    lastAt = record.at;
    currentRecords.push(record);
  };

  for (const entry of entries) {
    if (entry.provider !== options.provider) continue;
    const file = options.file(entry.path);
    if (!file) continue;
    if (options.native.has(file.id)) {
      if (entry.r && entry.r.end - entry.r.start > 2) listed.push(entry.r);
      if (entry.t && entry.t.end - entry.t.start > 2) listed.push(entry.t);
      continue;
    }
    currentFile = file;
    currentRecords = [];
    sorted = true;
    lastAt = -Infinity;
    if (entry.r) forEachRecord(bytes, entry.r, onFast, onFallback);
    if (entry.t) forEachRecord(bytes, entry.t, onFast, onFallback);
    if (currentRecords.length === 0) continue;
    if (!sorted) currentRecords.sort((a, b) => a.at - b.at);
    let previous: number | undefined;
    for (const record of currentRecords) {
      record.a = options.gap(previous, record.at);
      previous = record.at;
    }
    if (options.rewrites) {
      let minute: number | undefined;
      let model: string | undefined;
      for (const record of currentRecords) {
        const now = Math.floor(record.at / MINUTE_MS);
        const gap = minute === undefined ? -1 : now - minute;
        if (record.model === model && gap >= REWRITE_MINUTES[0] && gap < REWRITE_MINUTES[1]) {
          record.rw = Math.max(0, record.w - record.w1h);
        }
        minute = now;
        model = record.model;
      }
    }
    gone.push(currentRecords);
  }

  const { held, kept, starts } = countOnce(bytes, gone, options);
  if (held.alive > 0 && listed.length > 0) {
    const dropSpan = (hash: number, open: number, close: number, escaped: boolean) => {
      held.deleteSpan(bytes, hash, open, close, escaped);
    };
    for (const records of listed) {
      eachKeySpan(bytes, records, dropSpan);
      if (held.alive === 0) break;
    }
  }
  return sumRows(kept, held.items, starts, options);
};

/** T3 Code's usage cache, the newest version in its data folder. */
export const scanCachePath = (home: string) => ({
  dir: `${home}/userdata`,
  pattern: /^usage-scan-cache-v(\d+)\.json$/u,
});
