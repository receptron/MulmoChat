# MulmoChat architecture

The reference description of how MulmoChat is built: directory layout, session transports, tool results, preferences, roles, the plugin system, the server, environment variables and data flow. Working rules and traps for agents are in `CLAUDE.md`.

## Directory Layout

- `src/` — Vue 3 + TypeScript client
  - `main.ts`, `App.vue` (just a `<router-view>`), `router/index.ts` (`/` → `HomeView`, `/test` → `TestView`)
  - `views/HomeView.vue` — the main screen; wires all composables together
  - `components/` — `Sidebar.vue` (controls, result previews, text input, settings), `VisualControlBar.vue` (the visual mode's controls), `RightSidebar.vue`, `TextSelectionMenu.vue`, `settings/` (backend settings panels)
  - `composables/` — session transports, tool results, user preferences, scrolling
  - `config/` — roles, languages, realtime/live models, text models, session constants
  - `tools/` — plugin registry (`index.ts`), MulmoChat `ToolPlugin` type (`types.ts`), `backend/` (client helpers that call server APIs), `utils/`
  - `utils/` — audio codec/streaming helpers, `toolConverter.ts`
- `server/` — Express server (`index.ts`), routes in `routes/`, LLM providers in `llm/`, logger in `utils/logger.ts`, shared types in `types.ts`
- `benchmark/` — LLM benchmark harness (prompts, expected outputs, runner, verifier)
- `docs/` — plugin architecture/development guides and design notes; `plans/`, `plan/` — historical planning notes

## Main View (src/views/HomeView.vue)

HomeView orchestrates the UI: it creates `useUserPreferences`, `useSessionTransport`, `useToolResults`, the sequence keeper (gui-chat-protocol's `createSequenceKeeper`) and `useScrolling`, routes tool calls from the session to `useToolResults`, and renders the selected result on the main canvas with `getToolPlugin(toolName).viewComponent`. The sidebar renders each result with the plugin's `previewComponent`. Listener-mode audio gating also lives here.

**Visual mode** (the toolbar's `view_in_ar` button, after MulmoGlass; persisted as `visual_mode_v1`; the default with a voice model, until the user leaves it with the bar's exit button): the canvas fills a dark screen and `VisualControlBar` below it holds Connect/Stop, mute, the state and status line, ‹ n / m › result navigation, Configuration and exit. While a voice session is connected and the microphone is muted, a text box takes the state and status lines' place in the bar: what is typed goes to the model as a user message (`sendTextMessage`, as the Sidebar's input). A text model still can't connect in this mode. The Sidebar is hidden with `v-show`, never unmounted: it owns OpenAI's `<audio>` element (unmounting it silences the session) and the configuration popup, which is teleported to `<body>` so it opens while the Sidebar is hidden. The mode is `fixed inset-0` because several plugin packages' stylesheets pad `<body>`.

## Session Transports

`useSessionTransport` (src/composables/useSessionTransport.ts) holds all the sessions and exposes the active one through a common interface (`UseRealtimeSessionReturn`) plus a `capabilities` object. The transport is chosen by the user's model kind preference:

- **`voice-realtime`** — `useVoiceRealtimeSession` → `useRealtimeSession`: OpenAI Realtime over WebRTC. Fetches an ephemeral key from `/api/start?model=<id>` (the key is bound to that model), opens an `oai-events` data channel, streams microphone audio, accumulates function-call arguments and dispatches tool calls. A tool's instructions go into the conversation as a system message before the `response.create`, not as its `instructions`, which replace the session prompt and which the model often skipped (it called the next slide without explaining the one on the screen). A `response.create` (a typed message, a tool's instructions) asked for while a response runs is held and sent after `response.done`, once, with the held instructions joined; OpenAI would reject it with `conversation_already_has_active_response`. Each request carries an `event_id`, also put in the response's `metadata.request_id`, because the server starts responses of its own (the user's spoken turn): only an error with that `event_id` or a `response.created`/`done` with that metadata settles it. Models in `config/models.ts` (`REALTIME_MODELS`).
- **`voice-openai-live`** — `useOpenAILiveSession`: OpenAI's Live API (`gpt-live-1.1`, or `gpt-live-1`) over WebRTC. Not a Realtime model: the voice model only talks (full duplex, it starts and ends its own turns) and hands reasoning and tool calls to a backend, a Responses model the session runs ("Responses delegation"). So the session has two prompts (`liveInstructions.ts`): the backend gets MulmoChat's instructions and tools, and the voice model a short one in the shape of OpenAI's Live prompting guide (the tools' names and first sentences, when to hand over with `<|SpawnThinking|>`, and the user's language as an order at its top). The model choice is a pair, `<voice model>/<backend>` (`LIVE_VOICE_MODELS` in `server/utils/liveModels.ts`). The server creates the session: the browser posts its SDP offer with both prompts and the tools to `POST /api/start/live/session` (after `POST /api/start/live` for the flags they are built from), and gets OpenAI's answer, so `OPENAI_API_KEY` never reaches the browser. Tool calls arrive as the backend's events nested in `response.event` (`response.output_item.done` with a `function_call` item). What the host sends are items for the backend (`response.item.create`: a `function_call_output`, a user message with `input_image`s, a developer message with instructions, a typed user message) followed by one `response.create`, which `liveBackendWork.ts` holds until the running backend response has ended and every call has its output (the API refuses it before, with `tool_outputs_required`). A typed message is also mirrored to the voice model (`session.thinking.append`), which says the backend's answer. The API sends no speech or playback events: the user counts as speaking while `session.input_transcript.delta`s arrive, and the model as speaking while the output track's level is up (an `AnalyserNode`). `conversationActive` covers the backend working, the voice model speaking, and the gap between the backend's answer and the voice model starting to say it. The session is created with standby (`idle_timeout_s: 60`, `wake_policy: speech`): after a minute without speech the voice model pauses (`session.paused`) at a lower rate per minute, and only speech into the microphone wakes it (`session.resumed`). While it is paused `liveBackendWork.ts` sends tool outputs but holds every `response.create`, and a typed message with its mirror, until it wakes. Stopping sends `session.close` and keeps the connection until `session.closed` (or 5 seconds).
- **`voice-google-live`** — `useGoogleLiveSession`: Gemini 3.8 Live and Gemini Live 1 use BidiGenerateContent over a WebSocket opened directly from the browser with the Gemini key returned by `POST /api/start/google`, with PCM encoding/playback via `utils/audioCodec.ts` and `utils/audioStreamManager.ts`. Gemini Live sends no speech-started event, so the session asks for a transcript of the user's speech (`inputAudioTranscription`) and reports speech started on its first text in a turn, or on `interrupted`; the transcript can arrive seconds late. The calls of one `toolCall` batch run together, as on the other transports. Models in `GOOGLE_LIVE_MODELS`.
  - Gemini Live Duplex 1 uses WebRTC. The same start route returns flags without the Gemini key for Duplex. `POST /api/start/google/duplex` creates a non-stored Live Interaction and returns an interaction ID and scoped token for SDP negotiation. The browser reports its open WebRTC channel every 20 seconds and reports confirmed termination. The server attempts cancellation after 90 seconds without a report, including during negotiation or after a browser crash. The server tries cancellation up to three times for a known ID and logs unconfirmed termination. Creation is never retried automatically. If Google creates an interaction but its ID never arrives, MulmoChat cannot target it for cancellation. This timer lives in memory. After a process crash, cleanup relies on [Google’s detached-session timeout](https://aistudio.google.com/docs/live-api/live-interactions#limitations). All Google start routes check the socket address and trusted origin. Vite overwrites the client address header at the proxy so these checks also cover remote clients of the development server. Audio uses RTP. The events channel carries function calls, results and independent user and model transcripts. Duplex is billed by duration, including silence. Stop releases the microphone immediately and waits up to three seconds for Google to confirm completion before trying cancellation over WebSocket. An unconfirmed shutdown raises a warning. Typed turns, follow-up instructions and tool images are unavailable in this mode.
- **`voice-grok`** — `useGrokVoiceSession`: xAI's Voice Agent API over a WebSocket opened from the browser. The events are OpenAI Realtime's; the audio is PCM16 through `AudioStreamManager`, like Gemini Live. The WebSocket session is `useRealtimeWebSocketSession`, shared by any provider that speaks these events; `useGrokVoiceSession` is only its `RealtimeDialect` (URL, subprotocol, input rate, `session.update` shape). The server mints a short-lived client secret (`/api/start?voice=grok`, from `XAI_API_KEY`), which the browser passes as the `xai-client-secret.<secret>` subprotocol. Follow-up instructions go in as user messages (a `response.create` with `instructions` would replace the system prompt), and a `response.create` asked for while a response runs is sent after it. Grok takes no image input, so `sendImagesToModel` returns false. Models in `GROK_VOICE_MODELS`.
- **`voice-elevenlabs`** — `useElevenLabsVoiceSession`: ElevenLabs Realtime, another `RealtimeDialect` of `useRealtimeWebSocketSession` (`wss://api.elevenlabs.io/v1/convai/realtime`, OpenAI's `openai-insecure-api-key.<secret>` subprotocol). The server mints the secret (a JSON `POST /api/start/elevenlabs` with `{ model, voice }`, from `ELEVENLABS_API_KEY`) with the model, voice, 24 kHz PCM16 and `semantic_vad` fixed in it (ElevenLabs refuses `server_vad`), so the browser's `session.update` carries only instructions and tools. The server can start responses by itself (a spoken "let me check", then the tool call's response), which is why the session keeps running responses by id, and a `response.create` refused with `conversation_already_has_active_response` is held whatever `response.created` came in between, unless the refusal names (`event_id`) an earlier `response.create` than the last. Grok and ElevenLabs never send that refusal: they drop a `response.create` sent while a response runs, so holding is what keeps it. When ours went out just before the server's response to the user's turn started (`speech_stopped` comes before that `response.created` on both; `committed` comes after it on Grok), that response is taken for the server's, and ours is asked again once it is done. Its model accepts `input_image` but sees nothing, so `sendImagesToModel` returns false. Models in `ELEVENLABS_VOICE_MODELS` (`server/utils/elevenLabsRealtime.ts`, which the mint checks), voices in `VOICES.elevenlabs`.
- **`text-rest`** — `useTextSession`: keeps the conversation history on the client and calls the stateless `/api/text/generate` endpoint for each turn. Model IDs are `provider:model` strings (`config/textModels.ts`, default `openai:gpt-6.1-sol`). The Configuration chooses text by company in the Mode menu (Text (OpenAI), Text (Anthropic), …, as voice is chosen), then among that company's models: the server's current ones (`PROVIDER_MODEL_SUGGESTIONS` in `server/llm/textService.ts`). OpenAI models go to Chat Completions, except `gpt-6.1-*` and `gpt-6-astra`, which take function tools only on the Responses API (`server/llm/providers/openai.ts`, stateless: the whole conversation each turn). Required instructions sent while no turn runs (the host asking the model to go on with a slideshow) start a turn of their own.

All of them share the same event handler contract (`onToolCall`, `onTextDelta`, conversation start/stop, speech start/stop) and send tool outputs and follow-up instructions back through the active session.

## Tool Results (src/composables/useToolResults.ts)

- Maintains the array of results and the selected result
- Executes plugins via `toolExecute(context, toolName, args)`; the context includes the current result, roles, and `setConfig` (only for plugins in `PLUGINS_WITH_SET_CONFIG`)
- Replaces the existing result when `result.updating === true` (keeping its UUID), otherwise appends
- Sends follow-up `instructions` unless suppressed (plugins can force them with `instructionsRequired`); `onResult` sees every result first and may replace its instructions (the sequence keeper); each call's context carries `userSpokeAt`
- A tool call whose result has neither instructions nor images for the model (manageJingleScript's getGuide, getSchema, checkScore) still gets the model a turn ("Go on with the result of …"), once no call of any tool is running; not text chat's `text-response`, and not a result whose instructions the user suppressed; except on Gemini Live, which answers a tool's output by itself (`answersToolOutputs` in `useSessionTransport`). The other transports answer only when asked, and the model fell silent after such a call
- Honors `delayAfterExecution` and shows `generatingMessage` while running
- When the model calls one tool several times at once (three to five searches for an analysis), sends that tool's `waitingMessage` with the first call and its instructions with the last to finish, not once per call; required instructions (a slideshow's step) always go
- On failure, sends a retry instruction back to the model
- Handles uploaded files and pasted images through plugin input handlers

## User Preferences (src/composables/useUserPreferences.ts)

All preferences persist to localStorage. Keys:

- `user_language_v1`, `suppress_instructions_v1`, `show_role_list_v1`, `role_id_v1`
- `enabled_plugins_v1`, `custom_instructions_v1`, `plugin_configs_v1`
- `model_id_v1` (voice model), `model_kind_v2` (transport), `text_model_id_v1`
- `image_generation_backend_v1`, `comfyui_model_v1`
- Legacy keys migrated on load: `mode_id_v2`, `system_prompt_id_v1`

It also builds the final instructions (role prompt + plugin system prompts + custom instructions + language + today's date, when the session starts) and the enabled tool list.

## Roles (src/config/roles.ts)

The old "system prompts"/"modes" are now **roles** (`general`, `office`, `tutor`, `guide`, `artist`, `storyteller`, `interviewer`, `game`, `listener`, `raw`; default `general`). Each role has a prompt, an icon, `includePluginPrompts`, and a `pluginMode`:
- `customizable` — all plugins available; the user toggles them
- `fixed` — only the plugins listed in `availablePlugins`

The model can change role through the `switchRole` plugin, whose tool definition is generated from `ROLES`.

presentSlide and makeMovie are in the Tutor and Office roles; the Storyteller role has the storyboard tools, presentSlide and makeMovie. The Interviewer role has presentSlide too, for one slide at a time (a slideshow of one slide): its prompt keeps the slide's explanation to a sentence or two, against presentSlide's own instructions to explain everything on it.

## Plugin System

HomeView, App.vue and the composables reach plugins only through the centralized interface in `src/tools/index.ts` (`toolExecute`, `getToolPlugin`, `pluginTools`, …); see CLAUDE.md.

Plugins are **external npm packages**, not source files in this repo. Each package exports `{ plugin }` from a `/vue` entry point that implements gui-chat-protocol's `ToolPlugin`: `toolDefinition`, `execute`, `isEnabled(startResponse)`, `viewComponent`, `previewComponent`, and optionally `systemPrompt`, `inputHandlers` (file / clipboard-image), `config` (a settings component with key and default value), `backends`, `generatingMessage`, `delayAfterExecution`.

`src/tools/index.ts`:
- `pluginList` — the registered plugins (from `@gui-chat-plugin/*`, `@mulmochat-plugin/*`, and GitHub packages such as piano and `guichat-plugin-akinator`)
- `pluginTools()` / `getPluginSystemPrompts()` — filter by `isEnabled` (server keys), then role, then user toggles
- `toolExecute()` / `getToolPlugin()` — execution and lookup by tool name
- `getFileInputPlugins()`, `getClipboardImagePlugins()`, `getAcceptedFileTypes()` — input handlers
- `getPluginsWithConfig()`, `initializePluginConfigs()`, `getPluginConfigValue()` — plugin settings
- `getEnabledBackends()` — which backend settings panels (text LLM, image gen, mulmocast) to show

`src/tools/types.ts` specializes the protocol's `ToolPlugin` with `StartApiResponse` as the server response type.

To add a plugin: add the package to `package.json`, import its `/vue` entry in `src/tools/index.ts`, and append it to `pluginList`. If it is used by a fixed role, add its tool name to that role's `availablePlugins`.

### Server-run plugins

Some plugins run their `execute()` on the server instead of in the browser. The mechanism is adapted from MulmoTerminal's plugin registry, so the same npm packages run the same way in MulmoChat, MulmoTerminal and MulmoClaude. Currently `generateImage` (`@mulmochat-plugin/generate-image`), `editImage` (`@gui-chat-plugin/edit-image`), `presentChart` (`@mulmoclaude/chart-plugin`), `presentSpreadsheet` (`@gui-chat-plugin/spreadsheet`), `presentDocument` (`@mulmoclaude/markdown-plugin`), `presentHtml` (`@mulmoclaude/html-plugin`), `presentShapeScript` (`@gui-chat-plugin/shapescript`), `manageJingleScript` (`@gui-chat-plugin/jinglescript`), `manageKenteiScript` (`kenteiscript/plugin`) and `presentMulmoScript` (`@mulmoclaude/mulmoscript-plugin`) run this way. The Office role has chart, html, mulmoscript and editImage; the Artist role has shapescript, renderShapeScript and jinglescript; the Tutor role has manageKenteiScript. manageKenteiScript's View grades each answer through its runtime dispatch (`{ kind: "grade", … }` to `/api/plugin/manageKenteiScript`, handled by the package's own `execute()`), with TypeSafe JEV and the server's `TYPESAFE_API_KEY`, which manageKenteiScript requires: `/api/start` reports `hasTypesafeApiKey`, and without the key the tool is not offered (its `isEnabled`), so the Tutor role quizzes with putQuestions instead. It gets no `files.byPath`, so scripts are passed inline. manageJingleScript renders on a worker thread (jinglescript 1.0), so the server keeps answering; with `deferredAudio: true` in its execute context (`PLUGIN_EXTRA_CONTEXT`, `server/plugins/config.ts`), a render that takes more than a second answers at once with a card that shows the score, and its View collects the audio through its runtime dispatch (`{ kind: "collectRenderedAudio", id }`, answered by the package's own `execute()`) and then plays it. presentShapeScript replaced `@gui-chat-plugin/present3d` (`present3D`), and presentMulmoScript replaced `@gui-chat-plugin/mulmocast` (`showPresentation`) in every role.

`presentDocument` saves each document as `<workspace>/artifacts/documents/YYYY/MM/<prefix>-<id>.md` and stores only that path in the result, so its View loads, edits and exports the file through `useRuntime().dispatch`. The host backends it calls (`loadDoc`, `saveDoc`, `saveNewDoc`, `fillImages`, `exportPdf`, `marpThemes`) are in `server/plugins/markdownHost.ts`. They only touch `.md` files inside the workspace (MulmoTerminal also opens absolute paths; MulmoChat doesn't). Images are inlined as data URLs, and PDFs are rendered with puppeteer with JavaScript disabled. MulmoChat keeps its previous system prompt for the tool, since the package has none.

`presentSpreadsheet` saves each workbook as `<workspace>/artifacts/spreadsheets/YYYY/MM/<id>.json` and stores only that path in the result; the model changes it in place with `path` and `edits`, and the View loads and saves it through `useRuntime().dispatch`, both handled by the package's own `execute()`. The model is offered a short form of the package's definition (`src/tools/spreadsheetTool.ts`), since the whole one is too large for a voice session; the server accepts every argument, and `help` tells the model about many of the others.

- **Browser:** `runOnServer(plugin, buildConfig)` (`src/tools/serverPlugin.ts`) keeps the plugin's views, input handlers and system prompt, and replaces `execute` with `POST /api/plugin/<toolName>` carrying `{ args, config }`. `config` holds per-user settings the server needs. For images it comes from `context.app.getImageGenerationSettings()`.
- **Server:** `server/plugins/config.ts` lists the packages. `server/plugins/registry.ts` loads each package's core entry (`TOOL_DEFINITION` + `pluginCore.execute`). `server/routes/plugins.ts` runs `execute` with a `context.app` built per request by `server/plugins/appContext.ts`.
- **Files:** plugins get `context.files.artifacts`, a rooted `FileOps` over `<workspace>/artifacts` (`server/plugins/fileOps.ts`, copied from MulmoTerminal). Paths that escape the root, including through symlinks, are refused. The workspace (`server/plugins/workspace.ts`) is `MULMOCHAT_WORKSPACE`, else the `~/mulmoclaude` workspace shared with MulmoClaude and MulmoTerminal if it exists, else `output/workspace`. MulmoChat never creates or seeds the shared workspace. Over HTTP it serves only presentHtml pages and presentMulmoScript movies and PDFs (below).
- **View actions:** a View's `useRuntime().dispatch({ kind, … })` reaches the same route. Most packages handle it in `execute()`; a package that handles it in a separate function is listed in `server/plugins/dispatch.ts` (presentHtml's `loadHtml` / `saveHtml` / `packHtml` in `server/plugins/htmlHost.ts`, presentShapeScript's `loadShape` / `saveShape`, and presentMulmoScript's kinds). `dispatch.ts` can also replace a tool call's `execute()` when the host must do more (presentMulmoScript).
- **Plugin events:** a server backend can send events to its plugin's Views outside a request with `publishPluginEvent(toolName, event, data)` (`server/plugins/events.ts`). They stream to the browser as server-sent events at `GET /api/plugin-events` (loopback only, like the other plugin routes), and the runtime delivers each one only to that tool's `pubsub.subscribe(event)`.
- **renderShapeScript:** a host tool (no package registers it) that renders a ShapeScript model to a PNG sheet of four camera angles with puppeteer, so the model can check its 3D model before presenting it. `server/plugins/shapeRenderHost.ts` wraps `@gui-chat-plugin/shapescript/render`, saves the sheet under `artifacts/renders/`, and reads sources only from `artifacts/shapes/`. That entry is Node-only, so the server sends the definition (`GET /api/plugin-host-tools`, `hostToolDefinitions()` in `dispatch.ts`) and `src/tools/hostTools.ts` fills it in at startup; the result shows with generateImage's image View.
- **readXPost / searchX:** host tools from `@mulmoclaude/x-plugin`, the package MulmoClaude and MulmoTerminal register as MCP tools. It is server-only (it reads `X_BEARER_TOKEN` and has no View), so `server/plugins/xHost.ts` sends the definitions, only when the token is set (MulmoClaude's `requiredEnv` rule), and runs the calls. The model gets the package's text as the result message; `src/tools/xTools.ts` shows the same text in the canvas. They are in the Office role.
- **Slideshows and storyboards:** `presentSlide` (a slideshow, or with `mode: "steps"` a step-by-step guide), `defineStoryboard` and `presentPanel` (a story in pictures, interactive when panels offer `choices`) come from `@gui-chat-plugin/sequence` (receptron/gui-chat-plugins), shared with MulmoGlass. They run on the server like other packages (`PLUGIN_PACKAGES`; the registry loads one `<tool>PluginCore` per tool). A slide is a generated picture, HTML the model writes (Tailwind classes, animated with MulmoCast's data-animation attributes), from 0.5 a chart (a Chart.js configuration) or Markdown with TeX math (made into an HTML slide, math as MathML, by the package); the package's View shows the ones that aren't pictures in a sandboxed iframe, and nothing is drawn for them. Their `execute()` draws with `context.app.generateImage` / `editImages` (a panel from its characters' sheets, a guide step from the step before), saves records to `artifacts/slideshows/<id>.json` and `artifacts/storyboards/<id>.json`, and decides what depends on the user: a guide step or a panel after one with choices is held until the user has spoken since it appeared (`context.userSpokeAt`, sent by `runOnServer`'s config), going back shows a step again as it was (`context.currentResult`, sent as the picture's saved path), and a call repeated within a minute is dropped. That state is kept per browser tab: each tab sends its own `conversationId` (`useToolResults`), which the route passes on as `context.conversationId`. Results carry `sequence`, and HomeView's `createSequenceKeeper` asks the model once to go on when it ends a reply mid-sequence, stopping when the user speaks; results carry `instructionsRequired` so text chat takes a turn for each.
- **makeMovie:** a narrated movie of a saved storyboard or slideshow (`storyboardId` or `slideshowId`), from the pictures already made (`server/plugins/movieHost.ts`). It checks every picture (a saved image under `artifacts/images/` that exists), asks a text model for the narration (the first provider with a key: Google, OpenAI, Anthropic, Grok; in the user's language), and builds a MulmoScript with one beat per panel or slide whose image is a `path` source relative to `artifacts/stories/` (`../images/…`), a `chart` image for a chart slide (its Chart.js configuration as `chartData`, under the slide's title; its configuration goes to the narration), an `html_tailwind` image for an HTML slide (a Markdown slide is one: its Markdown goes to the narration, and its beat runs the package's `SLIDE_FIT_SCRIPT`, which shrinks dense text to fit as the View does), with its HTML and `animation: true`, so it moves in the movie as in the View (the slides animate with MulmoCast's data-animation attributes, which the package's View plays the same way; the slide's text goes to the narration; its CSS animations are shown at their end, as in the View, by the package's `SLIDE_CSS_ANIMATIONS_FINISHED` rules added to the HTML, since mulmocast pauses them at their first frame). An HTML or Markdown slide with a generated picture (sequence 0.6: its HTML keeps `{{image}}`, the picture saved as `imagePath`) gets that picture as a `data:` URL in its place (the package's `withSlideImage`), as the View shows it; a picture that is gone leaves a transparent pixel, and the rest of the movie is made. mulmocast renders it as it renders presentMulmoScript's own html_tailwind beats, in a page that runs scripts and may fetch, not the View's sandboxed iframe. presentMulmoScript's host saves it and starts the movie (`autoGenerateMovie`); the result carries `toolName: "presentMulmoScript"`, so that View shows the progress and plays the movie. The package's `beatImage` only returns rendered PNGs, which such beats don't have, so the host answers it from the saved picture (`mulmoscriptHost.ts`, only under `artifacts/images/`).
- **Images for the model:** a result can set `imagesForModel` (image data URLs, a MulmoChat extension of `ToolResult`; `getImagesForModel` in `src/tools/index.ts`). `useToolResults` passes them to the transport's `sendImagesToModel` after the tool output: Realtime adds a user message with `input_image`, Gemini Live over WebSocket an open user turn with `inlineData` (Grok and ElevenLabs voice take no images), and text chat a user message with `images` (converted per provider in `server/llm/providers/`, validated by `server/llm/images.ts`). Text chat holds them until the turn's tool outputs are all in, then gives the model a follow-up turn to look (at most 3 in a row).
- **Required instructions:** a result with `instructionsRequired` is one the model must answer (readXPost's post, a step to read aloud). Its instructions are sent even with "suppress instructions" on, and `sendInstructions(instructions, required)` tells the text transport to take a turn for them even when no conversation is running (the sequence keeper). During a conversation the text transport takes a follow-up turn for any instructions, as for images, the way voice transports answer every instruction: a tool whose result the model should talk about (browse's page, fetchWeather) otherwise ended the reply with no answer.
- **presentMulmoScript:** `server/plugins/mulmoscriptHost.ts` gives the package's `./server` ops MulmoChat's backend. Storyboards are saved in `<workspace>/artifacts/stories/`, and mulmocast writes images, audio, movies and PDFs next to them. Generation needs ffmpeg and reads `OPENAI_API_KEY` / `GEMINI_API_KEY` from the server's environment. Progress (`generation`) and model edits (`scriptChanged`) reach open Views as plugin events. The View downloads movies and PDFs from `GET /api/mulmoscript/media` through a host adapter (`src/tools/mulmoScriptHost.ts`). Unlike MulmoTerminal, scripts can't be opened by absolute path or from other directories.
- **File changes:** the workspace `FileOps` record what a request wrote (`server/plugins/fileChanges.ts`), and the route returns the list in the `X-Workspace-Files-Changed` header. The browser runtime publishes `file:<path>` on its pubsub, so open Views of those files reload (MulmoTerminal and MulmoClaude push the same event over a socket).
- **presentHtml pages:** `GET /artifacts/html/<path>` (`htmlPreviewRouter`, proxied by Vite in dev) serves pages to the View's iframe with a CSP of `sandbox allow-scripts` and `connect-src 'none'`: the model-written page gets an opaque origin, so it can't reach `/api` or the app's storage, and can't send requests. Scripts, styles, fonts, images and media only load from a small CDN allowlist (plus `data:`/`blob:` for images and media), so a script can't send data out in an image URL either. The route only accepts loopback connections and a loopback `Host` (DNS rebinding), and drops the CORS header. Unlike MulmoTerminal there is no `/htmlfile` mount, so pages stay inside `artifacts/html/`.
- **Adding one:** add the package to `server/plugins/config.ts`, add any backend it calls to `createAppContext`, and wrap its `pluginList` entry with `runOnServer`. `definePlugin` factory packages are not supported yet. For `@mulmoclaude/*` packages, their stylesheets are picked up by the glob in `src/main.ts`.

### Plugin runtime

Every plugin's View and Preview is wrapped by `wrapWithPluginRuntime` (`src/tools/pluginRuntime.ts`, adapted from MulmoTerminal), which provides gui-chat-protocol's `BrowserPluginRuntime` under `PLUGIN_RUNTIME_KEY`, so components can call `useRuntime()`. `locale` follows the user's language (HomeView calls `setPluginLocale`; `pt` becomes `pt-BR`), which is how `createUseT()` plugins such as form and chart show translated text. `dispatch` posts `{ args, config }` to `/api/plugin/<toolName>`, where `config` is the user's image settings (HomeView calls `setPluginDispatchConfig`), `openUrl` opens http(s) only, and `pubsub` is an in-page bus that carries the `file:<path>` events above (shared by all plugins) and the plugin events streamed from the server (per tool).

gui-chat-protocol's `ToolDefinition.prompt` is for the host's system prompt: `pluginTools()` strips it from the tool definitions sent to models, and `getPluginSystemPrompts()` uses it when a plugin has no `systemPrompt`.

## Server Architecture

- **server/index.ts** — Express app on `PORT` (default 3001), JSON body limit 500 MB, `/api/health`, `/api/config`, static `/output` for generated files, serves the client in production
- **server/routes/api.ts** — `/api/start`, `/api/browse`, `/api/exa-search`, `/api/twitter-embed`; mounts the other routers. `/api/browse` reads a page with mulmocast's crawler and, when that finds no text, a PDF with `server/utils/pdfText.ts` (fetched from inside headless Chrome, which sites that refuse other clients serve; the first 40,000 characters, marked when cut):
  - `textLLM.ts` — `/api/text/providers`, `/api/text/generate` (stateless: the client sends the whole conversation each turn)
  - `image.ts` — `/api/generate-image` (Gemini), `/api/generate-image/openai`
  - `comfyui.ts` — `/api/generate-image/comfy`
  - `plugins.ts` — `/api/plugin/:toolName` (server-run plugins; see Plugin System). `/api/plugin-events` (`server/plugins/events.ts`) and `/api/mulmoscript/media` (`server/plugins/mulmoscriptHost.ts`) are mounted next to it
  - The image routes are thin wrappers around `generateGeminiImage`, `generateOpenAIImage` and `generateComfyImage`. The server-side `context.app.generateImage` reuses them. The route functions throw `ImageGenerationError` with the HTTP status to send back (`server/utils/imageGenerationError.ts`); `context.app.generateImage`, `editImage` and `editImages` catch failures and return them as a result the model can repeat (`image generation failed: …`, `image edit failed: …`). Input images (an image to edit, or references) can be raw base64 or data URLs; their type is read from their bytes (`server/utils/imageMime.ts`), Gemini gets them before the prompt, and OpenAI gets all of them on `images.edit`. ComfyUI takes none.
  - Server-run plugins' images are saved as `artifacts/images/<YYYY>/<MM>/<id>.<ext>` (`server/plugins/imageStore.ts`), with the path in `data.imagePath` and the message (`saved to …`), as MulmoClaude saves its images. The path is there only when the save worked; if it failed, the picture is still shown and the message says it has no path. `context.app.editImages(prompt, imagePaths)` makes a new image from saved ones: the same arguments and limits as MulmoClaude's `editImages` (`/api/edit-image`), except that `.jpg` and `.webp` are accepted and every backend but ComfyUI takes the images. `context.app.editImage(prompt)`, for the editImage tool, edits the image selected on the screen: the browser sends its saved path (`data.imagePath`), or its data once when it was never saved (an upload), which the server saves first; the result is saved too, so an edit of an edit works the same way.
  - `html.ts` — `/api/generate-html`
  - `pdf.ts` — `/api/check-pdf`, `/api/summarize-pdf`, `/api/save-pdf`
  - `movie.ts` — `/api/save-images`
  - `save-pdf` and `save-images` write under `output/` and refuse a `uuid` that is not a UUID and an image id outside `[A-Za-z0-9_-]` (`server/utils/outputNames.ts`).
- **server/llm/** — `textService.ts` sends text generation to providers in `providers/` (OpenAI, Anthropic, Google, Grok, Ollama) with per-provider default models. OpenAI and Grok share the chat completions format in `providers/chatCompletions.ts` (messages, sampling, tools, request, reply); Ollama uses its tools and request
- **server/utils/logger.ts** — winston logger with daily rotating files in `logs/`; use `logger` / `logApiError` instead of `console.*` for new server code

`/api/start` returns a `StartApiResponse` with the OpenAI ephemeral key (minted for the `model` query parameter if it matches `gpt-realtime*`, otherwise `gpt-realtime-2.1`) and feature flags (`hasExaApiKey`, `hasAnthropicApiKey`, `hasGoogleApiKey`, `hasXaiApiKey`, `googleMapKey`, `googleApiKey`). With `?voice=grok` it mints an xAI client secret (`grokClientSecret`) instead of the OpenAI key. `/api/start/elevenlabs` returns the same flags with an ElevenLabs client secret (`elevenLabsClientSecret`), only to this machine and no other site (`localClientOnly`, `requireTrustedOrigin`: it is a JSON POST, so a cross-site `<img>` can't make it mint). `/api/start/live` returns the flags alone and `/api/start/live/session` starts a `gpt-live-1` session from the browser's SDP offer (`server/utils/liveSession.ts`, which passes on function tools only), both behind the same two guards. Plugins read these in `isEnabled()`.

## Environment Variables (.env)

- `OPENAI_API_KEY` — required by `/api/start` (all transports call it; Grok and ElevenLabs voice don't need it), and by OpenAI Live voice
- `GEMINI_API_KEY` — Gemini image generation, Gemini Live, Google text models
- `ANTHROPIC_API_KEY` — Anthropic text models; `XAI_API_KEY` — Grok voice and Grok text models
- `ELEVENLABS_API_KEY` — ElevenLabs voice. The key needs ElevenAgents set to Write (`convai_write`); without it the mint is refused with 401 `missing_permissions`
- `EXA_API_KEY` — Exa search; `GOOGLE_MAP_API_KEY` — map plugin
- `X_BEARER_TOKEN` — X API v2 for readXPost and searchX. Without it the server doesn't send their definitions, so they stay disabled.
- `TYPESAFE_API_KEY` — TypeSafe JEV, which grades manageKenteiScript answers on the server; `JEV_MODEL` and `JEV_URL` optionally override the model and endpoint (the names kenteiscript uses). Required for manageKenteiScript: without it the tool is not offered (`hasTypesafeApiKey` in `/api/start`), and the Tutor role uses putQuestions.
- `OLLAMA_BASE_URL`, `COMFYUI_BASE_URL`, `COMFYUI_DEFAULT_MODEL`, `COMFYUI_TIMEOUT_MS`, `COMFYUI_POLL_INTERVAL_MS` — local backends
- `MULMOCHAT_ALLOWED_ORIGINS` — extra browser origins (comma-separated) allowed to call `/api/plugin/*`, e.g. `http://mac.local:5173` when opening the dev server from another device. Loopback origins are always allowed; the Host header is not trusted (DNS rebinding). Requests must be JSON (`server/utils/trustedOrigin.ts`).
- `MULMOCHAT_ALLOW_REMOTE_GOOGLE_LIVE` — Set to `true` only on a trusted network to allow remote Gemini Live clients, including through Vite. This grants access to billed Duplex sessions and the Gemini API key for WebSocket models. The Google start route omits the Maps browser key for remote clients. Remote plugin access is controlled separately. Browser origins must also be trusted.
- `MULMOCHAT_ALLOW_REMOTE_PLUGINS` — `/api/plugin/*` only accepts connections from this machine (the Vite proxy connects from localhost, so the dev app works from other devices). Set to `true` to accept other machines, only on a trusted network.
- `MULMOCHAT_WORKSPACE` — workspace for server-run plugins' files (default: `~/mulmoclaude` if it exists, else `output/workspace`). Point it at a scratch folder when testing.
- `VITE_MULMOCHAT_AUDIO_DEBUG` — `1` turns on the audio debug recording (Gemini Live and Grok): a button next to the microphone saves the last minute of audio and a timeline (`src/utils/audioDebugRecorder.ts`). Read by Vite, so restart `yarn dev` after changing it.
- `PORT`, `NODE_ENV`

## Data Flow

### Session Start
1. User clicks start in the Sidebar; HomeView calls `session.startChat()`
2. The active transport fetches `/api/start`
3. Voice-realtime: creates RTCPeerConnection + `oai-events` data channel, gets microphone, exchanges SDP with OpenAI, then sends `session.update` with instructions and tools. Google Live: opens the Live WebSocket and sends the same instructions and tools. Grok voice: opens the xAI WebSocket with the client secret and sends `session.update`. Text: stores instructions and tools for the next request.

### Tool Call
1. The transport receives a function call (Realtime `response.function_call_arguments.done`, a Live tool call, or `toolCalls` from `/api/text/generate`) and calls `onToolCall`
2. HomeView forwards it to `useToolResults.handleToolCall()`
3. The plugin runs via `toolExecute`; the result is appended or updates the selected result, is previewed in the sidebar and shown on the canvas
4. The function output is sent back through the transport, followed by optional `instructions`

### User Text Message
1. Sidebar emits `send-text-message`; a typed message counts as the user speaking for the sequence keeper
2. HomeView waits for the conversation to be inactive (`SESSION_CONFIG.MESSAGE_SEND_RETRY_ATTEMPTS` × `MESSAGE_SEND_RETRY_DELAY_MS`)
3. Calls `session.sendUserMessage(text)` on the active transport

### Listener Role
When `roleId === "listener"`: if the user has been speaking longer than `LISTENER_MODE_SPEECH_THRESHOLD_MS` (15 s) when speech stops, HomeView disables local audio for `LISTENER_MODE_AUDIO_GAP_MS` (2 s) and then restores it according to the mute state, so the model gets a chance to generate images.

## Mulmocast NPM Package API

### Overview

The mulmocast npm package provides programmatic TypeScript/JavaScript API to create movies from MulmoScript. It exports both Node.js and browser-compatible modules with full TypeScript type definitions.

### Installation

```bash
yarn add mulmocast
```

**Requirements**: Node.js >= 20.0.0, FFmpeg installed on system

### Main Entry Points

```typescript
// Node.js import
import { movie, movieFilePath } from 'mulmocast';
import type { MulmoStudioContext, MulmoCanvasDimension, BeatMediaType, MulmoFillOption } from 'mulmocast';

// Package exports:
// - Node: "./lib/index.node.js" (types: "./lib/index.node.d.ts")
// - Browser: "./lib/index.browser.js" (types: "./lib/index.browser.d.ts")
```

### Key Function: `movie()`

The primary function to create a movie from MulmoScript:

```typescript
function movie(context: MulmoStudioContext): Promise<void>
```

**Parameters:**
- `context: MulmoStudioContext` - Studio context object containing:
  - The MulmoScript data (JSON/YAML format with beats)
  - Audio files for each beat
  - Image files for visual content
  - Canvas dimensions and layout settings
  - Output file path and settings
  - Localization options (language, captions)

**Returns:** `Promise<void>` - Resolves when the video MP4 file is created

### Supporting Functions

1. **`movieFilePath(context: MulmoStudioContext): string`**
   ```typescript
   function movieFilePath(context: MulmoStudioContext): string
   ```
   - Generates the output video file path based on the context
   - Returns the full path where the video will be saved

2. **`getVideoPart(inputIndex: number, mediaType: BeatMediaType, duration: number, canvasInfo: MulmoCanvasDimension, fillOption: MulmoFillOption, speed: number)`**
   ```typescript
   function getVideoPart(
     inputIndex: number,
     mediaType: BeatMediaType,
     duration: number,
     canvasInfo: MulmoCanvasDimension,
     fillOption: MulmoFillOption,
     speed: number
   ): { videoId: string; videoPart: string }
   ```
   - Generates video processing parameters for FFmpeg filtering
   - Handles different media types (image, video, screen)
   - Returns video filter configuration with `videoId` and `videoPart`

3. **`getAudioPart(inputIndex: number, duration: number, delay: number, mixAudio: number)`**
   ```typescript
   function getAudioPart(
     inputIndex: number,
     duration: number,
     delay: number,
     mixAudio: number
   ): { audioId: string; audioPart: string }
   ```
   - Creates audio processing parameters for mixing
   - Handles audio trimming, delay, and volume mixing
   - Returns audio filter configuration with `audioId` and `audioPart`

### Usage Pattern

The typical workflow to create a movie:

1. Prepare your MulmoScript JSON with beats defining the content
2. Generate audio files for narration (using audio generation)
3. Prepare image/video files for visuals (using image generation)
4. Create a `MulmoStudioContext` with all resources
5. Call `movie(context)` to generate the final MP4 video

The package uses FFmpeg internally for video generation, combining audio, images, and transitions into a single video file.

### MulmoScript Format

Basic structure:
```typescript
interface MulmoScript {
  $mulmocast: { version: string };
  beats: Array<{
    text: string;
    image?: string;
    audio?: string;
  }>;
}

// Example:
const script: MulmoScript = {
  "$mulmocast": { "version": "1.0" },
  "beats": [
    {
      "text": "Hello World",
      "image": "path/to/image.png",
      "audio": "path/to/audio.mp3"
    }
  ]
};
```

### CLI Alternative

The package also provides CLI commands via the `mulmo` binary:
- `mulmo movie <script.json>` - Generate movie from script
- `mulmo audio <script.json>` - Generate audio only
- `mulmo images <script.json>` - Generate images only

## Local LFM3 Omni voice

`voice-liquid` uses `useLiquidVoiceSession`, a dialect of the shared
`useRealtimeWebSocketSession`. `POST /api/start/liquid` returns plugin feature flags
without minting a cloud credential; local-client and trusted-origin guards protect
its key-bearing response. The browser connects directly to llama.cpp's
`/v1/realtime` (default `ws://127.0.0.1:8080/v1/realtime`, overridden by
`VITE_LFM_REALTIME_URL`). No authentication is sent to that endpoint.

llama.cpp accepts 16 kHz PCM16 input and emits 24 kHz PCM16 audio, text deltas and
function calls. It has no server VAD: `localAudioTurnDetector` retains a short
lead-in, detects speech by RMS level, and ends a turn after 700 ms of silence or
30 seconds. `response.create` closes the audio turn. Capture is ignored while a
response is pending, generating or playing, so this mode takes turns rather than
interrupting playback. The endpoint currently accepts only user text and streamed
audio; `sendImagesToModel` returns false. Model vision/video capabilities are not
exposed through this transport. Setup is in README.
