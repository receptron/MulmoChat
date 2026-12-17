import { it } from "node:test";
import assert from "node:assert/strict";
import { ref } from "vue";
import { useToolCalls } from "../src/composables/useToolCalls";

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
