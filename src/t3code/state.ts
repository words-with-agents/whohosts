import type { ThreadRow } from "../adapters.ts";
import { isFullyQualified } from "../paths/dirs.ts";

type Query = (sql: string) => Record<string, unknown>[];

const fields = "title, deleted_at as deletedAt, archived_at as archivedAt";
const current =
  "select json_extract(payload_json, '$.worktreePath') as path, " +
  fields +
  " from orchestration_v2_projection_threads where path is not null";
// Threads from before the v2 projection that it never picked up, and that are still open.
const legacy =
  " union all select legacy.worktree_path as path, " +
  fields +
  " from projection_threads as legacy" +
  " where legacy.worktree_path is not null and legacy.deleted_at is null and legacy.archived_at is null" +
  " and not exists (select 1 from orchestration_v2_projection_threads as v2 where v2.thread_id = legacy.thread_id)";

const stamp = (value: unknown): string | null => (typeof value === "string" ? value : null);

/** Every thread that names a worktree. Throws when the database has no v2 threads table. */
export function threads(query: Query): ThreadRow[] {
  const tables = new Set(
    query("select name from sqlite_schema where type = 'table'").map((row) => row.name),
  );
  if (!tables.has("orchestration_v2_projection_threads")) throw new Error("Unknown T3 schema");
  const rows = query(current + (tables.has("projection_threads") ? legacy : ""));
  return rows.flatMap((row) =>
    typeof row.path === "string"
      ? [
          {
            path: row.path,
            title: typeof row.title === "string" ? row.title : "",
            deletedAt: stamp(row.deletedAt),
            archivedAt: stamp(row.archivedAt),
          },
        ]
      : [],
  );
}

/** The absolute workspace root of every project that is not deleted. */
export function projectRoots(query: Query): string[] {
  return query(
    "select workspace_root as root from projection_projects where deleted_at is null",
  ).flatMap(({ root }) => (typeof root === "string" && isFullyQualified(root) ? [root] : []));
}

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

/** The runtime version in use and the ones an update in flight needs, read from `runtime/service-state.json`. */
export function versions(read: (file: string) => string | undefined): {
  active?: string;
  keep: string[];
} {
  let state: unknown;
  try {
    const raw = read("runtime/service-state.json");
    state = raw === undefined ? undefined : JSON.parse(raw);
  } catch {
    state = undefined;
  }
  const object = (value: unknown): Record<string, unknown> =>
    typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  const top = object(state);
  const update = object(top.update);
  const active = text(top.activeVersion);
  return {
    ...(active === undefined ? {} : { active }),
    keep: [active, text(update.fromVersion), text(update.targetVersion)].flatMap((v) => v ?? []),
  };
}
