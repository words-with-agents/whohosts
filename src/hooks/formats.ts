// The hooks each agent takes: the events, handler fields and file shape of its hooks file, and the
// payload it sends a hook command. Data only; a caller that writes hook files checks a definition
// against `hookFormats`.

/** Agents whose hooks are known, by `skills` id. */
export const HOOK_AGENTS = ["claude-code", "codex", "grok", "gemini-cli", "cursor"] as const;
export type HookFormatId = (typeof HOOK_AGENTS)[number];

export interface HookFormat {
  /** Keys allowed beside `"hooks"` at the top of the file. */
  readonly top: readonly string[];
  readonly events: readonly string[];
  /** Keys a matcher group takes besides `"matcher"` and `"hooks"`. */
  readonly groupKeys: readonly string[];
  /** Cursor lists handlers under each event, with no matcher groups. */
  readonly flat: boolean;
  /** The type of a handler that names none; without it, `type` is required. */
  readonly defaultType?: string;
  /** Fields of each handler type, `type` and the fields every type takes included. */
  readonly handlers: Readonly<Record<string, readonly string[]>>;
  /** Grok also takes a list of names as a matcher. */
  readonly matcherList: boolean;
  /** Grok accepts a timeout of 0 (its default); the others want a positive number. */
  readonly zeroTimeout: boolean;
  /** What `timeout` counts, seconds unless named. */
  readonly timeoutUnit?: string;
}

const CLAUDE_COMMON = ["type", "if", "timeout", "statusMessage", "once"];
const CODEX_COMMON = ["type", "timeout", "statusMessage", "onFailure"];
const CURSOR_COMMON = ["type", "timeout", "matcher", "failClosed", "loop_limit"];

/**
 * - Claude Code: events, handler types and fields from https://code.claude.com/docs/en/hooks; a
 *   plugin's hooks/hooks.json takes an optional top-level `description`
 *   (https://code.claude.com/docs/en/plugins/manifest-reference.md#hooks).
 * - Codex: https://developers.openai.com/codex/hooks and openai/codex
 *   codex-rs/config/src/hook_config.rs, whose file allows only `description` and `hooks`. Prompt
 *   and agent handlers parse but don't run ("prompt hooks are not supported yet"), so they are
 *   refused here.
 * - Grok: ~/.grok/docs/user-guide/10-hooks.md, shipped with grok 1.0.92 ("Grok reads only `type`,
 *   `command`, `args`, `url`, `timeout`, `failClosed`, `onFailure`, and `env` from a handler").
 * - Gemini CLI: https://geminicli.com/docs/hooks/reference/ (events, `matcher`, `sequential`, and a
 *   "command" handler's `command`, `name`, `description` and `timeout` in milliseconds), and
 *   google-gemini/gemini-cli packages/core/src/hooks/types.ts, whose `CommandHookConfig` also takes
 *   `env`. A group needs `type`: hookRegistry.ts drops a handler without one.
 * - Cursor: https://cursor.com/docs/agent/hooks, and the validator cursor-agent 2026.11.19 ships
 *   (validators/hooksConfig.js): `version` beside `hooks`; under each event a list of scripts, each
 *   `command`, or `"type": "prompt"` with `prompt` and an optional `model`, plus `timeout` in
 *   seconds, a regex `matcher`, `failClosed` and `loop_limit`. `type` defaults to "command". An
 *   unknown event makes Cursor drop the whole file.
 */
