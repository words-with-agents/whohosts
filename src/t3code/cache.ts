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
// T3 keeps the same record layout from v17 to v22: each later version only makes T3 read some
// provider's files again (v18 and v21 Grok's, v19 Claude's), and root fields it adds next to these,
// such as `sources` and `coveredSince`, are skipped. Any other version throws, so that the store
// reading it is listed as unread rather than guessed at: v23 adds rows that point at another file.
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

type Counter = "u" | "c" | "w" | "w1h" | "rw" | "o" | "r" | "n";
type Sum = Pick<ScanCacheRow, "s" | "sub" | "dir" | "day" | "model"> &
  Record<Counter | "a", number>;

const REWRITE_MINUTES = [5, 60] as const;
const MINUTE_MS = 60_000;
// The first ten ISO characters form a UTC day only for four-digit years.
const FIRST_DAY_MS = Date.parse("0000-01-01");
const AFTER_LAST_DAY_MS = Date.UTC(10_000, 0, 1);
/** Claude Code's model for local placeholders that never reached the API; T3 drops them. */
const SYNTHETIC = "<synthetic>";
const EMPTY_I32 = new Int32Array(0);

const growFloat64 = (prev: Float64Array, nextCap: number): Float64Array => {
  const next = new Float64Array(nextCap);
  next.set(prev);
  return next;
};

const growInt32 = (prev: Int32Array, nextCap: number): Int32Array => {
  const next = new Int32Array(nextCap);
  next.set(prev);
  return next;
};

const bytesEqual = (bytes: Uint8Array, s1: number, e1: number, s2: number, e2: number): boolean => {
  const len = e1 - s1;
  if (len !== e2 - s2) return false;
  for (let i = 0; i < len; i += 1) {
    if (bytes[s1 + i] !== bytes[s2 + i]) return false;
  }
  return true;
};

/**
 * Structure-of-Arrays column store for decoded gone-file usage records. Stores numeric counters,
 * canonical model/file indices, and raw key byte spans in parallel TypedArrays, with a sparse map
 * for fallback or lazily decoded key strings.
 */
class RecordStore {
  cap: number;
  len = 0;
  at: Float64Array;
  u: Float64Array;
  c: Float64Array;
  w: Float64Array;
  w1h: Float64Array;
  o: Float64Array;
  r: Float64Array;
  n: Float64Array;
  rw: Float64Array;
  a: Float64Array;
  model: Int32Array;
  /** 30-bit FNV-1a hash of the dedupe key, or -1 when unkeyed. */
  kh: Int32Array;
  /** Byte span `[ks, ke)` in `bytes` for fast-path keys, as written, or -1 for fallback keys. */
  ks: Int32Array;
  ke: Int32Array;
  file: Int32Array;
  readonly fallbackKeys = new Map<number, string>();

  constructor(initialCap: number) {
    this.cap = initialCap;
    this.at = new Float64Array(initialCap);
    this.u = new Float64Array(initialCap);
    this.c = new Float64Array(initialCap);
    this.w = new Float64Array(initialCap);
    this.w1h = new Float64Array(initialCap);
    this.o = new Float64Array(initialCap);
    this.r = new Float64Array(initialCap);
    this.n = new Float64Array(initialCap);
    this.rw = new Float64Array(initialCap);
    this.a = new Float64Array(initialCap);
    this.model = new Int32Array(initialCap);
    this.kh = new Int32Array(initialCap);
    this.ks = new Int32Array(initialCap);
    this.ke = new Int32Array(initialCap);
    this.file = new Int32Array(initialCap);
  }

  grow() {
    const next = this.cap * 2;
    this.at = growFloat64(this.at, next);
    this.u = growFloat64(this.u, next);
    this.c = growFloat64(this.c, next);
    this.w = growFloat64(this.w, next);
    this.w1h = growFloat64(this.w1h, next);
    this.o = growFloat64(this.o, next);
    this.r = growFloat64(this.r, next);
    this.n = growFloat64(this.n, next);
    this.rw = growFloat64(this.rw, next);
    this.a = growFloat64(this.a, next);
    this.model = growInt32(this.model, next);
    this.kh = growInt32(this.kh, next);
    this.ks = growInt32(this.ks, next);
    this.ke = growInt32(this.ke, next);
    this.file = growInt32(this.file, next);
    this.cap = next;
  }

