import { cancelDetached } from "../server/utils/duplexCleanup";
import { useGoogleLiveSession } from "../src/composables/useGoogleLiveSession";
import { it } from "node:test";
import assert from "node:assert/strict";
import {
  createDuplexPeer,
  duplexEvents,
} from "../src/composables/googleDuplex";
import {
  createDuplexSession,
  acceptDuplexReceipt,
  awaitDuplexReceipt,
} from "../server/utils/googleDuplex";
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
    events.receive({
      event_type: "output.transcript." + type,
      source,
      transcript_id: source,
      text,
      transcription_type,
    });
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
    await events.receive({
      event_type: "function_call",
      call_id: id,
      name: "lookup" + id,
      arguments: { x: 1 },
    });
  assert.deepEqual(calls, ['a{"x":1}', 'b{"x":1}']);
  assert.deepEqual(events.result("b", "ok"), {
    event_type: "function_result",
    call_id: "b",
    name: "lookupb",
    result: { output: "ok" },
    is_error: false,
  });
  assert.equal(events.result("b", "duplicate"), undefined);
  assert.equal(events.result("a", "failed", true)?.is_error, true);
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
  let activated = false;
  const channel = {
    onopen: () => {},
    onmessage: (_event: { data: string }) => {},
    readyState: "open",
    send: (raw: string) => sent.push(JSON.parse(raw).event_type),
    close: () => {
      sent.push("closed");
    },
  };
  const remote = {
    label: "events",
    readyState: "open",
    onmessage: (_event: { data: ArrayBuffer }) => {},
    onclose: () => {},
    send: (raw: string) => sent.push(JSON.parse(raw).event_type),
    close: () => {},
  };
  let incoming: (event: { channel: typeof remote }) => void;
  class Peer {
    set ondatachannel(handler: typeof incoming) {
      incoming = handler;
    }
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
      channel.readyState = "connecting";
      const early = { ...remote };
      incoming!({ channel: early });
      early.readyState = "closed";
      early.onclose();
      setTimeout(() => {
        channel.readyState = "open";
        channel.onopen();
      }, 0);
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
      return Response.json({
        id: "abc",
        token: "auth_tokens/token",
        receipt: "r",
      });
    if (url === "/api/start/google/duplex/receipt") {
      assert.ok(activated);
      assert.equal(JSON.parse(String(init.body)).receipt, "r");
      return new Response(null, { status: 204 });
    }
    const endpoint = new URL(url);
    assert.equal(endpoint.pathname, "/v1beta/interactions/abc:webrtc");
    assert.equal(endpoint.searchParams.get("auth_token"), "auth_tokens/token");
    assert.deepEqual(JSON.parse(String(init.body)), { offer_sdp: "offer" });
    return Response.json({ answer_sdp: "remote" });
  });
  const calls: string[] = [];
  const peer = createDuplexPeer(
    { getAudioTracks: () => ["mic"] } as unknown as MediaStream,
    () => ({
      onToolCall: (msg, id, args) => {
        calls.push(JSON.stringify([msg.name, id, args]));
      },
    }),
    () => {},
    () =>
      assert.fail("A connecting fallback must survive early remote closure"),
    () => {
      activated = true;
    },
  );
  await peer.connect({});
  assert.equal(peer.isOpen(), true);
  // Google opens its own channel and delivers UTF-8 JSON as ArrayBuffer.
  const replies: unknown[] = [];
  remote.send = (raw) => replies.push(JSON.parse(raw));
  incoming!({ channel: remote });
  const call = {
    event_type: "function_call",
    name: "get_weather",
    call_id: "orch_test",
    arguments: { city: "東京" },
  };
  remote.onmessage({
    data: new TextEncoder().encode(JSON.stringify(call)).buffer,
  });
  assert.equal(peer.sendResult(call.call_id, "sunny"), true);
  channel.onmessage({ data: JSON.stringify(call) });
  assert.deepEqual(calls, [
    JSON.stringify([call.name, call.call_id, JSON.stringify(call.arguments)]),
  ]);
  assert.deepEqual(replies, [
    {
      event_type: "function_result",
      call_id: call.call_id,
      name: call.name,
      is_error: false,
      result: { output: "sunny" },
    },
  ]);
  const emitRemote = (id: string) =>
    remote.onmessage({
      data: new TextEncoder().encode(JSON.stringify({ ...call, call_id: id }))
        .buffer,
    });
  // The first call must remain replayable even after many later calls.
  for (let i = 0; i < 33; i++) {
    emitRemote("later-" + i);
    assert.ok(peer.sendResult("later-" + i, "ok"));
  }
  emitRemote("slow");
  remote.readyState = "closing";
  assert.equal(peer.isOpen(), true);
  assert.equal(peer.sendResult("slow", "cloudy"), true);
  assert.deepEqual(sent.splice(0), ["function_result"]);
  // A replay of the original result on the surviving channel needs no new execution.
  channel.onmessage({ data: JSON.stringify(call) });
  assert.deepEqual(sent.splice(0), ["function_result"]);
  assert.equal(calls.length, 35);
  // A tool finishes between losing the last open channel and opening a replacement.
  channel.onmessage({ data: JSON.stringify({ ...call, call_id: "between" }) });
  const replacement = { ...remote, readyState: "connecting", onopen: () => {} };
  incoming!({ channel: replacement });
  channel.readyState = "closing";
  remote.readyState = "closed";
  remote.onclose();
  assert.equal(peer.sendResult("between", "delayed"), true);
  assert.equal(sent.length, 0);
  const before = replies.length;
  replacement.readyState = "open";
  replacement.onopen();
  assert.equal(replies.length, before + 1);
  assert.equal((replies.at(-1) as { call_id: string }).call_id, "between");
  const finalChannel = {
    ...remote,
    ...channel,
    label: "events",
    readyState: "open",
    onmessage: (_event: { data: ArrayBuffer }) => {},
  };
  incoming!({ channel: finalChannel });
  replacement.readyState = "closed";
  replacement.onclose();
  const invalid = {
    ...remote,
    readyState: "open",
    close: () => {
      invalid.readyState = "closed";
    },
  };
  incoming!({ channel: invalid });
  invalid.onmessage({ data: new TextEncoder().encode("{").buffer });
  assert.equal(invalid.readyState, "closed");
  assert.equal(peer.isOpen(), true);
  peer.close();
  assert.deepEqual(sent, ["interaction.complete"]);
  assert.equal(closed, false);
  finalChannel.onmessage({
    data: new TextEncoder().encode(
      JSON.stringify({ event_type: "interaction.completed" }),
    ).buffer,
  });
  assert.deepEqual(sent, ["interaction.complete", "closed", "closed"]);
  assert.ok(closed);
});

