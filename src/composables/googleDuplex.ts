import {
  cancelDetached,
  ended,
  liveSocketUrl,
} from "../../server/utils/duplexCleanup";
import type { RealtimeSessionEventHandlers } from "./useRealtimeSession";

// Each speaker owns its transcripts. A model acknowledgment can start and
// finish while the user's transcript is still open.
export function duplexEvents(
  handlers: () => RealtimeSessionEventHandlers,
  onEnd?: () => void,
) {
  const users = new Set<string>();
  const replies = new Set<string>();
  const calls = new Map<string, string>();
  const seen = new Set<string>();
  return {
    async receive(raw: string) {
      const event = JSON.parse(raw);
      const id = event.transcript_id;
      const h = handlers();
      switch (event.event_type) {
        case "output.transcript.start": {
          if (event.source === "user") {
            if (!users.size) h.onSpeechStarted?.();
            users.add(id);
          } else if (event.source === "model") {
            if (!replies.size) {
              h.onConversationStarted?.();
              h.onAudioPlaybackStarted?.();
            }
            replies.add(id);
          }
          break;
        }
        case "output.transcript.delta":
          if (
            replies.has(id) &&
            event.transcription_type !== "interim" &&
            event.text
          )
            h.onTextDelta?.(event.text);
          break;
        case "output.transcript.stop":
          if (users.delete(id) && !users.size) h.onSpeechStopped?.();
          if (replies.delete(id) && !replies.size) {
            h.onTextCompleted?.();
            h.onAudioPlaybackStopped?.();
            h.onConversationFinished?.();
          }
          break;
        case "function_call": {
          const { call_id, name } = event;
          if (!call_id || !name || seen.has(call_id)) return;
          seen.add(call_id);
          calls.set(call_id, name);
          await h.onToolCall?.(
            { type: "response.function_call_arguments.done", call_id, name },
            call_id,
            JSON.stringify(event.arguments ?? {}),
          );
          break;
        }
        case "interaction.completed":
        case "interaction.cancelled":
          onEnd?.();
          break;
        case "interaction.status_update":
          if (event.status === "failed")
            throw new Error("Gemini Duplex session failed");
          if (["completed", "cancelled"].includes(event.status)) onEnd?.();
          break;
        case "error":
          throw new Error(event.error?.message ?? "Gemini Duplex error");
      }
    },
    result(call_id: string, output: string, isError = false) {
      const name = calls.get(call_id);
      if (!name) return;
      calls.delete(call_id);
      return {
        event_type: "function_result",
        call_id,
        name,
        is_error: isError,
        result: { output },
      };
    },
    reset() {
      if (users.size) handlers().onSpeechStopped?.();
      if (replies.size) handlers().onAudioPlaybackStopped?.();
      users.clear();
      replies.clear();
      calls.clear();
      seen.clear();
    },
  };
}