  keyStringOf(bytes: Uint8Array, idx: number): string {
    let key = this.fallbackKeys.get(idx);
    if (key === undefined) {
      key = stringAt(bytes, this.ks[idx]! - 1, this.ke[idx]!);
      this.fallbackKeys.set(idx, key);
    }
    return key;
  }
}

interface GoneFile {
  readonly start: number;
  readonly end: number;
  readonly firstAt: number;
  readonly firstIdx: number;
  readonly fileIdx: number;
  /** Time-sorted indices into `RecordStore` when the file's records were out of order, else null. */
  readonly order: Int32Array | null;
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
const VERSIONS: readonly unknown[] = [17, 18, 19, 20, 21, 22];

/**
 * The records of the files gone from this scan, each copy counted once: a keyed record merged into
 * its first copy, and an unkeyed one of a copied Codex thread only past the times an earlier file
 * of it holds it. With each file's first record, or each Codex thread's, which marks its start.
 */
const countOnce = (
  bytes: Uint8Array,
  store: RecordStore,
  files: readonly CacheFile[],
  goneFiles: GoneFile[],
  canonicalModels: readonly string[],
  keyedCount: number,
  provider: string,
) => {
  // The first copy of a key holds it, so the earliest file is where a copied request counts.
  goneFiles.sort((a, b) => a.firstAt - b.firstAt);
  const colAt = store.at;
  const colU = store.u;
  const colC = store.c;
  const colW = store.w;
  const colW1h = store.w1h;
  const colO = store.o;
  const colR = store.r;
  const colN = store.n;
  const colRw = store.rw;
  const colModel = store.model;
  const colKh = store.kh;
  const colKs = store.ks;
  const colKe = store.ke;

  let table = EMPTY_I32;
  let mask = 0;
  if (keyedCount > 0) {
    let tableCap = 1024;
    const minCap = keyedCount * 2;
    while (tableCap < minCap) tableCap *= 2;
    table = new Int32Array(tableCap);
    mask = tableCap - 1;
  }
  const heldItems = keyedCount > 0 ? new Int32Array(keyedCount) : EMPTY_I32;
  let heldLen = 0;
  let heldAlive = 0;
  const unkeyedCount = store.len - keyedCount;
  const kept = unkeyedCount > 0 ? new Int32Array(unkeyedCount) : EMPTY_I32;
  let keptLen = 0;

  const starts = new Map<CacheFile | string, number>();
  const copiedThreads = new Map<string, Map<string, number>>();
  const isCodex = provider === "codex";
  for (let fi = 0; fi < goneFiles.length; fi += 1) {
    const gf = goneFiles[fi]!;
    const file = files[gf.fileIdx]!;
    const id = isCodex ? file.session : file;
    if (!starts.has(id)) starts.set(id, gf.firstIdx);
    else if (typeof id === "string" && !copiedThreads.has(id)) copiedThreads.set(id, new Map());
  }

  const hasCopied = copiedThreads.size > 0;
  for (let fi = 0; fi < goneFiles.length; fi += 1) {
    const gf = goneFiles[fi]!;
    const maxOccurrences = hasCopied ? copiedThreads.get(files[gf.fileIdx]!.session) : undefined;
    const occurrences = maxOccurrences !== undefined ? new Map<string, number>() : undefined;
    const ord = gf.order;
    const len = ord === null ? gf.end - gf.start : ord.length;
    for (let k = 0; k < len; k += 1) {
      const idx = ord === null ? gf.start + k : ord[k]!;
      const hash = colKh[idx]!;
      if (hash < 0) {
        if (maxOccurrences !== undefined && occurrences !== undefined) {
          const signature = JSON.stringify([
            colAt[idx],
            canonicalModels[colModel[idx]!],
            colU[idx],
            colC[idx],
            colW[idx],
            colW1h[idx],
            colRw[idx],
            colO[idx],
            colR[idx],
            colN[idx],
          ]);
          const times = (occurrences.get(signature) ?? 0) + 1;
          occurrences.set(signature, times);
          if (times <= (maxOccurrences.get(signature) ?? 0)) continue;
          maxOccurrences.set(signature, times);
        }
        kept[keptLen] = idx;
        keptLen += 1;
        continue;
      }
      const ks = colKs[idx]!;
      const ke = colKe[idx]!;
      let slot = hash & mask;
      for (;;) {
        const entry = table[slot]!;
        if (entry === 0) {
          heldItems[heldLen] = idx;
          heldLen += 1;
          table[slot] = heldLen;
          heldAlive += 1;
          break;
        }
        const existing = heldItems[entry - 1]!;
        if (colKh[existing] === hash) {
          const eks = colKs[existing]!;
          // Equal bytes are one key; unequal ones may still spell the same key with other escapes.
          const match =
            (ks >= 0 && eks >= 0 && bytesEqual(bytes, eks, colKe[existing]!, ks, ke)) ||
            store.keyStringOf(bytes, existing) === store.keyStringOf(bytes, idx);
          if (match) {
            if (colU[idx]! > colU[existing]!) colU[existing] = colU[idx]!;
            if (colC[idx]! > colC[existing]!) colC[existing] = colC[idx]!;
            if (colW[idx]! > colW[existing]!) colW[existing] = colW[idx]!;
            if (colW1h[idx]! > colW1h[existing]!) colW1h[existing] = colW1h[idx]!;
            if (colO[idx]! > colO[existing]!) colO[existing] = colO[idx]!;
            if (colR[idx]! > colR[existing]!) colR[existing] = colR[idx]!;
            if (colN[idx]! > colN[existing]!) colN[existing] = colN[idx]!;
            break;
          }
        }
        slot = (slot + 1) & mask;
      }
    }
  }
  return { table, mask, heldItems, heldLen, heldAlive, kept, keptLen, starts: starts.values() };
};

/** Marks held keys also present in listed files as dropped (`-1` in `heldItems`). */
const dropListedKeys = (
  bytes: Uint8Array,
  store: RecordStore,
  listed: readonly Records[],
  table: Int32Array,
  mask: number,
  heldItems: Int32Array,
  heldAlive: number,
) => {
  const colKh = store.kh;
  const colKs = store.ks;
  const colKe = store.ke;
  let alive = heldAlive;
  const deleteString = (hash: number, key: string) => {
    let slot = hash & mask;
    for (;;) {
      const entry = table[slot]!;
      if (entry === 0) return;
      const existing = heldItems[entry - 1]!;
      if (existing >= 0 && colKh[existing] === hash && store.keyStringOf(bytes, existing) === key) {
        heldItems[entry - 1] = -1;
        alive -= 1;
        return;
      }
      slot = (slot + 1) & mask;
    }
  };
  const dropSpan = (hash: number, openQuote: number, closeQuote: number) => {
    if (hash === ESCAPED_HASH) {
      const decoded = stringAt(bytes, openQuote, closeQuote);
      deleteString(keyHash(decoded), decoded);
      return;
    }
    let slot = hash & mask;
    const start = openQuote + 1;
    let decoded: string | undefined;
    for (;;) {
      const entry = table[slot]!;
      if (entry === 0) return;
      const existing = heldItems[entry - 1]!;
      if (existing >= 0 && colKh[existing] === hash) {
        const eks = colKs[existing]!;
        const match =
          (eks >= 0 && bytesEqual(bytes, eks, colKe[existing]!, start, closeQuote)) ||
          (decoded ??= stringAt(bytes, openQuote, closeQuote)) ===
            store.keyStringOf(bytes, existing);
        if (match) {
          heldItems[entry - 1] = -1;
          alive -= 1;
          return;
        }
      }
      slot = (slot + 1) & mask;
    }
  };
  for (let i = 0; i < listed.length; i += 1) {
    eachKeySpan(bytes, listed[i]!, dropSpan);
    if (alive === 0) break;
  }
};

interface FilePlace {
  readonly sums: Map<number, Map<number, Sum>>;
  readonly hours: Map<number, Omit<ScanCacheRow, "n"> & { n: number }>;
}

/** `records` as rows per file place, UTC day and model, by hour when asked; and a row per start. */
const sumRows = (
  store: RecordStore,
  files: readonly CacheFile[],
  kept: Int32Array,
  keptLen: number,
  heldItems: Int32Array,
  heldLen: number,
  starts: Iterable<number>,
  canonicalModels: readonly string[],
  wantHours: boolean,
): ScanCacheRow[] => {
  // Records are summed per file place (session, kind and folder), then UTC day and model; each
  // part is looked up as a number, and each day string made once.
  const colAt = store.at;
  const colU = store.u;
  const colC = store.c;
  const colW = store.w;
  const colW1h = store.w1h;
  const colO = store.o;
  const colR = store.r;
  const colN = store.n;
  const colRw = store.rw;
  const colA = store.a;
  const colModel = store.model;
  const colFile = store.file;

  const days = new Map<number, Day>();
  const utcDay = (dayNumber: number, ms: number): Day => {
    let day = days.get(dayNumber);
    if (day === undefined) {
      day = new Date(ms).toISOString().slice(0, 10);
      days.set(dayNumber, day);
    }
    return day;
  };
  const placeByFileIdx: (FilePlace | undefined)[] = Array.from({ length: files.length });
  const byPlace = new Map<string, FilePlace>();
  const sums: Sum[] = [];
  const hours: (Omit<ScanCacheRow, "n"> & { n: number })[] = [];
  let lastFileIdx = -1;
  let lastPlace: FilePlace | undefined;
  let lastDayNumber = NaN;
  let lastDay: Day = "";
  let lastModels: Map<number, Sum> | undefined;
  let lastModelIdx = -1;
  let lastSum: Sum | undefined;
  let lastHourKey = NaN;
  let lastHourRow: (Omit<ScanCacheRow, "n"> & { n: number }) | undefined;

  const add = (idx: number) => {
    const fIdx = colFile[idx]!;
    const file = files[fIdx]!;
    let place: FilePlace;
    if (fIdx === lastFileIdx) {
      place = lastPlace!;
    } else {
      let existingPlace = placeByFileIdx[fIdx];
      if (!existingPlace) {
        const id = JSON.stringify([file.session, file.subagent, file.dir]);
        existingPlace = byPlace.get(id);
        if (!existingPlace) {
          existingPlace = { sums: new Map(), hours: new Map() };
          byPlace.set(id, existingPlace);
        }
        placeByFileIdx[fIdx] = existingPlace;
      }
      place = existingPlace;
      lastFileIdx = fIdx;
      lastPlace = place;
      lastDayNumber = NaN;
      lastModelIdx = -1;
      lastHourKey = NaN;
    }
    // Date truncates a fractional time toward zero.
    const time = Math.trunc(colAt[idx]!);
    const dayNumber = Math.floor(time / DAY_MS);
    let models: Map<number, Sum>;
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
      lastModelIdx = -1;
    }
    const mIdx = colModel[idx]!;
    let sum: Sum;
    if (mIdx === lastModelIdx) {
      sum = lastSum!;
    } else {
      let existingSum = models.get(mIdx);
      if (!existingSum) {
        existingSum = {
          s: file.session,
          sub: file.subagent ? 1 : 0,
          dir: file.dir,
          day,
          model: canonicalModels[mIdx]!,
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
        models.set(mIdx, existingSum);
        sums.push(existingSum);
      }
      sum = existingSum;
      lastModelIdx = mIdx;
      lastSum = sum;
    }
    sum.u += colU[idx]!;
    sum.c += colC[idx]!;
    sum.w += colW[idx]!;
    sum.w1h += colW1h[idx]!;
    sum.rw += colRw[idx]!;
    sum.o += colO[idx]!;
    sum.r += colR[idx]!;
    const nVal = colN[idx]!;
    sum.n += nVal;
    sum.a += colA[idx]!;
    if (wantHours && nVal > 0) {
      const hour = Math.floor((time - dayNumber * DAY_MS) / HOUR_MS);
      const hourKey = dayNumber * 24 + hour;
      if (hourKey === lastHourKey) {
        lastHourRow!.n += nVal;
      } else {
        let existing = place.hours.get(hourKey);
        if (existing) existing.n += nVal;
        else {
          existing = {
            s: file.session,
            sub: file.subagent ? 1 : 0,
            dir: file.dir,
            day,
            hour,
            n: nVal,
          };
          place.hours.set(hourKey, existing);
          hours.push(existing);
        }
        lastHourKey = hourKey;
        lastHourRow = existing;
      }
    }
  };
  for (let i = 0; i < keptLen; i += 1) add(kept[i]!);
  for (let i = 0; i < heldLen; i += 1) {
    const idx = heldItems[i]!;
    if (idx >= 0) add(idx);
  }
  const rows: ScanCacheRow[] = [...sums, ...hours];
  for (const startIdx of starts) {
    const file = files[colFile[startIdx]!]!;
    const time = Math.trunc(colAt[startIdx]!);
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

  const goneFileList: CacheFile[] = [];
  const goneR: (Records | undefined)[] = [];
  const goneT: (Records | undefined)[] = [];
  const listed: Records[] = [];
  let goneBytes = 0;
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    if (entry.provider !== options.provider) continue;
    const file = options.file(entry.path);
    if (!file) continue;
    if (options.native.has(file.id)) {
      if (entry.r && entry.r.end - entry.r.start > 2) listed.push(entry.r);
      if (entry.t && entry.t.end - entry.t.start > 2) listed.push(entry.t);
      continue;
    }
    const rLen = entry.r ? entry.r.end - entry.r.start : 0;
    const tLen = entry.t ? entry.t.end - entry.t.start : 0;
    if (rLen <= 2 && tLen <= 2) continue;
    goneFileList.push(file);
    goneR.push(rLen > 2 ? entry.r : undefined);
    goneT.push(tLen > 2 ? entry.t : undefined);
    goneBytes += rLen + tLen;
  }
  if (goneFileList.length === 0) return [];

  // Map every valid model index to a canonical model id so duplicate strings in `models` share one id.
  const canonicalModels: string[] = [];
  const modelToId = new Map<string, number>();
  const modelIdByIndex = new Int32Array(models.length);
  for (let i = 0; i < models.length; i += 1) {
    const m = models[i];
    if (typeof m === "string" && !(options.provider === "claude" && m === SYNTHETIC)) {
      let id = modelToId.get(m);
      if (id === undefined) {
        id = canonicalModels.length;
        canonicalModels.push(m);
        modelToId.set(m, id);
      }
      modelIdByIndex[i] = id;
    } else {
      modelIdByIndex[i] = -1;
    }
  }

  const initialCap = Math.min(Math.max(256, Math.ceil(goneBytes / 88)), 1_048_576);
  const store = new RecordStore(initialCap);
  const files: CacheFile[] = [];
  const goneFiles: GoneFile[] = [];

  // Reused per-file state so V8 compiles one monomorphic callback pair across all files.
  let currentFileIdx = 0;
  let sorted = true;
  let lastAt = -Infinity;
  let keyedCount = 0;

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
    const modelId = modelIdByIndex[modelIndex];
    if (modelId === undefined || modelId < 0 || !(at >= FIRST_DAY_MS && at < AFTER_LAST_DAY_MS)) {
      return;
    }
    if (store.len === store.cap) store.grow();
    if (at < lastAt) sorted = false;
    lastAt = at;
    const i = store.len;
    store.len = i + 1;
    if (kh >= 0) keyedCount += 1;
    store.at[i] = at;
    store.model[i] = modelId;
    store.kh[i] = kh;
    store.ks[i] = ks;
    store.ke[i] = ke;
    store.u[i] = u;
    store.c[i] = c;
    store.w[i] = w;
    store.w1h[i] = w1h;
    store.o[i] = o;
    store.r[i] = rCount;
    store.n[i] = n;
    store.rw[i] = 0;
    store.a[i] = 0;
    store.file[i] = currentFileIdx;
  };

