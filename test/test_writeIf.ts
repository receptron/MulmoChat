// FileOps.writeIf (gui-chat-protocol 2.4) on the real file system: the token is
// the hash of the stored bytes, a stale token or an existing file loses with a
// conflict and writes nothing, racing writers have exactly one winner, a name
// differing only in case cannot overwrite on a case-insensitive disk, and the
// containment guard still applies.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  chmod,
  link,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { isWriteConflictError } from "gui-chat-protocol";
import {
  exactPathText,
  sha256Hex,
  writeIfAt,
} from "../server/plugins/conditionalWrite";
import {
  collectFileChanges,
  trackFileChanges,
} from "../server/plugins/fileChanges";
import { createFileOps, type RootedFileOps } from "../server/plugins/fileOps";
import { withWriteLock } from "../server/plugins/fileLock";

const FIRST = '{"v":1}';
const SECOND = '{"v":2}';
const RACERS = 8;
const CONFLICT = "conflict";
// Near the common 255-byte limit for one path component.
const LONG_NAME_LENGTH = 240;
const QUEUE_SETTLE_MS = 50;
// Includes a NUL and bytes that are not valid UTF-8.
const BINARY_BYTES = [0, 255, 254, 10, 128];
const NOT_UTF8_BYTE = 0xff;
const READ_ONLY_FOLDER = 0o555;
const WRITABLE_FOLDER = 0o755;

let root = "";
let files: RootedFileOps;

/** The hash `writeIf` returned, or CONFLICT when it lost with a recognisable conflict. */
async function outcome(
  run: () => Promise<{ sha256: string }>,
): Promise<string> {
  try {
    return (await run()).sha256;
  } catch (error) {
    assert.ok(isWriteConflictError(error), String(error));
    return CONFLICT;
  }
}

function writeIf(
  rel: string,
  content: string,
  expect: { sha256: string } | "absent",
) {
  assert.ok(files.writeIf);
  return files.writeIf(rel, content, expect);
}

const hashOf = (text: string): string =>
  sha256Hex(new TextEncoder().encode(text));

/** Files left in a folder: no temporary file may outlive a call. */
const entries = async (rel: string): Promise<string[]> =>
  (await readdir(path.join(root, rel))).sort();

