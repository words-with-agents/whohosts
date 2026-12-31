// Reads T3 Code's usage cache from its bytes, so that a scan parses only the records it counts. The
// cache is about 100 MB, and `JSON.parse` of it whole holds several times that as objects. One pass
// over the bytes finds where each `files` entry's provider and record arrays sit, validates the
// JSON grammar of skipped values without allocating them, and parses the root's small members.
// A reader then decodes only the gone files' records directly from bytes (keeping dedupe keys as
// `(hash, start, end)` spans without decoding strings, falling back per tuple to `JSON.parse` on
// a `\u` escape or non-compact tokens) and scans listed files' keys lazily only when needed.

/** An array of records: where it sits in the bytes. */
export interface Records {
  /** From the `[` to past the `]`. */
  readonly start: number;
  readonly end: number;
}

/** A `files` entry that is an object: its path, its provider when a string, and its record arrays. */
interface CacheEntry {
  readonly path: string;
  readonly provider: string | undefined;
  /** `r`, when an array. */
  readonly r: Records | undefined;
  /** `t`, when an array. */
  readonly t: Records | undefined;
}

/** The cache as far as the reducer reads it. */
export interface CacheIndex {
  readonly version: unknown;
  readonly models: unknown;
  /** In the order `JSON.parse` gives them; undefined when `files` is not an object. */
  readonly entries: readonly CacheEntry[] | undefined;
}

/**
 * Fast-path visitor for one compact record tuple decoded directly from bytes.
 * When `kh >= 0`, the dedupe key is the JSON string between the quotes at `ks - 1` and `ke`, which
 * may hold one-letter escapes, and `kh` is the 30-bit FNV-1a hash of the key it decodes to; when
 * `kh === -1`, the record has no dedupe key (`null`).
 */
export type RecordVisitor = (
  at: number,
  modelIndex: number,
  u: number,
  c: number,
  w: number,
  o: number,
  r: number,
  kh: number,
  ks: number,
  ke: number,
  w1h: number,
  n: number,
) => void;

/** Visitor for raw key spans scanned lazily from a listed file's records. */
export type KeySpanVisitor = (hash: number, openQuote: number, closeQuote: number) => void;

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const COMMA = 0x2c;
const COLON = 0x3a;
const OPEN_ARRAY = 0x5b;
const CLOSE_ARRAY = 0x5d;
const OPEN_OBJECT = 0x7b;
const CLOSE_OBJECT = 0x7d;

const SPACE = new Uint8Array(256);
for (const char of " \t\n\r") SPACE[char.charCodeAt(0)] = 1;

const fail = (): never => {
  throw new Error("not JSON");
};

const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

export const skipSpace = (bytes: Uint8Array, at: number) => {
  let code = bytes[at];
  while (code !== undefined && code <= 0x20 && SPACE[code]) {
    at += 1;
    code = bytes[at];
  }
  return at;
};

const digit = (byte: number) => byte >= 0x30 && byte <= 0x39;
const hex = (byte: number) => digit(byte) || ((byte | 0x20) >= 0x61 && (byte | 0x20) <= 0x66);

/** The byte each one-letter escape stands for, by its letter; -1 for `\u` and the rest. */
const ESCAPES = new Int16Array(256).fill(-1);
for (const [letter, byte] of [
  ['"', QUOTE],
  ["\\", BACKSLASH],
  ["/", 0x2f],
  ["b", 0x08],
  ["f", 0x0c],
  ["n", 0x0a],
  ["r", 0x0d],
  ["t", 0x09],
] as const) {
  ESCAPES[letter.charCodeAt(0)] = byte;
}

/**
 * Where the string that opens at `at` closes; throws on invalid escapes or raw control bytes.
 */
const stringEnd = (bytes: Uint8Array, at: number) => {
  const len = bytes.length;
  for (let index = at + 1; index < len; index += 1) {
    const code = bytes[index]!;
    if (code > QUOTE && code !== BACKSLASH) continue;
    if (code === QUOTE) return index;
    if (code === BACKSLASH) {
      index += 1;
      if (index >= len) fail();
      const escape = bytes[index]!;
      if (escape === 0x75) {
        if (index + 4 >= len) fail();
        if (
          !hex(bytes[index + 1]!) ||
          !hex(bytes[index + 2]!) ||
          !hex(bytes[index + 3]!) ||
          !hex(bytes[index + 4]!)
        ) {
          fail();
        }
        index += 4;
      } else if (ESCAPES[escape] === -1) {
        fail();
      }
    } else if (code < 0x20) {
      fail();
    }
  }
  return fail();
};

