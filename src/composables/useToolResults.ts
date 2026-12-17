import { reconcileLateResult, useToolCalls } from "./useToolCalls";
import { ref, type Ref } from "vue";
import type {
  ToolContext,
  ToolResult,
  ToolContextApp,
} from "gui-chat-protocol/vue";
import type { UserPreferencesState } from "./useUserPreferences";
import type { UseRealtimeSessionReturn } from "./useRealtimeSession";
import { v4 as uuidv4 } from "uuid";

import {
  editImage as backendEditImage,
  generateImage as backendGenerateImage,
  generateImageWithBackend,
  normalizeImageConfig,
  browseUrl,
  getTwitterEmbed,
  searchExa,
  generateHtml as backendGenerateHtml,
  normalizeHtmlConfig,
  summarizePdf,
  saveImages,
} from "../tools/backend";
import type { HtmlGenerationParams } from "../tools/backend";
import type { ImageToolData } from "../tools/utils/imageTypes";
import type { ToolExecuteFn, GetToolPluginFn } from "../tools/types";
import { ROLES } from "../config/roles";
import { getImagesForModel } from "../tools";

// Plugins that are allowed to use setConfig
const PLUGINS_WITH_SET_CONFIG = ["setImageStyle"];

interface UseToolResultsOptions {
  chatActive: Ref<boolean>;
  transportKind: Ref<string>;
  toolExecute: ToolExecuteFn;
  getToolPlugin: GetToolPluginFn;
  suppressInstructions: Ref<boolean>;
  userPreferences: Ref<UserPreferencesState>;
  sleep: (milliseconds: number) => Promise<void>;
  sendInstructions: UseRealtimeSessionReturn["sendInstructions"];
  sendFunctionCallOutput: (
    callId: string,
    output: string,
    isError?: boolean,
  ) => boolean;
  sendImagesToModel: (images: string[], caption: string) => boolean;
  conversationActive: Ref<boolean>;
  isDataChannelOpen: () => boolean;
  /** Whether the transport answers a tool's output without being asked
   *  (SessionTransportCapabilities.answersToolOutputs). */
  answersToolOutputs: () => boolean;
  scrollToBottomOfSideBar: () => void;
  scrollCurrentResultToTop: () => void;
  switchRole?: (roleId: string) => void;
  /** Every tool result, with when its call started (Date.now()). Returns
   *  instructions that replace the result's (the sequence keeper: a step
   *  asked for before the user spoke). */
  onResult?: (result: ToolResult, startedAt: number) => string | undefined;
  /** When the user last spoke (Date.now()), for ToolContext.userSpokeAt. */
  getUserSpokeAt?: () => number | undefined;
  /** Resolves when the model's voice has finished playing: true to go on,
   *  false when the chat ended while waiting (the step is dropped). */
  waitForSpeechEnd?: () => Promise<boolean>;
}

interface ToolCallMessage {
  name: string;
  call_id?: string;
  [key: string]: unknown;
}

interface HandleToolCallArgs {
  msg: ToolCallMessage;
  rawArgs: unknown;
}

/** What one call came to: its result, or its error; nothing when the chat
 *  ended while the call's step waited. Calls run at the same time (several
 *  searches), so a caller keeps its own call's outcome, not "the latest
 *  result". */
export type ToolCallOutcome =
  { result: ToolResult } | { error: string } | undefined;

export interface UseToolResultsReturn {
  toolResults: Ref<ToolResult[]>;
  selectedResult: Ref<ToolResult | null>;
  isGeneratingImage: Ref<boolean>;
  generatingMessage: Ref<string>;
  handleToolCall: (args: HandleToolCallArgs) => Promise<ToolCallOutcome>;
  handleSelectResult: (result: ToolResult) => void;
  handleUpdateResult: (updatedResult: ToolResult) => void;
  handleUploadFiles: (results: ToolResult[]) => Promise<void>;
}

