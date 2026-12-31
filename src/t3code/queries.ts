import { cachedColumns, type ScanCacheRow } from "./cache.ts";

// The SQL that reads T3 Code's state database (`stateDb`) and the bind parameters it takes
// (`$since`, `$scanCache`, `$native`, `$github`, optional `$hasCache`). Provider ids are T3's own;
// `providers` maps them to agent host ids.

/** T3's provider ids that are agent hosts under another id. */
export const providers: Readonly<Record<string, string>> = {
  claudeAgent: "claude-code",
  codex: "codex",
  grok: "grok",
  copilot: "copilot",
  opencode: "opencode",
  cursor: "cursor",
  gemini: "gemini",
  pi: "pi",
  kiro: "kiro",
};

/** The providers whose sessions the agent keeps in its own files. */
const NATIVE = ["claudeAgent", "codex", "grok", "copilot", "opencode", "pi"];
/** T3's provider for Claude Code, whose sessions it keeps after their transcripts are gone. */
const CLAUDE = "claudeAgent";
const NATIVE_LIST = NATIVE.map((provider) => `'${provider}'`).join(", ");

const SUBAGENT_PARENT_ID = `(CASE WHEN coalesce(json_extract(t.payload_json, '$.lineage.relationshipToParent'), 'subagent') = 'subagent'
  THEN json_extract(t.payload_json, '$.lineage.parentThreadId') END)`;
const THREAD = `json_extract(t.payload_json, '$.modelSelection.model') AS model,
  coalesce(json_extract(t.payload_json, '$.worktreePath'), p.workspace_root) AS cwd,
  ${SUBAGENT_PARENT_ID} IS NOT NULL AS subagent`;
const USAGE = (field: string) => `json_extract(pt.payload_json, '$.turnTokenUsage.${field}')`;

export const nativeId = (alias: string) =>
  `json_extract(${alias}.payload_json, '$.nativeThreadRef.nativeId')`;
/** T3's provider column is an instance ID; older records can omit the driver. */
const providerDriver = (alias: string) =>
  `coalesce(json_extract(${alias}.payload_json, '$.nativeThreadRef.driver'),
    json_extract(${alias}.payload_json, '$.driver'), ${alias}.provider)`;
export const isPiProvider = (alias: string) => `(${providerDriver(alias)} = 'pi')`;
const NATIVE_ID = nativeId("pth");

/**
 * The Claude session each T3 thread's runtime last resumed, which can be one no provider thread
 * names: `id`, with the T3 `thread_id` and the runtime's payload.
 */
export const RESUMED_SESSIONS = `SELECT json_extract(resume_cursor_json, '$.resume') AS id, thread_id,
  runtime_payload_json
FROM provider_session_runtime
WHERE provider_name = '${CLAUDE}' AND json_valid(resume_cursor_json)`;

/** How Claude Code names a project's folder under `projects/`: every other character is `-`. */
const FOLDER = (path: string) =>
  ["/", ".", "_", " "].reduce((sql, char) => `replace(${sql}, '${char}', '-')`, path);

const USAGE_SHARED_CTES = `pth_parsed AS MATERIALIZED (SELECT pth.provider_thread_id, pth.thread_id,
  pth.provider, ${providerDriver("pth")} AS driver, ${NATIVE_ID} AS native_id,
  json_extract(pth.payload_json, '$.createdAt') AS pth_created
FROM orchestration_v2_projection_provider_threads pth
WHERE pth.provider NOT IN ('codex', 'grok', 'copilot', 'opencode')
  OR pth.payload_json GLOB '*"pi"*' OR pth.payload_json GLOB '*\\u*'),
pi_thread_keys AS MATERIALIZED (SELECT DISTINCT thread_id, provider
FROM pth_parsed WHERE driver = 'pi'),
parent_claude AS MATERIALIZED (SELECT thread_id, native_id FROM (
  SELECT thread_id, native_id,
    row_number() OVER (PARTITION BY thread_id ORDER BY pth_created DESC, provider_thread_id DESC) AS rn
  FROM pth_parsed WHERE provider = '${CLAUDE}' AND native_id IS NOT NULL
) WHERE rn = 1),
compactions_by_pth AS MATERIALIZED (SELECT ti.thread_id, ti.provider_thread_id, count(*) AS n
FROM orchestration_v2_projection_turn_items ti
WHERE ti.type = 'compaction'
  -- Redundant: repeating T3's partial index condition lets SQLite scan that smaller index.
  AND ti.type NOT IN ('command_execution', 'reasoning', 'file_change', 'file_search', 'web_search', 'dynamic_tool')
GROUP BY ti.thread_id, ti.provider_thread_id),
non_pi_compactions AS MATERIALIZED (SELECT cp.thread_id, sum(cp.n) AS n
FROM compactions_by_pth cp
WHERE cp.provider_thread_id IS NULL
  OR cp.provider_thread_id NOT IN (
    SELECT provider_thread_id FROM pth_parsed
    WHERE driver = 'pi' AND provider_thread_id IS NOT NULL
  )
GROUP BY cp.thread_id),
non_native_threads AS MATERIALIZED (SELECT t.thread_id, t.default_provider, t.created_at,
  json_extract(t.payload_json, '$.modelSelection.model') AS model,
  coalesce(json_extract(t.payload_json, '$.worktreePath'), p.workspace_root) AS cwd,
  ${SUBAGENT_PARENT_ID} AS parent_id
FROM orchestration_v2_projection_threads t
LEFT JOIN projection_projects p ON p.project_id = t.project_id
WHERE t.default_provider NOT IN (${NATIVE_LIST}))`;