/** The string from the quote at `at` to the one at `close`, decoded. */
export const stringAt = (bytes: Uint8Array, at: number, close: number): string => {
  for (let index = at + 1; index < close; index += 1) {
    if (bytes[index] === BACKSLASH) {
      return JSON.parse(decoder.decode(bytes.subarray(at, close + 1))) as string; // A quoted string.
    }
  }
  return decoder.decode(bytes.subarray(at + 1, close));
};

// FNV-1a over a key's UTF-8 bytes, kept to 30 bits: a small integer a Set holds without boxing.
const FNV_OFFSET = 0x811c9dc5 | 0;
const FNV_PRIME = 0x01000193;
const HASH_MASK = 0x3fffffff;
export const ESCAPED_HASH = -1;

/** The hash `eachKey` computes for a key: FNV-1a over its UTF-8 bytes. */
export const keyHash = (key: string) => {
  let hash = FNV_OFFSET;
  const byte = (value: number) => {
    hash = Math.imul(hash ^ value, FNV_PRIME);
  };
  for (let index = 0; index < key.length; index += 1) {
    let code = key.charCodeAt(index);
    if (code < 0x80) {
      byte(code);
      continue;
    }
    const next = key.charCodeAt(index + 1);
    if (code >= 0xd800 && code < 0xdc00 && next >= 0xdc00 && next < 0xe000) {
      code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
      index += 1;
    } else if (code >= 0xd800 && code < 0xe000) code = 0xfffd;
    if (code < 0x800) {
      byte(0xc0 | (code >> 6));
    } else if (code < 0x10000) {
      byte(0xe0 | (code >> 12));
      byte(0x80 | ((code >> 6) & 0x3f));
    } else {
      byte(0xf0 | (code >> 18));
      byte(0x80 | ((code >> 12) & 0x3f));
      byte(0x80 | ((code >> 6) & 0x3f));
    }
    byte(0x80 | (code & 0x3f));
  }
  return hash & HASH_MASK;
};

let keyClose = 0;

/**
 * Hashes the JSON string opening at `at` over the UTF-8 bytes of the key it decodes to and records
 * its closing quote in `keyClose`; returns `ESCAPED_HASH` for `\u`.
 */
const hashKeyString = (bytes: Uint8Array, at: number): number => {
  let hash = FNV_OFFSET;
  const len = bytes.length;
  for (let close = at + 1; close < len; close += 1) {
    const code = bytes[close]!;
    if (code > QUOTE && code !== BACKSLASH) {
      hash = Math.imul(hash ^ code, FNV_PRIME);
      continue;
    }
    if (code === QUOTE) {
      keyClose = close;
      return hash & HASH_MASK;
    }
    if (code === BACKSLASH) return hashEscapedKey(bytes, at, close, hash);
    if (code < 0x20) return fail();
    hash = Math.imul(hash ^ code, FNV_PRIME);
  }
  return fail();
};

const hashEscapedKey = (bytes: Uint8Array, at: number, close: number, hash: number): number => {
  const len = bytes.length;
  for (; close < len; close += 1) {
    let code = bytes[close]!;
    if (code === QUOTE) {
      keyClose = close;
      return hash & HASH_MASK;
    }
    if (code < 0x20) return fail();
    if (code === BACKSLASH) {
      close += 1;
      if (close >= len) return fail();
      code = ESCAPES[bytes[close]!]!;
      if (code === -1) {
        keyClose = stringEnd(bytes, at);
        return ESCAPED_HASH;
      }
    }
    hash = Math.imul(hash ^ code, FNV_PRIME);
  }
  return fail();
};

/** The deepest nesting the pass follows; past it, a document is not one T3 writes. */
const MAX_DEPTH = 256;

/** The record index that holds its dedupe key. */
const KEY_INDEX = 8;

