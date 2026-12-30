import { normalizeHostId } from "../host.ts";
import { HOOK_AGENTS, hookFormats, type HookFormatId } from "./formats.ts";

export type HookEventKind = "session-start" | "post-edit" | "stop" | "other";

/** What a host's hook payload says, in one shape. */
export interface HookPayload {
  host: HookFormatId;
  event: HookEventKind;
  /** The event name as the host sent it, such as `PostToolUse` or `afterFileEdit`. */
  name: string;
  sessionId: string;
  /** The folder relative `files` resolve against. */
  cwd?: string;
  /** Files an edit wrote, as the host named them. Only `post-edit` events have any. */
  files: string[];
  /** True when a block already kept the agent working this turn; blocking again would loop. */
  stopHookActive: boolean;
}

/** Reads a hook payload the host sent as JSON. The host comes from the payload's shape unless given. */
export function readHookPayload(payload: Record<string, unknown>, host?: string): HookPayload {
  const id = host === undefined ? detectHookHost(payload) : hookHostOf(host);
  const parts = parsers[id](payload);
  return {
    host: id,
    ...parts,
    files: parts.files ?? [],
    stopHookActive: parts.stopHookActive ?? false,
  };
}

/** The hook format id for a host id or alias, such as `claude` or `gemini`; throws for a host with no hooks. */
export function hookHostOf(host: string): HookFormatId {
  const id = normalizeHostId(host);
  const known = HOOK_AGENTS.find((agent) => agent === id);
  if (known === undefined) throw new Error(`No hook format for host "${host}".`);
  return known;
}

const cursorEvents = new Set(hookFormats.cursor.events);
const geminiEvents = new Set([
  "BeforeTool",
  "AfterTool",
  "BeforeAgent",
  "AfterAgent",
  "BeforeModel",
  "AfterModel",
  "BeforeToolSelection",
]);

/**
 * Hosts share event names, so look at the envelope. Cursor has camelCase events, Grok adds camelCase
 * fields, and Codex or Claude Code can both send a model on SessionStart.
 */
export function detectHookHost(payload: Record<string, unknown>): HookFormatId {
  const name = str(payload, "hook_event_name") ?? str(payload, "hookEventName") ?? "";
  if (cursorEvents.has(name) || "cursor_version" in payload || "conversation_id" in payload)
    return "cursor";
  if ("sessionId" in payload || "hookEventName" in payload) return "grok";
  if (geminiEvents.has(name)) return "gemini-cli";
  if ("prompt_id" in payload || "context_window" in payload) return "claude-code";
  if (typeof payload.timestamp === "string") return "gemini-cli";
  const transcript = str(payload, "transcript_path") ?? "";
  if (
    payload.transcript_path === null ||
    str(payload, "tool_name") === "apply_patch" ||
    /(?:^|[/\\])(?:sessions|archived_sessions)[/\\](?:[^/\\]+[/\\])*rollout-[^/\\]+\.jsonl$/.test(
      transcript,
    )
  ) {
    return "codex";
  }
  if (/[/\\]projects[/\\][^/\\]+[/\\][^/\\]+\.jsonl$/.test(transcript)) return "claude-code";
  if ("turn_id" in payload || typeof payload.model === "string") return "codex";
  return "claude-code";
}

type Parts = Omit<HookPayload, "host" | "files" | "stopHookActive"> &
  Partial<Pick<HookPayload, "files" | "stopHookActive">>;

const claudeEditTools = new Set(["Write", "Edit", "MultiEdit"]);
// Grok maps Claude's Edit, Write and MultiEdit to `search_replace`; the others are its other file tools.
const grokEditTools = new Set([...claudeEditTools, "search_replace", "write_file", "edit_file"]);
const geminiEditTools = new Set(["write_file", "replace"]);
const cursorEditTools = new Set(["Write", "StrReplace"]);

