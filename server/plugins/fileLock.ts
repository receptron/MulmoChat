// One queue per file for the whole server process. `writeIf` compares and
// writes under it, and the ordinary `write` and `unlink` take it too, so a
// conditional write can never interleave with another write to the same file.
// It is keyed by the resolved real path, not by a FileOps instance:
// workspaceFileOps and artifactsFileOps cover overlapping directories.
// This holds only while one process owns the workspace, which MulmoChat's
// server is.

const tails = new Map<string, Promise<unknown>>();

/** The lock key of a real path. A missing leaf or folder keeps the caller's
 *  spelling, so case and Unicode form are folded on every platform: names a
 *  case-sensitive disk keeps apart only share a queue, which costs a wait. */
export const lockKey = (realPath: string): string =>
  realPath.normalize("NFC").toLowerCase();

/** Runs `step` after every earlier step queued on `key` has settled. */
export async function withFileLock<T>(
  key: string,
  step: () => Promise<T>,
): Promise<T> {
  const previous = tails.get(key) ?? Promise.resolve();
  const run = previous.then(() => step());
  const tail = run.catch(() => undefined);
  tails.set(key, tail);
  try {
    return await run;
  } finally {
    // The last step queued on a key removes it, so the map does not grow
    // with every file ever written.
    if (tails.get(key) === tail) tails.delete(key);
  }
}