const numberFractionOrExp = (bytes: Uint8Array, at: number): number => {
  if (bytes[at] === 0x2e) {
    at += 1;
    let c = bytes[at]!;
    if (!(c >= 0x30 && c <= 0x39)) fail();
    do {
      at += 1;
      c = bytes[at]!;
    } while (c >= 0x30 && c <= 0x39);
  }
  const e = bytes[at];
  if (e === 0x65 || e === 0x45) {
    at += 1;
    let c = bytes[at]!;
    if (c === 0x2b || c === 0x2d) {
      at += 1;
      c = bytes[at]!;
    }
    if (!(c >= 0x30 && c <= 0x39)) fail();
    do {
      at += 1;
      c = bytes[at]!;
    } while (c >= 0x30 && c <= 0x39);
  }
  return at;
};

/** Validates one flat tuple array `[...]` starting at `at`, returning the index past `]`. */
const scanRecordTuple = (bytes: Uint8Array, at: number): number => {
  const len = bytes.length;
  at += 1;
  let code = bytes[at]!;
  if (code <= 0x20 && SPACE[code]) {
    at = skipSpace(bytes, at + 1);
    code = bytes[at]!;
  }
  if (code === CLOSE_ARRAY) return at + 1;
  for (;;) {
    if (code >= 0x31 && code <= 0x39) {
      at += 1;
      let c = bytes[at]!;
      while (c >= 0x30 && c <= 0x39) {
        at += 1;
        c = bytes[at]!;
      }
      if (c === COMMA) {
        at += 1;
        code = bytes[at]!;
        if (code <= 0x20 && SPACE[code]) {
          at = skipSpace(bytes, at + 1);
          code = bytes[at]!;
        }
        continue;
      }
      if (c === CLOSE_ARRAY) return at + 1;
      if (c === 0x2e || c === 0x65 || c === 0x45) at = numberFractionOrExp(bytes, at);
    } else if (code === 0x30) {
      at += 1;
      const c = bytes[at]!;
      if (c === COMMA) {
        at += 1;
        code = bytes[at]!;
        if (code <= 0x20 && SPACE[code]) {
          at = skipSpace(bytes, at + 1);
          code = bytes[at]!;
        }
        continue;
      }
      if (c === CLOSE_ARRAY) return at + 1;
      if (c === 0x2e || c === 0x65 || c === 0x45) at = numberFractionOrExp(bytes, at);
    } else if (code === QUOTE) {
      const start = at;
      at += 1;
      for (;;) {
        const b = bytes[at]!;
        if (b > QUOTE && b !== BACKSLASH) {
          at += 1;
          continue;
        }
        if (b === QUOTE) {
          at += 1;
          break;
        }
        at = stringEnd(bytes, start) + 1;
        break;
      }
    } else if (code === 0x6e) {
      if (bytes[at + 1] !== 0x75 || bytes[at + 2] !== 0x6c || bytes[at + 3] !== 0x6c) fail();
      at += 4;
    } else if (at < len) {
      at = valueEnd(bytes, at, 2);
    } else {
      fail();
    }
    let sep = bytes[at]!;
    if (sep === COMMA) {
      at += 1;
      code = bytes[at]!;
      if (code <= 0x20 && SPACE[code]) {
        at = skipSpace(bytes, at + 1);
        code = bytes[at]!;
      }
      continue;
    }
    if (sep === CLOSE_ARRAY) return at + 1;
    if (sep <= 0x20 && SPACE[sep]) {
      at = skipSpace(bytes, at + 1);
      sep = bytes[at]!;
      if (sep === COMMA) {
        at += 1;
        code = bytes[at]!;
        if (code <= 0x20 && SPACE[code]) {
          at = skipSpace(bytes, at + 1);
          code = bytes[at]!;
        }
        continue;
      }
      if (sep === CLOSE_ARRAY) return at + 1;
    }
    fail();
  }
};

