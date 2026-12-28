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
import { allHosts, detectHost, getHost, normalizeHostId } from "whohosts";

normalizeHostId("claude"); // "claude-code"
getHost("codex")?.env.session; // "CODEX_THREAD_ID"
detectHost(process.env).agent?.host.id; // the agent running this command, if any
detectHost(process.env, { hosts: allHosts }).wrapper?.threadId; // the T3 Code thread, if there is one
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

The adapters, and the agents plus their wrappers in one list. Each adapter has a `host` and `paths(home)`, which returns a `HostPaths` (`home`, `worktrees`, `stateDb`, `legacyStateDb`, `scratch`, `runtimeVersions`, and named `tools`), so a consumer never imports an adapter's own folder. `adapterInfo` lists the same `host` and `paths(home)` for each adapter, with `state` and `sessions` as booleans; it is also exported from `whohosts` and carries none of the queries, so a browser bundle can use it.

An adapter may also have `state`, which reads what only the host's files tell. You pass the readers, so whohosts has no sqlite library: `state.threads(query)` returns `{ path, title, deletedAt, archivedAt }[]` and `state.projectRoots(query)` returns absolute project folders, where `query(sql)` runs one statement on a read-only snapshot of `stateDb` and returns its rows as objects; `state.versions(read)` returns `{ active?, keep }`, where `read(file)` returns the text of a file under `paths(home).home` (or `undefined`) and `keep` lists the versions an update in flight still needs. `threads` throws on a database it doesn't know; catch that and carry on without it.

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

An adapter is a host that is not one of the agents. Put it in `src/<name>/`, export an `Adapter`: a `Host` made with `defineHost` (role `wrapper` for an app or terminal manager) and `paths(home)`. Add one line to the list in `src/adapters.ts`, its host row to `allHosts` and its entry to `adapterInfo` in `src/index.ts`. Nothing else in `src` may name it: a test fails if it does.

## License

MIT
