# fix: turn backslashes in plugin paths into slashes (#352)

## Problem

gui-chat-protocol's path conventions (PLUGIN_RUNTIME.md → Path conventions) say the host turns `\` into `/` before normalising a plugin's `rel`, repairing a Windows `path.join`. `createFileOps` resolved `rel` as given, so on macOS and Linux `data\x.csv` was a file literally named `data\x.csv` at the root, beside an existing `data/x.csv`.

## Approach

- `server/plugins/pluginPath.ts`: `toPosixRel(rel)`, a pure function, the one place the repair lives.
- `createFileOps`'s `lexicalAbs` resolves `toPosixRel(rel)`, so every operation (read, write, writeIf, unlink, readDir, stat, exists) changes together and containment is checked on the repaired path.
- `trackFileChanges` records the name the resolver itself produced: `createFileOps` returns a `RootedFileOps` whose `relOf(rel)` is the resolved path relative to the root. Recomputing it beside the resolver kept missing forms the resolver handles (a trailing separator, an absolute path, a Windows drive-relative `C:x`, a `..` that leaves and re-enters the root); deriving it from the resolver covers them all.
- `protocolRel(rel)` follows the convention's order: turn `\` into `/`, fold `.` and `..` with `path.posix.normalize`, and refuse what is then rooted (`/x`, `//server`) or drive-prefixed (`C:x`, `C:/x`): the protocol takes only relative paths, and on Windows a drive prefix resolves against the drive. The resolver resolves that normalized form, so every platform reads one `rel` the same way. The server's own callers already pass relative paths.
- On Windows, `\` was already a separator, so ordinary paths read as before; what changes there is that a drive-prefixed `rel` (`C:x`, `C:/x`) is refused, and `.`/`..` are folded before resolving.

## Verification

- `test/test_pluginPath.ts`: the function; a backslashed path naming the same file as its slashed form in every operation; backslashed `..` refused; the change record.
- Removing either call fails a test.
- `yarn format`, `lint`, `typecheck`, the server `tsc --noEmit`, `yarn test`; CI builds.