/** Validates an `r` or `t` record array in one flat pass without indexing keys or allocating. */
const scanRecordsArray = (bytes: Uint8Array, at: number): number => {
  const len = bytes.length;
  at += 1;
  let outer = bytes[at]!;
  if (outer <= 0x20 && SPACE[outer]) {
    at = skipSpace(bytes, at + 1);
    outer = bytes[at]!;
  }
  if (outer === CLOSE_ARRAY) return at + 1;
  for (;;) {
    if (outer === OPEN_ARRAY) at = scanRecordTuple(bytes, at);
    else if (at < len) at = valueEnd(bytes, at, 1);
    else fail();
    outer = bytes[at]!;
    if (outer === COMMA) {
      at += 1;
      outer = bytes[at]!;
      if (outer <= 0x20 && SPACE[outer]) {
        at = skipSpace(bytes, at + 1);
        outer = bytes[at]!;
      }
      continue;
    }
    if (outer === CLOSE_ARRAY) return at + 1;
    if (outer <= 0x20 && SPACE[outer]) {
      at = skipSpace(bytes, at + 1);
      outer = bytes[at]!;
      if (outer === COMMA) {
        at += 1;
        outer = bytes[at]!;
        if (outer <= 0x20 && SPACE[outer]) {
          at = skipSpace(bytes, at + 1);
          outer = bytes[at]!;
        }
        continue;
      }
      if (outer === CLOSE_ARRAY) return at + 1;
    }
    fail();
  }
};

/** Where the array or object that opens at `at` ends. */
const nestedEnd = (bytes: Uint8Array, at: number, depth: number): number => {
  if (depth === MAX_DEPTH) fail();
  const object = bytes[at] === OPEN_OBJECT;
  const close = object ? CLOSE_OBJECT : CLOSE_ARRAY;
  at += 1;
  if (bytes[at]! <= 0x20) at = skipSpace(bytes, at);
  if (bytes[at] === close) return at + 1;
  for (;;) {
    if (object) {
      if (bytes[at] !== QUOTE) fail();
      at = stringEnd(bytes, at) + 1;
      if (bytes[at]! <= 0x20) at = skipSpace(bytes, at);
      if (bytes[at] !== COLON) fail();
      at += 1;
      if (bytes[at]! <= 0x20) at = skipSpace(bytes, at);
    }
    at = valueEnd(bytes, at, depth + 1);
    let sep = bytes[at]!;
    if (sep <= 0x20) {
      at = skipSpace(bytes, at);
      sep = bytes[at]!;
    }
    if (sep === close) return at + 1;
    if (sep !== COMMA) fail();
    at += 1;
    if (bytes[at]! <= 0x20) at = skipSpace(bytes, at);
  }
};

const numberEnd = (bytes: Uint8Array, at: number): number => {
  if (bytes[at] === 0x2d) at += 1;
  const first = bytes[at]!;
  if (!(first >= 0x30 && first <= 0x39)) fail();
  at += 1;
  if (first !== 0x30) {
    let c = bytes[at]!;
    while (c >= 0x30 && c <= 0x39) {
      at += 1;
      c = bytes[at]!;
    }
  }
  const next = bytes[at];
  if (next === 0x2e || next === 0x65 || next === 0x45) return numberFractionOrExp(bytes, at);
  return at;
};

/** Where the value that starts at `at` ends. */
export const valueEnd = (bytes: Uint8Array, at: number, depth = 0): number => {
  const code = bytes[at]!;
  if (code === QUOTE) return stringEnd(bytes, at) + 1;
  if (code >= 0x30 && code <= 0x39) return numberEnd(bytes, at);
  if (code === OPEN_ARRAY || code === OPEN_OBJECT) return nestedEnd(bytes, at, depth);
  if (code === 0x2d) return numberEnd(bytes, at);
  if (code === 0x6e) {
    if (bytes[at + 1] !== 0x75 || bytes[at + 2] !== 0x6c || bytes[at + 3] !== 0x6c) fail();
    return at + 4;
  }
  if (code === 0x74) {
    if (bytes[at + 1] !== 0x72 || bytes[at + 2] !== 0x75 || bytes[at + 3] !== 0x65) fail();
    return at + 4;
  }
  if (code === 0x66) {
    if (
      bytes[at + 1] !== 0x61 ||
      bytes[at + 2] !== 0x6c ||
      bytes[at + 3] !== 0x73 ||
      bytes[at + 4] !== 0x65
    ) {
      fail();
    }
    return at + 5;
  }
  return fail();
};

/**
 * Walks the object that opens at `at`, calling `member` with each key and where its value starts;
 * `member` returns where the value ends. Returns where the object ends.
 */
