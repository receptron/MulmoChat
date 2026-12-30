// gui-chat-protocol's path conventions: a plugin's `rel` is POSIX-relative, and
// the host first turns `\` into `/`, repairing a Windows `path.join`. Every
// place that reads a plugin path goes through this, so they name one file.

/** `rel` with every backslash turned into a slash. */
export const toPosixRel = (rel: string): string => rel.replaceAll("\\", "/");
