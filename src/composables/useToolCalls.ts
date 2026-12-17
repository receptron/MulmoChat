import { watch, type Ref } from "vue";

// Text sessions can reuse their startResponse. Reset synchronously even
// when stop and restart happen in the same tick.
export function useToolCalls(
  active: Ref<boolean>,
  kind: Ref<string>,
  reset: () => void,
) {
  let session = new Map<string, number>();
  watch(
    [active, kind],
    () => {
      session = new Map();
      reset();
    },
    { flush: "sync" },
  );
  return (name: string) => {
    const running = session;
    const before = running.get(name) ?? 0;
    running.set(name, before + 1);
    return {
      first: before === 0,
      current: () => running === session,
      idle: () => running.size === 0,
      finish() {
        const left = (running.get(name) ?? 1) - 1;
        if (left > 0) running.set(name, left);
        else running.delete(name);
        return left === 0;
      },
    };
  };
}