const members = (
  bytes: Uint8Array,
  at: number,
  member: (key: string, value: number) => number,
): number => {
  at += 1;
  if (bytes[at]! <= 0x20) at = skipSpace(bytes, at);
  if (bytes[at] === CLOSE_OBJECT) return at + 1;
  for (;;) {
    if (bytes[at] !== QUOTE) fail();
    const close = stringEnd(bytes, at);
    const key = stringAt(bytes, at, close);
    at = close + 1;
    if (bytes[at]! <= 0x20) at = skipSpace(bytes, at);
    if (bytes[at] !== COLON) fail();
    at += 1;
    if (bytes[at]! <= 0x20) at = skipSpace(bytes, at);
    at = member(key, at);
    if (bytes[at]! <= 0x20) at = skipSpace(bytes, at);
    if (bytes[at] === CLOSE_OBJECT) return at + 1;
    if (bytes[at] !== COMMA) fail();
    at += 1;
    if (bytes[at]! <= 0x20) at = skipSpace(bytes, at);
  }
};

const parseAt = (bytes: Uint8Array, start: number, end: number): unknown =>
  JSON.parse(decoder.decode(bytes.subarray(start, end)));

const readRecords = (bytes: Uint8Array, at: number): Records => ({
  start: at,
  end: scanRecordsArray(bytes, at),
});

const readEntry = (bytes: Uint8Array, at: number, path: string) => {
  let provider: string | undefined;
  let r: Records | undefined;
  let t: Records | undefined;
  const end = members(bytes, at, (key, value) => {
    const array = bytes[value] === OPEN_ARRAY;
    if (array && (key === "r" || key === "t")) {
      const records = readRecords(bytes, value);
      if (key === "r") r = records;
      else t = records;
      return records.end;
    }
    const close = valueEnd(bytes, value);
    if (key === "p") {
      provider = bytes[value] === QUOTE ? stringAt(bytes, value, close - 1) : undefined;
    } else if (key === "r") r = undefined;
    else if (key === "t") t = undefined;
    return close;
  });
  return { entry: { path, provider, r, t }, end };
};

/** The `files` object at `at`: its entries, a key given twice holding its first place and last value. */
const readFiles = (bytes: Uint8Array, at: number) => {
  const list: (CacheEntry | undefined)[] = [];
  const places = new Map<string, number>();
  const end = members(bytes, at, (path, value) => {
    let place = places.get(path);
    if (place === undefined) {
      place = list.length;
      places.set(path, place);
      list.push(undefined);
    }
    if (bytes[value] !== OPEN_OBJECT) {
      list[place] = undefined;
      return valueEnd(bytes, value);
    }
    const read = readEntry(bytes, value, path);
    list[place] = read.entry;
    return read.end;
  });
  return { entries: list.filter((entry) => entry !== undefined), end };
};

/**
 * Where a T3 Code usage cache's entries sit, validated without parsing the records or indexing
 * keys upfront; throws where the bytes are not one JSON object.
 */
export const indexScanCache = (bytes: Uint8Array): CacheIndex => {
  let version: unknown;
  let models: unknown;
  let entries: CacheEntry[] | undefined;
  let at = skipSpace(bytes, 0);
  if (bytes[at] !== OPEN_OBJECT) fail();
  at = members(bytes, at, (key, value) => {
    if (key === "files") {
      if (bytes[value] === OPEN_OBJECT) {
        const files = readFiles(bytes, value);
        entries = files.entries;
        return files.end;
      }
      entries = undefined;
      return valueEnd(bytes, value);
    }
    const end = valueEnd(bytes, value);
    if (key === "version") version = parseAt(bytes, value, end);
    else if (key === "models") models = parseAt(bytes, value, end);
    return end;
  });
  if (skipSpace(bytes, at) !== bytes.length) fail();
  return { version, models, entries };
};

/** The records, parsed. */
export const parseRecords = (bytes: Uint8Array, { start, end }: Records): unknown[] =>
  parseAt(bytes, start, end) as unknown[]; // The index found an array there.

/** Skips the rest of a validated flat tuple from `at` past its closing `]`. */
const skipRestOfTuple = (bytes: Uint8Array, at: number): number => {
  for (;;) {
    const b = bytes[at]!;
    if (b === CLOSE_ARRAY) return at + 1;
    if (b === QUOTE) {
      at += 1;
      for (;;) {
        const c = bytes[at]!;
        if (c > QUOTE && c !== BACKSLASH) {
          at += 1;
          continue;
        }
        if (c === QUOTE) {
          at += 1;
          break;
        }
        if (c === BACKSLASH) {
          at += 2;
          continue;
        }
        at += 1;
      }
      continue;
    }
    if (b === OPEN_ARRAY || b === OPEN_OBJECT) {
      at = nestedEnd(bytes, at, 2);
      continue;
    }
    at += 1;
  }
};