export function useToolResults(
  options: UseToolResultsOptions,
): UseToolResultsReturn {
  const toolResults = ref<ToolResult[]>([]);
  // Views update a reactive card in place, preserving both UUID and identity.
  const edits = new WeakMap<ToolResult, number>();
  const selectedResult = ref<ToolResult | null>(null);
  // This tab's conversation, for gui-chat-protocol's
  // ToolContext.conversationId: tools that run on the server keep their
  // state between calls per tab (tabs share the server).
  const conversationId = uuidv4();
  const isGeneratingImage = ref(false);
  const generatingMessage = ref("");

  const updateSelectedResult = (result: ToolResult | null) => {
    selectedResult.value = result;
    if (result) {
      options.scrollCurrentResultToTop();
    }
  };

  const sendFunctionOutput = (callId: string | undefined, payload: unknown) => {
    if (!callId) return;
    options.sendFunctionCallOutput(callId, JSON.stringify(payload));
  };

  const updateExistingResult = (
    result: ToolResult,
    previousResult: ToolResult,
  ) => {
    const index = toolResults.value.findIndex(
      (r) => r.uuid === previousResult.uuid,
    );
    if (index !== -1) {
      toolResults.value[index] = result;
    } else {
      console.error("ERR:Failed to find the result to update");
    }
    updateSelectedResult(result);
  };

  const addNewResult = (result: ToolResult) => {
    toolResults.value.push(result);
    // Don't auto-select text-response results - they're conversational, not actionable
    if (result.toolName !== "text-response") {
      updateSelectedResult(result);
    }
    options.scrollToBottomOfSideBar();
  };

  const shouldSendInstructions = (result: ToolResult) => {
    return (
      Boolean(result.instructions) &&
      (!options.suppressInstructions.value || result.instructionsRequired)
    );
  };

  const maybeSendInstructions = async (
    pluginName: string,
    plugin: ReturnType<GetToolPluginFn> | undefined,
    result: ToolResult,
    current: () => boolean,
  ): Promise<boolean> => {
    if (!shouldSendInstructions(result)) {
      return false;
    }

    const instructions = result.instructions;
    if (!instructions) {
      return false;
    }

    const delay = plugin?.delayAfterExecution;
    if (delay) {
      await options.sleep(delay);
      if (!current()) return false;
    }
    console.log(`INS:${pluginName}\n${instructions}`);
    options.sendInstructions(instructions, result.instructionsRequired);
    return true;
  };

  // Calls of each tool still running. A model often calls one tool several
  // times at once (three to five searches for an analysis), and each call's
  // waiting message and instructions ("tell the user you're searching",
  // "use what the search found") made a turn of its own: on Gemini Live the
  // late ones came after slide 1 was up, and the model explained it again
  // and stopped. So the waiting message goes with the first call, and the
  // instructions with the last to finish.
  const beginCall = useToolCalls(
    options.chatActive,
    options.transportKind,
    () => {
      isGeneratingImage.value = false;
      generatingMessage.value = "";
    },
  );

  const handleToolCall = async ({
    msg,
    rawArgs,
  }: HandleToolCallArgs): Promise<ToolCallOutcome> => {
    // A tool can outlive the transport which requested it.
    const { first, current, finish, idle } = beginCall(msg.name);
    const originalResults = toolResults.value;
    const startedAt = Date.now();

    let ended = false;
    try {
      const args = typeof rawArgs === "string" ? JSON.parse(rawArgs) : rawArgs;
      isGeneratingImage.value = true;
      generatingMessage.value =
        options.getToolPlugin(msg.name)?.generatingMessage || "Processing...";
      options.scrollToBottomOfSideBar();
      const plugin = options.getToolPlugin(msg.name);

      // Config accessor functions
      const getConfig = <T = unknown>(key: string): T | undefined => {
        return options.userPreferences.value?.pluginConfigs?.[key] as
          T | undefined;
      };

      const setConfig = (key: string, value: unknown): void => {
        if (options.userPreferences.value?.pluginConfigs) {
          options.userPreferences.value.pluginConfigs[key] = value;
        }
      };

      // Resolve image config from user preferences
      const imageConfig = normalizeImageConfig(
        getConfig("imageGenerationBackend"),
      );
      const comfyuiModel =
        options.userPreferences.value?.comfyuiModel ||
        "flux1-schnell-fp8.safetensors";

      // Create wrapped functions with config already bound
      const currentImageData = (
        selectedResult.value?.data as ImageToolData | undefined
      )?.imageData;
      const imageGenerationContext = {
        currentImageData,
        options: { config: imageConfig, comfyuiModel },
      };

      // Resolve HTML config from user preferences
      const htmlBackend = normalizeHtmlConfig(
        getConfig("htmlGenerationBackend"),
      );

      // Build app object with getConfig always available
      // setConfig only works for authorized plugins
      const app: ToolContextApp = {
        // Config accessors
        getConfig,
        setConfig: PLUGINS_WITH_SET_CONFIG.includes(msg.name)
          ? setConfig
          : () => {
              console.warn(
                `Plugin "${msg.name}" is not authorized to use setConfig`,
              );
            },

        // Wrapped image functions with config bound
        editImage: (prompt: string) =>
          backendEditImage(imageGenerationContext, prompt),
        generateImage: (prompt: string) =>
          backendGenerateImage(imageGenerationContext, prompt),
        generateImageWithBackend: (prompt: string, images: string[]) =>
          generateImageWithBackend(prompt, images, {
            config: imageConfig,
            comfyuiModel,
          }),
        // Wrapped HTML function with backend resolved
        generateHtml: (params: Omit<HtmlGenerationParams, "backend">) =>
          backendGenerateHtml({ ...params, backend: htmlBackend }),
        // Other backend functions (no config needed)
        browseUrl,
        getTwitterEmbed,
        searchExa,
        summarizePdf,
        saveImages,
        // Config accessors for plugins that need to read/modify config
        getImageConfig: () => imageConfig,
        // Image settings sent to server-run image plugins (see runOnServer)
        getImageGenerationSettings: () => ({ ...imageConfig, comfyuiModel }),

        // Role management for switchRole plugin
        getRoles: () => ROLES.map((r) => ({ id: r.id, name: r.name })),
        switchRole: options.switchRole ?? (() => {}),
      };

      const userSpokeAt = options.getUserSpokeAt?.();
      const context: ToolContext = {
        currentResult: selectedResult.value ?? undefined,
        app,
        ...(userSpokeAt !== undefined && { userSpokeAt }),
        conversationId,
      };

      // Note: waitingMessage is only sent for realtime sessions
      // For text sessions, it would cause an error because we need to send
      // tool output before any new LLM generation can happen
      if (first && plugin?.waitingMessage && options.isDataChannelOpen()) {
        options.sendInstructions(plugin.waitingMessage);
      }

      const previous = context.currentResult;
      const version = previous && edits.get(previous);
      const executed = await options.toolExecute(context, msg.name, args);
      ended = true;
      const last = finish();
      const localOutcome = () => {
        if (
          originalResults === toolResults.value &&
          (!executed.updating || !previous || edits.get(previous) === version)
        )
          reconcileLateResult(
            originalResults,
            selectedResult,
            context.currentResult,
            executed,
          );
        return { result: executed };
      };
      if (!current()) return localOutcome();
      // A step of a sequence (a slide, a story panel) is shown, and goes back
      // to the model, when the model has finished talking about the step
      // before. The model asks for the next step at the end of its reply,
      // long before the reply's audio has played, so a step drawn faster
      // than that audio (Grok explaining a slide for 30 seconds, the next
      // one drawn in 10) otherwise appeared while it was still talking
      // about the one before.
      // Not a step that waits for the user (a guide step, a panel with
      // choices): the plugin holds the step after it until the user has
      // spoken since it appeared, and it counts from when execute()
      // returned, so speech during a wait here would count as the user
      // having seen a step that isn't on the screen yet.
      if (
        executed.sequence &&
        !executed.sequence.waitsForUser &&
        !executed.cancelled
      ) {
        // Keep the completed card in history without resuming the sequence.
        if ((await options.waitForSpeechEnd?.()) === false)
          return localOutcome();
      }
      if (!current()) return localOutcome();
      const replaced = options.onResult?.(executed, startedAt);
      const result = replaced
        ? { ...executed, instructions: replaced }
        : executed;
      console.log("TOOL RESULT", result);

      // Check if the operation was cancelled by the user. A result without
      // `data` is narrate-only in gui-chat-protocol: no card (its preview
      // draws nothing, which left an empty box in the sidebar). Its
      // message, jsonData and instructions still go to the model below.
      // MulmoClaude makes the same `data !== undefined` check.
      if (!result.cancelled && result.data !== undefined) {
        const previousResult = context.currentResult;
        if (
          previousResult &&
          result.updating &&
          result.toolName === previousResult.toolName
        ) {
          updateExistingResult(result, previousResult);
        } else {
          addNewResult(result);
        }
      }

      const outputPayload = {
        status: result.message,
        data: result.jsonData,
      };
      console.log(`RES:${result.toolName}\n`, outputPayload);
      sendFunctionOutput(msg.call_id, outputPayload);
      const images = getImagesForModel(result);
      const imagesSent =
        !!msg.call_id &&
        images.length > 0 &&
        options.sendImagesToModel(
          images,
          `[Image returned by ${result.toolName}]`,
        );
      // Another call of this tool still running sends its instructions
      // (see `running`); required ones (a slideshow's step) always go.
      const instructed =
        (last || result.instructionsRequired) &&
        (await maybeSendInstructions(result.toolName, plugin, result, current));
      // The model needs a turn to look at the images. Instructions start one
      // (Realtime response.create, the Live turn's completion); without them,
      // ask for it here.
      if (!current()) return { result };
      if (imagesSent && !instructed) {
        options.sendInstructions(
          `Look at the image ${result.toolName} returned.`,
        );
      } else if (
        msg.call_id &&
        !result.instructions &&
        !imagesSent &&
        idle() &&
        !result.cancelled &&
        !options.answersToolOutputs()
      ) {
        // Nothing else asks for the model's next turn: without one it stops
        // after the call (manageJingleScript read its guide, then waited
        // for the user to say "go on"). Only for a real call (text chat's
        // answers come as text-response, with no call_id), not for
        // instructions the user suppressed, and once no call of any tool
        // runs: a slower one's own instructions start the turn.
        options.sendInstructions(
          `Go on with the result of ${result.toolName}.`,
        );
      }
      return { result };
    } catch (e) {
      const errorMessage = `Tool execution failed: ${e}`;
      if (!current()) return { error: errorMessage };
      console.error(`MSG: ${errorMessage}`);
      if (msg.call_id)
        options.sendFunctionCallOutput(
          msg.call_id,
          JSON.stringify(errorMessage),
          true,
        );

      // Instruct the LLM about the error
      const retryInstruction = `The previous tool call for "${msg.name}" failed with error: ${e}. Please analyze the error and try an appropriate solution.`;
      console.log(`INS:tool-error\n${retryInstruction}`);
      options.sendInstructions(retryInstruction);
      return { error: errorMessage };
    } finally {
      if (!ended) finish();
      if (current() && idle()) {
        isGeneratingImage.value = false;
        generatingMessage.value = "";
      }
    }
  };

  const handleSelectResult = (result: ToolResult) => {
    updateSelectedResult(result);
  };

  const handleUpdateResult = (updatedResult: ToolResult) => {
    const index = toolResults.value.findIndex(
      (r) => r.uuid === updatedResult.uuid,
    );
    if (index !== -1) {
      // Update properties instead of replacing to maintain object reference
      const card = toolResults.value[index];
      edits.set(card, (edits.get(card) ?? 0) + 1);
      Object.assign(card, updatedResult);
    }
    if (selectedResult.value?.uuid === updatedResult.uuid) {
      // Update properties of selectedResult instead of replacing it
      Object.assign(selectedResult.value!, updatedResult);
      options.scrollCurrentResultToTop();
    }
  };

  const handleUploadFiles = async (results: ToolResult[]) => {
    for (const result of results) {
      const completeResult: ToolResult = {
        ...result,
        uuid: result.uuid ?? uuidv4(),
      };

      toolResults.value.push(completeResult);
      updateSelectedResult(completeResult);
    }

    options.scrollToBottomOfSideBar();
  };

  return {
    toolResults,
    selectedResult,
    isGeneratingImage,
    generatingMessage,
    handleToolCall,
    handleSelectResult,
    handleUpdateResult,
    handleUploadFiles,
  };
}
