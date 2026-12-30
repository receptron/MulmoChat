// gui-chat-protocol path conventions: a plugin path written with backslashes
// names the same file as with slashes, in every operation and in the change
// record, and a backslashed `..` still cannot leave the root.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  collectFileChanges,
  trackFileChanges,
} from "../server/plugins/fileChanges";
import { createFileOps, type RootedFileOps } from "../server/plugins/fileOps";
import { isAbsoluteRel, toPosixRel } from "../server/plugins/pluginPath";

const CONTENT = '{"v":1}';
let root = "";
let files: RootedFileOps;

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

describe("relOf", () => {
  it("names the file the resolver reads, whatever form rel takes", () => {
    const outOfRootAndBack = `..\\${path.basename(root)}\\notes\\a.md`;
    [
      "notes\\a.md",
      "notes\\a.md\\",
      "notes/a.md//",
      "notes/./b/../a.md",
      outOfRootAndBack,
    ].forEach((rel) => assert.equal(files.relOf(rel), "notes/a.md", rel));
  });

  // A drive-relative path (`C:notes`) resolves against the root only on Windows.
  it(
    "names the file a drive-relative path resolves to",
    { skip: process.platform !== "win32" },
    () => {
      assert.equal(files.relOf(`${root.slice(0, 2)}notes\\a.md`), "notes/a.md");
    },
  );

  it("refuses what the operations refuse", () => {
    assert.throws(() => files.relOf("..\\escape.json"), /escapes its root/);
    assert.throws(() => files.relOf("/abs.json"), /must be relative/);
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

  it("is recorded as the file it writes when it leaves the root and comes back", async () => {
    const tracked = trackFileChanges(files, "artifacts");
    const rel = `..\\${path.basename(root)}\\notes\\b.md`;
    const { changed } = await collectFileChanges(() =>
      tracked.write(rel, CONTENT),
    );
    assert.deepEqual(changed, ["artifacts/notes/b.md"]);
  });
});