// The scan cache's rows for the Claude sessions no listed transcript counts (`cache.ts`).
// The Claude provider threads whose transcript this scan did not list, with their T3 thread's
// project and lineage. `known` supplies metadata for cache-backed sessions, and `gone_sessions`
// supplies the sessions SQLite alone fills in. Use the T3 thread's model only for its current provider.
const CLAUDE_CTES = `${USAGE_SHARED_CTES},
cached AS MATERIALIZED (SELECT ${cachedColumns(["s", "sub", "dir", "day", "start", "model", "u", "c", "w", "w1h", "rw", "o", "r", "n", "hour", "a"])}
FROM json_each($scanCache)),
claude AS MATERIALIZED (SELECT pth.native_id AS id, pth.provider_thread_id, pth.thread_id, pth.provider,
  pth.native_id IN (SELECT s FROM cached WHERE sub = 0) AS has_main_cache,
  coalesce(pth.pth_created, t.created_at) AS created,
  CASE WHEN t.default_provider = pth.provider
    THEN json_extract(t.payload_json, '$.modelSelection.model') END AS model,
  coalesce(json_extract(t.payload_json, '$.worktreePath'), p.workspace_root) AS cwd,
  ${SUBAGENT_PARENT_ID} IS NOT NULL AS subagent,
  coalesce(pc.native_id, pth.native_id) AS usageThreadId
FROM pth_parsed pth
JOIN orchestration_v2_projection_threads t ON t.thread_id = pth.thread_id
LEFT JOIN projection_projects p ON p.project_id = t.project_id
LEFT JOIN parent_claude pc ON pc.thread_id = ${SUBAGENT_PARENT_ID}
WHERE pth.provider = '${CLAUDE}' AND pth.native_id IS NOT NULL
  AND pth.native_id NOT IN (SELECT value FROM json_each($native))),
gone_sessions AS (SELECT g.*,
  row_number() OVER (PARTITION BY g.id ORDER BY g.created, g.provider_thread_id) AS first_row,
  sum(coalesce(cp.n, 0)) OVER (PARTITION BY g.id ORDER BY g.created, g.provider_thread_id
    ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) AS compactions
FROM claude g
LEFT JOIN compactions_by_pth cp ON cp.thread_id = g.thread_id
  AND cp.provider_thread_id = g.provider_thread_id
WHERE NOT g.has_main_cache),
known AS MATERIALIZED (SELECT c.id, min(c.cwd) AS cwd, max(c.subagent) AS subagent,
  min(CASE WHEN c.usageThreadId != c.id THEN c.usageThreadId END) AS parentNativeId,
  sum(coalesce(cp.n, 0)) AS compactions
FROM claude c
LEFT JOIN compactions_by_pth cp ON cp.thread_id = c.thread_id
  AND cp.provider_thread_id = c.provider_thread_id
WHERE c.id IN (SELECT s FROM cached) GROUP BY c.id),
resumed AS MATERIALIZED (SELECT id, min(json_extract(runtime_payload_json, '$.cwd')) AS cwd
FROM (${RESUMED_SESSIONS} AND json_valid(runtime_payload_json))
WHERE EXISTS (SELECT 1 FROM cached)
GROUP BY 1),
folders AS MATERIALIZED (SELECT ${FOLDER("root")} AS dir, min(root) AS cwd
FROM (SELECT workspace_root AS root FROM projection_projects WHERE workspace_root IS NOT NULL
  UNION ALL SELECT json_extract(payload_json, '$.worktreePath') FROM orchestration_v2_projection_threads)
WHERE root IS NOT NULL AND EXISTS (SELECT 1 FROM cached) GROUP BY 1),
filled AS (SELECT x.*, k.id IS NOT NULL OR r.id IS NOT NULL AS driven,
  coalesce(k.cwd, r.cwd, f.cwd) AS cwd,
  x.sub OR coalesce(k.subagent, 0) AS subagent, k.compactions,
  coalesce(k.parentNativeId, x.s) AS usageThreadId
FROM cached x LEFT JOIN known k ON k.id = x.s LEFT JOIN resumed r ON r.id = x.s
LEFT JOIN folders f ON f.dir = x.dir
WHERE x.day >= substr($since, 1, 10))`;

// CROSS JOIN keeps the threads as the outer loop, so SQLite filters them by provider first and
// reaches each one's turns through their index by thread.
export const usageQuery = `WITH ${CLAUDE_CTES}
SELECT 'turn' AS kind, pth.provider AS provider,
  coalesce(pt.completed_at, pt.started_at) AS at,
  t.model AS model, t.cwd AS cwd, t.parent_id IS NOT NULL AS subagent,
  ${USAGE("inputTokens")} AS input, ${USAGE("cachedInputTokens")} AS cacheRead,
  ${USAGE("cacheCreationTokens")} AS cacheWrite, ${USAGE("outputTokens")} AS output,
  ${USAGE("reasoningTokens")} AS reasoning, NULL AS compactions, NULL AS cacheWrite1h,
  NULL AS cacheRewrite, NULL AS requests, 1 AS driven,
  pt.started_at AS startedAt, pt.completed_at AS completedAt, pt.status AS status, NULL AS hour,
  NULL AS active, coalesce(t.parent_id, t.thread_id) AS threadId
FROM non_native_threads t
CROSS JOIN orchestration_v2_projection_provider_turns pt ON pt.thread_id = t.thread_id
JOIN pth_parsed pth ON pth.provider_thread_id = pt.provider_thread_id
WHERE pth.provider NOT IN (${NATIVE_LIST})
  AND pth.driver != 'pi'
  AND coalesce(pt.completed_at, pt.started_at) >= $since
UNION ALL
SELECT 'thread', t.default_provider, t.created_at, t.model, t.cwd, t.parent_id IS NOT NULL,
  NULL, NULL, NULL, NULL, NULL,
  coalesce(npc.n, 0), NULL, NULL, NULL, 1, NULL, NULL, NULL, NULL, NULL,
  NULL
FROM non_native_threads t
LEFT JOIN pi_thread_keys pik ON pik.thread_id = t.thread_id AND pik.provider = t.default_provider
LEFT JOIN non_pi_compactions npc ON npc.thread_id = t.thread_id
WHERE t.created_at >= $since AND pik.thread_id IS NULL
UNION ALL
SELECT CASE WHEN g.has_main_cache THEN 'activity' ELSE 'turn' END,
  g.provider, coalesce(pt.completed_at, pt.started_at), g.model, g.cwd, g.subagent,
  ${["inputTokens", "cachedInputTokens", "cacheCreationTokens", "outputTokens", "reasoningTokens"].map((field) => `CASE WHEN NOT g.has_main_cache THEN ${USAGE(field)} END`).join(", ")},
  NULL, NULL, NULL, NULL, 1, pt.started_at, pt.completed_at, pt.status, NULL, NULL, g.usageThreadId
FROM claude g
CROSS JOIN orchestration_v2_projection_provider_turns pt ON pt.provider_thread_id = g.provider_thread_id
WHERE coalesce(pt.completed_at, pt.started_at) >= $since
UNION ALL
SELECT 'thread', g.provider, g.created, g.model, g.cwd, g.subagent, NULL, NULL, NULL, NULL, NULL,
  g.compactions, NULL, NULL, NULL, 1, NULL, NULL, NULL, NULL, NULL, NULL
FROM gone_sessions g
WHERE g.first_row = 1 AND g.created >= $since
UNION ALL
SELECT CASE WHEN start THEN 'thread' WHEN hour IS NOT NULL THEN 'hour' ELSE 'cached' END,
  '${CLAUDE}', day, model, cwd, subagent,
  u, c, w, o, r, CASE WHEN start AND NOT sub THEN compactions END, w1h, rw, n, driven, NULL, NULL, NULL, hour, a,
  usageThreadId
FROM filled`;

