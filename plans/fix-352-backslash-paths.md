# fix: turn backslashes in plugin paths into slashes (#352)

## Problem

gui-chat-protocol's path conventions (PLUGIN_RUNTIME.md → Path conventions) say the host turns `\` into `/` before normalising a plugin's `rel`, repairing a Windows `path.join`. `createFileOps` resolved `rel` as given, so on macOS and Linux `data\x.csv` was a file literally named `data\x.csv` at the root, beside an existing `data/x.csv`.

## Approach

- `server/plugins/pluginPath.ts`: `toPosixRel(rel)`, a pure function, the one place the repair lives.
- `createFileOps`'s `lexicalAbs` resolves `toPosixRel(rel)`, so every operation (read, write, writeIf, unlink, readDir, stat, exists) changes together and containment is checked on the repaired path.
- `trackFileChanges` records `workspaceRel(prefix, rel)`: the repaired, normalised path without a trailing separator, so the change list names the file that was written (`notes\a.md\` and `notes/a.md/` write `notes/a.md`).
- An absolute `rel` (`/x`, `\x`, `C:\x`, once repaired) is refused: the protocol takes only relative paths, and only the resolver knows the root, so a change record could not name the file an absolute path writes. The server's own callers already pass relative paths.
- On Windows nothing changes: `path.resolve` already read `\` as a separator.

## Verification

- `test/test_pluginPath.ts`: the function; a backslashed path naming the same file as its slashed form in every operation; backslashed `..` refused; the change record.
- Removing either call fails a test.
- `yarn format`, `lint`, `typecheck`, the server `tsc --noEmit`, `yarn test`; CI builds.