/** Scans one validated tuple `[...]` for its field-8 key string, returning the index past `]`. */
const scanTupleKeySpan = (bytes: Uint8Array, at: number, visit: KeySpanVisitor): number => {
  at += 1;
  let code = bytes[at]!;
  if (code <= 0x20 && SPACE[code]) {
    at = skipSpace(bytes, at + 1);
    code = bytes[at]!;
  }
  if (code === CLOSE_ARRAY) return at + 1;
  for (let field = 0; ;) {
    if (field === KEY_INDEX) {
      if (code === QUOTE) {
        const hash = hashKeyString(bytes, at);
        visit(hash, at, keyClose);
        return skipRestOfTuple(bytes, keyClose + 1);
      }
      return skipRestOfTuple(bytes, at);
    }
    if (code >= 0x30 && code <= 0x39) {
      at += 1;
      let c = bytes[at]!;
      while (c >= 0x30 && c <= 0x39) {
        at += 1;
        c = bytes[at]!;
      }
      if (c === COMMA) {
        at += 1;
        field += 1;
        code = bytes[at]!;
        if (code <= 0x20 && SPACE[code]) {
          at = skipSpace(bytes, at + 1);
          code = bytes[at]!;
        }
        continue;
      }
      if (c === CLOSE_ARRAY) return at + 1;
      if (c === 0x2e || c === 0x65 || c === 0x45) at = numberFractionOrExp(bytes, at);
    } else if (code === QUOTE) {
      at = stringEnd(bytes, at) + 1;
    } else if (code === 0x6e) {
      at += 4;
    } else {
      at = valueEnd(bytes, at, 2);
    }
    let sep = bytes[at]!;
    if (sep === COMMA) {
      at += 1;
      field += 1;
      code = bytes[at]!;
      if (code <= 0x20 && SPACE[code]) {
        at = skipSpace(bytes, at + 1);
        code = bytes[at]!;
      }
      continue;
    }
    if (sep === CLOSE_ARRAY) return at + 1;
    at = skipSpace(bytes, at + 1);
    sep = bytes[at]!;
    if (sep === COMMA) {
      at += 1;
      field += 1;
      code = bytes[at]!;
      if (code <= 0x20 && SPACE[code]) {
        at = skipSpace(bytes, at + 1);
        code = bytes[at]!;
      }
      continue;
    }
    return at + 1;
  }
};

/** Walks each element in a validated `records` array, calling `onTuple` on `[` elements. */
const walkRecordArray = (
  bytes: Uint8Array,
  { start, end }: Records,
  onTuple: (elemStart: number) => number,
) => {
  if (end - start <= 2) return;
  let at = start + 1;
  let outer = bytes[at]!;
  if (outer <= 0x20 && SPACE[outer]) {
    at = skipSpace(bytes, at + 1);
    outer = bytes[at]!;
  }
  if (outer === CLOSE_ARRAY) return;
  for (;;) {
    at = outer === OPEN_ARRAY ? onTuple(at) : valueEnd(bytes, at, 1);
    outer = bytes[at]!;
    if (outer === COMMA) {
      at += 1;
      outer = bytes[at]!;
      if (outer <= 0x20 && SPACE[outer]) {
        at = skipSpace(bytes, at + 1);
        outer = bytes[at]!;
      }
      continue;
    }
    if (outer === CLOSE_ARRAY) return;
    at = skipSpace(bytes, at + 1);
    outer = bytes[at]!;
    if (outer === COMMA) {
      at += 1;
      outer = bytes[at]!;
      if (outer <= 0x20 && SPACE[outer]) {
        at = skipSpace(bytes, at + 1);
        outer = bytes[at]!;
      }
      continue;
    }
    return;
  }
};

/** Lazily scans `records` and invokes `visit` with each field-8 key string's hash and byte span. */
export const eachKeySpan = (bytes: Uint8Array, records: Records, visit: KeySpanVisitor) => {
  walkRecordArray(bytes, records, (at) => scanTupleKeySpan(bytes, at, visit));
};

/**
 * Lazily scans `records` for field-8 dedupe keys whose hash `wanted` holds, calling `found` only
 * for matches (and keys written with a `\u` escape). Runs only on validated cache spans.
 */
