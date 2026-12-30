// gui-chat-protocol's path conventions: a plugin's `rel` is POSIX-relative.
// The host turns `\` into `/` (repairing a Windows `path.join`), folds `.`
// and `..` with path.posix.normalize, then resolves against the scope root.
// Every place that reads a plugin path goes through this, so they name one file.
import path from "node:path";

// A drive prefix (`C:x`, `C:/x`) resolves against the drive, not the root, on
// Windows; it is never part of a POSIX-relative path.
const DRIVE_PREFIX = /^[A-Za-z]:/;

/** `rel` with every backslash turned into a slash. */
export const toPosixRel = (rel: string): string => rel.replaceAll("\\", "/");

/** `rel` as the protocol reads it (slashes, then `.` and `..` folded), or null
 *  when it is not relative: rooted (`/x`, `//server`) or drive-prefixed. */
export function protocolRel(rel: string): string | null {
  const normalized = path.posix.normalize(toPosixRel(rel));
  const rooted =
    path.win32.isAbsolute(normalized) || DRIVE_PREFIX.test(normalized);
  return rooted ? null : normalized;
}
