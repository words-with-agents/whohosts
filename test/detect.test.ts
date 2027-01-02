import { describe, expect, it } from "vite-plus/test";
import { allHosts, defineHost, detectHost, getHost, hosts, normalizeHostId } from "../src/index.ts";
import { adapters, allHosts as adapterAllHosts } from "../src/adapters.ts";

const agent = (env: Record<string, string>, weak = true) =>
  detectHost(env, { hosts: allHosts, weak }).agent;

describe("registry", () => {
  it("lists 15 agents by skills id, each once", () => {
    const ids = hosts.map((host) => host.id);
    expect(ids).toHaveLength(16);
    expect(new Set(ids).size).toBe(16);
    expect(hosts.every((host) => host.role === "agent")).toBe(true);
    expect(allHosts).toHaveLength(17);
    expect(allHosts).toStrictEqual([...hosts, ...adapters.map((a) => a.host)]);
    expect(adapterAllHosts).toBe(allHosts);
  });

  it("resolves aliases and any case", () => {
    expect(normalizeHostId("claude")).toBe("claude-code");
    expect(normalizeHostId(" Gemini ")).toBe("gemini-cli");
    expect(normalizeHostId("copilot")).toBe("github-copilot");
    expect(normalizeHostId("kiro")).toBe("kiro-cli");
    expect(normalizeHostId("antigravity")).toBe("antigravity-cli");
    expect(normalizeHostId("t3-code")).toBeUndefined();
    expect(normalizeHostId("t3-code", allHosts)).toBe("t3-code");
    expect(getHost("codex")?.name).toBe("Codex");
    expect(getHost("nope")).toBeUndefined();
  });
});

describe("detectHost on real envs", () => {
  it.each([
    ["claude-code", { CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "s1", CLAUDE_EFFORT: "high" }],
    ["codex", { CODEX_THREAD_ID: "t1", CODEX_VERSION: "0.172.0" }],
    ["codex", { CODEX_CI: "1" }],
    ["gemini-cli", { GEMINI_CLI: "1" }],
    [
      "antigravity-cli",
      {
        ANTIGRAVITY_AGENT: "1",
        ANTIGRAVITY_CONVERSATION_ID: "conv-1",
        ANTIGRAVITY_LS_VERSION: "cli-1.6.4",
      },
    ],
    ["cline", { CLINE_ACTIVE: "true" }],
    ["opencode", { OPENCODE: "1", AGENT: "1" }],
    ["cursor", { CURSOR_AGENT: "1" }],
    ["cursor", { CURSOR_EXTENSION_HOST_ROLE: "agent-exec" }],
    ["augment", { AUGMENT_AGENT: "1" }],
    ["amp", { AMP_CURRENT_THREAD_ID: "T-1" }],
  ])("%s from a strong marker", (id, env) => {
    const found = agent(env);
    expect(found?.host.id).toBe(id);
    expect(found?.via).toBe("strong");
  });

  it.each([
    ["grok", { GROK_SESSION_ID: "g" }],
    ["kiro-cli", { TERM_PROGRAM: "kiro" }],
    ["goose", { GOOSE_TERMINAL: "1" }],
    ["replit", { REPL_ID: "r" }],
    ["windsurf", { WINDSURF_CASCADE_TERMINAL: "1" }],
    ["cursor", { CURSOR_TRACE_ID: "x" }],
  ])("%s from a weak marker, only when weak markers count", (id, env) => {
    expect(agent(env)?.host.id).toBe(id);
    expect(agent(env)?.via).toBe("weak");
    expect(agent(env, false)).toBeUndefined();
  });

  it("reads session, effort and version from the host's own variables", () => {
    const found = agent({
      CLAUDECODE: "1",
      CLAUDE_CODE_SESSION_ID: " abc ",
      CLAUDE_EFFORT: "max",
    });
    expect(found).toMatchObject({ sessionId: "abc", effort: "max", marker: "CLAUDECODE" });
    expect(found).not.toHaveProperty("version");

    const agy = agent({
      ANTIGRAVITY_AGENT: "1",
      ANTIGRAVITY_CONVERSATION_ID: "conv-42",
      ANTIGRAVITY_LS_VERSION: "cli-1.6.4",
    });
    expect(agy).toMatchObject({
      sessionId: "conv-42",
      version: "cli-1.6.4",
      marker: "ANTIGRAVITY_AGENT",
    });
    expect(agy?.host.verified).toBe(true);
  });

  it("needs the exact TERM_PROGRAM value for Kiro", () => {
    expect(agent({ TERM_PROGRAM: "vscode" })).toBeUndefined();
  });
});

