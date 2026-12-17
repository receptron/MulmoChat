import { randomUUID } from "node:crypto";
import { resolveVoice } from "./voices.js";

import { DUPLEX_MODEL } from "./googleModels.js";

import WebSocket from "ws";
import { logger } from "./logger.js";
import { cancelDetached, liveSocketUrl } from "./duplexCleanup.js";

export async function cancelDuplexSession(key: string, id: string) {
  const confirmed = await cancelDetached(
    id,
    new WebSocket(liveSocketUrl, { headers: { "x-goog-api-key": key } }),
  );
  if (!confirmed) logger.warn("Gemini Duplex cancellation unconfirmed", { id });
}
export async function createDuplexSession(
  apiKey: string,
  instructions: string,
  voice: unknown,
  tools: unknown[],
) {
  const post = async (path: string, body: unknown) => {
    const response = await fetch(
      "https://generativelanguage.googleapis.com/v1beta/interactions" + path,
      {
        method: "POST",
        headers: {
          "x-goog-api-key": apiKey,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(20000),
      },
    );
    if (!response.ok)
      throw new Error(
        `Google Live Interactions returned HTTP ${response.status}`,
      );
    return response.json();
  };
  const { id } = await post("", {
    model: DUPLEX_MODEL,
    store: false,
    system_instruction: instructions,
    generation_config: {
      speech_config: [{ voice: resolveVoice("google", voice) }],
    },
    tools,
  });
  if (!id || typeof id !== "string") throw new Error("Missing interaction ID");
  try {
    const { auth_token } = await post(
      "/" + encodeURIComponent(id) + "/auth_tokens",
      {},
    );
    if (!auth_token || typeof auth_token !== "string")
      throw new Error("Missing interaction token");
    return { id, token: auth_token };
  } catch (error) {
    await cancelDuplexSession(apiKey, id);
    throw error;
  }
}

// Keep cleanup responsibility until the client confirms WebRTC is ready.
// Finishing the HTTP write alone does not mean the response arrived.
const pending = new Map<string, ReturnType<typeof setTimeout>>();

export function awaitDuplexReceipt(cleanup: () => void, timeout = 60000) {
  const receipt = randomUUID();
  const timer = setTimeout(() => {
    pending.delete(receipt);
    cleanup();
  }, timeout);
  timer.unref();
  pending.set(receipt, timer);
  return receipt;
}

export function acceptDuplexReceipt(receipt: unknown) {
  if (typeof receipt !== "string") return false;
  const timer = pending.get(receipt);
  if (!timer) return false;
  clearTimeout(timer);
  pending.delete(receipt);
  return true;
}
