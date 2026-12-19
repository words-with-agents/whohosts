export {
  AGENT_IDS,
  agentIdOf,
  agentLocations,
  cwdAgentOverrides,
  GROK_INSTRUCTION_FILES,
  isAgentId,
  vscodeDataDirs,
} from "./locations.ts";
export type {
  AgentId,
  AgentLocations,
  Folders,
  HooksCell,
  InstructionFiles,
  McpCell,
  MemoryCell,
  ProjectLocations,
} from "./locations.ts";
export {
  baseOf,
  dirOf,
  envDir,
  isAbsolute,
  normalPath,
  resolveLocation,
  trimSlash,
} from "./dirs.ts";
export type { Place } from "./dirs.ts";