export const eachKey = (
  bytes: Uint8Array,
  records: Records,
  wanted: ReadonlySet<number>,
  found: (key: string) => void,
) => {
  eachKeySpan(bytes, records, (hash, open, close) => {
    if (hash === ESCAPED_HASH || wanted.has(hash)) found(stringAt(bytes, open, close));
  });
};

// Fast-path byte decoder for compact record tuples: falls back per tuple to `JSON.parse` on a key
// with a `\u` escape, any other escaped string, scientific notation, negative/fractional counter,
// whitespace, or unexpected token.
// Scratch buffer holds parsed numeric fields [at, modelIndex, u, c, w, o, r, w1h, n].
const FAST_TUPLE = new Float64Array(9);

const isTupleDelim = (byte: number) => byte === COMMA || byte === CLOSE_ARRAY;

const isNullToken = (bytes: Uint8Array, p: number) =>
  bytes[p] === 0x6e &&
  bytes[p + 1] === 0x75 &&
  bytes[p + 2] === 0x6c &&
  bytes[p + 3] === 0x6c &&
  isTupleDelim(bytes[p + 4]!);

/** Reads a non-negative integer (<= `maxDigits`) into `FAST_TUPLE[slot]`, returning next index or -1. */
const readFastUint = (bytes: Uint8Array, p: number, maxDigits: number, slot: number): number => {
  const first = bytes[p]!;
  if (first === 0x30) {
    if (!isTupleDelim(bytes[p + 1]!)) return -1;
    FAST_TUPLE[slot] = 0;
    return p + 1;
  }
  if (first < 0x31 || first > 0x39) return -1;
  let value = first - 0x30;
  let i = p + 1;
  const limit = p + maxDigits;
  while (i < limit) {
    const c = bytes[i]!;
    if (c < 0x30 || c > 0x39) break;
    value = value * 10 + (c - 0x30);
    i += 1;
  }
  if (!isTupleDelim(bytes[i]!)) return -1;
  FAST_TUPLE[slot] = value;
  return i;
};

/** Reads a non-negative integer (<= 15 digits) or `null` (as 0) into `FAST_TUPLE[slot]`, returning next index or -1. */
const readFastCounter = (bytes: Uint8Array, p: number, slot: number): number => {
  if (isNullToken(bytes, p)) {
    FAST_TUPLE[slot] = 0;
    return p + 4;
  }
  return readFastUint(bytes, p, 15, slot);
};

/** Skips a compact ignored field (non-negative int/decimal, `null`, or unescaped string), returning next index or -1. */
const skipFastField = (bytes: Uint8Array, p: number): number => {
  const c = bytes[p]!;
  if (c >= 0x30 && c <= 0x39) {
    p += 1;
    while (bytes[p]! >= 0x30 && bytes[p]! <= 0x39) p += 1;
    if (bytes[p] === 0x2e) {
      p += 1;
      if (bytes[p]! < 0x30 || bytes[p]! > 0x39) return -1;
      while (bytes[p]! >= 0x30 && bytes[p]! <= 0x39) p += 1;
    }
    return isTupleDelim(bytes[p]!) ? p : -1;
  }
  if (isNullToken(bytes, p)) return p + 4;
  if (c === QUOTE) {
    p += 1;
    for (;;) {
      const b = bytes[p]!;
      if (b > QUOTE && b !== BACKSLASH) {
        p += 1;
        continue;
      }
      if (b === QUOTE) break;
      if (b === BACKSLASH || b < 0x20) return -1;
      p += 1;
    }
    return isTupleDelim(bytes[p + 1]!) ? p + 1 : -1;
  }
  return -1;
};

/** Decodes optional fields 11..14+ starting at the delimiter after field 10 (`speed`). */
const decodeOptionalTail = (bytes: Uint8Array, p: number): number => {
  FAST_TUPLE[7] = 0;
  FAST_TUPLE[8] = 1;
  if (bytes[p] !== COMMA) return p;
  p = skipFastField(bytes, p + 1); // Field 11 (`rateModelIndex`)
  if (p < 0 || bytes[p] !== COMMA) return p;
  p = skipFastField(bytes, p + 1); // Field 12 (`unresolvedServiceTierTurnId`)
  if (p < 0 || bytes[p] !== COMMA) return p;
  p = readFastCounter(bytes, p + 1, 7); // Field 13 (`cacheCreation1h`)
  if (p < 0 || bytes[p] !== COMMA) return p;
  p = readFastCounter(bytes, p + 1, 8); // Field 14 (`modelCalls`): explicit `null` -> 0
  if (p < 0) return -1;
  while (bytes[p] === COMMA) {
    p = skipFastField(bytes, p + 1);
    if (p < 0) return -1;
  }
  return p;
};

