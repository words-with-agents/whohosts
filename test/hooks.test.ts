import { describe, expect, it } from "vite-plus/test";
import {
  detectHookHost,
  hookFile,
  hookFormats,
  HOOK_AGENTS,
  hookHostOf,
  projectHookFile,
  readHookPayload,
} from "../src/hooks/index.ts";

describe("hook payloads", () => {
  it("recognizes Claude Code's SessionStart even when it includes the model", () => {
    const start = {
      hook_event_name: "SessionStart",
      session_id: "s",
      source: "resume",
      model: "claude-opus-5",
      transcript_path: "/home/me/.claude/projects/-app/s.jsonl",
    };
    expect(readHookPayload(start)).toMatchObject({ host: "claude-code", event: "session-start" });
    expect(
      detectHookHost({ ...start, transcript_path: "C:\\custom\\projects\\app\\s.jsonl" }),
    ).toBe("claude-code");
    const codex = { ...start, model: "gpt-6.2-sol" };
    expect(detectHookHost({ ...codex, transcript_path: null })).toBe("codex");
    expect(
      detectHookHost({ ...codex, transcript_path: "/home/me/.codex/sessions/rollout-s.jsonl" }),
    ).toBe("codex");
  });

  it.each([{ prompt_id: "p1" }, { context_window: { context_window_size: 200000 } }])(
    "recognizes the Claude-specific metadata %o without a transcript path",
    (metadata) => {
      expect(
        detectHookHost({ hook_event_name: "PreToolUse", model: "fixture-model", ...metadata }),
      ).toBe("claude-code");
    },
  );

  it("recognizes Cursor workspace events without a conversation id", () => {
    expect(
      detectHookHost({
        hook_event_name: "workspaceOpen",
        cursor_version: "2026.11.22-e9042b2",
        workspace_roots: ["/fixture"],
      }),
    ).toBe("cursor");
  });

  it("reads a Cursor Tab edit outside an agent conversation", () => {
    expect(
      readHookPayload({
        hook_event_name: "afterTabFileEdit",
        cursor_version: "2026.11.22-e9042b2",
        workspace_roots: ["/fixture"],
        file_path: "/fixture/sample.ts",
      }),
    ).toMatchObject({
      host: "cursor",
      event: "post-edit",
      files: ["/fixture/sample.ts"],
    });
  });

  it("reads files from generic Cursor edit results", () => {
    expect(
      readHookPayload({
        hook_event_name: "postToolUse",
        tool_name: "Write",
        tool_input: { path: "sample.ts", content: "sample" },
      }),
    ).toMatchObject({ event: "post-edit", files: ["sample.ts"] });
  });

  it("uses the Cursor workspace folder when an event has an empty cwd", () => {
    expect(
      readHookPayload({
        hook_event_name: "beforeShellExecution",
        cwd: "",
        workspace_roots: ["/workspace"],
      }),
    ).toMatchObject({ cwd: "/workspace" });
  });

  it("recognizes a Claude MessageDisplay with a turn ID and no prompt ID", () => {
    expect(
      detectHookHost({
        hook_event_name: "MessageDisplay",
        turn_id: "turn-1",
        transcript_path: "/custom/projects/workspace/transcript.jsonl",
      }),
    ).toBe("claude-code");
  });

  it.each([
    ["claude-code", "C:\\alternate home\\projects\\workspace\\transcript.jsonl"],
    ["claude-code", "/alternate/home/projects/workspace/transcript.jsonl"],
    ["codex", "C:\\alternate home\\sessions\\2026\\12\\30\\rollout-s.jsonl"],
    ["codex", "/alternate/home/archived_sessions/rollout-s.jsonl"],
    ["codex", "/alternate/sessions/projects/home/rollout-s.jsonl"],
  ])("recognizes %s transcripts under custom homes at %s", (host, transcript_path) => {
    const model = host === "claude-code" ? "claude-opus-5" : undefined;
    expect(detectHookHost({ hook_event_name: "SessionEnd", transcript_path, model })).toBe(host);
  });

  it.each(["channel_closed", "shutdown"])(
    "treats a Grok Stop during %s as observation",
    (reason) => {
      expect(readHookPayload({ hookEventName: "Stop", sessionId: "s", reason }).event).toBe(
        "other",
      );
    },
  );

  it("reads Claude Code's edit", () => {
    expect(
      readHookPayload({
        hook_event_name: "PostToolUse",
        session_id: "s",
        cwd: "/w",
        tool_name: "Edit",
        tool_input: { file_path: "/w/a.ts" },
      }),
    ).toEqual({
      host: "claude-code",
      event: "post-edit",
      name: "PostToolUse",
      sessionId: "s",
      cwd: "/w",
      files: ["/w/a.ts"],
      stopHookActive: false,
    });
  });

  it("reads Codex's apply_patch files, not deleted ones", () => {
    const command =
      "*** Begin Patch\n*** Add File: a.ts\n*** Update File: b.ts\n*** Delete File: c.ts\n*** End Patch";
    const read = readHookPayload({
      hook_event_name: "PostToolUse",
      session_id: "s",
      turn_id: "t",
      tool_name: "apply_patch",
      tool_input: { command },
    });
    expect(read).toMatchObject({ host: "codex", files: ["a.ts", "b.ts"] });
  });

  it("reports only the paths left after Codex moves a file", () => {
    const command = [
      "*** Begin Patch",
      "*** Add File: temp.ts",
      "+temp",
      "*** Update File: old.ts",
      "*** Move to: new.ts",
      "@@",
      "-before",
      "+after",
      "*** Delete File: temp.ts",
      "*** Update File: other.ts",
      "@@",
      "-one",
      "+two",
      "*** End Patch",
    ].join("\r\n");
    const read = readHookPayload({
      hook_event_name: "PostToolUse",
      tool_name: "apply_patch",
      tool_input: { command },
    });
    expect(read).toMatchObject({ event: "post-edit", files: ["new.ts", "other.ts"] });
  });

  it("tells Cursor, Grok and Gemini CLI apart by shape", () => {
    expect(detectHookHost({ hook_event_name: "afterFileEdit", conversation_id: "c" })).toBe(
      "cursor",
    );
    expect(detectHookHost({ hook_event_name: "Stop", sessionId: "s" })).toBe("grok");
    expect(detectHookHost({ hook_event_name: "AfterAgent", session_id: "s" })).toBe("gemini-cli");
    expect(detectHookHost({ hook_event_name: "Stop", session_id: "s" })).toBe("claude-code");
  });

  it("reads Grok hook payloads whether fields use camelCase or snake_case", () => {
    expect(
      readHookPayload({
        hookEventName: "PostToolUse",
        sessionId: "s1",
        workspaceRoot: "/w",
        toolName: "edit_file",
        toolInput: { filePath: "/w/a.ts" },
      }),
    ).toEqual({
      host: "grok",
      event: "post-edit",
      name: "PostToolUse",
      sessionId: "s1",
      cwd: "/w",
      files: ["/w/a.ts"],
      stopHookActive: false,
    });
    expect(
      readHookPayload({
        hook_event_name: "PostToolUse",
        sessionId: "s2",
        cwd: "/w",
        tool_name: "Write",
        tool_input: { file_path: "/w/b.ts" },
      }),
    ).toEqual({
      host: "grok",
      event: "post-edit",
      name: "PostToolUse",
      sessionId: "s2",
      cwd: "/w",
      files: ["/w/b.ts"],
      stopHookActive: false,
    });
    expect(readHookPayload({ hookEventName: "Stop", sessionId: "s3" })).toMatchObject({
      host: "grok",
      event: "stop",
      name: "Stop",
    });
  });

  it("reads Cursor's stop as a stop only when it completed, and a loop as active", () => {
    const stop = { hook_event_name: "stop", conversation_id: "c", workspace_roots: ["/w"] };
    expect(readHookPayload({ ...stop, status: "completed", loop_count: 1 })).toMatchObject({
      event: "stop",
      cwd: "/w",
      stopHookActive: true,
    });
    expect(readHookPayload({ ...stop, status: "aborted" }).event).toBe("other");
  });

  it("takes a host by alias and refuses one with no hooks", () => {
    expect(hookHostOf("claude")).toBe("claude-code");
    expect(
      readHookPayload({ hook_event_name: "SessionStart", session_id: "s" }, "gemini").event,
    ).toBe("session-start");
    expect(() => hookHostOf("goose")).toThrow("No hook format");
  });
});

describe("hook formats and files", () => {
  it("has a format and a project file for every hook agent", () => {
    for (const agent of HOOK_AGENTS) {
      expect(hookFormats[agent].events.length, agent).toBeGreaterThan(0);
      expect(projectHookFile[agent], agent).toBeTruthy();
    }
    expect(hookFormats.cursor.flat).toBe(true);
    expect(hookFormats["gemini-cli"].timeoutUnit).toBe("milliseconds");
  });

  it("finds where each agent keeps user-level hooks", () => {
    const place = { home: "/home/u", env: { CODEX_HOME: "/x/codex" } };
    expect(hookFile("claude-code", place)).toEqual({
      style: "entries",
      file: "/home/u/.claude/settings.json",
      format: "json",
    });
    expect(hookFile("codex", place)).toEqual({
      style: "file",
      file: "/x/codex/hooks.json",
      format: "json",
    });
    expect(hookFile("grok", place)).toEqual({ style: "files", dir: "/home/u/.grok/hooks" });
    expect(hookFile("cursor", place)).toMatchObject({ style: "entries", seed: { version: 1 } });
  });
});
