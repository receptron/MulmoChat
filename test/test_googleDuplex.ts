import { it } from "node:test";
import assert from "node:assert/strict";
import {
  createDuplexPeer,
  duplexEvents,
} from "../src/composables/googleDuplex";
import { createDuplexSession } from "../server/utils/googleDuplex";
import {
  GOOGLE_LIVE_MODELS,
  DEFAULT_GOOGLE_LIVE_MODEL_ID,
  DUPLEX_MODEL,
} from "../src/config/models";

it("offers both new Gemini models without changing the default", () => {
  assert.equal(DEFAULT_GOOGLE_LIVE_MODEL_ID, "gemini-3.8-live");
  for (const id of ["gemini-live-1", DUPLEX_MODEL])
    assert.ok(GOOGLE_LIVE_MODELS.some((m) => m.id === id));
});

it("keeps user speech active through an overlapping acknowledgment", async () => {
  const log: string[] = [];
  const events = duplexEvents(() => ({
    onSpeechStarted: () => log.push("speaking"),
    onSpeechStopped: () => log.push("stopped"),
    onTextDelta: (text) => log.push(text),
    onAudioPlaybackStopped: () => log.push("quiet"),
  }));
  const emit = (
    type: string,
    source: string,
    text?: string,
    transcription_type = "final",
  ) =>
    events.receive(
      JSON.stringify({
        event_type: "output.transcript." + type,
        source,
        transcript_id: source,
        text,
        transcription_type,
      }),
    );
  await emit("start", "user");
  await emit("start", "model");
  await emit("delta", "model", "uh", "interim");
  await emit("delta", "model", "right");
  await emit("stop", "model");
  assert.deepEqual(log, ["speaking", "right", "quiet"]);
  events.reset();
  assert.equal(log.at(-1), "stopped");
});

it("matches overlapping tool results by call ID", async () => {
  const calls: string[] = [];
  const events = duplexEvents(() => ({
    onToolCall: (_, id, args) => {
      calls.push(id + args);
    },
  }));
  for (const id of ["a", "b", "a"])
    await events.receive(
      JSON.stringify({
        event_type: "function_call",
        call_id: id,
        name: "lookup" + id,
        arguments: { x: 1 },
      }),
    );
  assert.deepEqual(calls, ['a{"x":1}', 'b{"x":1}']);
  assert.deepEqual(events.result("b", "ok"), {
    event_type: "function_result",
    call_id: "b",
    name: "lookupb",
    result: { output: "ok" },
    is_error: false,
  });
  assert.equal(events.result("b", "duplicate"), undefined);
  assert.equal(events.result("a", "ok")?.name, "lookupa");
});

it("creates a non-stored Duplex interaction and returns only scoped credentials", async (t) => {
  const paths: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    paths.push(new URL(url).pathname);
    assert.equal(new Headers(init.headers).get("x-goog-api-key"), "secret");
    const body = JSON.parse(String(init.body));
    if (paths.length === 1) {
      assert.equal(body.store, false);
      assert.equal(body.model, DUPLEX_MODEL);
      assert.equal(body.generation_config.speech_config[0].voice, "Puck");
      return Response.json({ id: "abc" });
    }
    return Response.json({ auth_token: "scoped" });
  });
  assert.deepEqual(await createDuplexSession("secret", "hello", "Puck", []), {
    id: "abc",
    token: "scoped",
  });
  assert.deepEqual(paths, [
    "/v1beta/interactions",
    "/v1beta/interactions/abc/auth_tokens",
  ]);
});

it("negotiates WebRTC with the scoped token and ends the interaction on stop", async (t) => {
  const sent: string[] = [];
  let closed = false;
  const channel = {
    readyState: "open",
    send: (raw: string) => sent.push(JSON.parse(raw).event_type),
    close: () => {
      sent.push("closed");
    },
  };
  class Peer {
    localDescription = { sdp: "offer" };
    createDataChannel(label: string) {
      assert.equal(label, "events");
      return channel;
    }
    addTrack(track: unknown) {
      assert.equal(track, "mic");
    }
    async createOffer() {
      return this.localDescription;
    }
    async setLocalDescription() {}
    async setRemoteDescription(answer: unknown) {
      assert.deepEqual(answer, { type: "answer", sdp: "remote" });
    }
    close() {
      closed = true;
    }
  }
  const original = Object.getOwnPropertyDescriptor(
    globalThis,
    "RTCPeerConnection",
  );
  Object.defineProperty(globalThis, "RTCPeerConnection", {
    value: Peer,
    configurable: true,
  });
  t.after(() => {
    if (original)
      Object.defineProperty(globalThis, "RTCPeerConnection", original);
    else Reflect.deleteProperty(globalThis, "RTCPeerConnection");
  });
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url === "/api/start/google/duplex")
      return Response.json({ id: "abc", token: "auth_tokens/token" });
    const endpoint = new URL(url);
    assert.equal(endpoint.pathname, "/v1beta/interactions/abc:webrtc");
    assert.equal(endpoint.searchParams.get("auth_token"), "auth_tokens/token");
    assert.deepEqual(JSON.parse(String(init.body)), { offer_sdp: "offer" });
    return Response.json({ answer_sdp: "remote" });
  });
  const peer = createDuplexPeer(
    { getAudioTracks: () => ["mic"] } as unknown as MediaStream,
    () => ({}),
    () => {},
    () => {},
  );
  await peer.connect({});
  assert.equal(peer.isOpen(), true);
  peer.close();
  assert.deepEqual(sent, ["interaction.complete", "closed"]);
  assert.ok(closed);
});
