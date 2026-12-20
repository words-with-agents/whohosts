// Spelling paths and reading the variables that move a folder. Pure string work with no runtime imports.

/** Where things are on one machine. A path function derives from it and reads nothing. */
export interface Place {
  /** The user's home directory, absolute. */
  readonly home: string;
  /** The environment, for variables that move an agent's home, such as `CLAUDE_CONFIG_DIR`. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The working directory, absolute, for a relative variable taken under it; home when absent. */
  readonly cwd?: string;
  /** Path syntax, to tell a Windows `//server/share` from a POSIX `//` path. */
  readonly pathStyle?: "win32" | "posix";
}

export const trimSlash = (path: string) => (path.length > 1 ? path.replace(/\/+$/u, "") : path);

/** The last segment of a `/`-joined path. */
export const baseOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);
/** A `/`-joined path without its last segment; empty for a path with none before it. */
export const dirOf = (path: string) => path.slice(0, Math.max(path.lastIndexOf("/"), 0));

const drive = /^[A-Za-z]:[\\/]/u;
const unc = /^[\\/]{2}[^\\/]+[\\/]+[^\\/]+(?=[\\/]|$)/u;

/** Whether `path` is rooted, including backslash-prefixed paths in Windows mode. */
export const isAbsolute = (path: string, windows = false) =>
  path.startsWith("/") || drive.test(path) || (windows && path.startsWith("\\"));

/** A POSIX root, drive path or network share that needs no current drive to resolve. */
export const isFullyQualified = (path: string) => isAbsolute(path) || unc.test(path);

/**
 * `path` by its spelling alone: repeated `/`, `.` segments and a trailing `/` dropped, and each `..`
 * taking back the segment before it without crossing a drive or Windows network share root.
 */
export const normalPath = (path: string, windows = false): string => {
  if (windows || drive.test(path)) path = path.replaceAll("\\", "/");
  const share = windows ? unc.exec(path)?.[0] : undefined;
  const root = share ?? drive.exec(path)?.[0] ?? (path.startsWith("/") ? "/" : "");
  const parts: string[] = [];
  for (const part of path.slice(root.length).split("/")) {
    if (part === "" || part === ".") continue;
    if (part === ".." && parts.length > 0 && parts.at(-1) !== "..") parts.pop();
    else if (part !== ".." || !root) parts.push(part);
  }
  const joined = parts.join("/");
  if (share) return `//${share.slice(2).replace(/\/{2,}/gu, "/")}${joined ? `/${joined}` : ""}`;
  return `${root}${joined}` || ".";
};

type PathPlace = Pick<Place, "home" | "cwd" | "pathStyle">;

const windowsRoot = (path: string) => drive.test(path) || path.startsWith("\\\\");
const windowsPlace = (place: PathPlace) =>
  place.pathStyle === undefined
    ? windowsRoot(place.home) || windowsRoot(place.cwd ?? "")
    : place.pathStyle === "win32";

const windowsDevice = (path: string) => {
  const root = path.replaceAll("\\", "/");
  return unc.exec(root)?.[0] ?? drive.exec(root)?.[0].slice(0, 2);
};

/** Forward-slash UNC roots are meaningful for Windows locations, not POSIX scan keys. */
export const resolveLocation = (place: PathPlace, path: string, base = place.home): string => {
  const windows = windowsPlace(place);
  if (windows && /^[\\/]/u.test(path) && !unc.test(path)) {
    const device =
      windowsDevice(place.cwd ?? "") ?? windowsDevice(base) ?? windowsDevice(place.home);
    return normalPath(`${device ?? ""}/${path.replace(/^[\\/]+/u, "")}`, windows);
  }
  return normalPath(isAbsolute(path, windows) ? path : `${trimSlash(base)}/${path}`, windows);
};

/**
 * A directory an environment variable names: `~` expanded, and a relative one taken under home.
 * Undefined when the variable is unset or blank.
 */
export const envDir = (place: Place, name: string, base = place.home): string | undefined => {
  const value = place.env[name]?.trim();
  if (!value) return undefined;
  if (value === "~" || value.startsWith("~/")) {
    return normalPath(trimSlash(place.home) + value.slice(1), windowsPlace(place));
  }
  return resolveLocation(place, value, base);
};
