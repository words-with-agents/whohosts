# whohosts

whohosts is one list of coding-agent hosts: Claude Code, Codex, Cursor, Gemini CLI and a dozen more. For each it knows the id, how to tell it is running, where it keeps its config, skills and hooks, and what its hook payloads look like. Tools that once kept their own copy of that list can share this one. T3 Code, the app that starts agents, is the first adapter.

It has no dependencies and needs Node 22.12 or later. It is at 0.x, so minor versions can break the API.

## Install

```sh
pnpm add whohosts
```

## Use

Ids are the ones the `skills` CLI uses, with aliases such as `claude` and `gemini`.

```ts
import { detectHost, getHost, normalizeHostId } from "whohosts";

normalizeHostId("claude"); // "claude-code"
getHost("codex")?.env.session; // "CODEX_THREAD_ID"
detectHost(process.env).agent?.host.id; // the agent running this command, if any
```

`detectHost` takes `{ weak: false }` to ignore markers a person's shell can also set, and `{ hosts }` to add adapters.

### `whohosts/paths`

Where an agent keeps its files at user level, for a machine you describe. It reads nothing, so it also runs in a browser.

```ts
import { agentLocations } from "whohosts/paths";

agentLocations("codex", { home: "/home/me", env: { CODEX_HOME: "/data/codex" } }).mcp?.files;
// ["/data/codex/config.toml"]
```

### `whohosts/hooks`

Each agent's hook events and handler fields, where its hooks file lives, and one reader for the payloads it sends a hook command.

```ts
import { hookFile, readHookPayload } from "whohosts/hooks";

hookFile("codex", { home: "/home/me", env: {} }); // { style: "file", file: "/home/me/.codex/hooks.json", ... }
readHookPayload(JSON.parse(stdin)).files; // the files an edit wrote
```

### `whohosts/adapters`

The adapters, and the agents plus their wrappers in one list. Each adapter has a `host` and `paths(home)`, which returns a `HostPaths` (`home`, `worktrees`, `stateDb`, `runtimeVersions`, and named `tools`), so a consumer never imports an adapter's own folder.

```ts
import { adapters, allHosts } from "whohosts/adapters";
import { detectHost } from "whohosts";

adapters[0]?.paths("/home/me").tools?.["antigravity-acp"]; // an ACP binary the host installs

detectHost(process.env, { hosts: allHosts }).wrapper?.threadId; // the T3 Code thread, if there is one
```

### `whohosts/t3code`

The T3 Code host row, its folders and the resource policy jobs started from its sessions follow.

```ts
import { t3code, t3Paths } from "whohosts/t3code";

t3Paths("/home/me").state; // "/home/me/.t3/userdata/statev2.sqlite"
t3code.resources?.oomScoreAdj; // 800
```

## Add an adapter

An adapter is a host that is not one of the agents. Put it in `src/<name>/`, export an `Adapter`: a `Host` made with `defineHost` (role `wrapper` for an app or terminal manager) and `paths(home)`. Add one line to the list in `src/adapters.ts`. Nothing else in `src` may name it: a test fails if it does.

## License

MIT