before(async () => {
  root = await mkdtemp(path.join(tmpdir(), "mulmochat-writeif-"));
  files = createFileOps(() => root, "test");
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("writeIf", () => {
  it("creates when absent, makes folders, and returns the stored bytes' hash", async () => {
    const written = await writeIf("a/new.json", FIRST, "absent");
    assert.equal(written.sha256, hashOf(FIRST));
    assert.equal(await readFile(path.join(root, "a/new.json"), "utf8"), FIRST);
    assert.deepEqual(await entries("a"), ["new.json"]);
  });

  it("replaces only when the token is the stored bytes' hash", async () => {
    const first = await writeIf("b.json", FIRST, "absent");
    const second = await writeIf("b.json", SECOND, first);
    assert.equal(await files.read("b.json"), SECOND);
    assert.equal(second.sha256, hashOf(SECOND));
  });

  it("a stale token, a missing file or an existing file loses and writes nothing", async () => {
    const first = await writeIf("c.json", FIRST, "absent");
    await files.write("c.json", SECOND);
    assert.equal(
      await outcome(() => writeIf("c.json", FIRST, first)),
      CONFLICT,
    );
    assert.equal(
      await outcome(() => writeIf("c.json", FIRST, "absent")),
      CONFLICT,
    );
    assert.equal(
      await outcome(() => writeIf("gone.json", FIRST, first)),
      CONFLICT,
    );
    assert.equal(await files.read("c.json"), SECOND);
    assert.equal(await files.exists("gone.json"), false);
  });

  it("of racing creates exactly one wins, and no temporary file is left", async () => {
    const results = await Promise.all(
      Array.from({ length: RACERS }, (_, index) =>
        outcome(() => writeIf("race/x.json", `{"w":${index}}`, "absent")),
      ),
    );
    assert.equal(results.filter((result) => result !== CONFLICT).length, 1);
    assert.deepEqual(await entries("race"), ["x.json"]);
  });

  it("of racing writes of different bytes on one token exactly one wins", async () => {
    const first = await writeIf("d.json", FIRST, "absent");
    const results = await Promise.all(
      Array.from({ length: RACERS }, (_, index) =>
        outcome(() => writeIf("d.json", `{"r":${index}}`, first)),
      ),
    );
    const winners = results.filter((result) => result !== CONFLICT);
    assert.equal(winners.length, 1);
    assert.equal(hashOf(await files.read("d.json")), winners[0]);
  });

  it("does not create a name that differs only in case from an existing file on a case-insensitive disk", async () => {
    await writeIf("Case.json", FIRST, "absent");
    const insensitive = await files.exists("case.json");
    const result = await outcome(() => writeIf("case.json", SECOND, "absent"));
    if (insensitive) {
      assert.equal(result, CONFLICT);
      assert.equal(await files.read("Case.json"), FIRST);
    } else {
      assert.notEqual(result, CONFLICT);
    }
  });

  // Creating a symlink needs a privilege Windows runners may not grant.
  it(
    "writes through a symlink inside the root and refuses one that leaves it",
    { skip: process.platform === "win32" },
    async () => {
      const target = await writeIf("real.json", FIRST, "absent");
      await symlink(path.join(root, "real.json"), path.join(root, "link.json"));
      await writeIf("link.json", SECOND, target);
      assert.equal(
        await readFile(path.join(root, "real.json"), "utf8"),
        SECOND,
      );
      const outside = await mkdtemp(path.join(tmpdir(), "mulmochat-outside-"));
      try {
        await writeFile(path.join(outside, "x.json"), FIRST);
        await symlink(outside, path.join(root, "escape"));
        await assert.rejects(
          writeIf("escape/x.json", SECOND, { sha256: hashOf(FIRST) }),
          /escapes its root/,
        );
        await assert.rejects(
          writeIf("../x.json", SECOND, "absent"),
          /escapes its root/,
        );
        assert.equal(
          await readFile(path.join(outside, "x.json"), "utf8"),
          FIRST,
        );
      } finally {
        await rm(outside, { recursive: true, force: true });
      }
    },
  );

  it("is recorded as a change by the tracker, and only when it wrote", async () => {
    const tracked = trackFileChanges(files, "artifacts");
    assert.ok(tracked.writeIf);
    const conditional = tracked.writeIf;
    const created = await collectFileChanges(() =>
      conditional("t.json", FIRST, "absent"),
    );
    assert.deepEqual(created.changed, ["artifacts/t.json"]);
    const lost = await collectFileChanges(() =>
      outcome(() => conditional("t.json", FIRST, "absent")),
    );
    assert.deepEqual([lost.result, lost.changed], [CONFLICT, []]);
  });

  it("refuses to replace a file that has other hard links, and changes nothing", async () => {
    const first = await writeIf("hard.json", FIRST, "absent");
    await link(
      path.join(root, "hard.json"),
      path.join(root, "hard-alias.json"),
    );
    await assert.rejects(
      writeIf("hard.json", SECOND, first),
      /other hard links/,
    );
    await assert.rejects(
      writeIf("hard-alias.json", SECOND, first),
      /other hard links/,
    );
    assert.equal(await files.read("hard.json"), FIRST);
    assert.equal(await files.read("hard-alias.json"), FIRST);
  });

  it("creates and replaces a name near the file system's limit", async () => {
    const name = `${"n".repeat(LONG_NAME_LENGTH)}.json`;
    const first = await writeIf(name, FIRST, "absent");
    await writeIf(name, SECOND, first);
    assert.equal(await files.read(name), SECOND);
  });

  it("a replace that loses creates no folder", async () => {
    assert.equal(
      await outcome(() =>
        writeIf("nodir/x.json", FIRST, { sha256: hashOf(FIRST) }),
      ),
      CONFLICT,
    );
    assert.equal(await files.exists("nodir"), false);
  });

  it(
    "a write queued behind a symlink that is removed meanwhile does not follow the old target",
    { skip: process.platform === "win32" },
    async () => {
      const first = await writeIf("target.json", FIRST, "absent");
      await symlink(
        path.join(root, "target.json"),
        path.join(root, "via.json"),
      );
      let release = (): void => undefined;
      const held = withWriteLock(
        () => new Promise<void>((done) => (release = done)),
      );
      const pending = outcome(() => writeIf("via.json", SECOND, first));
      await new Promise((done) => setTimeout(done, QUEUE_SETTLE_MS));
      await unlink(path.join(root, "via.json"));
      release();
      await held;
      assert.equal(await pending, CONFLICT);
      assert.equal(await files.read("target.json"), FIRST);
      assert.equal(await files.exists("via.json"), false);
    },
  );

  it("a replace under a folder that became a file loses with a conflict", async () => {
    await files.write("plain.json", FIRST);
    assert.equal(
      await outcome(() =>
        writeIf("plain.json/x.json", SECOND, { sha256: hashOf(FIRST) }),
      ),
      CONFLICT,
    );
    assert.equal(await files.read("plain.json"), FIRST);
  });

  it("every write, by any spelling or through any FileOps, waits for the one queue", async () => {
    let release = (): void => undefined;
    const held = withWriteLock(
      () => new Promise<void>((done) => (release = done)),
    );
    const nested = createFileOps(() => path.join(root, "spell"), "nested");
    const pending = [
      files.write("Spell/X.json", FIRST),
      outcome(() => writeIf("\u017fpell/x.json", SECOND, "absent")),
      nested.write("y.json", FIRST),
      files.unlink("b.json"),
    ];
    try {
      await new Promise((done) => setTimeout(done, QUEUE_SETTLE_MS));
      assert.equal(await files.exists("spell"), false);
      assert.equal(await files.exists("b.json"), true);
    } finally {
      release();
      await Promise.all([held, ...pending]);
    }
    assert.equal(await files.exists("b.json"), false);
  });

  it("a replace where a folder now stands loses with a conflict", async () => {
    const first = await writeIf("became-dir.json", FIRST, "absent");
    await files.unlink("became-dir.json");
    await files.write("became-dir.json/inside.json", FIRST);
    assert.equal(
      await outcome(() => writeIf("became-dir.json", SECOND, first)),
      CONFLICT,
    );
  });

  it(
    "a replace through a dangling symlink loses and never writes the file a guess would name",
    { skip: process.platform === "win32" },
    async () => {
      const first = await writeIf("guess.json", FIRST, "absent");
      await symlink(
        "missing-folder/../guess.json",
        path.join(root, "dangling.json"),
      );
      assert.equal(
        await outcome(() => writeIf("dangling.json", SECOND, first)),
        CONFLICT,
      );
      assert.equal(await files.read("guess.json"), FIRST);
    },
  );

  it(
    "a create over a dangling symlink loses and leaves the link",
    { skip: process.platform === "win32" },
    async () => {
      await symlink("nowhere.json", path.join(root, "dangling-create.json"));
      assert.equal(
        await outcome(() => writeIf("dangling-create.json", FIRST, "absent")),
        CONFLICT,
      );
      assert.equal(await files.exists("nowhere.json"), false);
    },
  );

  it(
    "a create of an existing file loses with a conflict even where nothing could be staged",
    { skip: process.platform === "win32" },
    async () => {
      await writeIf("locked/kept.json", FIRST, "absent");
      await chmod(path.join(root, "locked"), READ_ONLY_FOLDER);
      try {
        assert.equal(
          await outcome(() => writeIf("locked/kept.json", SECOND, "absent")),
          CONFLICT,
        );
      } finally {
        await chmod(path.join(root, "locked"), WRITABLE_FOLDER);
      }
      assert.equal(await files.read("locked/kept.json"), FIRST);
    },
  );

  it(
    "refuses a pipe without reading it, so later writes are not held up",
    { skip: process.platform === "win32" },
    async () => {
      execFileSync("mkfifo", [path.join(root, "pipe.json")]);
      assert.equal(
        await outcome(() =>
          writeIf("pipe.json", SECOND, { sha256: hashOf(FIRST) }),
        ),
        CONFLICT,
      );
      await assert.rejects(
        files.write("pipe.json", SECOND),
        /not a regular file/,
      );
      await files.write("after-pipe.json", FIRST);
      assert.equal(await files.read("after-pipe.json"), FIRST);
    },
  );

  it("stores bytes as given and hashes them", async () => {
    const bytes = new Uint8Array(BINARY_BYTES);
    assert.ok(files.writeIf);
    const written = await files.writeIf("binary.bin", bytes, "absent");
    assert.equal(written.sha256, sha256Hex(bytes));
    assert.deepEqual(await files.readBytes("binary.bin"), bytes);
  });

  it("writing the same bytes again keeps the token valid", async () => {
    const first = await writeIf("same.json", FIRST, "absent");
    const again = await writeIf("same.json", FIRST, first);
    assert.equal(again.sha256, first.sha256);
    await writeIf("same.json", SECOND, first);
    assert.equal(await files.read("same.json"), SECOND);
  });
});

describe("writeIfAt", () => {
  const refuse = async (): Promise<void> => {
    throw new Error("outside the root");
  };

  it("asks for the OS-resolved folder of a create, and writes nothing when refused", async () => {
    const abs = path.join(root, "refused-create.json");
    await assert.rejects(
      writeIfAt(abs, "refused-create.json", FIRST, "absent", refuse),
      /outside the root/,
    );
    assert.equal(await files.exists("refused-create.json"), false);
  });

  it("asks for the OS-resolved file of a replace, and writes nothing when refused", async () => {
    const first = await writeIf("refused-replace.json", FIRST, "absent");
    const abs = path.join(root, "refused-replace.json");
    await assert.rejects(
      writeIfAt(abs, "refused-replace.json", SECOND, first, refuse),
      /outside the root/,
    );
    assert.equal(await files.read("refused-replace.json"), FIRST);
  });
});

describe("exactPathText", () => {
  it("returns a UTF-8 path as text", () => {
    assert.equal(
      exactPathText(Buffer.from("/w/caf\u00e9.json", "utf8")),
      "/w/caf\u00e9.json",
    );
  });

  it("refuses bytes that would decode to another name", () => {
    assert.throws(
      () =>
        exactPathText(
          Buffer.from([
            ...Buffer.from("/w/"),
            NOT_UTF8_BYTE,
            ...Buffer.from(".json"),
          ]),
        ),
      /not valid UTF-8/,
    );
  });
});

// Only Linux disks accept a file name that is not UTF-8.
describe(
  "writeIf through a name that is not UTF-8",
  { skip: process.platform !== "linux" },
  () => {
    it("refuses, and leaves the file whose name the lossy text would be", async () => {
      const lossy = "\ufffd.json";
      await files.write(lossy, FIRST);
      const raw = Buffer.from([
        ...Buffer.from(`${root}/`),
        NOT_UTF8_BYTE,
        ...Buffer.from(".json"),
      ]);
      await writeFile(raw, SECOND);
      await symlink(raw, path.join(root, "raw-link.json"));
      await assert.rejects(
        writeIf("raw-link.json", "{}", { sha256: hashOf(FIRST) }),
        /not valid UTF-8/,
      );
      assert.equal(await files.read(lossy), FIRST);
    });
  },
);
