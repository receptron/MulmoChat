import { it } from "node:test";
import assert from "node:assert/strict";
import { shallowRef, ref } from "vue";
import {
  reconcileLateResult,
  useToolCalls,
} from "../src/composables/useToolCalls";

it("isolates tool batches across same-tick text restarts and transport switches", () => {
  const active = ref(true);
  const kind = ref("text-rest");
  const begin = useToolCalls(active, kind, () => {});
  const old = begin("generateImage");
  active.value = false;
  active.value = true;
  const first = begin("generateImage");
  const second = begin("generateImage");
  assert.equal(old.current(), false);
  assert.ok(first.first);
  assert.equal(second.first, false);
  assert.equal(first.finish(), false);
  assert.ok(second.finish());
  assert.ok(second.idle());
  kind.value = "voice-google-live";
  const voice = begin("generateImage");
  assert.equal(first.current(), false);
  old.finish();
  assert.equal(voice.idle(), false);
  assert.ok(voice.finish());
});

it("reconciles a late update without duplicating, reselecting or reverting a newer card", () => {
  const original = {
    uuid: "a",
    toolName: "draw",
    message: "original",
    data: 1,
  };
  const update = { ...original, updating: true, data: 2 };
  const other = { ...original, uuid: "b" };
  const selected = shallowRef(other);
  const cards = [original, other];
  reconcileLateResult(cards, selected, original, update);
  assert.deepEqual(cards, [update, other]);
  assert.equal(selected.value, other);
  reconcileLateResult(cards, selected, original, { ...update, data: 3 });
  assert.equal(cards[0], update);
  selected.value = update;
  const latest = { ...update, data: 4 };
  reconcileLateResult(cards, selected, update, latest);
  assert.equal(selected.value, latest);
  const empty: typeof cards = [];
  reconcileLateResult(empty, selected, original, update);
  assert.equal(empty.length, 0);
});
