# feat: FileOps.writeIf for gui-chat-protocol 2.4.0 data descriptions (#351)

## Problem

gui-chat-protocol 2.4.0 adds an optional conditional write, `FileOps.writeIf`. `@gui-chat-plugin/spreadsheet` writes data descriptions with it; without it, imports in MulmoChat refuse to write. MulmoClaude and MulmoTerminal have no `writeIf` yet, so there is nothing to match.

## Approach

- `server/plugins/fileLock.ts`: one write queue for the whole process. `writeIf`, `write` and `unlink` all take it, so a conditional write never interleaves with another write, through either `workspaceFileOps` or `artifactsFileOps` (they overlap). It is one queue rather than one per file because a file has names a key cannot reliably fold: the disk's case rules, Unicode forms, hard links and symlinks. Plugin writes are small and MulmoChat serves one user, so the wait is cheap. This relies on one process owning the workspace, which MulmoChat's server does. The path is resolved once the lock is held, so a symlink changed while waiting is seen.
- `server/plugins/conditionalWrite.ts`, `writeIfAt`:
  - `"absent"`: write a hidden temporary sibling, then `link()` it into place. `link()` refuses an existing name, including one differing only in case on a case-insensitive disk, so a create can never overwrite.
  - `{ sha256 }`: read the stored bytes (a missing file, one under a file, or a folder in its place is a conflict); refuse a pipe or device (a conflict, never read: it could hold up the queue) and a file with other hard links (a rename would split it from them); compare their SHA-256, then rename a temporary sibling over the target, so a reader never sees half-written bytes.
  - A mismatch or an existing file rejects with gui-chat-protocol's `WriteConflictError`, and nothing is written. Temporary files are always removed.
- `createFileOps` gains `writeIf`. It resolves paths with the OS's `realpath` only (a replace: the file; a create: its folder, then the name), never the resolver's guess for a missing path, so a dangling symlink cannot redirect it to another file; the result is checked against the root again, and refused if it is not UTF-8 (decoding would name another file). A symlink inside the root is written through, as `write` does.
- `trackFileChanges` records a successful `writeIf` like `write`.
- `write` itself stays a plain `writeFile` (now under the lock), but refuses a pipe or device, which could hold up every write behind it; making it atomic is out of scope.

## Verification

- `test/test_writeIf.ts` covers, on a real temporary folder:
  - create, replace, and the token being the hash;
  - stale-token, missing-file and existing-file losses;
  - racing creates and racing token writes (exactly one winner, no temporary file left);
  - a case-only alias on a case-insensitive disk;
  - symlinks inside the root written through, and escapes refused;
  - change tracking.
- `test/test_fileLock.ts` covers order and a failure not blocking the next step.
- Backslashes in `rel` are not converted (spec Path conventions); that is older than this change and affects every operation, tracked in #352.
- `yarn format`, `lint`, `typecheck`, `test`; CI builds.