export const hookFormats: Readonly<Record<HookFormatId, HookFormat>> = {
  "claude-code": {
    top: ["description"],
    events: [
      "SessionStart",
      "Setup",
      "UserPromptSubmit",
      "UserPromptExpansion",
      "PreToolUse",
      "PermissionRequest",
      "PermissionDenied",
      "PostToolUse",
      "PostToolUseFailure",
      "PostToolBatch",
      "Notification",
      "MessageDisplay",
      "SubagentStart",
      "SubagentStop",
      "TaskCreated",
      "TaskCompleted",
      "Stop",
      "StopFailure",
      "TeammateIdle",
      "InstructionsLoaded",
      "ConfigChange",
      "CwdChanged",
      "DirectoryAdded",
      "FileChanged",
      "WorktreeCreate",
      "WorktreeRemove",
      "PreCompact",
      "PostCompact",
      "PreModelSwitch",
      "PostModelSwitch",
      "Elicitation",
      "ElicitationResult",
      "SessionEnd",
    ],
    handlers: {
      command: [...CLAUDE_COMMON, "command", "args", "async", "asyncRewake", "shell", "onFailure"],
      http: [...CLAUDE_COMMON, "url", "headers", "allowedEnvVars", "onFailure"],
      mcp_tool: [...CLAUDE_COMMON, "server", "tool", "input", "onFailure"],
      prompt: [...CLAUDE_COMMON, "prompt", "model"],
      agent: [...CLAUDE_COMMON, "prompt", "model"],
    },
    groupKeys: [],
    flat: false,
    matcherList: false,
    zeroTimeout: false,
  },
  codex: {
    top: ["description"],
    events: [
      "PreModelRequest",
      "PostModelRequest",
      "PreToolUse",
      "PermissionRequest",
      "PostToolUse",
      "PreCompact",
      "PostCompact",
      "SessionStart",
      "SessionEnd",
      "UserPromptSubmit",
      "SubagentStart",
      "SubagentStop",
      "Stop",
      "Interrupt",
    ],
    handlers: {
      command: [
        ...CODEX_COMMON,
        "command",
        "commandWindows",
        "command_windows",
        "async",
        "additionalContextLimit",
      ],
      mcp_tool: [...CODEX_COMMON, "server", "tool", "input"],
    },
    groupKeys: [],
    flat: false,
    matcherList: false,
    zeroTimeout: false,
  },
  grok: {
    top: [],
    events: [
      "SessionStart",
      "UserPromptSubmit",
      "PreToolUse",
      "PostToolUse",
      "PostToolUseFailure",
      "PermissionDenied",
      "Stop",
      "StopFailure",
      "StopCancelled",
      "Notification",
      "SubagentStart",
      "SubagentStop",
      "SubagentEnd",
      "PreCompact",
      "PostCompact",
      "SessionEnd",
    ],
    handlers: {
      command: [
        "type",
        "command",
        "args",
        "timeout",
        "failClosed",
        "fail_closed",
        "onFailure",
        "env",
      ],
      http: ["type", "url", "timeout", "failClosed", "fail_closed", "onFailure", "env"],
    },
    groupKeys: [],
    flat: false,
    matcherList: true,
    zeroTimeout: true,
  },
  "gemini-cli": {
    top: [],
    events: [
      "BeforeTool",
      "AfterTool",
      "BeforeAgent",
      "AfterAgent",
      "Notification",
      "SessionStart",
      "SessionEnd",
      "PreCompress",
      "BeforeModel",
      "AfterModel",
      "BeforeToolSelection",
    ],
    handlers: { command: ["type", "command", "name", "description", "timeout", "env"] },
    groupKeys: ["sequential"],
    flat: false,
    matcherList: false,
    zeroTimeout: false,
    timeoutUnit: "milliseconds",
  },
  cursor: {
    top: ["version"],
    events: [
      "sessionStart",
      "sessionEnd",
      "preToolUse",
      "postToolUse",
      "postToolUseFailure",
      "subagentStart",
      "subagentStop",
      "beforeShellExecution",
      "afterShellExecution",
      "beforeMCPExecution",
      "afterMCPExecution",
      "beforeReadFile",
      "afterFileEdit",
      "beforeSubmitPrompt",
      "preCompact",
      "stop",
      "afterAgentResponse",
      "afterAgentThought",
      "beforeTabFileRead",
      "afterTabFileEdit",
      "workspaceOpen",
    ],
    handlers: {
      command: [...CURSOR_COMMON, "command"],
      prompt: [...CURSOR_COMMON, "prompt", "model"],
    },
    groupKeys: [],
    flat: true,
    defaultType: "command",
    matcherList: false,
    zeroTimeout: false,
  },
};