/**
 * Base usage query without `$scanCache`: binds `$since`, `$native`, and optional `$hasCache` (`0`
 * skips `meta_known`, `meta_resumed`, and `meta_folder` when the scan cache is empty; `1` or
 * unbound/`NULL` includes them). Returns non-native usage rows plus compact Claude turn/session
 * and metadata rows (`meta_claude_turn`, `meta_gone`, `meta_known`, `meta_resumed`, `meta_folder`)
 * for `joinUsage` to join with reduced scan-cache rows in JavaScript without passing `$scanCache`
 * through SQLite `json_each`.
 */
export const usageBaseQuery = `WITH ${USAGE_SHARED_CTES},
claude_base AS MATERIALIZED (SELECT pth.native_id AS id, pth.provider_thread_id, pth.thread_id,
  pth.provider, coalesce(pth.pth_created, t.created_at) AS created,
  CASE WHEN t.default_provider = pth.provider
    THEN json_extract(t.payload_json, '$.modelSelection.model') END AS model,
  coalesce(json_extract(t.payload_json, '$.worktreePath'), p.workspace_root) AS cwd,
  ${SUBAGENT_PARENT_ID} IS NOT NULL AS subagent,
  coalesce(pc.native_id, pth.native_id) AS usageThreadId,
  coalesce(cp.n, 0) AS compactions
FROM pth_parsed pth
JOIN orchestration_v2_projection_threads t ON t.thread_id = pth.thread_id
LEFT JOIN projection_projects p ON p.project_id = t.project_id
LEFT JOIN parent_claude pc ON pc.thread_id = ${SUBAGENT_PARENT_ID}
LEFT JOIN compactions_by_pth cp ON cp.thread_id = pth.thread_id
  AND cp.provider_thread_id = pth.provider_thread_id
WHERE pth.provider = '${CLAUDE}' AND pth.native_id IS NOT NULL
  AND pth.native_id NOT IN (SELECT value FROM json_each($native)))
SELECT 'turn' AS kind, pth.provider AS provider,
  coalesce(pt.completed_at, pt.started_at) AS at,
  t.model AS model, t.cwd AS cwd, t.parent_id IS NOT NULL AS subagent,
  ${USAGE("inputTokens")} AS input, ${USAGE("cachedInputTokens")} AS cacheRead,
  ${USAGE("cacheCreationTokens")} AS cacheWrite, ${USAGE("outputTokens")} AS output,
  ${USAGE("reasoningTokens")} AS reasoning, NULL AS compactions,
  pt.started_at AS startedAt, pt.completed_at AS completedAt, pt.status AS status,
  coalesce(t.parent_id, t.thread_id) AS threadId, NULL AS metaKey
FROM non_native_threads t
CROSS JOIN orchestration_v2_projection_provider_turns pt ON pt.thread_id = t.thread_id
JOIN pth_parsed pth ON pth.provider_thread_id = pt.provider_thread_id
WHERE pth.provider NOT IN (${NATIVE_LIST})
  AND pth.driver != 'pi'
  AND coalesce(pt.completed_at, pt.started_at) >= $since
UNION ALL
SELECT 'thread', t.default_provider, t.created_at, t.model, t.cwd, t.parent_id IS NOT NULL,
  NULL, NULL, NULL, NULL, NULL, coalesce(npc.n, 0), NULL, NULL, NULL, NULL, NULL
FROM non_native_threads t
LEFT JOIN pi_thread_keys pik ON pik.thread_id = t.thread_id AND pik.provider = t.default_provider
LEFT JOIN non_pi_compactions npc ON npc.thread_id = t.thread_id
WHERE t.created_at >= $since AND pik.thread_id IS NULL
UNION ALL
SELECT 'meta_claude_turn', g.provider, coalesce(pt.completed_at, pt.started_at),
  g.model, g.cwd, g.subagent,
  ${USAGE("inputTokens")}, ${USAGE("cachedInputTokens")}, ${USAGE("cacheCreationTokens")},
  ${USAGE("outputTokens")}, ${USAGE("reasoningTokens")}, NULL,
  pt.started_at, pt.completed_at, pt.status, g.usageThreadId, g.id
FROM claude_base g
CROSS JOIN orchestration_v2_projection_provider_turns pt ON pt.provider_thread_id = g.provider_thread_id
WHERE coalesce(pt.completed_at, pt.started_at) >= $since
UNION ALL
SELECT 'meta_gone', g.provider, g.created, g.model, g.cwd, g.subagent,
  NULL, NULL, NULL, NULL, NULL, g.total_compactions, NULL, NULL, NULL, NULL, g.id
FROM (SELECT c.*,
  row_number() OVER (PARTITION BY c.id ORDER BY c.created, c.provider_thread_id) AS first_row,
  sum(c.compactions) OVER (PARTITION BY c.id ORDER BY c.created, c.provider_thread_id
    ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) AS total_compactions
FROM claude_base c) g
WHERE g.first_row = 1 AND g.created >= $since
UNION ALL
SELECT 'meta_known', NULL, NULL, NULL, min(c.cwd), max(c.subagent),
  NULL, NULL, NULL, NULL, NULL, sum(c.compactions), NULL, NULL, NULL,
  min(CASE WHEN c.usageThreadId != c.id THEN c.usageThreadId END), c.id
FROM claude_base c
WHERE coalesce($hasCache, 1) = 1
GROUP BY c.id
UNION ALL
SELECT 'meta_resumed', NULL, NULL, NULL, min(json_extract(runtime_payload_json, '$.cwd')), NULL,
  NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, id
FROM (${RESUMED_SESSIONS} AND json_valid(runtime_payload_json))
WHERE coalesce($hasCache, 1) = 1 AND id IS NOT NULL
GROUP BY id
UNION ALL
SELECT 'meta_folder', NULL, NULL, NULL, min(root), NULL,
  NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ${FOLDER("root")}
FROM (SELECT workspace_root AS root FROM projection_projects WHERE workspace_root IS NOT NULL
  UNION ALL SELECT json_extract(payload_json, '$.worktreePath') FROM orchestration_v2_projection_threads)
WHERE coalesce($hasCache, 1) = 1 AND root IS NOT NULL
GROUP BY ${FOLDER("root")}`;