/** Decodes one compact tuple starting at `[` into `FAST_TUPLE`; returns past `]`, or -1 to bail to `JSON.parse`. */
const decodeFastTuple = (bytes: Uint8Array, elemStart: number, visit: RecordVisitor): number => {
  let p = readFastUint(bytes, elemStart + 1, 15, 0); // Field 0: at
  if (p < 0) return -1;
  if (bytes[p] === CLOSE_ARRAY) return p + 1;

  p = readFastUint(bytes, p + 1, 9, 1); // Field 1: modelIndex
  if (p < 0) return -1;
  if (bytes[p] === CLOSE_ARRAY) return p + 1;

  p = skipFastField(bytes, p + 1); // Field 2: sessionIndex
  if (p < 0) return -1;
  if (bytes[p] === CLOSE_ARRAY) return p + 1;

  // Fields 3..7: u, c, w, o, r
  for (let slot = 2; slot < 7; slot += 1) {
    p = readFastCounter(bytes, p + 1, slot);
    if (p < 0) return -1;
    if (bytes[p] === CLOSE_ARRAY) return p + 1;
  }

  // Field 8: key (`null` or a string hashed in-place, decoding its one-letter escapes)
  p += 1;
  let kh = -1;
  let ks = -1;
  let ke = -1;
  if (bytes[p] === QUOTE) {
    let hash = FNV_OFFSET;
    ks = p + 1;
    p = ks;
    for (;;) {
      const b = bytes[p]!;
      if (b > QUOTE && b !== BACKSLASH) {
        hash = Math.imul(hash ^ b, FNV_PRIME);
        p += 1;
        continue;
      }
      if (b === QUOTE) break;
      if (b === BACKSLASH) {
        hash = hashEscapedKey(bytes, ks - 1, p, hash);
        if (hash === ESCAPED_HASH) return -1;
        p = keyClose;
        break;
      }
      if (b < 0x20) return -1;
      hash = Math.imul(hash ^ b, FNV_PRIME);
      p += 1;
    }
    ke = p;
    p += 1;
    if (!isTupleDelim(bytes[p]!)) return -1;
    kh = hash & HASH_MASK;
  } else if (isNullToken(bytes, p)) {
    p += 4;
  } else return -1;
  if (bytes[p] === CLOSE_ARRAY) return p + 1;

  // Field 9 (reportedCostUsd) & Field 10 (speed, minimum tuple length = 11)
  p = skipFastField(bytes, p + 1);
  if (p < 0) return -1;
  if (bytes[p] === CLOSE_ARRAY) return p + 1;

  p = skipFastField(bytes, p + 1);
  if (p < 0) return -1;
  p = decodeOptionalTail(bytes, p);
  if (p < 0) return -1;

  visit(
    FAST_TUPLE[0]!,
    FAST_TUPLE[1]!,
    FAST_TUPLE[2]!,
    FAST_TUPLE[3]!,
    FAST_TUPLE[4]!,
    FAST_TUPLE[5]!,
    FAST_TUPLE[6]!,
    kh,
    ks,
    ke,
    FAST_TUPLE[7]!,
    FAST_TUPLE[8]!,
  );
  return p + 1;
};

/**
 * Decodes each tuple in `records` directly from `bytes`, falling back per tuple to `JSON.parse`
 * via `onFallback` whenever a tuple contains a key with a `\u` escape, another escaped string,
 * scientific notation, whitespace, or other non-compact tokens.
 */
export const forEachRecord = (
  bytes: Uint8Array,
  records: Records,
  onFast: RecordVisitor,
  onFallback: (row: unknown) => void,
) => {
  walkRecordArray(bytes, records, (at) => {
    const next = decodeFastTuple(bytes, at, onFast);
    if (next >= 0) return next;
    const elemEnd = valueEnd(bytes, at, 1);
    onFallback(parseAt(bytes, at, elemEnd));
    return elemEnd;
  });
};