  const onFallback = (row: unknown) => {
    if (!Array.isArray(row) || row.length < 11) return;
    const fields: readonly unknown[] = row;
    const [at, modelIndex, , u, c, w, o, r, key, , , , , w1h, calls] = fields;
    const model = typeof modelIndex === "number" ? models[modelIndex] : undefined;
    if (typeof at !== "number" || typeof model !== "string") return;
    if (!(at >= FIRST_DAY_MS && at < AFTER_LAST_DAY_MS)) return;
    const modelId = modelToId.get(model);
    if (modelId === undefined) return;
    if (store.len === store.cap) store.grow();
    if (at < lastAt) sorted = false;
    lastAt = at;
    const i = store.len;
    store.len = i + 1;
    const decodedKey = typeof key === "string" ? key : undefined;
    store.at[i] = at;
    store.model[i] = modelId;
    if (decodedKey === undefined) {
      store.kh[i] = -1;
    } else {
      store.kh[i] = keyHash(decodedKey);
      store.fallbackKeys.set(i, decodedKey);
      keyedCount += 1;
    }
    store.ks[i] = -1;
    store.ke[i] = -1;
    store.u[i] = count(u);
    store.c[i] = count(c);
    store.w[i] = count(w);
    store.w1h[i] = count(w1h);
    store.o[i] = count(o);
    store.r[i] = count(r);
    store.n[i] = calls === undefined ? 1 : count(calls);
    store.rw[i] = 0;
    store.a[i] = 0;
    store.file[i] = currentFileIdx;
  };