interface KnownClaude {
  readonly cwd: string | null;
  readonly subagent: number;
  readonly parentNativeId: string | null;
  readonly compactions: number;
}

const scalar = (value: unknown): string | number | null =>
  typeof value === "string" || typeof value === "number" ? value : null;

/**
 * Joins rows returned by `usageBaseQuery` with reduced scan-cache rows (`reduceScanCache`) in
 * JavaScript, producing the same multiset of usage rows as `usageQuery`.
 */
export const joinUsage = (
  rows: readonly Readonly<Record<string, unknown>>[],
  sinceMs: number,
  scanCacheRows: unknown,
): Record<string, string | number | null>[] => {
  // SAFETY: scanCacheRows comes from reduceScanCache (or is absent/null), and field reads below guard runtime types via typeof/scalar.
  const cacheRows: readonly ScanCacheRow[] = Array.isArray(scanCacheRows)
    ? (scanCacheRows as readonly ScanCacheRow[])
    : [];
  const sinceDay = new Date(sinceMs).toISOString().slice(0, 10);
  const hasMainCache = new Set<string>();
  for (let i = 0; i < cacheRows.length; i += 1) {
    const row = cacheRows[i]!;
    if (row.sub === 0 && typeof row.s === "string") hasMainCache.add(row.s);
  }

  const out: Record<string, string | number | null>[] = [];
  const known = new Map<string, KnownClaude>();
  const resumed = new Map<string, string | null>();
  const folders = new Map<string, string | null>();

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    const kind = row.kind;
    if (kind === "turn" || kind === "thread") {
      out.push({
        kind,
        provider: scalar(row.provider),
        at: scalar(row.at),
        model: scalar(row.model),
        cwd: scalar(row.cwd),
        subagent: scalar(row.subagent),
        input: scalar(row.input),
        cacheRead: scalar(row.cacheRead),
        cacheWrite: scalar(row.cacheWrite),
        output: scalar(row.output),
        reasoning: scalar(row.reasoning),
        compactions: scalar(row.compactions),
        cacheWrite1h: null,
        cacheRewrite: null,
        requests: null,
        driven: 1,
        startedAt: scalar(row.startedAt),
        completedAt: scalar(row.completedAt),
        status: scalar(row.status),
        hour: null,
        active: null,
        threadId: scalar(row.threadId),
      });
    } else if (kind === "meta_claude_turn") {
      const cached = typeof row.metaKey === "string" && hasMainCache.has(row.metaKey);
      out.push({
        kind: cached ? "activity" : "turn",
        provider: scalar(row.provider),
        at: scalar(row.at),
        model: scalar(row.model),
        cwd: scalar(row.cwd),
        subagent: scalar(row.subagent),
        input: cached ? null : scalar(row.input),
        cacheRead: cached ? null : scalar(row.cacheRead),
        cacheWrite: cached ? null : scalar(row.cacheWrite),
        output: cached ? null : scalar(row.output),
        reasoning: cached ? null : scalar(row.reasoning),
        compactions: null,
        cacheWrite1h: null,
        cacheRewrite: null,
        requests: null,
        driven: 1,
        startedAt: scalar(row.startedAt),
        completedAt: scalar(row.completedAt),
        status: scalar(row.status),
        hour: null,
        active: null,
        threadId: scalar(row.threadId),
      });
    } else if (kind === "meta_gone") {
      if (typeof row.metaKey === "string" && hasMainCache.has(row.metaKey)) continue;
      out.push({
        kind: "thread",
        provider: scalar(row.provider),
        at: scalar(row.at),
        model: scalar(row.model),
        cwd: scalar(row.cwd),
        subagent: scalar(row.subagent),
        input: null,
        cacheRead: null,
        cacheWrite: null,
        output: null,
        reasoning: null,
        compactions: scalar(row.compactions),
        cacheWrite1h: null,
        cacheRewrite: null,
        requests: null,
        driven: 1,
        startedAt: null,
        completedAt: null,
        status: null,
        hour: null,
        active: null,
        threadId: null,
      });
    } else if (kind === "meta_known") {
      if (typeof row.metaKey !== "string") continue;
      known.set(row.metaKey, {
        cwd: typeof row.cwd === "string" ? row.cwd : null,
        subagent: typeof row.subagent === "number" ? row.subagent : 0,
        parentNativeId: typeof row.threadId === "string" ? row.threadId : null,
        compactions: typeof row.compactions === "number" ? row.compactions : 0,
      });
    } else if (kind === "meta_resumed") {
      if (typeof row.metaKey !== "string") continue;
      resumed.set(row.metaKey, typeof row.cwd === "string" ? row.cwd : null);
    } else if (kind === "meta_folder") {
      if (typeof row.metaKey !== "string") continue;
      folders.set(row.metaKey, typeof row.cwd === "string" ? row.cwd : null);
    }
  }

  for (let i = 0; i < cacheRows.length; i += 1) {
    const row = cacheRows[i]!;
    if (typeof row.day !== "string" || row.day < sinceDay) continue;
    const knownMeta = known.get(row.s);
    const hasResumed = resumed.has(row.s);
    const resumedCwd = hasResumed ? resumed.get(row.s)! : null;
    const folderCwd = folders.get(row.dir) ?? null;
    const driven = knownMeta !== undefined || hasResumed ? 1 : 0;
    const cwd = knownMeta?.cwd ?? resumedCwd ?? folderCwd;
    const subagent = row.sub || (knownMeta?.subagent ?? 0) ? 1 : 0;
    out.push({
      kind: row.start ? "thread" : row.hour != null ? "hour" : "cached",
      provider: CLAUDE,
      at: row.day,
      model: row.model ?? null,
      cwd,
      subagent,
      input: row.u ?? null,
      cacheRead: row.c ?? null,
      cacheWrite: row.w ?? null,
      output: row.o ?? null,
      reasoning: row.r ?? null,
      compactions: row.start && !row.sub ? (knownMeta?.compactions ?? null) : null,
      cacheWrite1h: row.w1h ?? null,
      cacheRewrite: row.rw ?? null,
      requests: row.n ?? null,
      driven,
      startedAt: null,
      completedAt: null,
      status: null,
      hour: row.hour ?? null,
      active: row.a ?? null,
      threadId: knownMeta?.parentNativeId ?? row.s,
    });
  }

  return out;
};

