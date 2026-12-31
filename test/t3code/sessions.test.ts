import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vite-plus/test";
import { joinUsage, t3codeAdapter, usageBaseQuery } from "../../src/t3code/index.ts";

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
        }).replace("pullRequests", "pull\\u0052equests"),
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

  it("matches indexed and unindexed results for Pi null-file threads, multi-provider switches, parent Claude tie-breakers, compactions, and PR edge cases", () => {
    const populate = (withIndexes: boolean) => {
      const db = createStateDb();
      if (withIndexes) {
        db.exec(`
          CREATE INDEX idx_pth_thread ON orchestration_v2_projection_provider_threads(thread_id);
          CREATE INDEX idx_pth_provider ON orchestration_v2_projection_provider_threads(provider);
          CREATE INDEX idx_pt_thread ON orchestration_v2_projection_provider_turns(thread_id);
          CREATE INDEX idx_pt_pth ON orchestration_v2_projection_provider_turns(provider_thread_id);
          CREATE INDEX idx_pt_attempt ON orchestration_v2_projection_provider_turns(run_attempt_id);
          CREATE INDEX idx_ti_thread ON orchestration_v2_projection_turn_items(thread_id);
          CREATE INDEX idx_ti_pth ON orchestration_v2_projection_turn_items(provider_thread_id);
          CREATE INDEX idx_runs_thread ON orchestration_v2_projection_runs(thread_id);
          CREATE INDEX idx_attempts_run ON orchestration_v2_projection_run_attempts(run_id);
        `);
      }
      db.prepare(`INSERT INTO projection_projects VALUES (?, ?)`).run("p1", "/work/repo");
      const insT = db.prepare(
        `INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      const insPth = db.prepare(
        `INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?)`,
      );
      const insTurn = db.prepare(
        `INSERT INTO orchestration_v2_projection_provider_turns VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insItem = db.prepare(
        `INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?)`,
      );
      const insRun = db.prepare(
        `INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?, ?)`,
      );
      const insAtt = db.prepare(
        `INSERT INTO orchestration_v2_projection_run_attempts VALUES (?, ?)`,
      );
      const insEvt = db.prepare(`INSERT INTO orchestration_events VALUES (?, ?, ?, ?, ?)`);

      // Parent Claude thread with TWO provider threads sharing createdAt to test provider_thread_id DESC tie-breaker
      insT.run(
        "t-p",
        "p1",
        "claudeAgent",
        "Parent",
        "2026-03-01T08:00:00Z",
        "2026-03-01T09:00:00Z",
        "{}",
      );
      insPth.run(
        "pth-p-1",
        "t-p",
        "claudeAgent",
        JSON.stringify({
          createdAt: "2026-03-01T08:00:00Z",
          nativeThreadRef: { nativeId: "c-p-older", driver: "claudeAgent" },
        }),
      );
      insPth.run(
        "pth-p-2",
        "t-p",
        "claudeAgent",
        JSON.stringify({
          createdAt: "2026-03-01T08:00:00Z",
          nativeThreadRef: { nativeId: "c-p-newer", driver: "claudeAgent" },
        }),
      );
      // Subagent Claude thread whose usageThreadId must resolve to "c-p-newer"
      insT.run(
        "t-sub",
        "p1",
        "claudeAgent",
        "Sub",
        "2026-03-01T08:05:00Z",
        "2026-03-01T09:00:00Z",
        JSON.stringify({ lineage: { parentThreadId: "t-p", relationshipToParent: "subagent" } }),
      );
      insPth.run(
        "pth-sub",
        "t-sub",
        "claudeAgent",
        JSON.stringify({
          createdAt: "2026-03-01T08:05:00Z",
          nativeThreadRef: { nativeId: "c-sub", driver: "claudeAgent" },
        }),
      );
      insItem.run("t-sub", "pth-sub", "turn-sub", "compaction", "{}");
      insItem.run("t-p", "pth-p-2", "turn-p", "compaction", "{}");

      // Multi-provider non-native thread (gemini + switched Pi thread) with Pi, non-Pi, and NULL provider_thread_id compactions
      insT.run(
        "t-gem",
        "p1",
        "gemini",
        "Gem",
        "2026-03-01T08:10:00Z",
        "2026-03-01T09:00:00Z",
        "{}",
      );
      insPth.run("pth-gem", "t-gem", "gemini", JSON.stringify({ driver: "gemini" }));
      insPth.run(
        "pth-gem-pi",
        "t-gem",
        "pi-inst",
        JSON.stringify({ nativeThreadRef: { nativeId: "/pi/gem.jsonl", driver: "pi" } }),
      );
      insTurn.run(
        "turn-gem",
        "t-gem",
        "pth-gem",
        null,
        "2026-03-01T08:11:00Z",
        "2026-03-01T08:12:00Z",
        "completed",
        JSON.stringify({ turnTokenUsage: { inputTokens: 42 } }),
      );
      insItem.run("t-gem", "pth-gem", "turn-gem", "compaction", "{}");
      insItem.run("t-gem", null, null, "compaction", "{}");
      insItem.run("t-gem", "pth-gem-pi", null, "compaction", "{}"); // excluded as Pi compaction

      // Pi thread with file=null and NO turns (must appear in piSessions, must NOT appear in titles/lineage, must be excluded from non-native titles/usage)
      insT.run(
        "t-pi-empty",
        "p1",
        "pi-inst",
        "Pi Empty",
        "2026-03-01T08:15:00Z",
        "2026-03-01T09:00:00Z",
        "{}",
      );
      insPth.run(
        "pth-pi-empty",
        "t-pi-empty",
        "pi-inst",
        JSON.stringify({ nativeThreadRef: { driver: "pi" } }),
      );

      // Pi thread with file=null on provider_thread, but a turn carrying nativeId
      insT.run(
        "t-pi-turn-only",
        "p1",
        "pi-inst",
        "Pi Turn Only",
        "2026-03-01T08:20:00Z",
        "2026-03-01T09:00:00Z",
        JSON.stringify({
          pullRequests: [
            {
              host: "github.com",
              repository: "org/repo",
              number: 50,
              source: "agent",
              linkedAt: "2026-03-01T08:25:00Z",
              snapshot: {
                state: "open",
                syncedAt: "2026-03-01T08:26:00Z",
                author: { login: "maxi" },
              },
            },
          ],
        }),
      );
      insPth.run(
        "pth-pi-to",
        "t-pi-turn-only",
        "pi-inst",
        JSON.stringify({ nativeThreadRef: { driver: "pi" } }),
      );
      insRun.run(
        "run-pi-to",
        "t-pi-turn-only",
        "pi-inst",
        1,
        JSON.stringify({ startedAt: "2026-03-01T08:21:00Z", modelSelection: { model: "pi-m" } }),
      );
      insAtt.run("att-pi-to", "run-pi-to");
      insTurn.run(
        "turn-pi-to",
        "t-pi-turn-only",
        "pth-pi-to",
        null, // no run_attempt_id -> forces PI_PULL_FILE fallback to pi_refs_rel!
        "2026-03-01T08:22:00Z",
        "2026-03-01T08:23:00Z",
        "completed",
        JSON.stringify({ nativeThreadRef: { nativeId: "/pi/from-turn.jsonl", driver: "pi" } }),
      );

      // Migrated PR thread with no runs -> falls back to orchestration_events
      insT.run(
        "t-mig",
        "p1",
        "gemini",
        "Migrated",
        "2026-03-01T08:30:00Z",
        "2026-03-01T09:00:00Z",
        JSON.stringify({
          historyOrigin: "v1",
          pullRequests: [
            {
              host: "github.com",
              repository: "org/repo",
              number: 51,
              source: "agent",
              linkedAt: "2026-03-01T08:35:00Z",
              snapshot: {
                state: "open",
                syncedAt: "2026-03-01T08:36:00Z",
                author: { login: "maxi" },
              },
            },
          ],
        }),
      );
      insEvt.run(
        "thread",
        "t-mig",
        "thread.created",
        1,
        JSON.stringify({ modelSelection: { model: "event-model" } }),
      );

      // Linking run: the latest valid startedAt at or before the link, ties broken by ordinal
      const linked = (number: number) =>
        JSON.stringify({
          modelSelection: { model: "thread-model" },
          pullRequests: [
            {
              host: "github.com",
              repository: "org/repo",
              number,
              source: "agent",
              linkedAt: "2026-03-01T08:45:00Z",
              snapshot: { state: "open", author: { login: "maxi" } },
            },
          ],
        });
      insT.run(
        "t-tie",
        "p1",
        "codex",
        "Tie",
        "2026-03-01T08:40:00Z",
        "2026-03-01T09:00:00Z",
        linked(52),
      );
      for (const [ordinal, startedAt] of [
        [1, "2026-03-01T08:41:00Z"],
        [2, "2026-03-01T08:41:00Z"],
        [3, undefined],
        [4, "not a date"],
        [5, "2026-03-01T08:50:00Z"],
      ] as const) {
        insRun.run(
          `run-tie-${ordinal}`,
          "t-tie",
          "codex",
          ordinal,
          JSON.stringify({ startedAt, modelSelection: { model: `tie-${ordinal}` } }),
        );
      }
      // Every run started after the link: no linking run, and no thread-model fallback either
      insT.run(
        "t-late",
        "p1",
        "codex",
        "Late",
        "2026-03-01T08:40:00Z",
        "2026-03-01T09:00:00Z",
        linked(53),
      );
      insRun.run(
        "run-late",
        "t-late",
        "codex",
        1,
        JSON.stringify({ startedAt: "2026-03-01T08:50:00Z", modelSelection: { model: "late" } }),
      );
      return db;
    };

    const unindexed = populate(false);
    const indexed = populate(true);
    try {
      const scanCache = JSON.stringify([
        { s: "c-p-newer", sub: 0, dir: "-work-repo", day: "2026-03-01", start: 1 },
      ]);
      const usageParams = { $since: "2026-03-01T00:00:00Z", $scanCache: scanCache, $native: "[]" };
      const pullParams = { $since: "2026-03-01T00:00:00Z", $github: "[]" };

      const uUnidx = unindexed.prepare(sessions.queries.usage).all(usageParams);
      const uIdx = indexed.prepare(sessions.queries.usage).all(usageParams);
      expect(uIdx).toEqual(uUnidx);

      // Verify parent tie-breaker picked c-p-newer, gone_sessions & known compactions, and non-native compactions (2 = 1 gem + 1 null, excluding Pi)
      expect(uIdx.find((r) => r.kind === "thread" && r.provider === "gemini")?.compactions).toBe(2);
      expect(uIdx.find((r) => r.kind === "thread" && r.threadId === "c-p-newer")?.compactions).toBe(
        1,
      );
      expect(uIdx.find((r) => r.kind === "thread" && r.subagent === 1)?.compactions).toBe(1);
      expect(uIdx.some((r) => r.provider === "pi-inst")).toBe(false);

      const tUnidx = unindexed.prepare(sessions.queries.titles).all();
      const tIdx = indexed.prepare(sessions.queries.titles).all();
      expect(tIdx).toEqual(tUnidx);
      expect(tIdx.some((r) => r.id === "t-pi-empty")).toBe(false);
      expect(tIdx.some((r) => r.provider === "pi" && r.id === "/pi/from-turn.jsonl")).toBe(true);

      const lUnidx = unindexed.prepare(sessions.queries.lineage).all();
      const lIdx = indexed.prepare(sessions.queries.lineage).all();
      expect(lIdx).toEqual(lUnidx);
      expect(lIdx.some((r) => r.thread === "t-pi-empty")).toBe(false);
      expect(lIdx.some((r) => r.provider === "pi" && r.id === "/pi/from-turn.jsonl")).toBe(true);

      const pUnidx = unindexed.prepare(sessions.queries.pulls).all(pullParams);
      const pIdx = indexed.prepare(sessions.queries.pulls).all(pullParams);
      expect(pIdx).toEqual(pUnidx);
      expect(pIdx).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ provider: "pi", model: "pi-m", native: "/pi/from-turn.jsonl" }),
          expect.objectContaining({ provider: "gemini", model: "event-model", native: "t-mig" }),
          expect.objectContaining({ provider: "codex", model: "tie-2", native: null }),
          expect.objectContaining({ provider: "codex", model: null, native: null }),
        ]),
      );

      // Verify EXPLAIN QUERY PLAN contains no correlated full SCAN on provider_threads or provider_turns
      for (const [sql, params] of [
        [sessions.queries.usage, usageParams],
        [sessions.queries.pulls, pullParams],
        [sessions.queries.titles, null],
        [sessions.queries.lineage, null],
      ] as const) {
        const plan = (
          params
            ? indexed.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(params)
            : indexed.prepare(`EXPLAIN QUERY PLAN ${sql}`).all()
        ) as { id: number; parent: number; detail: string }[];
        if (sql === sessions.queries.pulls) {
          expect(plan.map((row) => row.detail)).toContainEqual(
            expect.stringMatching(/SEARCH pi_refs_rel .*\(id=\?\)/u),
          );
        }
        const byId = new Map(plan.map((row) => [row.id, row]));
        for (const row of plan) {
          const parent = byId.get(row.parent);
          if (parent?.detail.startsWith("CORRELATED")) {
            expect(row.detail).not.toMatch(
              /\bSCAN (?:orchestration_v2_projection_provider_threads|orchestration_v2_projection_provider_turns|pth|pt|pi)\b/u,
            );
          }
        }
      }
    } finally {
      unindexed.close();
      indexed.close();
    }
  });

  it("piSessionsQuery attributes compactions across multi-file, null-turn, empty, legacy, and escaped Pi threads without correlated compaction scans", () => {
    const populate = (indexMode: "none" | "thread" | "thread_and_type") => {
      const db = createStateDb();
      db.exec(`
        CREATE INDEX idx_pth_thread ON orchestration_v2_projection_provider_threads(thread_id);
        CREATE INDEX idx_pt_pth ON orchestration_v2_projection_provider_turns(provider_thread_id);
      `);
      if (indexMode === "thread" || indexMode === "thread_and_type") {
        db.exec(`CREATE INDEX idx_ti_thread ON orchestration_v2_projection_turn_items(thread_id);`);
      }
      if (indexMode === "thread_and_type") {
        db.exec(`CREATE INDEX idx_ti_type ON orchestration_v2_projection_turn_items(type);`);
      }

      db.prepare(`INSERT INTO projection_projects VALUES (?, ?)`).run("p1", "/work/pi");
      const insT = db.prepare(
        `INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      const insPth = db.prepare(
        `INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?)`,
      );
      const insTurn = db.prepare(
        `INSERT INTO orchestration_v2_projection_provider_turns VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insItem = db.prepare(
        `INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?)`,
      );

      // 1. Multi-file Pi thread: pth.file = /pi/a.jsonl, plus a turn on /pi/b.jsonl (older than $since)
      insT.run(
        "t-multi",
        "p1",
        "pi-inst",
        "Multi",
        "2026-03-01T08:00:00Z",
        "2026-03-02T09:00:00Z",
        JSON.stringify({ modelSelection: { model: "pi-m" } }),
      );
      insPth.run(
        "pth-multi",
        "t-multi",
        "pi-inst",
        JSON.stringify({
          createdAt: "2026-03-01T08:00:00Z",
          nativeThreadRef: { nativeId: "/pi/a.jsonl", driver: "pi" },
        }),
      );
      insTurn.run(
        "turn-a",
        "t-multi",
        "pth-multi",
        null,
        "2026-03-02T08:00:00Z",
        "2026-03-02T08:01:00Z",
        "completed",
        JSON.stringify({
          nativeThreadRef: { nativeId: "/pi/a.jsonl", driver: "pi" },
          tokenUsage: { inputTokens: 10, outputTokens: 2 },
        }),
      );
      insTurn.run(
        "turn-b-old",
        "t-multi",
        "pth-multi",
        null,
        "2026-02-28T08:00:00Z",
        "2026-02-28T08:01:00Z",
        "completed",
        JSON.stringify({
          nativeThreadRef: { nativeId: "/pi/b.jsonl", driver: "pi" },
          tokenUsage: { inputTokens: 20, outputTokens: 4 },
        }),
      );
      // Owner turn matches /pi/a.jsonl (2 compactions) and /pi/b.jsonl (1 compaction)
      insItem.run("t-multi", "pth-multi", "turn-a", "compaction", "{}");
      insItem.run("t-multi", "pth-multi", "turn-a", "compaction", "{}");
      insItem.run("t-multi", "pth-multi", "turn-b-old", "compaction", "{}");
      // Null provider_turn_id with item nativeId -> attributes to /pi/b.jsonl (+1 = 2)
      insItem.run(
        "t-multi",
        "pth-multi",
        null,
        "compaction",
        JSON.stringify({ nativeThreadRef: { nativeId: "/pi/b.jsonl" } }),
      );
      // Owner turn belongs to a different provider_thread_id -> falls back to item nativeId (/pi/a.jsonl, +1 = 3)
      insTurn.run(
        "turn-foreign-owner",
        "t-claude",
        "pth-claude",
        null,
        "2026-03-02T08:00:00Z",
        "2026-03-02T08:01:00Z",
        "completed",
        JSON.stringify({ nativeThreadRef: { nativeId: "/pi/b.jsonl" } }),
      );
      insItem.run(
        "t-multi",
        "pth-multi",
        "turn-foreign-owner",
        "compaction",
        JSON.stringify({ nativeThreadRef: { nativeId: "/pi/a.jsonl" } }),
      );
      // Null provider_turn_id without nativeId -> unscoped, dropped because multi-file (rc.n = 2)
      insItem.run("t-multi", "pth-multi", null, "compaction", "{}");
      // Unrelated file and wrong thread_id -> dropped
      insItem.run(
        "t-multi",
        "pth-multi",
        null,
        "compaction",
        JSON.stringify({ nativeThreadRef: { nativeId: "/pi/other.jsonl" } }),
      );
      insItem.run("t-other-thread", "pth-multi", "turn-a", "compaction", "{}");
      // Non-compaction turn item -> ignored
      insItem.run("t-multi", "pth-multi", "turn-a", "message", "{}");

      // 2. Single-file Pi thread (unicode-escaped driver) with scoped + unscoped + foreign-file compactions
      insT.run(
        "t-single",
        "p1",
        "pi-inst",
        "Single",
        "2026-03-01T08:10:00Z",
        "2026-03-02T09:00:00Z",
        "{}",
      );
      insPth.run(
        "pth-single",
        "t-single",
        "pi-inst",
        JSON.stringify({
          createdAt: "2026-03-01T08:10:00Z",
          nativeThreadRef: { nativeId: "/pi/single.jsonl", driver: "pi" },
        }).replace('"pi"', '"\\u0070i"'),
      );
      insItem.run(
        "t-single",
        "pth-single",
        null,
        "compaction",
        JSON.stringify({ nativeThreadRef: { nativeId: "/pi/single.jsonl" } }),
      );
      insItem.run("t-single", "pth-single", null, "compaction", "{}");
      insItem.run("t-single", "pth-single", "missing-turn", "compaction", "{}");
      // Different explicit file is NOT counted even on single-file thread
      insItem.run(
        "t-single",
        "pth-single",
        null,
        "compaction",
        JSON.stringify({ nativeThreadRef: { nativeId: "/pi/mismatch.jsonl" } }),
      );

      // 3. Empty Pi thread (null file, 0 turns, rc.n = 1)
      insT.run(
        "t-empty",
        "p1",
        "pi-inst",
        "Empty",
        "2026-03-01T08:20:00Z",
        "2026-03-02T09:00:00Z",
        "{}",
      );
      insPth.run(
        "pth-empty",
        "t-empty",
        "pi-inst",
        JSON.stringify({ createdAt: "2026-03-01T08:20:00Z", nativeThreadRef: { driver: "pi" } }),
      );
      insItem.run("t-empty", "pth-empty", null, "compaction", "{}");
      // Explicit file must NOT match ref.file IS NULL
      insItem.run(
        "t-empty",
        "pth-empty",
        null,
        "compaction",
        JSON.stringify({ nativeThreadRef: { nativeId: "/pi/orphan.jsonl" } }),
      );

      // 4. Legacy Pi thread (provider = 'pi', payload_json = null) and Pi default_provider with no provider_threads row
      insT.run(
        "t-legacy",
        "p1",
        "pi",
        "Legacy",
        "2026-03-01T08:30:00Z",
        "2026-03-02T09:00:00Z",
        "{}",
      );
      insPth.run("pth-legacy", "t-legacy", "pi", null);
      insItem.run("t-legacy", "pth-legacy", null, "compaction", "{}");

      insT.run("t-bare", "p1", "pi", "Bare", "2026-03-01T08:40:00Z", "2026-03-02T09:00:00Z", "{}");
      insItem.run("t-bare", null, null, "compaction", "{}");

      // 5. Non-Pi threads with compactions (must not appear, including provider='pi' overridden by driver='claudeAgent')
      insT.run(
        "t-claude",
        "p1",
        "claudeAgent",
        "Claude",
        "2026-03-01T08:50:00Z",
        "2026-03-02T09:00:00Z",
        "{}",
      );
      insPth.run(
        "pth-claude",
        "t-claude",
        "claudeAgent",
        JSON.stringify({ nativeThreadRef: { nativeId: "c-1", driver: "claudeAgent" } }),
      );
      insItem.run("t-claude", "pth-claude", null, "compaction", "{}");

      insT.run(
        "t-pi-overridden",
        "p1",
        "claudeAgent",
        "Overridden",
        "2026-03-01T08:55:00Z",
        "2026-03-02T09:00:00Z",
        "{}",
      );
      insPth.run(
        "pth-pi-overridden",
        "t-pi-overridden",
        "pi",
        JSON.stringify({ nativeThreadRef: { nativeId: "c-2", driver: "claudeAgent" } }),
      );
      insItem.run("t-pi-overridden", "pth-pi-overridden", null, "compaction", "{}");

      return db;
    };

    const params = { $since: "2026-03-01T00:00:00Z" };
    const noneDb = populate("none");
    const threadDb = populate("thread");
    const bothDb = populate("thread_and_type");
    try {
      const noneRows = noneDb.prepare(sessions.queries.piSessions).all(params);
      const threadRows = threadDb.prepare(sessions.queries.piSessions).all(params);
      const bothRows = bothDb.prepare(sessions.queries.piSessions).all(params);

      expect(threadRows).toEqual(noneRows);
      expect(bothRows).toEqual(noneRows);

      const threadSummary = bothRows
        .filter((r) => r.kind === "thread")
        .map((r) => ({
          app: r.app,
          file: r.file,
          compactions: r.compactions,
          providerThread: r.providerThread,
        }));
      expect(threadSummary).toEqual([
        { app: "t-multi", file: "/pi/a.jsonl", compactions: 3, providerThread: "pth-multi" },
        { app: "t-multi", file: "/pi/b.jsonl", compactions: 2, providerThread: "pth-multi" },
        { app: "t-single", file: "/pi/single.jsonl", compactions: 3, providerThread: "pth-single" },
        { app: "t-empty", file: null, compactions: 1, providerThread: "pth-empty" },
        { app: "t-legacy", file: null, compactions: 1, providerThread: "pth-legacy" },
        { app: "t-bare", file: null, compactions: 0, providerThread: null },
      ]);

      // $since filters out turn-b-old while keeping turn-a
      const turnRows = bothRows.filter((r) => r.kind === "turn");
      expect(turnRows).toEqual([
        expect.objectContaining({
          app: "t-multi",
          file: "/pi/a.jsonl",
          input: 10,
          output: 2,
          providerThread: "pth-multi",
        }),
      ]);

      // Verify EXPLAIN QUERY PLAN: no correlated subqueries on turn_items or pi_refs, and idx_ti_thread wins over idx_ti_type
      for (const [mode, db] of [
        ["none", noneDb],
        ["thread", threadDb],
        ["thread_and_type", bothDb],
      ] as const) {
        const plan = db
          .prepare(`EXPLAIN QUERY PLAN ${sessions.queries.piSessions}`)
          .all(params) as { id: number; parent: number; detail: string }[];
        const byId = new Map(plan.map((row) => [row.id, row]));
        for (const row of plan) {
          const parent = byId.get(row.parent);
          if (parent?.detail.startsWith("CORRELATED")) {
            expect(row.detail).not.toMatch(
              /\b(?:orchestration_v2_projection_turn_items|ti|pi_refs|other)\b/u,
            );
          }
        }
        if (mode === "thread_and_type") {
          const details = plan.map((r) => r.detail);
          expect(details).toContainEqual(
            expect.stringMatching(/SEARCH ti USING INDEX idx_ti_thread/u),
          );
          expect(details).not.toContainEqual(expect.stringMatching(/idx_ti_type/u));
        }
      }
    } finally {
      noneDb.close();
      threadDb.close();
      bothDb.close();
    }
  });

  it("usageBaseQuery + joinUsage matches usageQuery row-for-row across all row kinds, edge cases, and active-WAL DBs", () => {
    const USAGE_KEYS = [
      "active",
      "at",
      "cacheRead",
      "cacheRewrite",
      "cacheWrite",
      "cacheWrite1h",
      "compactions",
      "completedAt",
      "cwd",
      "driven",
      "hour",
      "input",
      "kind",
      "model",
      "output",
      "provider",
      "reasoning",
      "requests",
      "startedAt",
      "status",
      "subagent",
      "threadId",
    ];
    const normalize = (rows: readonly Record<string, unknown>[]) =>
      rows
        .map((row) => {
          expect(Object.keys(row).sort()).toEqual(USAGE_KEYS);
          return JSON.stringify(USAGE_KEYS.map((key) => row[key] ?? null));
        })
        .sort();

    expect(sessions.queries.usageBase).toBe(usageBaseQuery);
    expect(sessions.joinUsage).toBe(joinUsage);
    expect(usageBaseQuery).not.toContain("$scanCache");

    const populate = (db: DatabaseSync) => {
      db.exec(`
        CREATE INDEX idx_pth_thread ON orchestration_v2_projection_provider_threads(thread_id);
        CREATE INDEX idx_pt_thread ON orchestration_v2_projection_provider_turns(thread_id);
        CREATE INDEX idx_pt_pth ON orchestration_v2_projection_provider_turns(provider_thread_id);
        CREATE INDEX idx_ti_type ON orchestration_v2_projection_turn_items(type, thread_id, provider_thread_id);
      `);
      const insProj = db.prepare(`INSERT INTO projection_projects VALUES (?, ?)`);
      insProj.run("p-main", "/work/app.v2");
      insProj.run("p-other", "/work/my repo_1");
      insProj.run("p-tie-b", "/work/b_dir");
      insProj.run("p-tie-a", "/work/a.dir");

      const insT = db.prepare(
        `INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      const insPth = db.prepare(
        `INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?)`,
      );
      const insTurn = db.prepare(
        `INSERT INTO orchestration_v2_projection_provider_turns VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insItem = db.prepare(
        `INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?)`,
      );
      const insRt = db.prepare(`INSERT INTO provider_session_runtime VALUES (?, ?, ?, ?)`);

      // 1. Non-native thread (gemini) + subagent + Pi-switched compaction exclusion
      insT.run(
        "t-gem",
        "p-main",
        "gemini",
        "Gemini",
        "2026-03-05T00:00:00.000Z",
        "2026-03-05T01:00:00.000Z",
        JSON.stringify({ modelSelection: { model: "gemini-pro" } }),
      );
      insT.run(
        "t-gem-sub",
        "p-main",
        "gemini",
        "Gemini Sub",
        "2026-03-05T00:10:00.000Z",
        "2026-03-05T01:00:00.000Z",
        JSON.stringify({
          modelSelection: { model: "gemini-flash" },
          worktreePath: "/work/wt_gem",
          lineage: { parentThreadId: "t-gem", relationshipToParent: "subagent" },
        }),
      );
      insPth.run("pth-gem", "t-gem", "gemini", JSON.stringify({ driver: "gemini" }));
      insPth.run("pth-gem-sub", "t-gem-sub", "gemini", JSON.stringify({ driver: "gemini" }));
      insPth.run(
        "pth-gem-pi",
        "t-gem",
        "pi-inst",
        JSON.stringify({ nativeThreadRef: { nativeId: "/pi/g.jsonl", driver: "pi" } }),
      );
      insTurn.run(
        "turn-gem-1",
        "t-gem",
        "pth-gem",
        null,
        "2026-03-05T00:01:00.000Z",
        "2026-03-05T00:02:00.000Z",
        "completed",
        JSON.stringify({
          turnTokenUsage: {
            inputTokens: 100,
            cachedInputTokens: 20,
            cacheCreationTokens: 5,
            outputTokens: 40,
            reasoningTokens: 10,
          },
        }),
      );
      insTurn.run(
        "turn-gem-sub",
        "t-gem-sub",
        "pth-gem-sub",
        null,
        "2026-03-05T00:11:00.000Z",
        null,
        "interrupted",
        JSON.stringify({ turnTokenUsage: { inputTokens: 30, outputTokens: 12 } }),
      );
      insItem.run("t-gem", "pth-gem", "turn-gem-1", "compaction", "{}");
      insItem.run("t-gem", null, null, "compaction", "{}");
      insItem.run("t-gem", "pth-gem-pi", null, "compaction", "{}");

      // 2. Claude parent with main cache (sub=0) -> turns become activity, meta_gone suppressed
      insT.run(
        "t-c-parent",
        "p-main",
        "claudeAgent",
        "Claude Parent",
        "2026-03-05T02:00:00.000Z",
        "2026-03-05T03:00:00.000Z",
        JSON.stringify({ modelSelection: { model: "claude-opus" } }),
      );
      insPth.run(
        "pth-c-parent",
        "t-c-parent",
        "claudeAgent",
        JSON.stringify({
          createdAt: "2026-03-05T02:00:00.000Z",
          nativeThreadRef: { nativeId: "c-parent", driver: "claudeAgent" },
        }),
      );
      insTurn.run(
        "turn-c-parent",
        "t-c-parent",
        "pth-c-parent",
        null,
        "2026-03-05T02:01:00.000Z",
        "2026-03-05T02:02:00.000Z",
        "completed",
        JSON.stringify({ turnTokenUsage: { inputTokens: 200, outputTokens: 50 } }),
      );
      insItem.run("t-c-parent", "pth-c-parent", "turn-c-parent", "compaction", "{}");
      insItem.run("t-c-parent", "pth-c-parent", "turn-c-parent", "compaction", "{}");

      // 3. Claude subagent with ONLY subagent cache (sub=1) -> turns remain turn, meta_gone emitted, known enriches sub=1
      insT.run(
        "t-c-sub",
        "p-main",
        "claudeAgent",
        "Claude Sub",
        "2026-03-05T02:10:00.000Z",
        "2026-03-05T03:00:00.000Z",
        JSON.stringify({
          modelSelection: { model: "claude-sonnet" },
          lineage: { parentThreadId: "t-c-parent", relationshipToParent: "subagent" },
        }),
      );
      insPth.run(
        "pth-c-sub",
        "t-c-sub",
        "claudeAgent",
        JSON.stringify({
          createdAt: "2026-03-05T02:10:00.000Z",
          nativeThreadRef: { nativeId: "c-sub-only", driver: "claudeAgent" },
        }),
      );
      insTurn.run(
        "turn-c-sub",
        "t-c-sub",
        "pth-c-sub",
        null,
        "2026-03-05T02:11:00.000Z",
        "2026-03-05T02:12:00.000Z",
        "completed",
        JSON.stringify({ turnTokenUsage: { inputTokens: 60, outputTokens: 15 } }),
      );
      insItem.run("t-c-sub", "pth-c-sub", "turn-c-sub", "compaction", "{}");

      // 4. Multi-provider_thread gone Claude session (no cache) with compactions on BOTH provider_threads & worktree cwd tie-break
      insT.run(
        "t-c-multi-1",
        "p-tie-b",
        "claudeAgent",
        "Multi 1",
        "2026-03-05T03:00:00.000Z",
        "2026-03-05T04:00:00.000Z",
        JSON.stringify({ modelSelection: { model: "claude-haiku" } }),
      );
      insT.run(
        "t-c-multi-2",
        "p-tie-a",
        "codex", // default_provider != claudeAgent -> model is NULL on this pth
        "Multi 2",
        "2026-03-05T03:05:00.000Z",
        "2026-03-05T04:00:00.000Z",
        JSON.stringify({ modelSelection: { model: "gpt-5" } }),
      );
      insPth.run(
        "pth-c-multi-b",
        "t-c-multi-1",
        "claudeAgent",
        JSON.stringify({
          createdAt: "2026-03-05T03:00:00.000Z",
          nativeThreadRef: { nativeId: "c-multi-gone", driver: "claudeAgent" },
        }),
      );
      insPth.run(
        "pth-c-multi-a",
        "t-c-multi-2",
        "claudeAgent",
        JSON.stringify({
          createdAt: "2026-03-05T03:00:00.000Z",
          nativeThreadRef: { nativeId: "c-multi-gone", driver: "claudeAgent" },
        }),
      );
      insTurn.run(
        "turn-c-multi-1",
        "t-c-multi-1",
        "pth-c-multi-b",
        null,
        "2026-03-05T03:01:00.000Z",
        "2026-03-05T03:02:00.000Z",
        "completed",
        JSON.stringify({ turnTokenUsage: { inputTokens: 80, outputTokens: 20 } }),
      );
      insItem.run("t-c-multi-1", "pth-c-multi-b", "turn-c-multi-1", "compaction", "{}");
      insItem.run("t-c-multi-2", "pth-c-multi-a", null, "compaction", "{}");
      insItem.run("t-c-multi-2", "pth-c-multi-a", null, "compaction", "{}");

      // 5. Claude session created BEFORE $since, with cache row BEFORE $since (sub=0) AND turn AFTER $since
      //    -> has_main_cache MUST be true so the post-$since turn becomes activity, and known still enriches post-$since cache rows!
      insT.run(
        "t-c-old",
        "p-other",
        "claudeAgent",
        "Old Claude",
        "2026-02-20T00:00:00.000Z",
        "2026-03-05T05:00:00.000Z",
        JSON.stringify({ modelSelection: { model: "claude-opus" } }),
      );
      insPth.run(
        "pth-c-old",
        "t-c-old",
        "claudeAgent",
        JSON.stringify({
          createdAt: "2026-02-20T00:00:00.000Z",
          nativeThreadRef: { nativeId: "c-old-pre-since", driver: "claudeAgent" },
        }),
      );
      insTurn.run(
        "turn-c-old-post",
        "t-c-old",
        "pth-c-old",
        null,
        "2026-03-05T05:00:00.000Z",
        "2026-03-05T05:01:00.000Z",
        "completed",
        JSON.stringify({ turnTokenUsage: { inputTokens: 90, outputTokens: 30 } }),
      );
      insItem.run("t-c-old", "pth-c-old", "turn-c-old-post", "compaction", "{}");

      // 6. Claude session still on disk ($native) -> excluded from claude_base
      insT.run(
        "t-c-native",
        "p-main",
        "claudeAgent",
        "On Disk",
        "2026-03-05T06:00:00.000Z",
        "2026-03-05T07:00:00.000Z",
        JSON.stringify({ modelSelection: { model: "claude-opus" } }),
      );
      insPth.run(
        "pth-c-native",
        "t-c-native",
        "claudeAgent",
        JSON.stringify({
          createdAt: "2026-03-05T06:00:00.000Z",
          nativeThreadRef: { nativeId: "c-on-disk", driver: "claudeAgent" },
        }),
      );
      insTurn.run(
        "turn-c-native",
        "t-c-native",
        "pth-c-native",
        null,
        "2026-03-05T06:01:00.000Z",
        "2026-03-05T06:02:00.000Z",
        "completed",
        JSON.stringify({ turnTokenUsage: { inputTokens: 999, outputTokens: 111 } }),
      );

      // 7. Resumed sessions: one with cwd, one with NULL cwd (falls back to folder while keeping driven=1), one invalid JSON, one null resume
      insRt.run(
        "claudeAgent",
        "t-r-1",
        JSON.stringify({ resume: "c-resumed-cwd" }),
        JSON.stringify({ cwd: "/resumed/path" }),
      );
      insRt.run("claudeAgent", "t-r-2", JSON.stringify({ resume: "c-resumed-nocwd" }), "{}");
      insRt.run(
        "claudeAgent",
        "t-r-bad",
        JSON.stringify({ resume: "c-resumed-badjson" }),
        "{not-json",
      );
      insRt.run("claudeAgent", "t-r-null", JSON.stringify({}), JSON.stringify({ cwd: "/ignored" }));
    };

    const sinceIso = "2026-03-05T00:00:00.000Z";
    const sinceMs = Date.parse(sinceIso);
    const native = ["c-on-disk"];
    const scanCacheRows = [
      // Main cache for c-parent: start, cached (with 0 counters), hour=0
      { s: "c-parent", sub: 0, dir: "-work-app-v2", day: "2026-03-05", start: 1 },
      {
        s: "c-parent",
        sub: 0,
        dir: "-work-app-v2",
        day: "2026-03-05",
        model: "claude-opus",
        u: 0,
        c: 500,
        w: 40,
        w1h: 10,
        rw: 5,
        o: 50,
        r: 0,
        n: 2,
        a: 15,
      },
      { s: "c-parent", sub: 0, dir: "-work-app-v2", day: "2026-03-05", hour: 0, n: 2 },
      // Subagent-only cache for c-sub-only (start=1 with sub=1 must NOT emit compactions)
      { s: "c-sub-only", sub: 1, dir: "-work-app-v2", day: "2026-03-05", start: 1 },
      {
        s: "c-sub-only",
        sub: 1,
        dir: "-work-app-v2",
        day: "2026-03-05",
        model: "claude-sonnet",
        u: 10,
        o: 5,
        n: 1,
      },
      // Pre-$since main cache row for c-old-pre-since (must set hasMainCache even though filtered out by sinceDay)
      { s: "c-old-pre-since", sub: 0, dir: "-work-my-repo-1", day: "2026-02-20", start: 1 },
      // Post-$since cached row for c-old-pre-since (enriched by known even though created < $since)
      {
        s: "c-old-pre-since",
        sub: 0,
        dir: "-work-my-repo-1",
        day: "2026-03-05",
        model: "claude-opus",
        u: 77,
        o: 11,
        n: 1,
      },
      // Resumed with cwd -> driven=1, cwd=/resumed/path
      { s: "c-resumed-cwd", sub: 0, dir: "-unmatched", day: "2026-03-05", start: 1 },
      // Resumed without cwd -> driven=1, cwd falls back to folder /work/my repo_1
      { s: "c-resumed-nocwd", sub: 0, dir: "-work-my-repo-1", day: "2026-03-05", start: 1 },
      // Invalid runtime_payload_json -> NOT in resumed -> driven=0, cwd from folder
      { s: "c-resumed-badjson", sub: 0, dir: "-work-wt-gem", day: "2026-03-05", start: 1 },
      // CLI-only gone session matched only by folder -> driven=0, cwd from folder
      {
        s: "c-cli-only",
        sub: 0,
        dir: "-work-app-v2",
        day: "2026-03-05",
        model: "claude-sonnet",
        u: 33,
        o: 9,
        n: 1,
      },
      // Unmatched session -> driven=0, cwd=null
      { s: "c-orphan", sub: 0, dir: "-nowhere", day: "2026-03-05", start: 1 },
    ];

    const assertParity = (db: DatabaseSync, cacheInput: readonly object[]) => {
      const expected = db.prepare(sessions.queries.usage).all({
        $since: sinceIso,
        $native: JSON.stringify(native),
        $scanCache: JSON.stringify(cacheInput),
      });
      const baseRows = db.prepare(usageBaseQuery).all({
        $since: sinceIso,
        $native: JSON.stringify(native),
      });
      const actual = joinUsage(baseRows, sinceMs, cacheInput);
      expect(normalize(actual)).toEqual(normalize(expected));
      return actual;
    };

    // In-memory parity across full scanCache, empty scanCache, and non-array scanCache
    const memDb = createStateDb();
    try {
      populate(memDb);
      const joined = assertParity(memDb, scanCacheRows);
      // Spot-check key behaviors
      expect(
        joined.find((r) => r.kind === "thread" && r.threadId === "c-parent")?.compactions,
      ).toBe(2);
      expect(
        joined.find((r) => r.kind === "thread" && r.threadId === "c-parent" && r.subagent === 1)
          ?.compactions,
      ).toBeNull();
      expect(
        joined.find((r) => r.kind === "activity" && r.threadId === "c-old-pre-since"),
      ).toMatchObject({ input: null, output: null, cwd: "/work/my repo_1" });
      expect(
        joined.find((r) => r.kind === "thread" && r.threadId === "c-resumed-nocwd"),
      ).toMatchObject({ driven: 1, cwd: "/work/my repo_1" });
      expect(
        joined.find((r) => r.kind === "thread" && r.threadId === "c-resumed-badjson"),
      ).toMatchObject({ driven: 0, cwd: "/work/wt_gem" });
      expect(joined.some((r) => r.threadId === "c-on-disk")).toBe(false);

      // Multi-pth gone session summed compactions = 3 across both provider_threads
      const goneMulti = joined.find(
        (r) => r.kind === "thread" && r.provider === "claudeAgent" && r.compactions === 3,
      );
      expect(goneMulti).toMatchObject({ cwd: "/work/a.dir", model: null, driven: 1 });

      // Empty and missing/non-array scanCache inputs match $scanCache = "[]"
      const emptyJoined = assertParity(memDb, []);
      const baseRows = memDb.prepare(usageBaseQuery).all({
        $since: sinceIso,
        $native: JSON.stringify(native),
      });
      expect(normalize(joinUsage(baseRows, sinceMs, undefined))).toEqual(normalize(emptyJoined));
      expect(normalize(joinUsage(baseRows, sinceMs, null))).toEqual(normalize(emptyJoined));

      // Verify EXPLAIN QUERY PLAN for usageBaseQuery has no correlated full scans
      const plan = memDb
        .prepare(`EXPLAIN QUERY PLAN ${usageBaseQuery}`)
        .all({ $since: sinceIso, $native: JSON.stringify(native) }) as {
        id: number;
        parent: number;
        detail: string;
      }[];
      const byId = new Map(plan.map((row) => [row.id, row]));
      for (const row of plan) {
        const parent = byId.get(row.parent);
        if (parent?.detail.startsWith("CORRELATED")) {
          expect(row.detail).not.toMatch(
            /\bSCAN (?:orchestration_v2_projection_provider_threads|orchestration_v2_projection_provider_turns|orchestration_v2_projection_turn_items|pth|pt|ti)\b/u,
          );
        }
      }
    } finally {
      memDb.close();
    }

    // Active-WAL SQLite DB parity (uncheckpointed writes in -wal read from a separate read-only handle)
    const dir = mkdtempSync(join(tmpdir(), "whohosts-wal-"));
    const dbPath = join(dir, "statev2.sqlite");
    const writer = new DatabaseSync(dbPath);
    try {
      writer.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
      writer.exec(`
        CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, workspace_root TEXT);
        CREATE TABLE orchestration_v2_projection_threads (
          thread_id TEXT PRIMARY KEY, project_id TEXT, default_provider TEXT, title TEXT,
          created_at TEXT, updated_at TEXT, payload_json TEXT
        );
        CREATE TABLE orchestration_v2_projection_provider_threads (
          provider_thread_id TEXT PRIMARY KEY, thread_id TEXT, provider TEXT, payload_json TEXT
        );
        CREATE TABLE orchestration_v2_projection_provider_turns (
          provider_turn_id TEXT PRIMARY KEY, thread_id TEXT, provider_thread_id TEXT,
          run_attempt_id TEXT, started_at TEXT, completed_at TEXT, status TEXT, payload_json TEXT
        );
        CREATE TABLE orchestration_v2_projection_turn_items (
          thread_id TEXT, provider_thread_id TEXT, provider_turn_id TEXT, type TEXT, payload_json TEXT
        );
        CREATE TABLE provider_session_runtime (
          provider_name TEXT, thread_id TEXT, resume_cursor_json TEXT, runtime_payload_json TEXT
        );
      `);
      populate(writer);
      const reader = new DatabaseSync(dbPath, { readOnly: true });
      try {
        assertParity(reader, scanCacheRows);
        assertParity(reader, []);
      } finally {
        reader.close();
      }
    } finally {
      writer.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("LINKS queries handle escaped \\u keys and missing, empty, null, or non-array pullRequests without instr prefilters", () => {
    expect(sessions.queries.pullKeys).not.toContain("instr(");
    expect(sessions.queries.pulls).not.toContain("instr(");

    const db = createStateDb();
    try {
      const insT = db.prepare(
        `INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      const pr = (number: number, linkedAt: string) => ({
        host: "github.com",
        repository: "org/repo",
        number,
        source: "agent",
        linkedAt,
        snapshot: {
          state: "open",
          syncedAt: linkedAt,
          author: { login: "maxi" },
        },
      });

      insT.run(
        "t-null",
        null,
        "codex",
        "Null",
        "2026-03-01T00:00:00Z",
        "2026-03-01T01:00:00Z",
        null,
      );
      insT.run(
        "t-missing",
        null,
        "codex",
        "Missing",
        "2026-03-01T00:00:00Z",
        "2026-03-01T01:00:00Z",
        "{}",
      );
      insT.run(
        "t-unicode-no-pr",
        null,
        "codex",
        "Unicode",
        "2026-03-01T00:00:00Z",
        "2026-03-01T01:00:00Z",
        '{"note":"caf\\u00e9"}',
      );
      insT.run(
        "t-pr-null",
        null,
        "codex",
        "PR null",
        "2026-03-01T00:00:00Z",
        "2026-03-01T01:00:00Z",
        JSON.stringify({ pullRequests: null }),
      );
      insT.run(
        "t-pr-empty",
        null,
        "codex",
        "PR empty",
        "2026-03-01T00:00:00Z",
        "2026-03-01T01:00:00Z",
        JSON.stringify({ pullRequests: [] }),
      );
      insT.run(
        "t-pr-object",
        null,
        "codex",
        "PR object",
        "2026-03-01T00:00:00Z",
        "2026-03-01T01:00:00Z",
        JSON.stringify({ pullRequests: { number: 999 } }),
      );
      insT.run(
        "t-pr-scalar",
        null,
        "codex",
        "PR scalar",
        "2026-03-01T00:00:00Z",
        "2026-03-01T01:00:00Z",
        JSON.stringify({ pullRequests: "none" }),
      );
      insT.run(
        "t-pr-populated",
        null,
        "codex",
        "Populated",
        "2026-03-01T00:00:00Z",
        "2026-03-01T02:00:00Z",
        JSON.stringify({
          modelSelection: { model: "gpt-5" },
          pullRequests: [pr(101, "2026-03-01T01:10:00Z"), pr(102, "2026-03-01T01:20:00Z")],
        }),
      );
      insT.run(
        "t-pr-escaped",
        null,
        "claudeAgent",
        "Escaped",
        "2026-03-01T00:00:00Z",
        "2026-03-01T02:00:00Z",
        JSON.stringify({
          modelSelection: { model: "claude-opus" },
          pullRequests: [pr(103, "2026-03-01T01:30:00Z")],
        }).replace("pullRequests", "pull\\u0052equests"),
      );

      const keys = db.prepare(sessions.queries.pullKeys).all();
      expect(keys).toEqual([
        { repo: "org/repo", number: 101, state: "open", synced: "2026-03-01T01:10:00Z" },
        { repo: "org/repo", number: 102, state: "open", synced: "2026-03-01T01:20:00Z" },
        { repo: "org/repo", number: 103, state: "open", synced: "2026-03-01T01:30:00Z" },
      ]);

      const pulls = db
        .prepare(sessions.queries.pulls)
        .all({ $since: "2026-03-01T00:00:00Z", $github: "[]" });
      expect(pulls).toEqual([
        expect.objectContaining({
          provider: "codex",
          model: "gpt-5",
          repo: "org/repo",
          state: "open",
        }),
        expect.objectContaining({
          provider: "codex",
          model: "gpt-5",
          repo: "org/repo",
          state: "open",
        }),
        expect.objectContaining({
          provider: "claudeAgent",
          model: "claude-opus",
          repo: "org/repo",
          state: "open",
        }),
      ]);
    } finally {
      db.close();
    }
  });

  it("usageQuery handles empty and populated $scanCache with duplicate and null workspace_root without UNION merge sorts in folders", () => {
    const db = createStateDb();
    try {
      const insProj = db.prepare(`INSERT INTO projection_projects VALUES (?, ?)`);
      insProj.run("p-null-1", null);
      insProj.run("p-null-2", null);
      insProj.run("p-dup-1", "/work/dup");
      insProj.run("p-dup-2", "/work/dup");
      insProj.run("p-col-1", "/work/a_dir");
      insProj.run("p-col-2", "/work/a.dir");
      insProj.run("p-col-3", "/work/a dir");

      const insT = db.prepare(
        `INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      insT.run(
        "t-dup-wt",
        "p-dup-1",
        "gemini",
        "Dup WT",
        "2026-03-05T00:00:00Z",
        "2026-03-05T01:00:00Z",
        JSON.stringify({ worktreePath: "/work/dup" }),
      );
      insT.run(
        "t-col-wt",
        "p-col-1",
        "gemini",
        "Col WT",
        "2026-03-05T00:05:00Z",
        "2026-03-05T01:00:00Z",
        JSON.stringify({ worktreePath: "/work/a-dir" }),
      );
      insT.run(
        "t-wt-only",
        "p-null-1",
        "claudeAgent",
        "WT Only",
        "2026-03-05T00:10:00Z",
        "2026-03-05T01:00:00Z",
        JSON.stringify({ worktreePath: "/work/wt_only" }),
      );
      insT.run(
        "t-null-wt",
        "p-null-2",
        "claudeAgent",
        "Null WT",
        "2026-03-05T00:15:00Z",
        "2026-03-05T01:00:00Z",
        JSON.stringify({ worktreePath: null }),
      );
      insT.run(
        "t-no-wt",
        "p-null-2",
        "claudeAgent",
        "No WT",
        "2026-03-05T00:20:00Z",
        "2026-03-05T01:00:00Z",
        "{}",
      );

      const insRt = db.prepare(`INSERT INTO provider_session_runtime VALUES (?, ?, ?, ?)`);
      insRt.run(
        "claudeAgent",
        "t-wt-only",
        JSON.stringify({ resume: "c-res-cwd" }),
        JSON.stringify({ cwd: "/work/runtime-cwd" }),
      );
      insRt.run("claudeAgent", "t-null-wt", JSON.stringify({ resume: "c-res-nocwd" }), "{}");
      insRt.run("claudeAgent", "t-no-wt", JSON.stringify({ resume: "c-res-bad" }), "{bad-json");

      const sinceIso = "2026-03-05T00:00:00.000Z";
      const sinceMs = Date.parse(sinceIso);
      const normalize = (rows: readonly Record<string, unknown>[]) =>
        rows
          .map((row) =>
            JSON.stringify(
              Object.keys(row)
                .sort()
                .map((key) => [key, row[key] ?? null]),
            ),
          )
          .sort();

      // Empty $scanCache: returns non-native threads with exact parity to usageBaseQuery + joinUsage
      const emptyUsage = db
        .prepare(sessions.queries.usage)
        .all({ $since: sinceIso, $scanCache: "[]", $native: "[]" });
      const baseRows = db.prepare(usageBaseQuery).all({ $since: sinceIso, $native: "[]" });
      expect(normalize(emptyUsage)).toEqual(normalize(joinUsage(baseRows, sinceMs, [])));
      expect(emptyUsage.filter((r) => r.kind === "thread" && r.provider === "gemini")).toHaveLength(
        2,
      );

      // Populated $scanCache: deduplicates duplicate roots, ignores NULL workspace_root, picks min(root) on collisions
      const cacheRows = [
        { s: "c-dup", sub: 0, dir: "-work-dup", day: "2026-03-05", start: 1 },
        { s: "c-col", sub: 0, dir: "-work-a-dir", day: "2026-03-05", start: 1 },
        { s: "c-wt", sub: 0, dir: "-work-wt-only", day: "2026-03-05", start: 1 },
        { s: "c-res-cwd", sub: 0, dir: "-work-dup", day: "2026-03-05", start: 1 },
        { s: "c-res-nocwd", sub: 0, dir: "-work-a-dir", day: "2026-03-05", start: 1 },
        { s: "c-miss", sub: 0, dir: "-work-missing", day: "2026-03-05", start: 1 },
      ];
      const populatedUsage = db.prepare(sessions.queries.usage).all({
        $since: sinceIso,
        $scanCache: JSON.stringify(cacheRows),
        $native: "[]",
      });
      expect(normalize(populatedUsage)).toEqual(normalize(joinUsage(baseRows, sinceMs, cacheRows)));
      expect(populatedUsage.find((r) => r.threadId === "c-dup")).toMatchObject({
        cwd: "/work/dup",
        driven: 0,
      });
      expect(populatedUsage.find((r) => r.threadId === "c-col")).toMatchObject({
        cwd: "/work/a dir",
        driven: 0,
      });
      expect(populatedUsage.find((r) => r.threadId === "c-wt")).toMatchObject({
        cwd: "/work/wt_only",
        driven: 0,
      });
      expect(populatedUsage.find((r) => r.threadId === "c-res-cwd")).toMatchObject({
        cwd: "/work/runtime-cwd",
        driven: 1,
      });
      expect(populatedUsage.find((r) => r.threadId === "c-res-nocwd")).toMatchObject({
        cwd: "/work/a dir",
        driven: 1,
      });
      expect(populatedUsage.find((r) => r.threadId === "c-miss")).toMatchObject({
        cwd: null,
        driven: 0,
      });

      // Verify EXPLAIN QUERY PLAN for folders / meta_folder uses UNION ALL (no MERGE (UNION))
      for (const plan of [
        db
          .prepare(`EXPLAIN QUERY PLAN ${sessions.queries.usage}`)
          .all({ $since: sinceIso, $scanCache: "[]", $native: "[]" }),
        db
          .prepare(`EXPLAIN QUERY PLAN ${sessions.queries.usage}`)
          .all({ $since: sinceIso, $scanCache: JSON.stringify(cacheRows), $native: "[]" }),
        db.prepare(`EXPLAIN QUERY PLAN ${usageBaseQuery}`).all({ $since: sinceIso, $native: "[]" }),
      ] as { detail: string }[][]) {
        expect(plan.map((row) => row.detail)).not.toContainEqual(
          expect.stringMatching(/MERGE \(UNION\)/u),
        );
      }
    } finally {
      db.close();
    }
  });

  it("usageBaseQuery gates cache-only metadata on $hasCache and shares materialized non_native_threads across branches", () => {
    const db = createStateDb();
    try {
      db.exec(`
        CREATE INDEX idx_pt_thread ON orchestration_v2_projection_provider_turns(thread_id);
        CREATE INDEX idx_pt_pth ON orchestration_v2_projection_provider_turns(provider_thread_id);
      `);
      db.prepare(`INSERT INTO projection_projects VALUES (?, ?)`).run("p1", "/work/app");
      const insT = db.prepare(
        `INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      const insPth = db.prepare(
        `INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?)`,
      );
      const insTurn = db.prepare(
        `INSERT INTO orchestration_v2_projection_provider_turns VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insRt = db.prepare(`INSERT INTO provider_session_runtime VALUES (?, ?, ?, ?)`);

      // Non-native thread created before $since with multiple turns after $since, plus a subagent
      insT.run(
        "t-gem-old",
        "p1",
        "gemini",
        "Gemini Old",
        "2026-02-01T00:00:00Z",
        "2026-03-05T02:00:00Z",
        JSON.stringify({ modelSelection: { model: "gemini-2.5-pro" } }),
      );
      insT.run(
        "t-gem-sub",
        "p1",
        "gemini",
        "Gemini Sub",
        "2026-03-05T00:30:00Z",
        "2026-03-05T02:00:00Z",
        JSON.stringify({
          modelSelection: { model: "gemini-2.5-flash" },
          worktreePath: "/work/wt-sub",
          lineage: { parentThreadId: "t-gem-old", relationshipToParent: "subagent" },
        }),
      );
      insT.run(
        "t-claude",
        "p1",
        "claudeAgent",
        "Claude",
        "2026-03-05T00:00:00Z",
        "2026-03-05T01:00:00Z",
        JSON.stringify({ modelSelection: { model: "claude-opus" }, worktreePath: "/work/wt-c" }),
      );
      insPth.run("pth-gem-old", "t-gem-old", "gemini", JSON.stringify({ driver: "gemini" }));
      insPth.run("pth-gem-sub", "t-gem-sub", "gemini", JSON.stringify({ driver: "gemini" }));
      insPth.run(
        "pth-claude",
        "t-claude",
        "claudeAgent",
        JSON.stringify({
          createdAt: "2026-03-05T00:00:00Z",
          nativeThreadRef: { nativeId: "c-1", driver: "claudeAgent" },
        }),
      );
      for (let i = 0; i < 4; i += 1) {
        insTurn.run(
          `turn-gem-${i}`,
          "t-gem-old",
          "pth-gem-old",
          null,
          `2026-03-05T00:0${i}:00Z`,
          `2026-03-05T00:0${i}:30Z`,
          "completed",
          JSON.stringify({ turnTokenUsage: { inputTokens: 10 + i, outputTokens: 5 + i } }),
        );
      }
      insTurn.run(
        "turn-gem-sub",
        "t-gem-sub",
        "pth-gem-sub",
        null,
        "2026-03-05T00:31:00Z",
        "2026-03-05T00:32:00Z",
        "completed",
        JSON.stringify({ turnTokenUsage: { inputTokens: 20, outputTokens: 8 } }),
      );
      insRt.run(
        "claudeAgent",
        "t-claude",
        JSON.stringify({ resume: "c-resumed" }),
        JSON.stringify({ cwd: "/work/resumed" }),
      );

      const sinceIso = "2026-03-05T00:00:00.000Z";
      const sinceMs = Date.parse(sinceIso);
      const normalize = (rows: readonly Record<string, unknown>[]) =>
        rows
          .map((row) =>
            JSON.stringify(
              Object.keys(row)
                .sort()
                .map((key) => [key, row[key] ?? null]),
            ),
          )
          .sort();

      // $hasCache = 0 skips meta_known, meta_resumed, and meta_folder while keeping exact empty-cache parity
      const noCacheRows = db
        .prepare(usageBaseQuery)
        .all({ $since: sinceIso, $native: "[]", $hasCache: 0 }) as Record<string, unknown>[];
      expect(
        noCacheRows.some(
          (r) => r.kind === "meta_known" || r.kind === "meta_resumed" || r.kind === "meta_folder",
        ),
      ).toBe(false);
      expect(noCacheRows.filter((r) => r.kind === "turn" && r.provider === "gemini")).toHaveLength(
        5,
      );
      expect(noCacheRows.find((r) => r.kind === "turn" && r.subagent === 1)?.threadId).toBe(
        "t-gem-old",
      );
      expect(noCacheRows.some((r) => r.kind === "meta_gone")).toBe(true);

      const expectedEmpty = db
        .prepare(sessions.queries.usage)
        .all({ $since: sinceIso, $native: "[]", $scanCache: "[]" });
      expect(normalize(joinUsage(noCacheRows, sinceMs, []))).toEqual(normalize(expectedEmpty));

      // $hasCache = 1 and unbound $hasCache both emit cache metadata and match populated-cache parity
      const cacheRows = [
        { s: "c-1", sub: 0, dir: "-work-wt-c", day: "2026-03-05", start: 1 },
        { s: "c-resumed", sub: 0, dir: "-work-app", day: "2026-03-05", start: 1 },
      ];
      const expectedPopulated = db.prepare(sessions.queries.usage).all({
        $since: sinceIso,
        $native: "[]",
        $scanCache: JSON.stringify(cacheRows),
      });
      const populatedParams: readonly Record<string, string | number>[] = [
        { $since: sinceIso, $native: "[]", $hasCache: 1 },
        { $since: sinceIso, $native: "[]" },
      ];
      for (const params of populatedParams) {
        const rows = db.prepare(usageBaseQuery).all(params) as Record<string, unknown>[];
        expect(rows.some((r) => r.kind === "meta_known")).toBe(true);
        expect(rows.some((r) => r.kind === "meta_resumed")).toBe(true);
        expect(rows.some((r) => r.kind === "meta_folder")).toBe(true);
        expect(normalize(joinUsage(rows, sinceMs, cacheRows))).toEqual(
          normalize(expectedPopulated),
        );
      }

      // EXPLAIN QUERY PLAN verifies materialized non_native_threads CTE + indexed turn lookup
      for (const [sql, params] of [
        [sessions.queries.usage, { $since: sinceIso, $native: "[]", $scanCache: "[]" }],
        [usageBaseQuery, { $since: sinceIso, $native: "[]", $hasCache: 0 }],
      ] as const) {
        const details = (
          db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(params) as { detail: string }[]
        ).map((row) => row.detail);
        expect(details).toContain("MATERIALIZE non_native_threads");
        expect(details).toContainEqual(
          expect.stringMatching(/SEARCH pt USING INDEX idx_pt_thread/u),
        );
      }
    } finally {
      db.close();
    }
  });

  it("titlesQuery and lineageQuery deduplicate disjoint native_threads via UNION ALL and PK-lookup threads", () => {
    const db = createStateDb();
    try {
      db.exec(`
        CREATE INDEX idx_pt_pth ON orchestration_v2_projection_provider_turns(provider_thread_id);
      `);
      const insT = db.prepare(
        `INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      const insPth = db.prepare(
        `INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?)`,
      );
      const insTurn = db.prepare(
        `INSERT INTO orchestration_v2_projection_provider_turns VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      // Thread with duplicate claudeAgent provider threads naming the same nativeId
      insT.run(
        "t-c",
        null,
        "claudeAgent",
        "Claude Dup",
        "2026-03-01T00:00:00Z",
        "2026-03-01T01:00:00Z",
        JSON.stringify({ lineage: { parentThreadId: "t-root", relationshipToParent: "fork" } }),
      );
      insPth.run(
        "pth-c-1",
        "t-c",
        "claudeAgent",
        JSON.stringify({ nativeThreadRef: { nativeId: "c-dup", driver: "claudeAgent" } }),
      );
      insPth.run(
        "pth-c-2",
        "t-c",
        "claudeAgent",
        JSON.stringify({ nativeThreadRef: { nativeId: "c-dup", driver: "claudeAgent" } }),
      );

      // Thread with two Pi provider threads pointing at the same session file
      insT.run(
        "t-pi",
        null,
        "pi-inst",
        "Pi Dup",
        "2026-03-01T00:00:00Z",
        "2026-03-01T02:00:00Z",
        "{}",
      );
      insPth.run(
        "pth-pi-1",
        "t-pi",
        "pi-inst",
        JSON.stringify({ nativeThreadRef: { nativeId: "/pi/dup.jsonl", driver: "pi" } }),
      );
      insPth.run(
        "pth-pi-2",
        "t-pi",
        "pi-inst",
        JSON.stringify({ nativeThreadRef: { driver: "pi" } }),
      );
      insTurn.run(
        "turn-pi-2",
        "t-pi",
        "pth-pi-2",
        null,
        "2026-03-01T00:10:00Z",
        "2026-03-01T00:11:00Z",
        "completed",
        JSON.stringify({ nativeThreadRef: { nativeId: "/pi/dup.jsonl", driver: "pi" } }),
      );

      expect(db.prepare(sessions.queries.titles).all()).toEqual([
        { provider: "claudeAgent", id: "c-dup", title: "Claude Dup", at: "2026-03-01T01:00:00Z" },
        { provider: "pi", id: "/pi/dup.jsonl", title: "Pi Dup", at: "2026-03-01T02:00:00Z" },
      ]);
      expect(db.prepare(sessions.queries.lineage).all()).toEqual([
        {
          provider: "claudeAgent",
          id: "c-dup",
          named: 1,
          thread: "t-c",
          title: "Claude Dup",
          at: "2026-03-01T01:00:00Z",
          opener: "t-root",
          relation: "fork",
        },
        {
          provider: "pi",
          id: "/pi/dup.jsonl",
          named: 1,
          thread: "t-pi",
          title: "Pi Dup",
          at: "2026-03-01T02:00:00Z",
          opener: null,
          relation: null,
        },
      ]);

      // Verify EXPLAIN QUERY PLAN uses CO-ROUTINE native_threads with UNION ALL + PK lookup on t
      for (const sql of [sessions.queries.titles, sessions.queries.lineage]) {
        const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as {
          id: number;
          parent: number;
          detail: string;
        }[];
        const details = plan.map((row) => row.detail);
        expect(details).toContain("CO-ROUTINE native_threads");
        expect(details).toContainEqual(
          expect.stringMatching(
            /SEARCH t USING INDEX sqlite_autoindex_orchestration_v2_projection_threads_1 \(thread_id=\?\)/u,
          ),
        );
        // native_threads itself uses UNION ALL (not MERGE (UNION))
        const nativeNode = plan.find((row) => row.detail === "CO-ROUTINE native_threads")!;
        const nativeChildren = plan
          .filter((row) => row.parent === nativeNode.id)
          .map((row) => row.detail);
        expect(nativeChildren).not.toContainEqual(expect.stringMatching(/MERGE \(UNION\)/u));
      }
    } finally {
      db.close();
    }
  });

  it("LINKS parses each PR payload with jsonb once in a streaming co-routine and skips non-object elements", () => {
    const db = createStateDb();
    try {
      db.prepare(
        `INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        "t-pr-mixed",
        null,
        "codex",
        "Mixed PR array",
        "2026-03-01T00:00:00Z",
        "2026-03-01T02:00:00Z",
        JSON.stringify({
          modelSelection: { model: "gpt-5" },
          pullRequests: [
            null,
            123,
            "not-an-object",
            true,
            [],
            {
              host: "github.com",
              repository: "org/repo",
              number: 77,
              source: "agent",
              linkedAt: "2026-03-01T01:00:00Z",
              snapshot: {
                state: "open",
                syncedAt: "2026-03-01T01:05:00Z",
                author: { login: "maxi" },
              },
            },
          ],
        }).replace("github.com", "\\u0067ithub.com"),
      );

      expect(db.prepare(sessions.queries.pullKeys).all()).toEqual([
        { repo: "org/repo", number: 77, state: "open", synced: "2026-03-01T01:05:00Z" },
      ]);
      expect(
        db.prepare(sessions.queries.pulls).all({ $since: "2026-03-01T00:00:00Z", $github: "[]" }),
      ).toEqual([
        expect.objectContaining({
          provider: "codex",
          model: "gpt-5",
          repo: "org/repo",
          state: "open",
        }),
      ]);

      for (const [sql, params] of [
        [sessions.queries.pullKeys, {}],
        [sessions.queries.pulls, { $since: "2026-03-01T00:00:00Z", $github: "[]" }],
      ] as const) {
        const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(params) as {
          id: number;
          parent: number;
          detail: string;
        }[];
        const linksNode = plan.find((row) => row.detail === "MATERIALIZE links")!;
        expect(linksNode).toBeDefined();
        const linksChildren = plan
          .filter((row) => row.parent === linksNode.id)
          .map((row) => row.detail);
        expect(linksChildren).toContainEqual(expect.stringMatching(/^CO-ROUTINE /u));
        expect(linksChildren).not.toContainEqual(expect.stringMatching(/^MATERIALIZE /u));

        const ops = db.prepare(`EXPLAIN ${sql}`).all(params) as { opcode: string; p4: string }[];
        const jsonbOps = ops.filter((op) => op.p4 === "jsonb(1)");
        expect(jsonbOps).toHaveLength(1);
      }
    } finally {
      db.close();
    }
  });

  it("lean pullKeysQuery preserves NULL-ordering and author-election parity with pullsQuery", () => {
    const db = createStateDb();
    try {
      const insT = db.prepare(
        `INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      // GitLab PRs determine `me` = "maxi" (3 gitlab links vs 2 other github links)
      insT.run(
        "t-gitlab",
        null,
        "codex",
        "GitLab PRs",
        "2026-03-01T00:00:00Z",
        "2026-03-01T05:00:00Z",
        JSON.stringify({
          pullRequests: [1, 2, 3].map((number) => ({
            host: "gitlab.com",
            repository: "org/gl",
            number,
            source: "auto",
            linkedAt: `2026-03-01T0${number}:00:00Z`,
            snapshot: {
              state: "open",
              syncedAt: `2026-03-01T0${number}:30:00Z`,
              author: { login: "maxi" },
            },
          })),
        }),
      );
      // PR #10 has two links: one with linkedAt="" (manual) and one with linkedAt=NULL (auto).
      // ORDER BY linked puts NULL before "", so the NULL (auto) link MUST win first_row!
      // For syncedAt DESC, "" > NULL, so the "" syncedAt (closed) link MUST win latest!
      insT.run(
        "t-null-order-1",
        null,
        "codex",
        "Null order 1",
        "2026-03-01T00:00:00Z",
        "2026-03-01T02:00:00Z",
        JSON.stringify({
          pullRequests: [
            {
              host: "github.com",
              repository: "org/repo",
              number: 10,
              source: "manual",
              linkedAt: "",
              snapshot: { state: "open", syncedAt: null, author: { login: "maxi" } },
            },
          ],
        }),
      );
      insT.run(
        "t-null-order-2",
        null,
        "codex",
        "Null order 2",
        "2026-03-01T00:00:00Z",
        "2026-03-01T03:00:00Z",
        JSON.stringify({
          pullRequests: [
            {
              host: "github.com",
              repository: "org/repo",
              number: 10,
              source: "auto",
              linkedAt: null,
              snapshot: { state: "closed", syncedAt: "", author: { login: "maxi" } },
            },
          ],
        }),
      );
      // PR #11 belongs to "other" -> excluded because `me` is "maxi" from GitLab PRs
      // PR #12 has author=null -> included; PR #13 linked after merged -> excluded
      insT.run(
        "t-filters",
        null,
        "codex",
        "Filters",
        "2026-03-01T00:00:00Z",
        "2026-03-01T04:00:00Z",
        JSON.stringify({
          pullRequests: [
            {
              host: "github.com",
              repository: "org/repo",
              number: 11,
              source: "auto",
              linkedAt: "2026-03-01T01:00:00Z",
              snapshot: {
                state: "open",
                syncedAt: "2026-03-01T02:00:00Z",
                author: { login: "other" },
              },
            },
            {
              host: "github.com",
              repository: "org/repo",
              number: 12,
              source: "auto",
              linkedAt: "2026-03-01T01:00:00Z",
              snapshot: { state: "open", syncedAt: "2026-03-01T02:00:00Z", author: null },
            },
            {
              host: "github.com",
              repository: "org/repo",
              number: 13,
              source: "auto",
              linkedAt: "2026-03-01T03:00:00Z",
              snapshot: {
                state: "merged",
                syncedAt: "2026-03-01T04:00:00Z",
                mergedAt: "2026-03-01T02:00:00Z",
                author: { login: "maxi" },
              },
            },
          ],
        }),
      );

      const keys = db.prepare(sessions.queries.pullKeys).all();
      expect(keys).toEqual([
        { repo: "org/repo", number: 10, state: "closed", synced: "" },
        { repo: "org/repo", number: 12, state: "open", synced: "2026-03-01T02:00:00Z" },
      ]);

      // Verify exact parity on (repo, state) for non-null linked PRs with pullsQuery
      const pulls = db
        .prepare(sessions.queries.pulls)
        .all({ $since: "2026-03-01T00:00:00Z", $github: "[]" }) as {
        repo: string;
        state: string;
      }[];
      expect(pulls.map((p) => [p.repo, p.state])).toEqual([
        ["org/repo", "open"],
        ["org/gl", "open"],
        ["org/gl", "open"],
        ["org/gl", "open"],
      ]);

      // Lean pullKeysQuery skips unused thread fields and parses payload_json once via jsonb_extract
      expect(sessions.queries.pullKeys).not.toContain("modelSelection");
      expect(sessions.queries.pullKeys).not.toContain("historyOrigin");
      const ops = db.prepare(`EXPLAIN ${sessions.queries.pullKeys}`).all() as { p4: string }[];
      expect(ops.filter((op) => op.p4?.startsWith("jsonb_extract("))).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("USAGE_SHARED_CTES skips plain native providers in pth_parsed while keeping pi/\\u/claude and merges meta_gone window sorts", () => {
    const db = createStateDb();
    try {
      db.prepare(`INSERT INTO projection_projects VALUES (?, ?)`).run("p1", "/work/app");
      const insT = db.prepare(
        `INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      const insPth = db.prepare(
        `INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?)`,
      );
      const insTurn = db.prepare(
        `INSERT INTO orchestration_v2_projection_provider_turns VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insItem = db.prepare(
        `INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?)`,
      );

      // Plain codex/grok/copilot/opencode rows (skipped by pth_parsed prefilter)
      for (const prov of ["codex", "grok", "copilot", "opencode"]) {
        insT.run(
          `t-${prov}`,
          "p1",
          prov,
          prov,
          "2026-03-05T01:00:00Z",
          "2026-03-05T02:00:00Z",
          "{}",
        );
        insPth.run(
          `pth-${prov}`,
          `t-${prov}`,
          prov,
          JSON.stringify({ nativeThreadRef: { nativeId: `n-${prov}`, driver: prov } }),
        );
      }

      // Non-native thread that also has a codex-named pth with literal driver "pi" and a grok-named
      // pth with unicode-escaped driver "\u0070i" — both MUST still be recognized as pi so their
      // compactions are excluded from non_pi_compactions!
      insT.run(
        "t-gem",
        "p1",
        "gemini",
        "Gemini",
        "2026-03-05T01:00:00Z",
        "2026-03-05T02:00:00Z",
        JSON.stringify({ modelSelection: { model: "gemini-3-pro" } }),
      );
      insPth.run("pth-gem", "t-gem", "gemini", JSON.stringify({ driver: "gemini" }));
      insPth.run(
        "pth-codex-pi",
        "t-gem",
        "codex",
        JSON.stringify({ nativeThreadRef: { driver: "pi", nativeId: "/pi/a.jsonl" } }),
      );
      insPth.run(
        "pth-grok-pi-esc",
        "t-gem",
        "grok",
        '{"driver":"\\u0070i","nativeThreadRef":{"nativeId":"/pi/b.jsonl"}}',
      );
      insTurn.run(
        "turn-gem",
        "t-gem",
        "pth-gem",
        null,
        "2026-03-05T01:10:00Z",
        "2026-03-05T01:11:00Z",
        "completed",
        JSON.stringify({ turnTokenUsage: { inputTokens: 100, outputTokens: 20 } }),
      );
      insItem.run("t-gem", "pth-gem", "turn-gem", "compaction", "{}");
      insItem.run("t-gem", "pth-codex-pi", null, "compaction", "{}");
      insItem.run("t-gem", "pth-grok-pi-esc", null, "compaction", "{}");

      // Multi-pth gone Claude session with compactions on both rows to verify merged window sum
      insT.run(
        "t-claude",
        "p1",
        "claudeAgent",
        "Claude",
        "2026-03-05T01:00:00Z",
        "2026-03-05T02:00:00Z",
        JSON.stringify({ modelSelection: { model: "claude-opus" } }),
      );
      insPth.run(
        "pth-c-2",
        "t-claude",
        "claudeAgent",
        JSON.stringify({
          createdAt: "2026-03-05T01:05:00Z",
          nativeThreadRef: { nativeId: "c-merged", driver: "claudeAgent" },
        }),
      );
      insPth.run(
        "pth-c-1",
        "t-claude",
        "claudeAgent",
        JSON.stringify({
          createdAt: "2026-03-05T01:00:00Z",
          nativeThreadRef: { nativeId: "c-merged", driver: "claudeAgent" },
        }),
      );
      insItem.run("t-claude", "pth-c-1", null, "compaction", "{}");
      insItem.run("t-claude", "pth-c-2", null, "compaction", "{}");
      insItem.run("t-claude", "pth-c-2", null, "compaction", "{}");

      const sinceIso = "2026-03-05T00:00:00Z";
      const sinceMs = Date.parse(sinceIso);
      const normalize = (rows: readonly Record<string, unknown>[]) =>
        rows
          .map((row) =>
            JSON.stringify(
              Object.keys(row)
                .sort()
                .map((key) => [key, row[key] ?? null]),
            ),
          )
          .sort();

      const usageRows = db
        .prepare(sessions.queries.usage)
        .all({ $since: sinceIso, $native: "[]", $scanCache: "[]" }) as Record<string, unknown>[];
      const baseRows = db
        .prepare(usageBaseQuery)
        .all({ $since: sinceIso, $native: "[]", $hasCache: 0 }) as Record<string, unknown>[];
      const joined = joinUsage(baseRows, sinceMs, []);
      expect(normalize(joined)).toEqual(normalize(usageRows));

      // Only the non-pi compaction counts on t-gem (codex-pi and grok-pi-esc compactions excluded)
      expect(joined.find((r) => r.kind === "thread" && r.provider === "gemini")?.compactions).toBe(
        1,
      );
      // Gone Claude session keeps earliest pth timestamp and sums all 3 compactions across partition
      expect(joined.find((r) => r.kind === "thread" && r.provider === "claudeAgent")).toMatchObject(
        { at: "2026-03-05T01:00:00Z", compactions: 3 },
      );

      // EXPLAIN QUERY PLAN verifies aligned window specs merge into 1 sort (2 total ORDER BY temp B-trees:
      // 1 for parent_claude + 1 merged for meta_gone / gone_sessions)
      for (const [sql, params] of [
        [usageBaseQuery, { $since: sinceIso, $native: "[]", $hasCache: 0 }],
        [sessions.queries.usage, { $since: sinceIso, $native: "[]", $scanCache: "[]" }],
      ] as const) {
        const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(params) as { detail: string }[];
        const orderSorts = plan.filter((r) => r.detail === "USE TEMP B-TREE FOR ORDER BY");
        expect(orderSorts).toHaveLength(2);
      }
    } finally {
      db.close();
    }
  });

  it("piSessionsQuery deduplicates Pi turn token usage extraction across turnTokenUsage, tokenUsage, and scalar/null edge cases", () => {
    const db = createStateDb();
    try {
      db.prepare(`INSERT INTO projection_projects VALUES (?, ?)`).run("p1", "/work/pi");
      db.prepare(
        `INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        "t-pi",
        "p1",
        "pi-inst",
        "Pi edge cases",
        "2026-03-01T00:00:00Z",
        "2026-03-02T00:00:00Z",
        JSON.stringify({ modelSelection: { model: "pi-default" } }),
      );
      db.prepare(
        `INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?)`,
      ).run(
        "pth-pi",
        "t-pi",
        "pi-inst",
        JSON.stringify({
          createdAt: "2026-03-01T00:00:00Z",
          nativeThreadRef: { nativeId: "/pi/edge.jsonl", driver: "pi" },
        }),
      );

      const insTurn = db.prepare(
        `INSERT INTO orchestration_v2_projection_provider_turns VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const cases: [string, string | null, Record<string, number | null>][] = [
        [
          "2026-03-02T00:01:00Z",
          JSON.stringify({
            turnTokenUsage: {
              inputTokens: 100,
              cachedInputTokens: 40,
              cacheCreationTokens: 10,
              outputTokens: 25,
              reasoningTokens: 5,
            },
            tokenUsage: { inputTokens: 999 },
          }),
          { input: 100, cacheRead: 40, cacheWrite: 10, output: 25, reasoning: 5 },
        ],
        [
          "2026-03-02T00:02:00Z",
          JSON.stringify({
            tokenUsage: {
              inputTokens: 80,
              cachedInputTokens: 30,
              cacheCreationTokens: 8,
              outputTokens: 20,
              reasoningTokens: 4,
            },
          }),
          { input: 80, cacheRead: 30, cacheWrite: 8, output: 20, reasoning: 4 },
        ],
        [
          "2026-03-02T00:03:00Z",
          JSON.stringify({
            turnTokenUsage: null,
            tokenUsage: { inputTokens: 30, outputTokens: 6 },
          }),
          { input: 30, cacheRead: null, cacheWrite: null, output: 6, reasoning: null },
        ],
        [
          "2026-03-02T00:04:00Z",
          JSON.stringify({ turnTokenUsage: 123, tokenUsage: { inputTokens: 40 } }),
          { input: 40, cacheRead: null, cacheWrite: null, output: null, reasoning: null },
        ],
        [
          "2026-03-02T00:05:00Z",
          JSON.stringify({ turnTokenUsage: [], tokenUsage: { inputTokens: 50 } }),
          { input: 50, cacheRead: null, cacheWrite: null, output: null, reasoning: null },
        ],
        [
          "2026-03-02T00:06:00Z",
          JSON.stringify({
            turnTokenUsage: '{"inputTokens":999}',
            tokenUsage: { inputTokens: 60 },
          }),
          { input: 60, cacheRead: null, cacheWrite: null, output: null, reasoning: null },
        ],
        [
          "2026-03-02T00:07:00Z",
          JSON.stringify({ turnTokenUsage: "bad", tokenUsage: '{"inputTokens":888}' }),
          { input: null, cacheRead: null, cacheWrite: null, output: null, reasoning: null },
        ],
        [
          "2026-03-02T00:08:00Z",
          JSON.stringify({ turnTokenUsage: "bad", tokenUsage: "also-bad" }),
          { input: null, cacheRead: null, cacheWrite: null, output: null, reasoning: null },
        ],
        [
          "2026-03-02T00:09:00Z",
          JSON.stringify({ turnTokenUsage: {}, tokenUsage: { inputTokens: 70 } }),
          { input: null, cacheRead: null, cacheWrite: null, output: null, reasoning: null },
        ],
        [
          "2026-03-02T00:10:00Z",
          null,
          { input: null, cacheRead: null, cacheWrite: null, output: null, reasoning: null },
        ],
      ];

      cases.forEach(([ts, payload], index) => {
        insTurn.run(`turn-${index}`, "t-pi", "pth-pi", null, ts, ts, "completed", payload);
      });

      const rows = db
        .prepare(sessions.queries.piSessions)
        .all({ $since: "2026-03-02T00:00:00Z" }) as Record<string, unknown>[];
      const turns = rows.filter((row) => row.kind === "turn");
      expect(turns).toHaveLength(cases.length);
      cases.forEach(([, , expected], index) => {
        expect(turns[index]).toMatchObject(expected);
      });

      const plan = db
        .prepare(`EXPLAIN QUERY PLAN ${sessions.queries.piSessions}`)
        .all({ $since: "2026-03-02T00:00:00Z" }) as { detail: string }[];
      expect(plan.some((row) => row.detail.startsWith("CO-ROUTINE"))).toBe(true);
    } finally {
      db.close();
    }
  });

  it("counts compactions from T3's partial turn item index, with the same rows as without it", () => {
    const run = (indexed: boolean) => {
      const db = createStateDb();
      try {
        db.exec(`
          ALTER TABLE orchestration_v2_projection_turn_items ADD COLUMN ordinal INTEGER;
          ALTER TABLE orchestration_v2_projection_turn_items ADD COLUMN run_id TEXT;
          INSERT INTO orchestration_v2_projection_threads VALUES
            ('t-gem', NULL, 'gemini', 'Gemini', '2026-03-05T01:00:00Z', '2026-03-05T02:00:00Z', '{}');
          INSERT INTO orchestration_v2_projection_provider_threads VALUES
            ('pth-gem', 't-gem', 'gemini', '{}');
          INSERT INTO orchestration_v2_projection_provider_turns VALUES
            ('turn-gem', 't-gem', 'pth-gem', NULL, '2026-03-05T01:10:00Z', '2026-03-05T01:11:00Z', 'completed', '{}');
          INSERT INTO orchestration_v2_projection_turn_items (thread_id, provider_thread_id, type, payload_json) VALUES
            ('t-gem', 'pth-gem', 'compaction', '{}'), ('t-gem', 'pth-gem', 'compaction', '{}'),
            ('t-gem', 'pth-gem', 'reasoning', '{}'), ('t-gem', 'pth-gem', 'assistant_message', '{}');
        `);
        // T3's own definition of the index.
        if (indexed)
          db.exec(`CREATE INDEX orchestration_v2_projection_turn_items_conversation_idx
            ON orchestration_v2_projection_turn_items(thread_id, ordinal, type, run_id)
            WHERE type NOT IN (
              'command_execution', 'reasoning', 'file_change', 'file_search', 'web_search', 'dynamic_tool'
            )`);
        const since = "2026-03-05T00:00:00Z";
        return (
          [
            [sessions.queries.usage, { $since: since, $native: "[]", $scanCache: "[]" }],
            [usageBaseQuery, { $since: since, $native: "[]", $hasCache: 0 }],
          ] as const
        ).map(([sql, params]) => ({
          rows: db.prepare(sql).all(params),
          plan: db
            .prepare(`EXPLAIN QUERY PLAN ${sql}`)
            .all(params)
            .map((row) => row.detail),
        }));
      } finally {
        db.close();
      }
    };
    const withIndex = run(true);
    const without = run(false);
    withIndex.forEach(({ rows, plan }, index) => {
      expect(plan).toContain(
        "SCAN ti USING INDEX orchestration_v2_projection_turn_items_conversation_idx",
      );
      expect(rows).toEqual(without[index]!.rows);
      expect(rows.find((row) => row.kind === "thread")).toMatchObject({ compactions: 2 });
    });
  });
});
