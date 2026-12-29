// The per-file queue behind writeIf, write and unlink: steps on one key run one
// at a time in the order they were queued, a failed step does not block the
// next, and steps on different keys do not wait for each other.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { lockKey, withFileLock } from "../server/plugins/fileLock";

const KEY = "/workspace/artifacts/data/x.csv";
const OTHER = "/workspace/artifacts/data/y.csv";

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = (): void => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("withFileLock", () => {
  it("runs steps on one key one at a time, in order", async () => {
    const order: string[] = [];
    const held = deferred();
    const first = withFileLock(KEY, async () => {
      order.push("first:start");
      await held.promise;
      order.push("first:end");
    });
    const second = withFileLock(KEY, async () => {
      order.push("second");
    });
    await Promise.resolve();
    assert.deepEqual(order, ["first:start"]);
    held.resolve();
    await Promise.all([first, second]);
    assert.deepEqual(order, ["first:start", "first:end", "second"]);
  });

  it("passes a failure to its own caller and still runs the next step", async () => {
    const failing = withFileLock(KEY, async () => {
      throw new Error("EIO");
    });
    const next = withFileLock(KEY, async () => "ran");
    await assert.rejects(failing, /EIO/);
    assert.equal(await next, "ran");
  });

  it("does not make another key wait", async () => {
    const held = deferred();
    const blocked = withFileLock(KEY, () => held.promise);
    assert.equal(await withFileLock(OTHER, async () => "free"), "free");
    held.resolve();
    await blocked;
  });
});

describe("lockKey", () => {
  it("folds case and Unicode form, so aliases of a missing name share a queue", () => {
    assert.equal(lockKey("/w/Data/X.csv"), lockKey("/w/data/x.csv"));
    assert.equal(lockKey("/w/caf\u00e9.csv"), lockKey("/w/cafe\u0301.csv"));
    assert.notEqual(lockKey("/w/a.csv"), lockKey("/w/b.csv"));
  });
});