const piTurnFile = `coalesce(${nativeId("pt")}, pth.file)`;
export const PI_REFS = `pi_threads AS MATERIALIZED (
 SELECT pth.provider_thread_id AS id, pth.thread_id AS app, pth.provider, ${NATIVE_ID} AS file,
   json_extract(pth.payload_json, '$.createdAt') AS created
 FROM orchestration_v2_projection_provider_threads pth
 WHERE (pth.provider = 'pi' OR pth.payload_json GLOB '*"pi"*' OR pth.payload_json GLOB '*\\u*')
   AND ${isPiProvider("pth")}
), pi_refs AS MATERIALIZED (
 SELECT pth.id, pth.app, pth.file FROM pi_threads pth
 WHERE pth.file IS NOT NULL OR NOT EXISTS (
   SELECT 1 FROM orchestration_v2_projection_provider_turns pt WHERE pt.provider_thread_id = pth.id)
 UNION
 SELECT pth.id, pth.app, ${piTurnFile}
 FROM pi_threads pth CROSS JOIN orchestration_v2_projection_provider_turns pt
   ON pt.provider_thread_id = pth.id
)`;

const PI_USAGE_FIELDS = [
  "inputTokens",
  "cachedInputTokens",
  "cacheCreationTokens",
  "outputTokens",
  "reasoningTokens",
] as const;

export const piSessionsQuery = `WITH ${PI_REFS}, metadata AS MATERIALIZED (
 SELECT t.thread_id AS app, t.default_provider, t.created_at, ${THREAD}
 FROM orchestration_v2_projection_threads t
 LEFT JOIN projection_projects p ON p.project_id = t.project_id
 WHERE t.thread_id IN (SELECT app FROM pi_threads) OR t.default_provider = 'pi'
), pi_ref_counts AS MATERIALIZED (
 SELECT id, count(*) AS n FROM pi_refs GROUP BY id
), pi_compactions AS MATERIALIZED (
 SELECT pth.app, pth.id,
   coalesce(${nativeId("owner")}, ${nativeId("ti")}) AS compaction_file,
   count(*) AS n
 FROM pi_threads pth
 CROSS JOIN orchestration_v2_projection_turn_items ti
   ON ti.thread_id = pth.app AND ti.provider_thread_id = pth.id
 LEFT JOIN orchestration_v2_projection_provider_turns owner
   ON owner.provider_turn_id = ti.provider_turn_id AND owner.provider_thread_id = pth.id
 WHERE +ti.type = 'compaction'
 GROUP BY pth.app, pth.id, compaction_file
)
SELECT 'thread' AS kind, m.app AS app, ref.file AS file, m.model, m.cwd, m.subagent,
  coalesce(pth.created, m.created_at) AS at,
  coalesce(cf.n, 0) + coalesce(cu.n, 0) AS compactions,
  NULL AS startedAt, NULL AS completedAt, NULL AS status, NULL AS input, NULL AS cacheRead,
  NULL AS cacheWrite, NULL AS output, NULL AS reasoning, $since AS since, ref.id AS providerThread
FROM metadata m LEFT JOIN pi_refs ref ON ref.app = m.app
LEFT JOIN pi_threads pth ON pth.id = ref.id
LEFT JOIN pi_ref_counts rc ON rc.id = ref.id
LEFT JOIN pi_compactions cf ON cf.app = m.app AND cf.id = ref.id AND cf.compaction_file = ref.file
LEFT JOIN pi_compactions cu
  ON cu.app = m.app AND cu.id = ref.id AND cu.compaction_file IS NULL AND rc.n = 1
WHERE ref.id IS NOT NULL OR m.default_provider = 'pi'
UNION ALL
SELECT 'turn', app, file, model, cwd, subagent, at,
  NULL, startedAt, completedAt, status,
  ${PI_USAGE_FIELDS.map((field) => `json_extract(u_b, '$.${field}')`).join(", ")},
  NULL, id
FROM (
  SELECT pth.app, ${piTurnFile} AS file,
    coalesce(json_extract(pt.payload_json, '$.model'), json_extract(pt.payload_json, '$.modelSelection.model'),
      CASE WHEN m.default_provider = pth.provider THEN m.model END) AS model,
    m.cwd, m.subagent, coalesce(pt.completed_at, pt.started_at) AS at,
    pt.started_at AS startedAt, pt.completed_at AS completedAt, pt.status, pth.id,
    CASE WHEN json_type(pt.payload_json, '$.turnTokenUsage') = 'object'
      THEN jsonb_extract(pt.payload_json, '$.turnTokenUsage')
      WHEN json_type(pt.payload_json, '$.tokenUsage') = 'object'
      THEN jsonb_extract(pt.payload_json, '$.tokenUsage') END AS u_b
  FROM pi_threads pth CROSS JOIN orchestration_v2_projection_provider_turns pt
    ON pt.provider_thread_id = pth.id
  JOIN metadata m ON m.app = pth.app
  WHERE coalesce(pt.completed_at, pt.started_at) >= $since
  LIMIT -1 OFFSET 0
)
ORDER BY at, app, file`;