export function createDuplexPeer(
  stream: MediaStream,
  handlers: () => RealtimeSessionEventHandlers,
  onAudio: (stream: MediaStream) => void,
  onClose: (error?: unknown) => void,
  onReady?: () => void,
) {
  const peer = new RTCPeerConnection();
  const channels = new Set<RTCDataChannel>();
  let channel = peer.createDataChannel("events");

  let closed = false;
  let finishOpening: (() => void) | undefined;
  let confirmed = false;
  let credentials: { id: string; token: string } | undefined;
  let closingTimer: ReturnType<typeof setTimeout> | undefined;
  let released = false;
  let receiptId: string | undefined;
  let heartbeat: ReturnType<typeof setTimeout> | undefined;
  const report = async (completed = false) => {
    const response = await fetch("/api/start/google/duplex/receipt", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ receipt: receiptId, completed }),
      signal: AbortSignal.timeout(10000),
      keepalive: completed,
    });
    if (!response.ok)
      throw new Error(
        response.status === 410
          ? "Gemini Duplex session expired"
          : "Could not confirm Gemini Duplex connection",
      );
  };
  // A lost response can still renew the 90 s server timer. Allow two
  // retries, with no overlap even if each request times out.
  let failures = 0;
  const renew = async () => {
    if (closed) return;
    try {
      await report();
      failures = 0;
    } catch (error) {
      if (++failures >= 3) return finish(error);
    }
    if (!closed) heartbeat = setTimeout(renew, failures ? 3000 : 20000);
  };
  const notifyEnd = () => {
    // A lost notification leaves the server fallback armed.
    if (receiptId) void report(true).catch(() => {});
  };
  function release() {
    if (released) return;
    released = true;
    clearTimeout(closingTimer);
    for (const ch of channels) ch.close();
    channels.clear();
    peer.close();
    if (confirmed) notifyEnd();
    else if (credentials) void recover(credentials);
  }
  async function recover({ id, token }: { id: string; token: string }) {
    try {
      if (
        await cancelDetached(
          id,
          new WebSocket(
            liveSocketUrl + "?auth_token=" + encodeURIComponent(token),
          ),
        )
      )
        return notifyEnd();
    } catch {
      /* Report the same warning as an unacknowledged cancellation. */
    }
    handlers().onCleanupWarning?.(
      "A previous Gemini Duplex session stopped locally, but Google did not confirm its termination.",
    );
  }
  const finish = (error?: unknown) => {
    if (!closed) onClose(error);
  };
  const events = duplexEvents(handlers, () => {
    confirmed = true;
    finish();
  });
  peer.ontrack = ({ track }) => {
    if (!closed) onAudio(new MediaStream([track]));
  };
  peer.onconnectionstatechange = () => {
    if (peer.connectionState === "failed")
      finish(new Error("Gemini Duplex connection failed"));
  };
  // Mark the session active synchronously before dispatching any tools.
  let ready = false;
  const markReady = () => {
    if (!ready && !closed) {
      ready = true;
      onReady?.();
    }
    finishOpening?.();
  };
  // Google can open its own events channel in addition to the one in
  // our offer. Audio works even if all events arrive on that second channel.
  const attach = (ch: RTCDataChannel) => {
    if (channels.has(ch)) return;
    channels.add(ch);
    ch.binaryType = "arraybuffer";
    ch.onopen = () => {
      if (!closed && channels.has(ch)) {
        channel = ch;
        markReady();
      }
    };
    const detach = (error?: Error) => {
      if (!channels.delete(ch) || released) return;
      const other = Array.from(channels).find((c) => c.readyState === "open");
      if (other) {
        channel = other;
        return;
      }
      if (closed) release();
      else finish(error);
    };
    ch.onclose = () => detach();
    ch.onerror = () => detach(new Error("Gemini Duplex data channel failed"));
    ch.onmessage = ({ data: payload }) => {
      if (released || !channels.has(ch)) return;
      const data =
        typeof payload === "string"
          ? payload
          : new TextDecoder().decode(payload);
      if (closed) {
        try {
          if (ended(JSON.parse(data))) {
            confirmed = true;
            release();
          }
        } catch {
          release();
        }
        return;
      }
      channel = ch;
      markReady();
      void events.receive(data).catch(finish);
    };
    if (ch.readyState === "open" && !closed) channel = ch;
  };
  attach(channel);
  peer.ondatachannel = ({ channel: incoming }) => {
    if (closed || (incoming.label && incoming.label !== "events")) return;
    attach(incoming);
    if (incoming.readyState === "open") markReady();
  };
  stream.getAudioTracks().forEach((track) => peer.addTrack(track, stream));
  return {
    async connect(config: unknown) {
      const offer = await peer.createOffer();
      if (closed) return;
      await peer.setLocalDescription(offer);
      if (closed) return;
      const session = await fetch("/api/start/google/duplex", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(config),
      });
      if (!session.ok)
        throw new Error(
          `Gemini Duplex session failed (HTTP ${session.status})`,
        );
      const { id, token, receipt } = await session.json();
      if (closed) return; // No receipt. The server will cancel this interaction.
      const answer = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/interactions/${encodeURIComponent(id)}:webrtc?auth_token=${encodeURIComponent(token)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ offer_sdp: peer.localDescription?.sdp }),
          signal: AbortSignal.timeout(20000),
        },
      );
      if (!answer.ok)
        throw new Error(`Gemini Duplex WebRTC failed (HTTP ${answer.status})`);
      const { answer_sdp } = await answer.json();
      if (closed) return;
      await peer.setRemoteDescription({ type: "answer", sdp: answer_sdp });
      if (closed) return;
      // Keep the server's cancellation timer until the channel is usable.
      if (channel.readyState !== "open")
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error("Gemini Duplex data channel timed out")),
            12000,
          );
          finishOpening = () => {
            clearTimeout(timer);
            resolve();
          };
        });
      if (closed) return;
      markReady();
      credentials = { id, token };
      receiptId = receipt;
      await renew();
    },
    isOpen: () => channel.readyState === "open",
    sendResult(id: string, output: string, isError = false) {
      if (channel.readyState !== "open") return false;
      const result = events.result(id, output, isError);
      if (!result) return false;
      channel.send(JSON.stringify(result));
      return true;
    },
    close() {
      if (closed) return;
      closed = true;
      clearTimeout(heartbeat);
      finishOpening?.();
      events.reset();
      if (!confirmed && channel.readyState === "open") {
        closingTimer = setTimeout(release, 3000);
        try {
          channel.send(JSON.stringify({ event_type: "interaction.complete" }));
          return;
        } catch {
          /* Fall back to cancellation on a detached connection. */
        }
      }
      release();
    },
  };
}
