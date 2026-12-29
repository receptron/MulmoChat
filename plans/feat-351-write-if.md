# feat: FileOps.writeIf for gui-chat-protocol 2.4.0 data descriptions (#351)

## Problem

gui-chat-protocol 2.4.0 adds an optional conditional write, `FileOps.writeIf`. `@gui-chat-plugin/spreadsheet` writes data descriptions with it; without it, imports in MulmoChat refuse to write. MulmoClaude and MulmoTerminal have no `writeIf` yet, so there is nothing to match.

## Approach

- `server/plugins/fileLock.ts`: one queue per file for the whole process, keyed by the resolved real path with case and Unicode form folded on every platform (a missing name keeps the caller's spelling). `writeIf`, `write` and `unlink` all take it, so a conditional write never interleaves with another write to the same file, through either `workspaceFileOps` or `artifactsFileOps` (they overlap). The last step on a key removes it, so the map stays small. This relies on one process owning the workspace, which MulmoChat's server does.
- `server/plugins/conditionalWrite.ts`, `writeIfAt`:
  - `"absent"`: write a hidden temporary sibling, then `link()` it into place. `link()` refuses an existing name, including one differing only in case on a case-insensitive disk, so a create can never overwrite.
  - `{ sha256 }`: read the stored bytes, compare their SHA-256, then rename a temporary sibling over the target, so a reader never sees half-written bytes.
  - A mismatch or an existing file rejects with gui-chat-protocol's `WriteConflictError`, and nothing is written. Temporary files are always removed.
- `createFileOps`: `resolved()` returns the path and its real path. `writeIf` writes at the real path, so a symlink inside the root is written through as `write` does. Containment checks are unchanged.
- `trackFileChanges` records a successful `writeIf` like `write`.
- `write` itself stays a plain `writeFile` (now under the lock); making it atomic is out of scope.

## Verification

- `test/test_writeIf.ts` covers, on a real temporary folder:
  - create, replace, and the token being the hash;
  - stale-token, missing-file and existing-file losses;
  - racing creates and racing token writes (exactly one winner, no temporary file left);
  - a case-only alias on a case-insensitive disk;
  - symlinks inside the root written through, and escapes refused;
  - change tracking.
- `test/test_fileLock.ts` covers order, a failure not blocking the next step, and independent keys.
- `yarn format`, `lint`, `typecheck`, `test`; CI builds.
