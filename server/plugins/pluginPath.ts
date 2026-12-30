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