  for (let ei = 0; ei < goneFileList.length; ei += 1) {
    currentFileIdx = files.length;
    files.push(goneFileList[ei]!);
    const start = store.len;
    sorted = true;
    lastAt = -Infinity;
    const rRecs = goneR[ei];
    const tRecs = goneT[ei];
    if (rRecs) forEachRecord(bytes, rRecs, onFast, onFallback);
    if (tRecs) forEachRecord(bytes, tRecs, onFast, onFallback);
    const end = store.len;
    if (end === start) {
      files.pop();
      continue;
    }
    const colAt = store.at;
    const colA = store.a;
    const colModel = store.model;
    const colW = store.w;
    const colW1h = store.w1h;
    const colRw = store.rw;
    if (!sorted) {
      const len = end - start;
      const order = new Int32Array(len);
      for (let k = 0; k < len; k += 1) order[k] = start + k;
      order.sort((a, b) => colAt[a]! - colAt[b]!);
      let previous: number | undefined;
      for (let k = 0; k < len; k += 1) {
        const idx = order[k]!;
        const at = colAt[idx]!;
        colA[idx] = options.gap(previous, at);
        previous = at;
      }
      if (options.rewrites) {
        let minute: number | undefined;
        let model = -1;
        for (let k = 0; k < len; k += 1) {
          const idx = order[k]!;
          const now = Math.floor(colAt[idx]! / MINUTE_MS);
          const gap = minute === undefined ? -1 : now - minute;
          const m = colModel[idx]!;
          if (m === model && gap >= REWRITE_MINUTES[0] && gap < REWRITE_MINUTES[1]) {
            const diff = colW[idx]! - colW1h[idx]!;
            colRw[idx] = diff > 0 ? diff : 0;
          }
          minute = now;
          model = m;
        }
      }
      const firstIdx = order[0]!;
      goneFiles.push({
        start,
        end,
        firstAt: colAt[firstIdx]!,
        firstIdx,
        fileIdx: currentFileIdx,
        order,
      });
    } else {
      let previous: number | undefined;
      for (let idx = start; idx < end; idx += 1) {
        const at = colAt[idx]!;
        colA[idx] = options.gap(previous, at);
        previous = at;
      }
      if (options.rewrites) {
        let minute: number | undefined;
        let model = -1;
        for (let idx = start; idx < end; idx += 1) {
          const now = Math.floor(colAt[idx]! / MINUTE_MS);
          const gap = minute === undefined ? -1 : now - minute;
          const m = colModel[idx]!;
          if (m === model && gap >= REWRITE_MINUTES[0] && gap < REWRITE_MINUTES[1]) {
            const diff = colW[idx]! - colW1h[idx]!;
            colRw[idx] = diff > 0 ? diff : 0;
          }
          minute = now;
          model = m;
        }
      }
      goneFiles.push({
        start,
        end,
        firstAt: colAt[start]!,
        firstIdx: start,
        fileIdx: currentFileIdx,
        order: null,
      });
    }
  }

  if (goneFiles.length === 0) return [];
  const { table, mask, heldItems, heldLen, heldAlive, kept, keptLen, starts } = countOnce(
    bytes,
    store,
    files,
    goneFiles,
    canonicalModels,
    keyedCount,
    options.provider,
  );
  if (heldAlive > 0 && listed.length > 0) {
    dropListedKeys(bytes, store, listed, table, mask, heldItems, heldAlive);
  }
  return sumRows(
    store,
    files,
    kept,
    keptLen,
    heldItems,
    heldLen,
    starts,
    canonicalModels,
    Boolean(options.hours),
  );
};

/** T3 Code's usage cache, the newest version in its data folder. */
export const scanCachePath = (home: string) => ({
  dir: `${home}/userdata`,
  pattern: /^usage-scan-cache-v(\d+)\.json$/u,
});