it("cancels a detached interaction and waits for acknowledgement", async () => {
  const sent: unknown[] = [];
  const socket = {
    send: (raw: string) => sent.push(JSON.parse(raw)),
    close: () => sent.push("closed"),
  } as unknown as WebSocket;
  const result = cancelDetached("abc", socket);
  socket.onopen?.(new Event("open"));
  const emit = (event_type: string) =>
    socket.onmessage?.(
      new MessageEvent("message", { data: JSON.stringify({ event_type }) }),
    );
  emit("interaction.connected");
  assert.deepEqual(sent, [
    { event_type: "interaction.connect", id: "abc" },
    { event_type: "interaction.cancel" },
  ]);
  emit("interaction.cancelled");
  assert.equal(await result, true);
  assert.equal(sent.at(-1), "closed");
});

it("releases a late microphone after stopping during permission prompt", async (t) => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const requested = Promise.withResolvers<void>();
  const mic = Promise.withResolvers<unknown>();
  let stopped = 0;
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      mediaDevices: {
        getUserMedia() {
          requested.resolve();
          return mic.promise;
        },
      },
    },
  });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "navigator", original);
    else Reflect.deleteProperty(globalThis, "navigator");
  });
  const fetchMock = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ hasGoogleApiKey: true }),
  );
  const session = useGoogleLiveSession({
    getModelId: () => DUPLEX_MODEL,
    buildTools: () => [],
    buildInstructions: () => "",
  });
  const starting = session.startChat();
  await requested.promise;
  session.stopChat();
  mic.resolve({ getTracks: () => [{ stop: () => stopped++ }] });
  await starting;
  assert.equal(stopped, 1);
  assert.equal(fetchMock.mock.callCount(), 1);
  assert.equal(session.chatActive.value, false);
  assert.equal(session.connecting.value, false);
});

it("keeps cleanup armed across heartbeats until confirmed termination", async () => {
  let expired = 0;
  const received = awaitDuplexReceipt(() => expired++, 1);
  assert.equal(acceptDuplexReceipt(received, true), false);
  assert.ok(acceptDuplexReceipt(received));
  assert.ok(acceptDuplexReceipt(received, true));
  assert.equal(acceptDuplexReceipt(received), false);
  const lost = awaitDuplexReceipt(() => expired++, 1);
  assert.ok(acceptDuplexReceipt(lost));
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(expired, 1);
  assert.equal(acceptDuplexReceipt(lost), false);
});

it("does not replay a creation request after losing Google's response", async (t) => {
  const create = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("response lost");
  });
  await assert.rejects(
    createDuplexSession("secret", "hello", "Puck", []),
    /response lost/,
  );
  assert.equal(create.mock.callCount(), 1);
});

it("only shares Maps credentials with local Google clients, including through Vite", async () => {
  const { localGoogleClient } = await import("../server/utils/trustedOrigin");
  const local = (remoteAddress: string, client?: string) =>
    localGoogleClient({
      socket: { remoteAddress },
      get: () => client,
    } as unknown as import("express").Request);
  assert.ok(local("::1"));
  assert.ok(local("127.0.0.1", "::ffff:127.0.0.1"));
  assert.equal(local("192.0.2.1", "127.0.0.1"), false);
  assert.equal(local("::1", "192.0.2.1"), false);
});