describe("detection order", () => {
  it.each([1, 100])(
    "checks repeated hosts once across %i copies while keeping distinct rows with the same id",
    (copies) => {
      const miss = defineHost({ id: "agent", name: "First", strong: ["STRONG"], weak: ["WEAK"] });
      const hit = defineHost({ id: "agent", name: "Second", weak: ["MATCH"] });
      const wrapper = defineHost({ id: "app", name: "App", role: "wrapper", strong: ["APP"] });
      const reads: string[] = [];
      const env = {
        get STRONG() {
          reads.push("strong");
          return undefined;
        },
        get WEAK() {
          reads.push("weak");
          return undefined;
        },
        MATCH: "1",
        APP: "1",
      };
      const result = detectHost(env, {
        hosts: [miss, wrapper, ...Array.from({ length: copies }, () => miss), hit],
      });
      expect(result.agent?.host).toBe(hit);
      expect(result.wrapper?.host).toBe(wrapper);
      expect(reads).toEqual(["strong", "weak"]);
    },
  );

  it("lets a strong marker beat a weak one, whatever the row order", () => {
    expect(agent({ GROK_SESSION_ID: "g", CODEX_CI: "1" })?.host.id).toBe("codex");
  });

  it("names the host from a bare AGENT only when it is one", () => {
    expect(agent({ AGENT: "goose" })).toMatchObject({ via: "AGENT", host: { id: "goose" } });
    expect(agent({ AGENT: "claude" })?.host.id).toBe("claude-code");
    expect(agent({ AGENT: "1" })).toBeUndefined();
    expect(agent({ AGENT: "goose" }, false)).toBeUndefined();
  });

  it.each([
    ["claude-code", "claude-code"],
    ["claude-code_agent", "claude-code"],
    ["codex_1-2", "codex"],
    ["GitHub_Copilot", "github-copilot"],
    ["gemini", "gemini-cli"],
  ])("takes AI_AGENT=%s as %s, by its longest prefix", (declared, id) => {
    expect(agent({ AI_AGENT: declared })).toMatchObject({ via: "AI_AGENT", host: { id } });
  });

  it("matches a prefix only at a boundary", () => {
    expect(agent({ AI_AGENT: "pizza" })).toBeUndefined();
    expect(agent({ AI_AGENT: "pi" })?.host.id).toBe("pi");
  });

  it.each(["0", "false", "NO", " off ", ""])("AI_AGENT=%j opts out of every marker", (raw) => {
    expect(agent({ AI_AGENT: raw, CLAUDECODE: "1", GROK_SESSION_ID: "g" })).toBeUndefined();
  });
});

describe("wrapper", () => {
  it("is T3 Code, from its thread id, beside the agent", () => {
    const found = detectHost(
      { CLAUDECODE: "1", T3CODE_THREAD_ID: "th-1" },
      { hosts: allHosts, weak: false },
    );
    expect(found.agent?.host.id).toBe("claude-code");
    expect(found.wrapper).toMatchObject({ host: { id: "t3-code" }, threadId: "th-1" });
  });

  it("is absent when only the agents are listed", () => {
    expect(detectHost({ T3CODE_THREAD_ID: "th-1" }).wrapper).toBeUndefined();
  });

  it("is not an agent", () => {
    expect(detectHost({ T3CODE_THREAD_ID: "th-1" }, { hosts: allHosts }).agent).toBeUndefined();
  });
});
