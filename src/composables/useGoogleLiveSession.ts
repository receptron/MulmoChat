/* global WebSocket, CloseEvent */

import { createDuplexPeer } from "./googleDuplex";
import { shallowRef } from "vue";
import type { ToolCallMessage } from "./types";
import {
  type RealtimeSessionOptions,
  type UseRealtimeSessionReturn,
} from "./useRealtimeSession";
import { AudioStreamManager } from "../utils/audioStreamManager";
import {
  convertToGoogleToolFormat,
  type OpenAITool,
} from "../utils/toolConverter";
import {
  DEFAULT_GOOGLE_LIVE_MODEL_ID,
  DUPLEX_MODEL,
  GOOGLE_LIVE_MODELS,
} from "../config/models";
import { resolveVoice } from "../../server/utils/voices";
import { useSessionBase } from "./sessionBase";

// Types for Google Live API
interface GoogleLiveState {
  ws: WebSocket | null;
  localStream: MediaStream | null;
  audioManager: AudioStreamManager | null;
}

interface PendingToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

interface GoogleFunctionCall {
  id?: string;
  name: string;
  args?: Record<string, unknown>;
}

interface GoogleToolCall {
  functionCalls?: GoogleFunctionCall[];
}

interface GoogleInlineData {
  data: string;
  mimeType?: string;
}

interface GooglePart {
  text?: string;
  inlineData?: GoogleInlineData;
  functionCall?: GoogleFunctionCall;
}

interface GoogleModelTurn {
  parts?: GooglePart[];
}

interface GoogleServerContent {
  modelTurn?: GoogleModelTurn;
  inputTranscription?: { text?: string };
  turnComplete?: boolean;
  interrupted?: boolean;
}

interface GoogleWebSocketMessage {
  error?: unknown;
  data?: string;
  toolCall?: GoogleToolCall;
  serverContent?: GoogleServerContent;
  setupComplete?: boolean;
}

interface GoogleGenerationConfig {
  responseModalities: string[];
  speechConfig: {
    voiceConfig: { prebuiltVoiceConfig: { voiceName: string } };
  };
  thinkingConfig?: { thinkingLevel: string };
}

interface GoogleSystemInstruction {
  parts: { text: string }[];
}

interface GoogleToolDeclarations {
  functionDeclarations: unknown[];
}

interface GoogleSetupConfig {
  model: string;
  // A transcript of the user's speech: Gemini Live sends no speech-started
  // event, so its first text in a turn is the sign that the user spoke.
  inputAudioTranscription?: Record<string, never>;
  generationConfig?: GoogleGenerationConfig;
  systemInstruction?: GoogleSystemInstruction;
  tools?: GoogleToolDeclarations[];
}

interface GoogleSetupMessage {
  setup: GoogleSetupConfig;
}

