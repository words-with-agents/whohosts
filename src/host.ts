/** An env var that marks a host: a bare name means set and not falsy, a tuple means equal to the value. */
export type Marker = string | readonly [name: string, value: string];

/** What a host limits when it runs a process for someone, such as a job started from its session. */
export interface Resources {
  /** The systemd slice jobs started from the host's sessions run in. */
  readonly slice: string;
  /** The OOM score the host starts its agents at. */
  readonly oomScoreAdj: number;
  /** The OOM score a child process takes, so the kernel kills it before the agent. */
  readonly childOomScoreAdj: number;
  /** The name of the guard process that leaves a marker file when it kills a job for memory. */
  readonly guardMarker: string;
}

/** Where a host keeps its files under a home folder. Every field is optional but `home`. */
export interface HostPaths {
  /** The host's own folder. */
  readonly home: string;
  /** One folder per project, each holding a thread's worktrees. */
  readonly worktrees?: string;
  /** The sqlite database that holds the host's threads. */
  readonly stateDb?: string;
  /** An older database the host replaced; it may still sit next to `stateDb`. */
  readonly legacyStateDb?: string;
  /** Where the host keeps scratch checkouts. */
  readonly scratch?: string;
  /** The host's runtime versions, one folder each. */
  readonly runtimeVersions?: string;
  /** Named tool locations, such as an ACP binary the host installs. */
  readonly tools?: Readonly<Record<string, string>>;
}

/** An adapter's host and folders, and what it can read, without the code that reads it. */
export interface AdapterInfo {
  readonly host: Host;
  /** Where the host keeps its files under `home`, an absolute folder. */
  paths(home: string): HostPaths;
  /** Whether the adapter has `state`. */
  readonly state: boolean;
  /** Whether the adapter has `sessions`. */
  readonly sessions: boolean;
}

/** One coding-agent host: a CLI or app that runs a model, or a wrapper that starts those. */
export interface Host {
  /** The id the `skills` CLI gives the agent; the wrapper's own slug for a wrapper. */
  readonly id: string;
  readonly name: string;
  /** Other ids people and tools use for it, such as `claude` for `claude-code`. */
  readonly aliases: readonly string[];
  /** An agent runs the model; a wrapper (an app or a terminal manager) starts agents. */
  readonly role: "agent" | "wrapper";
  readonly detect: {
    /** `AI_AGENT` prefixes; the longest one followed by `_`, `-` or the end wins. */
    readonly prefix: readonly string[];
    /** Set only while a model runs the command. */
    readonly strong: readonly Marker[];
    /** Can sit in a human shell, so a caller counts them only off a TTY and outside CI. */
    readonly weak: readonly Marker[];
  };
  /** The env vars that carry the host's session, thread, effort and version. */
  readonly env: {
    readonly session?: string;
    readonly thread?: string;
    readonly effort?: string;
    readonly version?: string;
  };
  /** Name prefixes of the variables the host sets for its own session. */
  readonly envPrefixes?: readonly string[];
  readonly resources?: Resources;
  /** False when the markers come from source or docs, not a live run. */
  readonly verified: boolean;
}

type Input = Pick<Host, "id" | "name"> &
  Partial<Pick<Host, "aliases" | "role" | "env" | "envPrefixes" | "resources" | "verified">> & {
    prefix?: readonly string[];
    strong?: readonly Marker[];
    weak?: readonly Marker[];
  };

/** Fills a row's defaults: an unverified agent with no aliases, prefixes or markers. */
export function defineHost(input: Input): Host {
  const { prefix = [], strong = [], weak = [], ...rest } = input;
  return {
    aliases: [],
    role: "agent",
    env: {},
    verified: true,
    ...rest,
    detect: { prefix, strong, weak },
  };
}

