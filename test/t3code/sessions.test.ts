import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vite-plus/test";
import { t3codeAdapter } from "../../src/t3code/index.ts";

const sessions = t3codeAdapter.sessions!;

function createStateDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE projection_projects (
      project_id TEXT PRIMARY KEY,
      workspace_root TEXT
    );
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY,
      project_id TEXT,
      default_provider TEXT,
      title TEXT,
      created_at TEXT,
      updated_at TEXT,
      payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_provider_threads (
      provider_thread_id TEXT PRIMARY KEY,
      thread_id TEXT,
      provider TEXT,
      payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_provider_turns (
      provider_turn_id TEXT PRIMARY KEY,
      thread_id TEXT,
      provider_thread_id TEXT,
      run_attempt_id TEXT,
      started_at TEXT,
      completed_at TEXT,
      status TEXT,
      payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_turn_items (
      thread_id TEXT,
      provider_thread_id TEXT,
      provider_turn_id TEXT,
      type TEXT,
      payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_runs (
      run_id TEXT PRIMARY KEY,
      thread_id TEXT,
      provider TEXT,
      ordinal INTEGER,
      payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_run_attempts (
      attempt_id TEXT PRIMARY KEY,
      run_id TEXT
    );
    CREATE TABLE orchestration_events (
      aggregate_kind TEXT,
      stream_id TEXT,
      event_type TEXT,
      sequence INTEGER,
      payload_json TEXT
    );
    CREATE TABLE provider_session_runtime (
      provider_name TEXT,
      thread_id TEXT,
      resume_cursor_json TEXT,
      runtime_payload_json TEXT
    );
  `);
  return db;
}

describe("t3code session queries", () => {
  it("titlesQuery maps native and non-native threads while excluding non-native subagents", () => {
    const db = createStateDb();
    try {
      db.prepare(
        `INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        "t-claude-old",
        null,
        "claudeAgent",
        "Older title",
        "2026-03-01T00:00:00Z",
        "2026-03-01T01:00:00Z",
        "{}",
      );
      db.prepare(
        `INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        "t-claude-new",
        null,
        "claudeAgent",
        "Newer title",
        "2026-03-01T00:00:00Z",
        "2026-03-01T02:00:00Z",
        "{}",
      );
      db.prepare(
        `INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?)`,
      ).run(
        "pth-1",
        "t-claude-old",
        "claudeAgent",
        JSON.stringify({ nativeThreadRef: { nativeId: "sess-1", driver: "claudeAgent" } }),
      );
      db.prepare(
        `INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?)`,
      ).run(
        "pth-2",
        "t-claude-new",
        "claudeAgent",
        JSON.stringify({ nativeThreadRef: { nativeId: "sess-1", driver: "claudeAgent" } }),
      );

      db.prepare(
        `INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        "t-gemini-main",
        null,
        "gemini",
        "Gemini main",
        "2026-03-01T00:00:00Z",
        "2026-03-01T03:00:00Z",
        "{}",
      );
      db.prepare(
        `INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        "t-gemini-sub",
        null,
        "gemini",
        "Gemini subagent",
        "2026-03-01T00:00:00Z",
        "2026-03-01T04:00:00Z",
        JSON.stringify({
          lineage: { parentThreadId: "t-gemini-main", relationshipToParent: "subagent" },
        }),
      );
      db.prepare(
        `INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        "t-gemini-handoff",
        null,
        "gemini",
        "Gemini handoff",
        "2026-03-01T00:00:00Z",
        "2026-03-01T05:00:00Z",
        JSON.stringify({
          lineage: { parentThreadId: "t-gemini-main", relationshipToParent: "handoff" },
        }),
      );

      const rows = db.prepare(sessions.queries.titles).all();
      expect(rows).toEqual([
        {
          provider: "claudeAgent",
          id: "sess-1",
          title: "Older title",
          at: "2026-03-01T01:00:00Z",
        },
        {
          provider: "claudeAgent",
          id: "sess-1",
          title: "Newer title",
          at: "2026-03-01T02:00:00Z",
        },
        {
          provider: "gemini",
          id: "t-gemini-main",
          title: "Gemini main",
          at: "2026-03-01T03:00:00Z",
        },
        {
          provider: "gemini",
          id: "t-gemini-handoff",
          title: "Gemini handoff",
          at: "2026-03-01T05:00:00Z",
        },
      ]);
    } finally {
      db.close();
    }
  });

  it("lineageQuery orders runtime-resumed fallback before named provider threads and skips bad JSON", () => {
    const db = createStateDb();
    try {
      db.prepare(
        `INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        "t-resumed",
        null,
        "claudeAgent",
        "Resumed thread",
        "2026-03-01T00:00:00Z",
        "2026-03-02T00:00:00Z",
        JSON.stringify({ lineage: { parentThreadId: "t-root", relationshipToParent: "subagent" } }),
      );
      db.prepare(
        `INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        "t-named",
        null,
        "claudeAgent",
        "Named thread",
        "2026-03-01T00:00:00Z",
        "2026-03-01T12:00:00Z",
        JSON.stringify({ lineage: { parentThreadId: "t-root", relationshipToParent: "fork" } }),
      );
      db.prepare(`INSERT INTO provider_session_runtime VALUES (?, ?, ?, ?)`).run(
        "claudeAgent",
        "t-resumed",
        JSON.stringify({ resume: "sess-shared" }),
        "{}",
      );
      db.prepare(`INSERT INTO provider_session_runtime VALUES (?, ?, ?, ?)`).run(
        "claudeAgent",
        "t-resumed",
        "{not-json",
        "{}",
      );
      db.prepare(
        `INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?)`,
      ).run(
        "pth-named",
        "t-named",
        "claudeAgent",
        JSON.stringify({ nativeThreadRef: { nativeId: "sess-shared", driver: "claudeAgent" } }),
      );

      const rows = db.prepare(sessions.queries.lineage).all();
      expect(rows).toEqual([
        {
          provider: "claudeAgent",
          id: "sess-shared",
          named: 0,
          thread: "t-resumed",
          title: "Resumed thread",
          at: "2026-03-02T00:00:00Z",
          opener: "t-root",
          relation: "subagent",
        },
        {
          provider: "claudeAgent",
          id: "sess-shared",
          named: 1,
          thread: "t-named",
          title: "Named thread",
          at: "2026-03-01T12:00:00Z",
          opener: "t-root",
          relation: "fork",
        },
      ]);
    } finally {
      db.close();
    }
  });

  it("pullKeysQuery and pullsQuery filter manual/foreign/post-close links and reconcile GitHub state", () => {
    const db = createStateDb();
    try {
      const insertThread = db.prepare(
        `INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      insertThread.run(
        "t-own",
        null,
        "codex",
        "Own PRs",
        "2026-03-01T09:00:00Z",
        "2026-03-01T12:00:00Z",
        JSON.stringify({
          modelSelection: { model: "fallback-model" },
          pullRequests: [
            {
              host: "github.com",
              repository: "org/repo",
              number: 10,
              source: "agent",
              linkedAt: "2026-03-01T10:00:00Z",
              snapshot: {
                state: "open",
                syncedAt: "2026-03-01T10:05:00Z",
                author: { login: "maxi" },
              },
            },
            {
              host: "github.com",
              repository: "org/repo",
              number: 11,
              source: "manual",
              linkedAt: "2026-03-01T10:10:00Z",
              snapshot: {
                state: "open",
                syncedAt: "2026-03-01T10:15:00Z",
                author: { login: "maxi" },
              },
            },
            {
              host: "github.com",
              repository: "org/repo",
              number: 12,
              source: "agent",
              linkedAt: "2026-03-01T10:20:00Z",
              snapshot: {
                state: "open",
                syncedAt: "2026-03-01T10:25:00Z",
                author: { login: "other-user" },
              },
            },
            {
              host: "github.com",
              repository: "org/repo",
              number: 13,
              source: "agent",
              linkedAt: "2026-03-01T11:00:00Z",
              snapshot: {
                state: "merged",
                mergedAt: "2026-03-01T10:30:00Z",
                syncedAt: "2026-03-01T11:01:00Z",
                author: { login: "maxi" },
              },
            },
          ],
        }),
      );
      insertThread.run(
        "t-pi",
        null,
        "pi-instance",
        "Pi PR",
        "2026-03-01T09:00:00Z",
        "2026-03-01T12:00:00Z",
        JSON.stringify({
          modelSelection: { model: "pi-default" },
          pullRequests: [
            {
              host: "github.com",
              repository: "org/repo",
              number: 14,
              source: "agent",
              linkedAt: "2026-03-01T10:40:00Z",
              snapshot: {
                state: "open",
                syncedAt: "2026-03-01T10:45:00Z",
                author: { login: "maxi" },
              },
            },
          ],
        }),
      );

      db.prepare(`INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?, ?)`).run(
        "run-1",
        "t-own",
        "codex",
        1,
        JSON.stringify({
          startedAt: "2026-03-01T09:30:00Z",
          providerThreadId: "pth-codex",
          modelSelection: { model: "gpt-run" },
        }),
      );
      db.prepare(
        `INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?)`,
      ).run(
        "pth-codex",
        "t-own",
        "codex",
        JSON.stringify({ nativeThreadRef: { nativeId: "codex-sess-1", driver: "codex" } }),
      );

      db.prepare(`INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?, ?)`).run(
        "run-pi",
        "t-pi",
        "pi-instance",
        1,
        JSON.stringify({
          startedAt: "2026-03-01T10:00:00Z",
          providerThreadId: "pth-pi",
          modelSelection: { model: "pi-model" },
        }),
      );
      db.prepare(`INSERT INTO orchestration_v2_projection_run_attempts VALUES (?, ?)`).run(
        "att-pi",
        "run-pi",
      );
      db.prepare(
        `INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?)`,
      ).run(
        "pth-pi",
        "t-pi",
        "pi-instance",
        JSON.stringify({ nativeThreadRef: { nativeId: "/pi/current.jsonl", driver: "pi" } }),
      );
      db.prepare(
        `INSERT INTO orchestration_v2_projection_provider_turns VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        "turn-pi",
        "t-pi",
        "pth-pi",
        "att-pi",
        "2026-03-01T10:05:00Z",
        "2026-03-01T10:10:00Z",
        "completed",
        JSON.stringify({ nativeThreadRef: { nativeId: "/pi/linking.jsonl", driver: "pi" } }),
      );

      const keys = db.prepare(sessions.queries.pullKeys).all();
      expect(keys).toEqual([
        { repo: "org/repo", number: 10, state: "open", synced: "2026-03-01T10:05:00Z" },
        { repo: "org/repo", number: 14, state: "open", synced: "2026-03-01T10:45:00Z" },
      ]);

      const github = JSON.stringify([
        {
          k: "org/repo#10",
          s: "merged",
          c: "2026-03-01T09:50:00Z",
          m: "2026-03-01T11:30:00Z",
          n: 2,
          a: 1,
          t: "2026-03-01T12:00:00Z",
        },
        {
          k: "org/repo#14",
          s: "closed",
          c: "2026-03-01T10:35:00Z",
          m: null,
          n: 1,
          a: 0,
          t: "2026-03-01T10:00:00Z",
        },
      ]);
      const pulls = db
        .prepare(sessions.queries.pulls)
        .all({ $since: "2026-03-01T00:00:00Z", $github: github });

      expect(pulls).toEqual([
        expect.objectContaining({
          provider: "codex",
          model: "gpt-run",
          repo: "org/repo",
          opened: "2026-03-01T09:50:00Z",
          state: "merged",
          merged: "2026-03-01T11:30:00Z",
          commits: 2,
          after: 1,
          native: "codex-sess-1",
        }),
        expect.objectContaining({
          provider: "pi",
          model: "pi-model",
          repo: "org/repo",
          opened: "2026-03-01T10:35:00Z",
          state: "open",
          commits: null,
          after: null,
          native: "/pi/linking.jsonl",
        }),
      ]);
    } finally {
      db.close();
    }
  });

  it("usageQuery and piSessionsQuery prevent double-counting cached Claude turns and map subagent/Pi usage", () => {
    const db = createStateDb();
    try {
      db.prepare(`INSERT INTO projection_projects VALUES (?, ?)`).run("proj-1", "/work/app");
      const insertThread = db.prepare(
        `INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      insertThread.run(
        "t-parent",
        "proj-1",
        "claudeAgent",
        "Parent",
        "2026-03-01T08:00:00Z",
        "2026-03-01T09:00:00Z",
        JSON.stringify({ modelSelection: { model: "claude-main" } }),
      );
      insertThread.run(
        "t-child",
        "proj-1",
        "claudeAgent",
        "Child",
        "2026-03-01T08:10:00Z",
        "2026-03-01T09:00:00Z",
        JSON.stringify({
          modelSelection: { model: "claude-sub" },
          lineage: { parentThreadId: "t-parent", relationshipToParent: "subagent" },
        }),
      );
      insertThread.run(
        "t-pi",
        "proj-1",
        "pi-inst",
        "Pi thread",
        "2026-03-01T08:20:00Z",
        "2026-03-01T09:00:00Z",
        JSON.stringify({ modelSelection: { model: "pi-fallback" } }),
      );

      const insertPth = db.prepare(
        `INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?)`,
      );
      insertPth.run(
        "pth-parent",
        "t-parent",
        "claudeAgent",
        JSON.stringify({
          createdAt: "2026-03-01T08:00:00Z",
          nativeThreadRef: { nativeId: "c-parent", driver: "claudeAgent" },
        }),
      );
      insertPth.run(
        "pth-child",
        "t-child",
        "claudeAgent",
        JSON.stringify({
          createdAt: "2026-03-01T08:10:00Z",
          nativeThreadRef: { nativeId: "c-child", driver: "claudeAgent" },
        }),
      );
      insertPth.run(
        "pth-pi",
        "t-pi",
        "pi-inst",
        JSON.stringify({
          createdAt: "2026-03-01T08:20:00Z",
          nativeThreadRef: { nativeId: "/pi/s1.jsonl", driver: "pi" },
        }),
      );

      const insertTurn = db.prepare(
        `INSERT INTO orchestration_v2_projection_provider_turns VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insertTurn.run(
        "turn-parent",
        "t-parent",
        "pth-parent",
        null,
        "2026-03-01T08:01:00Z",
        "2026-03-01T08:02:00Z",
        "completed",
        JSON.stringify({ turnTokenUsage: { inputTokens: 100, outputTokens: 20 } }),
      );
      insertTurn.run(
        "turn-child",
        "t-child",
        "pth-child",
        null,
        "2026-03-01T08:11:00Z",
        "2026-03-01T08:12:00Z",
        "completed",
        JSON.stringify({ turnTokenUsage: { inputTokens: 50, outputTokens: 10 } }),
      );
      insertTurn.run(
        "turn-pi",
        "t-pi",
        "pth-pi",
        null,
        "2026-03-01T08:21:00Z",
        "2026-03-01T08:22:00Z",
        "completed",
        JSON.stringify({ tokenUsage: { inputTokens: 75, outputTokens: 15 } }),
      );

      const scanCache = JSON.stringify([
        {
          s: "c-parent",
          sub: 0,
          dir: "-work-app",
          day: "2026-03-01",
          model: "claude-main",
          u: 100,
          o: 20,
          n: 1,
        },
      ]);
      const usageRows = db.prepare(sessions.queries.usage).all({
        $since: "2026-03-01T00:00:00Z",
        $scanCache: scanCache,
        $native: "[]",
      });

      const parentActivity = usageRows.find(
        (row) => row.kind === "activity" && row.threadId === "c-parent",
      );
      expect(parentActivity).toMatchObject({
        provider: "claudeAgent",
        input: null,
        output: null,
        driven: 1,
      });

      const childTurn = usageRows.find((row) => row.kind === "turn" && row.subagent === 1);
      expect(childTurn).toMatchObject({
        provider: "claudeAgent",
        input: 50,
        output: 10,
        threadId: "c-parent",
      });

      const cachedRow = usageRows.find((row) => row.kind === "cached");
      expect(cachedRow).toMatchObject({
        provider: "claudeAgent",
        cwd: "/work/app",
        driven: 1,
        input: 100,
        output: 20,
      });

      const piRows = db
        .prepare(sessions.queries.piSessions)
        .all({ $since: "2026-03-01T00:00:00Z" });
      expect(piRows).toEqual([
        expect.objectContaining({
          kind: "thread",
          app: "t-pi",
          file: "/pi/s1.jsonl",
          cwd: "/work/app",
          compactions: 0,
        }),
        expect.objectContaining({
          kind: "turn",
          app: "t-pi",
          file: "/pi/s1.jsonl",
          model: "pi-fallback",
          input: 75,
          output: 15,
        }),
      ]);
    } finally {
      db.close();
    }
  });

  it("classifies T3 wrappers, briefs, and wake messages without matching plain prompts", () => {
    expect(sessions.wrappers.some((re) => re.test("[T3 Code: the agent in thread-1]"))).toBe(true);
    expect(sessions.wrappers.some((re) => re.test("Delegated task (review)"))).toBe(true);
    expect(sessions.wrappers.some((re) => re.test("Fix the failing test"))).toBe(false);

    expect(sessions.briefs.some((re) => re.test("Act as the reviewer for this task."))).toBe(true);
    expect(sessions.briefs.some((re) => re.test("You generate concise titles."))).toBe(true);

    const wakeKind = (text: string) => sessions.wakes.find(([re]) => re.test(text))?.[1];
    expect(
      wakeKind("Update on pull request #42 (org/repo), which T3 Code is watching for you:"),
    ).toBe("pull");
    expect(
      wakeKind("Pull request #42 (org/repo) was merged into main, so T3 Code stopped watching it."),
    ).toBe("pull");
    expect(wakeKind("[T3 Code: scheduled task nightly]")).toBe("schedule");
    expect(wakeKind("[T3 Code: the agent in thread-2]")).toBe("agent");
    expect(wakeKind("[T3 Code: this message came through T3 Code's tools]")).toBe("relay");
    expect(wakeKind("Note: the T3 server restarted, and this background work was cancelled.")).toBe(
      "cancelled",
    );
    expect(wakeKind("Please check the build")).toBeUndefined();
  });
});