export function useGoogleLiveSession(
  options: RealtimeSessionOptions,
): UseRealtimeSessionReturn {
  const {
    currentHandlers,
    registerEventHandlers,
    chatActive,
    conversationActive,
    connecting,
    isMuted,
    startResponse,
  } = useSessionBase(options.handlers);
  const pendingToolCalls = new Map<string, PendingToolCall>();
  const processedToolCalls = new Set<string>();
  // Each running call's tool name, for its toolResponse. Set before the call
  // runs: its output is sent while it runs, and the name, read from
  // pendingToolCalls after the call returned, went out as "unknown".
  const callNames = new Map<string, string>();
  // An ID for a call that came without one. Unique within the session: a
  // batch's calls start together, in the same millisecond, and a second call
  // with the first one's ID was skipped as a duplicate.
  let fallbackCalls = 0;
  const fallbackCallId = () => `call-${Date.now()}-${++fallbackCalls}`;
  // Set by the user's first transcribed words in a turn, cleared when the
  // model's turn starts (onSpeechStarted / onSpeechStopped).
  let userSpeaking = false;
  let duplex: ReturnType<typeof createDuplexPeer> | null = null;
  let remoteStream: MediaStream | null = null;
  const remoteAudioElement = shallowRef<HTMLAudioElement | null>(null);

  const googleLive: GoogleLiveState = {
    ws: null,
    localStream: null,
    audioManager: null,
  };

  const sendWebSocketMessage = (message: unknown): boolean => {
    if (!googleLive.ws || googleLive.ws.readyState !== WebSocket.OPEN) {
      console.warn("Cannot send message because WebSocket is not open.");
      return false;
    }
    googleLive.ws.send(JSON.stringify(message));
    return true;
  };

  /**
   * Fix Google's double-stringification issue where array elements
   * are returned as JSON strings instead of objects
   */
  const fixGoogleArgs = (args: unknown): unknown => {
    if (Array.isArray(args)) {
      return args.map((item: unknown) => {
        // If array item is a string that looks like JSON, parse it
        if (typeof item === "string" && item.startsWith("{")) {
          try {
            return JSON.parse(item) as unknown;
          } catch {
            return item;
          }
        }
        return fixGoogleArgs(item);
      });
    }

    if (args && typeof args === "object") {
      const fixed: Record<string, unknown> = {};
      for (const key in args) {
        if (Object.prototype.hasOwnProperty.call(args, key)) {
          fixed[key] = fixGoogleArgs((args as Record<string, unknown>)[key]);
        }
      }
      return fixed;
    }

    return args;
  };

  const handleWebSocketMessage = async (event: MessageEvent) => {
    let data: GoogleWebSocketMessage;

    try {
      // Google Live API sends messages as Blobs, not strings
      let jsonString: string;
      if (event.data instanceof Blob) {
        jsonString = await event.data.text();
      } else {
        jsonString = event.data;
      }

      data = JSON.parse(jsonString);
    } catch (error) {
      console.error("Failed to parse WebSocket message:", error);
      currentHandlers().onError?.(error);
      return;
    }

    // Handle errors from Google
    if (data.error) {
      console.error("Google Live API error:", data.error);
      currentHandlers().onError?.(data.error);
      return;
    }

    // Handle audio data (Google's actual format from sample code: turn.data)
    if (data.data) {
      const audioData = data.data;
      if (googleLive.audioManager && audioData) {
        googleLive.audioManager.queueAudio(audioData);
      }
    }

    // Handle tool calls (Google's actual format)
    if (data.toolCall) {
      // A reply can be a tool call alone, with no modelTurn: the user's turn
      // is over here too, so a "stop" said while the tool runs is new speech.
      if (userSpeaking) {
        userSpeaking = false;
        currentHandlers().onSpeechStopped?.();
      }
      const functionCalls = data.toolCall.functionCalls || [];
      // A batch's calls run together, as the other transports run them, so
      // the host sees them as one batch (useToolResults sends a tool's
      // waiting message and instructions once for calls running together);
      // one after another, three searches made three of each.
      const calls: Promise<void>[] = [];
      for (const fc of functionCalls) {
        const callId = fc.id || fallbackCallId();

        // Check for duplicates
        if (processedToolCalls.has(callId)) {
          continue;
        }

        // Mark as processed BEFORE calling handler to prevent double execution
        processedToolCalls.add(callId);
        callNames.set(callId, fc.name);

        const toolCallMsg: ToolCallMessage = {
          type: "response.function_call_arguments.done",
          call_id: callId,
          name: fc.name,
        };

        // Fix Google's double-stringification of array elements
        // Google sometimes returns array items as JSON strings instead of objects
        const fixedArgs = fixGoogleArgs(fc.args || {});
        const argStr = JSON.stringify(fixedArgs);

        calls.push(
          Promise.resolve(
            currentHandlers().onToolCall?.(toolCallMsg, callId, argStr),
          ),
        );
      }
      await Promise.all(calls);
    }

    // Handle server content
    if (data.serverContent) {
      const serverContent = data.serverContent;

      // The user is speaking (see inputAudioTranscription): once per turn.
      // The transcript can arrive seconds late; `interrupted` (the user
      // talked over the model) says so sooner when the model was speaking.
      if (
        (serverContent.inputTranscription?.text || serverContent.interrupted) &&
        !userSpeaking
      ) {
        userSpeaking = true;
        currentHandlers().onSpeechStarted?.();
      }

      // Check for model turn
      if (serverContent.modelTurn) {
        if (userSpeaking) {
          userSpeaking = false;
          currentHandlers().onSpeechStopped?.();
        }
        conversationActive.value = true;
        currentHandlers().onConversationStarted?.();

        const parts = serverContent.modelTurn.parts || [];

        for (const part of parts) {
          // Handle text response
          if (part.text) {
            currentHandlers().onTextDelta?.(part.text);
          }

          // Handle audio response (inlineData format)
          if (part.inlineData) {
            const audioData = part.inlineData.data;
            if (googleLive.audioManager && audioData) {
              googleLive.audioManager.queueAudio(audioData);
            }
          }

          // Handle function call (old format - shouldn't happen with new model)
          if (part.functionCall) {
            const functionCall = part.functionCall;
            const callId = functionCall.id || fallbackCallId();

            // Skip if already processed
            if (!processedToolCalls.has(callId)) {
              pendingToolCalls.set(callId, {
                id: callId,
                name: functionCall.name,
                args: functionCall.args || {},
              });
            }
          }
        }
      }

      // Check if turn is complete (at serverContent level, not just modelTurn)
      if (serverContent.turnComplete) {
        googleLive.audioManager?.endOfReply();
        currentHandlers().onTextCompleted?.();

        // Process all pending tool calls (from old serverContent.modelTurn.parts format)
        const calls: Promise<void>[] = [];
        for (const [callId, functionCall] of pendingToolCalls.entries()) {
          if (!processedToolCalls.has(callId)) {
            const toolCallMsg: ToolCallMessage = {
              type: "response.function_call_arguments.done",
              call_id: callId,
              name: functionCall.name,
            };

            const argStr = JSON.stringify(functionCall.args || {});
            processedToolCalls.add(callId);
            callNames.set(callId, functionCall.name);
            calls.push(
              Promise.resolve(
                currentHandlers().onToolCall?.(toolCallMsg, callId, argStr),
              ),
            );
          }
        }
        pendingToolCalls.clear();
        await Promise.all(calls);
        conversationActive.value = false;
        currentHandlers().onConversationFinished?.();
      }
    }

    // Handle setup complete
    if (data.setupComplete) {
      // Setup is complete, connection is ready
    }
  };

  const handleWebSocketError = (error: Event) => {
    console.error("WebSocket error:", error);
    currentHandlers().onError?.(error);
  };

  const handleWebSocketClose = (event: CloseEvent) => {
    if (googleLive.ws !== event.target) return;
    console.log(
      `WebSocket closed - Code: ${event.code}, Reason: ${event.reason}, Clean: ${event.wasClean}`,
    );
    // Google closed it (not stopChat, which lets go of the socket first): say
    // why, e.g. "Your prepayment credits are depleted".
    if (googleLive.ws === event.target && event.code !== 1000) {
      const reason = event.reason ? `: ${event.reason}` : "";
      currentHandlers().onError?.(
        new Error(`Gemini Live closed the connection (${event.code})${reason}`),
      );
    }

    // Stop audio capture when WebSocket closes
    if (googleLive.audioManager) {
      googleLive.audioManager.stopCapture();
    }

    googleLive.ws = null;
    chatActive.value = false;
    conversationActive.value = false;
  };

  const handleWebSocketOpen = (
    instructions: string,
    tools: OpenAITool[],
    modelId: string,
  ) => {
    // Convert tools to Google format
    const googleTools = convertToGoogleToolFormat(tools);

    const voiceName = resolveVoice("google", options.getVoiceId?.("google"));
    const generationConfig: GoogleGenerationConfig = {
      responseModalities: ["AUDIO"],
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName } } },
    };

    // Thinking models reject the setup unless a thinking level is given
    const thinkingLevel = GOOGLE_LIVE_MODELS.find(
      (m) => m.id === modelId.replace(/^models\//, ""),
    )?.thinkingLevel;
    if (thinkingLevel) {
      generationConfig.thinkingConfig = { thinkingLevel };
    }

    // Build setup config
    const setupConfig: GoogleSetupConfig = {
      model: modelId.startsWith("models/") ? modelId : `models/${modelId}`,
      generationConfig,
      inputAudioTranscription: {},
    };

    // Add system instruction if provided
    if (instructions && instructions.trim()) {
      // Add explicit instruction to use function calling, not code execution
      const enhancedInstructions =
        instructions +
        "\n\nIMPORTANT: When you need to use tools, you MUST call the functions directly using function calling. DO NOT use code execution or write Python code to call functions. Always use the native function calling mechanism.";

      setupConfig.systemInstruction = {
        parts: [{ text: enhancedInstructions }],
      };
    }

    // Add tools if any
    if (googleTools.length > 0) {
      setupConfig.tools = [{ functionDeclarations: googleTools }];
    }

    const setupMessage: GoogleSetupMessage = { setup: setupConfig };
    sendWebSocketMessage(setupMessage);

    // Now that WebSocket is open, start audio capture
    if (googleLive.localStream && googleLive.audioManager) {
      googleLive.audioManager.startCapture(
        googleLive.localStream,
        (pcmChunk) => {
          // Only send if WebSocket is still open
          if (googleLive.ws?.readyState === WebSocket.OPEN) {
            // realtimeInput.mediaChunks is deprecated; Gemini 3.8 Live ignores it
            sendWebSocketMessage({
              realtimeInput: {
                audio: {
                  data: pcmChunk,
                  mimeType: "audio/pcm;rate=16000",
                },
              },
            });
          }
        },
        16000, // Target sample rate for Google
      );
    }
  };

  const attachRemoteAudioElement = (audio: HTMLAudioElement | null) => {
    remoteAudioElement.value = audio;
    if (audio && remoteStream) audio.srcObject = remoteStream;
  };

  const setMute = (muted: boolean) => {
    isMuted.value = muted;
    if (googleLive.localStream) {
      const audioTracks = googleLive.localStream.getAudioTracks();
      audioTracks.forEach((track) => {
        track.enabled = !muted;
      });
    }
  };

  const setLocalAudioEnabled = (enabled: boolean) => {
    if (googleLive.localStream) {
      const audioTracks = googleLive.localStream.getAudioTracks();
      audioTracks.forEach((track) => {
        track.enabled = enabled;
      });
    }
  };

  let generation = 0;
  const stopChat = () => {
    generation++;
    connecting.value = false;
    userSpeaking = false;
    duplex?.close();
    duplex = null;
    if (remoteStream && remoteAudioElement.value)
      remoteAudioElement.value.srcObject = null;
    remoteStream = null;
    processedToolCalls.clear();
    pendingToolCalls.clear();
    callNames.clear();
    if (googleLive.ws) {
      googleLive.ws.close();
      googleLive.ws = null;
    }

    if (googleLive.audioManager) {
      googleLive.audioManager.destroy();
      googleLive.audioManager = null;
    }

    if (googleLive.localStream) {
      googleLive.localStream.getTracks().forEach((track) => track.stop());
      googleLive.localStream = null;
    }

    chatActive.value = false;
    conversationActive.value = false;
    setMute(false);
  };

  const startChat = async () => {
    if (chatActive.value || connecting.value) return;

    const attempt = ++generation;
    connecting.value = true;

    try {
      const modelId =
        options.getModelId?.({ startResponse: null }) ??
        DEFAULT_GOOGLE_LIVE_MODEL_ID;
      const response = await fetch("/api/start/google", {
        method: "POST",
        body: JSON.stringify({ model: modelId }),
        headers: {
          "Content-Type": "application/json",
        },
      });

      if (attempt !== generation) return;
      if (!response.ok) {
        throw new Error(`API error: ${response.statusText}`);
      }

      const flags = await response.json();
      if (attempt !== generation) return;
      startResponse.value = flags;

      if (!startResponse.value?.hasGoogleApiKey) {
        throw new Error("Set GEMINI_API_KEY on the server");
      }

      // Build instructions and tools
      const instructions = options.buildInstructions({
        startResponse: startResponse.value,
      });
      const tools = options.buildTools({
        startResponse: startResponse.value,
      }) as OpenAITool[];
      if (modelId !== DUPLEX_MODEL && !startResponse.value.googleApiKey)
        throw new Error("Missing Gemini key");
      // Request microphone access FIRST (before WebSocket)
      const mic = await navigator.mediaDevices.getUserMedia({
        audio: {
          sampleRate: 16000,
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
        },
      });

      if (attempt !== generation) {
        mic.getTracks().forEach((track) => track.stop());
        return;
      }
      googleLive.localStream = mic;
      if (modelId === DUPLEX_MODEL) {
        const session = createDuplexPeer(
          googleLive.localStream,
          () => ({
            ...currentHandlers(),
            onConversationStarted: () => {
              conversationActive.value = true;
              currentHandlers().onConversationStarted?.();
            },
            onConversationFinished: () => {
              conversationActive.value = false;
              currentHandlers().onConversationFinished?.();
            },
          }),
          (stream) => {
            remoteStream = stream;
            if (remoteAudioElement.value)
              remoteAudioElement.value.srcObject = stream;
          },
          (error) => {
            stopChat();
            if (error) currentHandlers().onError?.(error);
          },
          () => {
            if (attempt === generation) chatActive.value = true;
          },
        );
        duplex = session;
        await session.connect({
          instructions,
          voice: options.getVoiceId?.("google"),
          tools: convertToGoogleToolFormat(tools).map((tool) => ({
            type: "function",
            ...tool,
          })),
        });

        return;
      }

      // Initialize audio stream manager
      googleLive.audioManager = new AudioStreamManager();

      // Set up audio playback event handlers for avatar lip-sync, visual feedback, etc.
      console.log(
        "[Avatar Debug] Google: Setting up audioManager handlers, onAudioPlaybackStarted exists:",
        !!currentHandlers().onAudioPlaybackStarted,
      );
      googleLive.audioManager.setPlaybackEventHandlers({
        onPlaybackStarted: () => {
          console.log(
            "[Avatar Debug] Google: audioManager callback onPlaybackStarted called",
          );
          currentHandlers().onAudioPlaybackStarted?.();
        },
        onPlaybackStopped: () => {
          console.log(
            "[Avatar Debug] Google: audioManager callback onPlaybackStopped called",
          );
          currentHandlers().onAudioPlaybackStopped?.();
        },
      });

      // NOW establish WebSocket connection (after mic is ready)
      const wsUrl = `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=${startResponse.value.googleApiKey}`;

      googleLive.ws = new WebSocket(wsUrl);

      googleLive.ws.onopen = () =>
        handleWebSocketOpen(instructions, tools, modelId);
      googleLive.ws.onmessage = handleWebSocketMessage;
      googleLive.ws.onerror = handleWebSocketError;
      googleLive.ws.onclose = handleWebSocketClose;

      chatActive.value = true;
    } catch (err) {
      if (attempt !== generation) return;
      console.error("Failed to start Google Live session:", err);
      stopChat();
      currentHandlers().onError?.(
        new Error(
          `Failed to start Gemini Live: ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
    } finally {
      if (attempt === generation) connecting.value = false;
    }
  };

  const sendUserMessage = async (text: string) => {
    if (duplex) return false;
    if (
      !chatActive.value ||
      !googleLive.ws ||
      googleLive.ws.readyState !== WebSocket.OPEN
    ) {
      console.warn("Cannot send text message because WebSocket is not ready.");
      return false;
    }

    // Google Live API expects turns as an array of Content objects
    const success = sendWebSocketMessage({
      clientContent: {
        turns: [
          {
            role: "user",
            parts: [{ text }],
          },
        ],
        turnComplete: true,
      },
    });

    return success;
  };

  const sendFunctionCallOutput = (
    callId: string,
    output: string,
    isError = false,
  ) => {
    if (duplex) return duplex.sendResult(callId, output, isError);
    const functionName = callNames.get(callId) ?? "unknown";
    callNames.delete(callId);

    return sendWebSocketMessage({
      toolResponse: {
        functionResponses: [
          {
            id: callId,
            name: functionName,
            response: {
              result: output,
            },
          },
        ],
      },
    });
  };

  const sendInstructions = (instructions: string): Promise<boolean> => {
    // Google Live API doesn't support mid-conversation instruction updates
    // We'll send it as a user message instead
    return sendUserMessage(instructions);
  };

  // The images as a user turn left open (turnComplete: false); the tool's
  // instructions, sent as a user message, complete it.
  const sendImagesToModel = (images: string[], caption: string) => {
    if (duplex) return false;
    const parts: Array<Record<string, unknown>> = [{ text: caption }];
    for (const url of images) {
      const match = /^data:(image\/[\w.+-]+);base64,(.+)$/.exec(url);
      if (match) {
        parts.push({ inlineData: { mimeType: match[1], data: match[2] } });
      }
    }
    return sendWebSocketMessage({
      clientContent: {
        turns: [{ role: "user", parts }],
        turnComplete: false,
      },
    });
  };

  const isDataChannelOpen = () =>
    duplex?.isOpen() ?? googleLive.ws?.readyState === WebSocket.OPEN;

  return {
    chatActive,
    conversationActive,
    connecting,
    isMuted,
    startResponse,
    isDataChannelOpen,
    startChat,
    stopChat,
    sendUserMessage,
    sendFunctionCallOutput,
    sendInstructions,
    sendImagesToModel,
    continueConversation: () => false,
    setMute,
    setLocalAudioEnabled,
    attachRemoteAudioElement,
    registerEventHandlers,
  };
}