/** The agents, by `skills` CLI id. A wrapper, an app that starts agents, lives in an adapter (`whohosts/adapters`). */
export const hosts: readonly Host[] = [
  defineHost({
    id: "claude-code",
    name: "Claude Code",
    aliases: ["claude"],
    prefix: ["claude-code"],
    strong: ["CLAUDECODE"],
    env: { session: "CLAUDE_CODE_SESSION_ID", effort: "CLAUDE_EFFORT" },
    envPrefixes: ["CLAUDECODE", "CLAUDE_", "ANTHROPIC_"],
  }),
  defineHost({
    id: "codex",
    name: "Codex",
    prefix: ["codex"],
    strong: ["CODEX_THREAD_ID", "CODEX_SANDBOX", "CODEX_CI"],
    env: { session: "CODEX_THREAD_ID", version: "CODEX_VERSION" },
    envPrefixes: ["CODEX_"],
  }),
  defineHost({
    id: "gemini-cli",
    name: "Gemini CLI",
    aliases: ["gemini"],
    prefix: ["gemini"],
    strong: ["GEMINI_CLI"],
    verified: false,
  }),
  defineHost({
    id: "antigravity-cli",
    name: "Antigravity CLI",
    aliases: ["antigravity"],
    prefix: ["antigravity"],
    strong: ["ANTIGRAVITY_AGENT"],
    env: { session: "ANTIGRAVITY_CONVERSATION_ID", version: "ANTIGRAVITY_LS_VERSION" },
    envPrefixes: ["ANTIGRAVITY_", "AGY_"],
  }),
  defineHost({
    id: "cline",
    name: "Cline",
    prefix: ["cline"],
    strong: ["CLINE_ACTIVE"],
    verified: false,
  }),
  defineHost({
    id: "opencode",
    name: "OpenCode",
    prefix: ["opencode"],
    strong: ["OPENCODE"],
    env: { session: "OPENCODE_SESSION_ID" },
  }),
  defineHost({
    id: "cursor",
    name: "Cursor",
    prefix: ["cursor"],
    strong: ["CURSOR_AGENT", ["CURSOR_EXTENSION_HOST_ROLE", "agent-exec"]],
    weak: ["CURSOR_TRACE_ID"],
    env: { session: "CURSOR_CONVERSATION_ID" },
    envPrefixes: ["CURSOR_"],
  }),
  defineHost({
    id: "augment",
    name: "Augment",
    prefix: ["augment"],
    strong: ["AUGMENT_AGENT"],
    verified: false,
  }),
  defineHost({
    id: "amp",
    name: "Amp",
    prefix: ["amp"],
    strong: ["AMP_CURRENT_THREAD_ID"],
    env: { session: "AMP_CURRENT_THREAD_ID" },
    verified: false,
  }),
  defineHost({
    id: "github-copilot",
    name: "GitHub Copilot",
    aliases: ["copilot"],
    prefix: ["github_copilot"],
    verified: false,
  }),
  defineHost({
    id: "grok",
    name: "Grok",
    prefix: ["grok"],
    weak: ["GROK_SESSION_ID", "GROK_AGENT_ID"],
    env: { session: "GROK_SESSION_ID" },
    verified: false,
  }),
  defineHost({
    id: "kiro-cli",
    name: "Kiro",
    aliases: ["kiro"],
    prefix: ["kiro"],
    weak: [["TERM_PROGRAM", "kiro"]],
    verified: false,
  }),
  defineHost({
    id: "goose",
    name: "Goose",
    prefix: ["goose"],
    weak: ["GOOSE_TERMINAL"],
    verified: false,
  }),
  defineHost({
    id: "replit",
    name: "Replit",
    prefix: ["replit"],
    weak: ["REPL_ID"],
    verified: false,
  }),
  defineHost({
    id: "windsurf",
    name: "Windsurf",
    prefix: ["windsurf"],
    weak: ["WINDSURF_CASCADE_TERMINAL"],
    verified: false,
  }),
  defineHost({ id: "pi", name: "Pi", prefix: ["pi"], verified: false }),
];

const key = (value: string) => value.trim().toLowerCase();

/** The host with this id or alias, in any case, from `list` (the agents by default). */
export function getHost(id: string, list: readonly Host[] = hosts): Host | undefined {
  const wanted = key(id);
  return list.find((host) => host.id === wanted || host.aliases.includes(wanted));
}

/** The canonical id for an id or alias, or `undefined` when no host has it. */
export function normalizeHostId(id: string, list: readonly Host[] = hosts): string | undefined {
  return getHost(id, list)?.id;
}