/**
 * The sessions a harness keeps of its own, each with the T3 thread (`app`) it is a provider thread
 * of: a Claude Code or Codex provider thread by the session id its transcript names (`id`), a Pi
 * one by the session file T3 records. A T3 thread holds several provider threads after a provider
 * switch, so it has a row for each. Reads `pi_refs`, so `PI_REFS` comes first in the WITH.
 */
export const NATIVE_THREADS = `native_threads AS (
 SELECT ${providerDriver("pth")} AS provider, ${NATIVE_ID} AS id, pth.thread_id AS app
 FROM orchestration_v2_projection_provider_threads pth
 WHERE ${providerDriver("pth")} IN ('${CLAUDE}', 'codex')
   AND ${NATIVE_ID} IS NOT NULL
 UNION
 SELECT 'pi', ref.file, ref.app FROM pi_refs ref WHERE ref.file IS NOT NULL
)`;

/**
 * Native session refs without the empty-Pi `NOT EXISTS` branch (`PI_REFS` keeps that branch for
 * `piSessionsQuery`, while `titlesQuery` and `lineageQuery` only emit rows with non-null files).
 */
const NATIVE_PTH_CTES = `pth_parsed AS MATERIALIZED (
 SELECT pth.provider_thread_id AS id, pth.thread_id AS app, pth.provider,
   ${providerDriver("pth")} AS driver, ${NATIVE_ID} AS native_id
 FROM orchestration_v2_projection_provider_threads pth
), pi_threads AS MATERIALIZED (
 SELECT id, app, provider, native_id AS file FROM pth_parsed WHERE driver = 'pi'
), pi_refs_non_null AS MATERIALIZED (
 SELECT pth.id, pth.app, pth.file FROM pi_threads pth WHERE pth.file IS NOT NULL
 UNION
 SELECT pth.id, pth.app, ${piTurnFile}
 FROM pi_threads pth CROSS JOIN orchestration_v2_projection_provider_turns pt
   ON pt.provider_thread_id = pth.id
 WHERE ${piTurnFile} IS NOT NULL
), native_threads AS (
 SELECT DISTINCT driver AS provider, native_id AS id, app
 FROM pth_parsed
 WHERE driver IN ('${CLAUDE}', 'codex') AND native_id IS NOT NULL
 UNION ALL
 SELECT DISTINCT 'pi', ref.file, ref.app FROM pi_refs_non_null ref
)`;

// Each T3 thread's title, for the thread its harness keeps: a native session's by the id
// `NATIVE_THREADS` gives it, any other by T3's own thread id, as the usage above keys it. Each
// provider thread of a T3 thread gets the title. The latest thread updated wins where two name the
// same session.
export const titlesQuery = `WITH ${NATIVE_PTH_CTES},
pi_thread_keys AS MATERIALIZED (
 SELECT DISTINCT app AS thread_id, provider FROM pi_threads
)
SELECT n.provider AS provider, n.id AS id, t.title AS title, t.updated_at AS at
FROM native_threads n
CROSS JOIN orchestration_v2_projection_threads t ON t.thread_id = n.app
WHERE t.title IS NOT NULL
UNION ALL
SELECT t.default_provider, t.thread_id, t.title, t.updated_at
FROM orchestration_v2_projection_threads t
LEFT JOIN pi_thread_keys pik ON pik.thread_id = t.thread_id AND pik.provider = t.default_provider
WHERE t.default_provider NOT IN (${NATIVE_LIST}) AND t.title IS NOT NULL AND pik.thread_id IS NULL
  AND ${SUBAGENT_PARENT_ID} IS NULL
ORDER BY at, id`;

const LINEAGE = (field: string) => `json_extract(t.payload_json, '$.lineage.${field}')`;
const LINEAGE_COLUMNS = `t.thread_id AS thread, t.title AS title, t.updated_at AS at,
  ${LINEAGE("parentThreadId")} AS opener, ${LINEAGE("relationshipToParent")} AS relation`;

// Each session's T3 thread and the thread that opened it, as T3's lineage says: the sessions
// `NATIVE_THREADS` names, then the Claude session a runtime last resumed where no provider thread
// names it. A session a provider thread names comes after one only a runtime resumed, and a thread
// updated later after an earlier one, so the last row of a session is the one to keep.
export const lineageQuery = `WITH ${NATIVE_PTH_CTES}
SELECT n.provider AS provider, n.id AS id, 1 AS named, ${LINEAGE_COLUMNS}
FROM native_threads n
CROSS JOIN orchestration_v2_projection_threads t ON t.thread_id = n.app
UNION ALL
SELECT '${CLAUDE}', r.id, 0, ${LINEAGE_COLUMNS}
FROM (${RESUMED_SESSIONS}) r
CROSS JOIN orchestration_v2_projection_threads t ON t.thread_id = r.thread_id
WHERE r.id IS NOT NULL
ORDER BY named, at, id`;

const FIELD = (name: string, path: string) => `json_extract(pr_b, '$.${path}') AS ${name}`;

