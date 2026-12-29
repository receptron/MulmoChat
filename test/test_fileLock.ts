// The write queue behind writeIf, write and unlink: steps run one at a time in
// the order they were queued, and a failed step does not block the next.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { withWriteLock } from "../server/plugins/fileLock";

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = (): void => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("withWriteLock", () => {
  it("runs steps one at a time, in order", async () => {
    const order: string[] = [];
    const held = deferred();
    const first = withWriteLock(async () => {
      order.push("first:start");
      await held.promise;
      order.push("first:end");
    });
    const second = withWriteLock(async () => {
      order.push("second");
    });
    await Promise.resolve();
    assert.deepEqual(order, ["first:start"]);
    held.resolve();
    await Promise.all([first, second]);
    assert.deepEqual(order, ["first:start", "first:end", "second"]);
  });

  it("passes a failure to its own caller and still runs the next step", async () => {
    const failing = withWriteLock(async () => {
      throw new Error("EIO");
    });
    const next = withWriteLock(async () => "ran");
    await assert.rejects(failing, /EIO/);
    assert.equal(await next, "ran");
  });
});
