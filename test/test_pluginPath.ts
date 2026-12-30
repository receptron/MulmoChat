// gui-chat-protocol path conventions: a plugin path written with backslashes
// names the same file as with slashes, in every operation and in the change
// record, and a backslashed `..` still cannot leave the root.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FileOps } from "gui-chat-protocol";
import {
  collectFileChanges,
  trackFileChanges,
} from "../server/plugins/fileChanges";
import { createFileOps } from "../server/plugins/fileOps";
import {
  isAbsoluteRel,
  toPosixRel,
  workspaceRel,
} from "../server/plugins/pluginPath";

const CONTENT = '{"v":1}';
let root = "";
let files: FileOps;

before(async () => {
  root = await mkdtemp(path.join(tmpdir(), "mulmochat-pluginpath-"));
  files = createFileOps(() => root, "test");
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("toPosixRel", () => {
  it("turns every backslash into a slash and leaves the rest", () => {
    assert.equal(toPosixRel("data\\x\\y.csv"), "data/x/y.csv");
    assert.equal(toPosixRel("data/x.csv"), "data/x.csv");
    assert.equal(toPosixRel(""), "");
  });
});

describe("isAbsoluteRel", () => {
  it("is true for a root or drive path in either separator, false for a relative one", () => {
    ["/x", "\\x", "C:/x", "C:\\x", "\\\\server\\share\\x"].forEach((rel) =>
      assert.equal(isAbsoluteRel(rel), true, rel),
    );
    ["x", "data/x.csv", "data\\x.csv", "./x", "..\\x"].forEach((rel) =>
      assert.equal(isAbsoluteRel(rel), false, rel),
    );
  });
});

describe("workspaceRel", () => {
  it("names the file under the prefix, whatever separators and trailing ones rel has", () => {
    assert.equal(
      workspaceRel("artifacts", "notes\\a.md"),
      "artifacts/notes/a.md",
    );
    assert.equal(
      workspaceRel("artifacts", "notes\\a.md\\"),
      "artifacts/notes/a.md",
    );
    assert.equal(
      workspaceRel("artifacts", "notes/a.md//"),
      "artifacts/notes/a.md",
    );
    assert.equal(
      workspaceRel("artifacts", "notes/./b/../a.md"),
      "artifacts/notes/a.md",
    );
  });
});

describe("a backslashed plugin path", () => {
  it("names the same file as its slashed form in every operation", async () => {
    await files.write("data\\x.csv", CONTENT);
    assert.equal(
      await readFile(path.join(root, "data", "x.csv"), "utf8"),
      CONTENT,
    );
    assert.equal(await files.read("data/x.csv"), CONTENT);
    assert.equal(await files.exists("data\\x.csv"), true);
    assert.deepEqual(
      await files.readBytes("data\\x.csv"),
      new TextEncoder().encode(CONTENT),
    );
    assert.equal((await files.stat("data\\x.csv")).size, CONTENT.length);
    assert.deepEqual(await files.readDir("data\\"), ["x.csv"]);
    assert.ok(files.writeIf);
    const conflict = files.writeIf("data\\x.csv", CONTENT, "absent");
    await assert.rejects(conflict, { name: "WriteConflictError" });
    await files.unlink("data\\x.csv");
    assert.equal(await files.exists("data/x.csv"), false);
  });

  it("is refused when absolute, even one naming a file inside the root", async () => {
    const inside = path.join(root, "data", "x.csv");
    await assert.rejects(files.write(inside, CONTENT), /must be relative/);
    await assert.rejects(
      files.read(inside.replaceAll("/", "\\")),
      /must be relative/,
    );
  });

  it("cannot leave the root with backslashed ..", async () => {
    await assert.rejects(
      files.write("..\\escape.json", CONTENT),
      /escapes its root/,
    );
    await assert.rejects(
      files.read("data\\..\\..\\escape.json"),
      /escapes its root/,
    );
  });

  it("is recorded as a change under its slashed form", async () => {
    const tracked = trackFileChanges(files, "artifacts");
    const { changed } = await collectFileChanges(async () => {
      await tracked.write("notes\\a.md", CONTENT);
      await tracked.write("notes\\a.md\\", CONTENT);
    });
    assert.deepEqual(changed, ["artifacts/notes/a.md"]);
  });
});
