import { describe, expect, it } from "vite-plus/test";
import { adapterInfo as rootAdapterInfo } from "../../src/index.ts";
import { adapterInfo, adapters, allHosts } from "../../src/adapters.ts";
import { t3code, t3codeAdapter, t3Paths } from "../../src/t3code/index.ts";

describe("t3code adapter", () => {
  it("is the first adapter", () => {
    expect(adapters.map((adapter) => adapter.host.id)).toEqual(["t3-code"]);
    expect(allHosts.at(-1)).toBe(t3code);
  });

  it("gives its paths in the shape every adapter gives", () => {
    expect(adapters[0]).toBe(t3codeAdapter);
    expect(adapters[0]!.paths("/home/u")).toEqual({
      home: "/home/u/.t3",
      worktrees: "/home/u/.t3/worktrees",
      scratch: "/home/u/.t3/scratch",
      stateDb: "/home/u/.t3/userdata/statev2.sqlite",
      legacyStateDb: "/home/u/.t3/userdata/state.sqlite",
      runtimeVersions: "/home/u/.t3/runtime/versions",
      tools: { "antigravity-acp": "/home/u/.t3/tools/antigravity-acp" },
    });
  });

  it("lists each adapter's host, folders and capabilities without its readers", () => {
    expect(adapterInfo).toBe(rootAdapterInfo);
    expect(adapterInfo.map((info) => [info.host, info.state, info.sessions])).toStrictEqual(
      adapters.map((adapter) => [
        adapter.host,
        adapter.state !== undefined,
        adapter.sessions !== undefined,
      ]),
    );
    for (const [index, info] of adapterInfo.entries())
      expect(info.paths("/home/u")).toStrictEqual(adapters[index]!.paths("/home/u"));
    expect(adapterInfo[0]!.paths("/home/u").stateDb).toBe("/home/u/.t3/userdata/statev2.sqlite");
  });

  it("labels each standalone cache row with the requested provider from the first day on", () => {
    const { standalone } = t3codeAdapter.sessions!.usageCache!;
    const day = "2026-02-02";
    const since = Date.parse(day);
    const rows = [
      { s: "old", sub: 0, day: "2026-02-01" },
      { s: "t", sub: 0, day, start: 1 },
      { s: "t", sub: 0, day, hour: 0, n: 2 },
      { s: "t", sub: 0, day, model: "sample", u: 12 },
    ];
    const claude = standalone(rows, since, "claude-code");
    expect(standalone(rows, since, "codex").map((row) => row.provider)).toEqual([
      "codex",
      "codex",
      "codex",
    ]);
    expect(standalone(rows, since, "unknown")[0]?.provider).toBe("unknown");
    expect(claude).toMatchObject([
      { kind: "thread", provider: "claudeAgent", threadId: "t" },
      { kind: "hour", provider: "claudeAgent", hour: 0, requests: 2 },
      { kind: "cached", provider: "claudeAgent", input: 12 },
    ]);
  });

  it("keeps the resource policy jobs run under", () => {
    expect(t3code.role).toBe("wrapper");
    expect(t3code.resources).toEqual({
      slice: "app-t3code-fleetjobs.slice",
      oomScoreAdj: 800,
      childOomScoreAdj: 1000,
      guardMarker: "t3-oom-guard",
    });
    expect(t3code.envPrefixes).toEqual(["T3_", "T3CODE_"]);
  });

  it("places its files under ~/.t3", () => {
    expect(t3Paths("/home/u/")).toEqual({
      root: "/home/u/.t3",
      userdata: "/home/u/.t3/userdata",
      state: "/home/u/.t3/userdata/statev2.sqlite",
      legacyState: "/home/u/.t3/userdata/state.sqlite",
      worktrees: "/home/u/.t3/worktrees",
      scratch: "/home/u/.t3/scratch",
      runtimeVersions: "/home/u/.t3/runtime/versions",
      antigravityAcp: "/home/u/.t3/tools/antigravity-acp",
    });
  });
});

describe("t3code state", () => {
  const state = t3codeAdapter.state!;

  it("exposes the scratch folder", () => {
    expect(t3codeAdapter.paths("/home/u").scratch).toBe("/home/u/.t3/scratch");
  });

  it("maps v2 and legacy threads, adding the legacy rows only when that table exists", () => {
    const seen: string[] = [];
    const query = (sql: string) => {
      seen.push(sql);
      if (sql.startsWith("select name"))
        return [{ name: "orchestration_v2_projection_threads" }, { name: "projection_threads" }];
      return [
        { path: "/w/a", title: "A", deletedAt: "2026-01-01", archivedAt: null },
        { path: "/w/b", title: "B", deletedAt: null, archivedAt: "2026-01-02" },
        { path: "/w/c", title: "C", deletedAt: null, archivedAt: null },
        { path: null, title: "none", deletedAt: null, archivedAt: null },
      ];
    };
    expect(state.threads(query)).toEqual([
      { path: "/w/a", title: "A", deletedAt: "2026-01-01", archivedAt: null },
      { path: "/w/b", title: "B", deletedAt: null, archivedAt: "2026-01-02" },
      { path: "/w/c", title: "C", deletedAt: null, archivedAt: null },
    ]);
    expect(seen[1]).toContain("union all");
    state.threads((sql) =>
      sql.startsWith("select name") ? [{ name: "orchestration_v2_projection_threads" }] : [],
    );
  });

  it("leaves the legacy table out when it is missing and rejects an unknown schema", () => {
    let last = "";
    state.threads((sql) => {
      last = sql;
      return sql.startsWith("select name") ? [{ name: "orchestration_v2_projection_threads" }] : [];
    });
    expect(last).not.toContain("union all");
    expect(() => state.threads(() => [])).toThrow("Unknown T3 schema");
  });

  it("returns only absolute project roots", () => {
    let sql = "";
    const absolute = ["/code/a", "C:\\code\\b", "d:/code/c", "\\\\server\\share\\d"];
    const roots = state.projectRoots((text) => {
      sql = text;
      return [...absolute, "rel", "C:rel", "\\rel", "\\\\server", null].map((root) => ({ root }));
    });
    expect(roots).toEqual(absolute);
    expect(sql).toContain("projection_projects where deleted_at is null");
  });

  it("keeps the active version and the ones an update names", () => {
    const read = (file: string) =>
      file === "runtime/service-state.json"
        ? JSON.stringify({
            activeVersion: "1.2.0",
            update: { fromVersion: "1.1.0", targetVersion: "1.3.0" },
          })
        : undefined;
    expect(state.versions(read)).toEqual({ active: "1.2.0", keep: ["1.2.0", "1.1.0", "1.3.0"] });
    expect(state.versions(() => undefined)).toEqual({ keep: [] });
    expect(state.versions(() => "not json")).toEqual({ keep: [] });
  });
});