const PR_FIELDS = [
  ["host", "host"],
  ["repo", "repository"],
  ["number", "number"],
  ["source", "source"],
  ["linked", "linkedAt"],
  ["state", "snapshot.state"],
  ["synced", "snapshot.syncedAt"],
  ["merged", "snapshot.mergedAt"],
  ["closed", "snapshot.closedAt"],
  ["author", "snapshot.author.login"],
]
  .map(([name, path]) => FIELD(name!, path!))
  .join(",\n  ");

// Every link of a pull request to a thread; the first link and the latest copy of each; the author
// most of them name; and the filter that keeps the machine's own, opened before they were linked.
// `LIMIT -1 OFFSET 0` keeps the inner select a streaming co-routine so `jsonb(pr.value)` runs once
// per PR without materializing every PR payload into a second temp B-tree.
const LINKS = `WITH links AS MATERIALIZED (SELECT thread, provider, model, origin, started,
  ${PR_FIELDS}
FROM (SELECT t.thread, t.provider, t.model, t.origin, t.started,
  CASE WHEN pr.type = 'object' THEN jsonb(pr.value) END AS pr_b
FROM (SELECT thread_id AS thread, default_provider AS provider,
  json_extract(payload_json, '$.modelSelection.model') AS model,
  json_extract(payload_json, '$.historyOrigin') AS origin, created_at AS started,
  jsonb_extract(payload_json, '$.pullRequests') AS prs
  FROM orchestration_v2_projection_threads LIMIT -1 OFFSET 0) t, json_each(t.prs) pr
WHERE typeof(t.prs) = 'blob' AND json_array_length(t.prs) > 0
LIMIT -1 OFFSET 0)),
first AS (SELECT *, row_number() OVER (PARTITION BY host, repo, number ORDER BY linked) AS n FROM links),
latest AS MATERIALIZED (SELECT *, row_number() OVER (PARTITION BY host, repo, number ORDER BY synced DESC) AS n FROM links),
me AS (SELECT author FROM latest WHERE n = 1 AND author IS NOT NULL
  GROUP BY author ORDER BY count(*) DESC LIMIT 1)`;
const OWN = `f.n = 1 AND f.source IS NOT 'manual'
  AND (l.author IS NULL OR l.author = (SELECT author FROM me))
  AND NOT coalesce(l.state IN ('merged', 'closed') AND f.linked > coalesce(l.merged, l.closed), 0)`;
const LATEST = "l.host IS f.host AND l.repo IS f.repo AND l.number IS f.number AND l.n = 1";

// Prefer the files recorded by the linking run. Without that evidence, only a sole file across
// the eligible provider threads is safe; the mutable provider-thread payload may name a replacement.
const PI_PULL_FILE = `(WITH eligible AS (
  SELECT id FROM pi_threads_rel WHERE app = p.thread AND provider = p.instance
    AND (p.provider_thread IS NULL OR id = p.provider_thread)
), historical AS (
  SELECT pt.native_id AS file
  FROM pi_attempts_rel attempt
  JOIN pi_turns_rel pt ON pt.run_attempt_id = attempt.attempt_id
  WHERE attempt.run_id = p.run_id AND pt.provider_thread_id IN (SELECT id FROM eligible)
)
SELECT CASE WHEN count(file) = 0 THEN (
    SELECT CASE WHEN count(DISTINCT file) = 1 THEN max(file) END
    FROM eligible CROSS JOIN pi_refs_rel ON pi_refs_rel.id = eligible.id
  ) WHEN count(DISTINCT file) = 1 AND count(file) = count(*) THEN max(file) END
FROM historical)`;

/**
 * The pull requests the store counts, one row each. `github` is materialized so SQLite indexes it
 * once, rather than reading `$github` again for every pull request. GitHub's `createdAt` has whole
 * seconds, so it is compared with the thread's start by the second. `runs_rel` keeps only what
 * picks the linking run; `linking` then reads that one run's payload by primary key.
 */