const parsers: Record<HookFormatId, (payload: Record<string, unknown>) => Parts> = {
  "claude-code": (payload) =>
    claudeLike(payload, (tool, input) => editedFile(claudeEditTools, tool, input)),
  codex: (payload) =>
    claudeLike(payload, (tool, input) =>
      tool === "apply_patch" ? patchedFiles(str(input, "command") ?? "") : [],
    ),
  "gemini-cli": (payload) =>
    claudeLike(payload, (tool, input) => editedFile(geminiEditTools, tool, input), {
      edit: "AfterTool",
      stop: "AfterAgent",
    }),
  grok: (payload) => {
    const name = str(payload, "hook_event_name") ?? str(payload, "hookEventName") ?? "";
    const input = isRecord(payload.toolInput)
      ? payload.toolInput
      : isRecord(payload.tool_input)
        ? payload.tool_input
        : {};
    const files = editedFile(
      grokEditTools,
      str(payload, "toolName") ?? str(payload, "tool_name"),
      input,
      ["file_path", "filePath", "path", "target_file"],
    );
    const ended =
      name === "Stop" && (payload.reason === "channel_closed" || payload.reason === "shutdown");
    return {
      event:
        name === "PostToolUse" && files.length
          ? "post-edit"
          : ended
            ? "other"
            : kindOf(name, "Stop"),
      name,
      sessionId: str(payload, "sessionId") ?? str(payload, "session_id") ?? "",
      cwd: str(payload, "cwd") ?? str(payload, "workspaceRoot"),
      files: name === "PostToolUse" ? files : [],
      stopHookActive: payload.stopHookActive === true || payload.stop_hook_active === true,
    };
  },
  cursor: (payload) => {
    const name = str(payload, "hook_event_name") ?? "";
    const roots = Array.isArray(payload.workspace_roots) ? payload.workspace_roots : [];
    const file = str(payload, "file_path");
    const files =
      name === "postToolUse" && isRecord(payload.tool_input)
        ? editedFile(cursorEditTools, str(payload, "tool_name"), payload.tool_input, [
            "path",
            "file_path",
          ])
        : (name === "afterFileEdit" || name === "afterTabFileEdit") && file
          ? [file]
          : [];
    const loops = typeof payload.loop_count === "number" ? payload.loop_count : 0;
    // Cursor only acts on a follow-up when the stop completed.
    const stops =
      name === "stop" && (payload.status === undefined || payload.status === "completed");
    return {
      event: files.length
        ? "post-edit"
        : name === "sessionStart"
          ? "session-start"
          : stops
            ? "stop"
            : "other",
      name,
      sessionId: str(payload, "conversation_id") ?? str(payload, "session_id") ?? "",
      cwd: str(payload, "cwd") || (typeof roots[0] === "string" ? roots[0] : undefined),
      files,
      stopHookActive: loops > 0,
    };
  },
};

/** The shape Claude Code, Codex and Gemini CLI share: snake_case fields, PascalCase event names. */
function claudeLike(
  payload: Record<string, unknown>,
  filesOf: (tool: string | undefined, input: Record<string, unknown>) => string[],
  names: { edit: string; stop: string } = { edit: "PostToolUse", stop: "Stop" },
): Parts {
  const name = str(payload, "hook_event_name") ?? "";
  const input = isRecord(payload.tool_input) ? payload.tool_input : {};
  const files = name === names.edit ? filesOf(str(payload, "tool_name"), input) : [];
  return {
    event: files.length ? "post-edit" : kindOf(name, names.stop),
    name,
    sessionId: str(payload, "session_id") ?? "",
    cwd: str(payload, "cwd"),
    files,
    stopHookActive: payload.stop_hook_active === true,
  };
}

// SubagentStop is deliberately `other`: blocking a read-only subagent on the parent's findings would trap it.
function kindOf(name: string, stopName: string): HookEventKind {
  if (name === "SessionStart") return "session-start";
  if (name === stopName) return "stop";
  return "other";
}

function editedFile(
  tools: Set<string>,
  tool: string | undefined,
  input: Record<string, unknown>,
  keys: string[] = ["file_path"],
): string[] {
  if (!tool || !tools.has(tool)) return [];
  for (const key of keys) {
    const file = str(input, key);
    if (file) return [file];
  }
  return [];
}

/** Files an `apply_patch` envelope adds, updates or moves to. Deleted files have nothing left to read. */
function patchedFiles(patch: string): string[] {
  const files = new Set<string>();
  const headers =
    /^\*\*\* (Add File|Update File|Delete File): (.+)(?:\r?\n\*\*\* Move to: (.+))?/gm;
  for (const [, action, path, destination] of patch.matchAll(headers)) {
    const source = path!.trim();
    if (destination || action === "Delete File") files.delete(source);
    if (action !== "Delete File") files.add(destination?.trim() ?? source);
  }
  return [...files];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}
