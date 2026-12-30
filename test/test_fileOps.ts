// FileOps takes POSIX-relative paths (gui-chat-protocol): a backslash is a
// folder separator on every platform, not a filename character.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FileOps } from "gui-chat-protocol";
import { createFileOps } from "../server/plugins/fileOps";

let root = "";
let files: FileOps;

before(async () => {
  root = await mkdtemp(path.join(tmpdir(), "mulmochat-fileops-"));
  files = createFileOps(() => root, "test");
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("createFileOps path separators", () => {
  it("resolves backslashes as folder separators for read, exists and readDir", async () => {
    await files.write("nested/x.json", "stored");
    assert.equal(await files.read("nested\\x.json"), "stored");
    assert.equal(await files.exists("nested\\x.json"), true);
    assert.deepEqual(await files.readDir("nested"), ["x.json"]);
  });

  it("creates, replaces and unlinks the same file when rel uses backslashes", async () => {
    assert.ok(files.writeIf);
    const created = await files.writeIf("data\\x.csv", "first", "absent");
    assert.equal(await files.read("data/x.csv"), "first");
    const replaced = await files.writeIf("data\\x.csv", "second", created);
    assert.equal(await files.read("data/x.csv"), "second");
    assert.notEqual(replaced.sha256, created.sha256);
    assert.equal(
      (await readdir(root)).some((name) => name.includes("\\")),
      false,
    );
    await files.unlink("data\\x.csv");
    assert.equal(await files.exists("data/x.csv"), false);
  });

  it("rejects parent escapes spelled with backslashes", async () => {
    await assert.rejects(files.read("..\\outside.txt"), /escapes its root/);
    await assert.rejects(
      files.write("..\\outside.txt", "x"),
      /escapes its root/,
    );
  });
});
