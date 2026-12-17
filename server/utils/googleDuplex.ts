import { resolveVoice } from "./voices.js";

import { DUPLEX_MODEL } from "./googleModels.js";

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
  const { auth_token } = await post(
    "/" + encodeURIComponent(id) + "/auth_tokens",
    {},
  );
  if (!auth_token || typeof auth_token !== "string")
    throw new Error("Missing interaction token");
  return { id, token: auth_token };
}
