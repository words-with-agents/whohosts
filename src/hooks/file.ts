import { agentLocations, type Place } from "../paths/index.ts";
import type { HookFormatId } from "./formats.ts";

/** Where an agent keeps the hooks a person or tool adds at user level, and how they are stored. */
export type HookFile =
  | { style: "file"; file: string; format: "json" | "jsonc" }
  | {
      style: "entries";
      file: string;
      format: "json" | "jsonc";
      seed?: Readonly<Record<string, unknown>>;
    }
  | { style: "files"; dir: string };

/**
 * The user-level hooks file of an agent: Claude Code's and Gemini CLI's `settings.json`, Codex's
 * `hooks.json`, Cursor's `hooks.json`, or Grok's `hooks` folder with a file per hook.
 */
export function hookFile(agent: HookFormatId, place: Place): HookFile {
  const { home, hooks } = agentLocations(agent, place);
  if (agent === "claude-code")
    return { style: "entries", file: `${home}/settings.json`, format: "json" };
  if (hooks === undefined || hooks.style === "plugin")
    throw new Error(`${agent} has no hooks file.`);
  return hooks.style === "file" ? { ...hooks, format: "json" } : hooks;
}

/** Where each agent reads project-level hooks, relative to the project's root. */
export const projectHookFile: Readonly<Record<HookFormatId, string>> = {
  "claude-code": ".claude/settings.json",
  codex: ".codex/hooks.json",
  cursor: ".cursor/hooks.json",
  grok: ".grok/hooks/<name>.json",
  "gemini-cli": ".gemini/settings.json",
};
