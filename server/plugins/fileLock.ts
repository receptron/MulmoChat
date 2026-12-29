// One queue for every plugin write in the server process: `writeIf` compares
// and writes under it, and the ordinary `write` and `unlink` take it too, so a
// conditional write never interleaves with another write. It is one queue, not
// one per file, because a file has many names a key cannot reliably fold
// (case rules of the disk, Unicode forms, hard links, symlinks), and
// workspaceFileOps and artifactsFileOps cover overlapping folders. Plugin
// writes are small and MulmoChat serves one user, so waiting is cheap. This
// holds only while one process owns the workspace, which MulmoChat's server is.

let tail: Promise<unknown> = Promise.resolve();

/** Runs `step` after every earlier step has settled. */
export async function withWriteLock<T>(step: () => Promise<T>): Promise<T> {
  const run = tail.then(() => step());
  tail = run.catch(() => undefined);
  return run;
}
