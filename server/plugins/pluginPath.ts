// gui-chat-protocol's path conventions: a plugin's `rel` is POSIX-relative, and
// the host first turns `\` into `/`, repairing a Windows `path.join`. Every
// place that reads a plugin path goes through this, so they name one file.
import path from "node:path";

/** `rel` with every backslash turned into a slash. */
export const toPosixRel = (rel: string): string => rel.replaceAll("\\", "/");

/** Is `rel` absolute once repaired (`/x`, `C:/x`)? The protocol takes only
 *  relative paths, and an absolute one would resolve past the scope root. */
export const isAbsoluteRel = (rel: string): boolean =>
  path.win32.isAbsolute(toPosixRel(rel));

/** The workspace-relative name of the file `rel` names under `prefix`, as the
 *  file system resolves it: a trailing separator names the same file. */
export const workspaceRel = (prefix: string, rel: string): string => {
  // normalize leaves at most one trailing slash.
  const joined = path.posix.normalize(path.posix.join(prefix, toPosixRel(rel)));
  return joined.length > 1 && joined.endsWith("/")
    ? joined.slice(0, -1)
    : joined;
};