export const pullsQuery = `${LINKS},
github AS MATERIALIZED (SELECT json_extract(value, '$.k') AS k, json_extract(value, '$.s') AS s,
  json_extract(value, '$.c') AS c, json_extract(value, '$.m') AS m,
  json_extract(value, '$.n') AS commits, json_extract(value, '$.a') AS after,
  json_extract(value, '$.t') AS checked
FROM json_each($github)),
pull_candidates AS MATERIALIZED (SELECT f.thread, f.provider, f.model, f.origin, f.repo,
  coalesce(g.c, f.linked) AS opened, f.linked,
  coalesce(l.state, 'open') AS t3, l.merged AS t3merged, g.s, g.m, g.commits, g.after,
  g.s IS NOT NULL AND (l.synced IS NULL OR julianday(g.checked) >= julianday(l.synced)) AS newer,
  max(coalesce(julianday(l.synced), 0), coalesce(julianday(g.checked), 0)) AS seen
FROM first f JOIN latest l ON ${LATEST}
LEFT JOIN github g ON f.host = 'github.com' AND g.k = f.repo || '#' || f.number
WHERE ${OWN} AND f.linked >= $since
  AND (g.c IS NULL OR unixepoch(g.c) >= unixepoch(f.started))),
pull_threads AS MATERIALIZED (SELECT DISTINCT thread FROM pull_candidates),
runs_rel AS MATERIALIZED (SELECT r.run_id, r.thread_id, r.ordinal,
  julianday(json_extract(r.payload_json, '$.startedAt')) AS started_jd
FROM pull_threads pt
CROSS JOIN orchestration_v2_projection_runs r ON r.thread_id = pt.thread),
pulls AS MATERIALIZED (SELECT c.*,
  (SELECT r.run_id FROM runs_rel r WHERE r.thread_id = c.thread
    AND r.started_jd <= julianday(c.linked)
    ORDER BY r.started_jd DESC, r.ordinal DESC
    LIMIT 1) AS run,
  EXISTS (SELECT 1 FROM runs_rel r WHERE r.thread_id = c.thread) AS ran
FROM pull_candidates c),
pth_rel AS MATERIALIZED (SELECT pth.provider_thread_id AS id, pth.thread_id AS app, pth.provider,
  ${providerDriver("pth")} AS driver, ${NATIVE_ID} AS native_id
FROM pull_threads pt
CROSS JOIN orchestration_v2_projection_provider_threads pth ON pth.thread_id = pt.thread),
pi_threads_rel AS MATERIALIZED (SELECT id, app, provider, native_id AS file
FROM pth_rel WHERE driver = 'pi'),
pi_turns_rel AS MATERIALIZED (SELECT pt.provider_thread_id, pt.run_attempt_id, ${nativeId("pt")} AS native_id
FROM pi_threads_rel pth
CROSS JOIN orchestration_v2_projection_provider_turns pt ON pt.provider_thread_id = pth.id),
pi_refs_rel AS MATERIALIZED (
  SELECT pth.id, pth.file FROM pi_threads_rel pth WHERE pth.file IS NOT NULL
  UNION
  SELECT pth.id, coalesce(pt.native_id, pth.file)
  FROM pi_threads_rel pth JOIN pi_turns_rel pt ON pt.provider_thread_id = pth.id
  WHERE coalesce(pt.native_id, pth.file) IS NOT NULL
),
linking AS MATERIALIZED (SELECT p.*, r.run_id,
  json_extract(r.payload_json, '$.modelSelection.model') AS run_model,
  coalesce(r.provider, p.provider) AS instance,
  json_extract(r.payload_json, '$.providerThreadId') AS provider_thread
FROM pulls p LEFT JOIN orchestration_v2_projection_runs r ON r.run_id = p.run),
classified AS MATERIALIZED (SELECT l.*, CASE WHEN EXISTS (
  SELECT 1 FROM pth_rel pth
  WHERE pth.app = l.thread AND pth.provider = l.instance AND pth.driver = 'pi'
    AND (l.provider_thread IS NULL OR pth.id = l.provider_thread)
) THEN 'pi' ELSE l.instance END AS harness_provider FROM linking l),
pi_attempts_rel AS MATERIALIZED (SELECT a.attempt_id, a.run_id
FROM (SELECT DISTINCT run_id FROM classified WHERE harness_provider = 'pi' AND run_id IS NOT NULL) pr
CROSS JOIN orchestration_v2_projection_run_attempts a ON a.run_id = pr.run_id)
SELECT p.harness_provider AS provider,
  CASE WHEN p.run_id IS NOT NULL THEN p.run_model
    WHEN p.origin IS NOT NULL THEN (SELECT json_extract(e.payload_json, '$.modelSelection.model')
      FROM orchestration_events e WHERE e.aggregate_kind = 'thread' AND e.stream_id = p.thread
        AND e.event_type = 'thread.created' ORDER BY e.sequence LIMIT 1)
    WHEN NOT p.ran THEN p.model END AS model, p.repo, p.opened,
  CASE WHEN p.newer THEN p.s ELSE p.t3 END AS state,
  CASE WHEN p.newer THEN p.m ELSE p.t3merged END AS merged,
  CASE WHEN p.newer THEN p.s ELSE p.t3 END = 'open' AND julianday('now') - p.seen > 7 AS stale,
  CASE WHEN p.newer OR p.s = p.t3 THEN p.commits END AS commits,
  CASE WHEN p.newer OR p.s = p.t3 THEN p.after END AS after,
  p.linked, CASE WHEN p.harness_provider = 'pi' THEN ${PI_PULL_FILE}
    WHEN p.harness_provider NOT IN ('claudeAgent', 'codex') THEN p.thread
    WHEN p.provider_thread IS NOT NULL
    THEN (SELECT pth.native_id FROM pth_rel pth
      WHERE pth.app = p.thread AND pth.provider = p.instance AND pth.id = p.provider_thread)
    ELSE (SELECT CASE WHEN count(DISTINCT pth.native_id) = 1 THEN max(pth.native_id) END
      FROM pth_rel pth
      WHERE pth.app = p.thread AND pth.provider = p.instance AND pth.native_id IS NOT NULL) END AS native
FROM classified p`;

/**
 * The GitHub pull requests the store counts, as `owner/repo`, number, and T3's last state and when
 * T3 saw it, for `loadsheet usage --github` to ask GitHub about. Binds no parameter. Uses its own
 * lean `links` CTE that parses each thread payload once via `jsonb_extract` and skips thread
 * metadata fields only `pullsQuery` reads, while keeping identical window ordering for NULLs.
 */
export const pullKeysQuery = `WITH links AS MATERIALIZED (SELECT
  ${PR_FIELDS}
FROM (SELECT CASE WHEN pr.type = 'object' THEN jsonb(pr.value) END AS pr_b
FROM (SELECT jsonb_extract(payload_json, '$.pullRequests') AS prs
  FROM orchestration_v2_projection_threads LIMIT -1 OFFSET 0) t,
  json_each(t.prs) pr
WHERE typeof(t.prs) = 'blob' AND json_array_length(t.prs) > 0
LIMIT -1 OFFSET 0)),
first AS (SELECT host, repo, number, source, linked FROM (
  SELECT host, repo, number, source, linked,
    row_number() OVER (PARTITION BY host, repo, number ORDER BY linked) AS n
  FROM links WHERE host = 'github.com') WHERE n = 1),
latest AS MATERIALIZED (SELECT host, repo, number, state, synced, merged, closed, author FROM (
  SELECT host, repo, number, state, synced, merged, closed, author,
    row_number() OVER (PARTITION BY host, repo, number ORDER BY synced DESC) AS n
  FROM links) WHERE n = 1),
me AS (SELECT author FROM latest WHERE author IS NOT NULL
  GROUP BY author ORDER BY count(*) DESC LIMIT 1)
SELECT f.repo, f.number, l.state, l.synced FROM first f
JOIN latest l ON l.host IS f.host AND l.repo IS f.repo AND l.number IS f.number
WHERE f.source IS NOT 'manual'
  AND (l.author IS NULL OR l.author = (SELECT author FROM me))
  AND NOT coalesce(l.state IN ('merged', 'closed') AND f.linked > coalesce(l.merged, l.closed), 0)`;
