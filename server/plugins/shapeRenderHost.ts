// renderShapeScript: renders a ShapeScript model to a PNG sheet (four camera
// angles by default) so the model can look at what it wrote before presenting
// it. The tool itself (schema, defaults, the sheet, puppeteer) comes from
// @gui-chat-plugin/shapescript/render; this module supplies where a `.shape`
// is read from and where the PNG goes.
//
// Adapted from MulmoTerminal's server/infra/shapescript-render-tool.ts
// (https://github.com/receptron/mulmoterminal, MIT License, Copyright (c) 2026
// Receptron). Differences: MulmoTerminal's agent reads the saved PNG from disk.
// MulmoChat's models can't read files, so the result carries the image, shown
// in the canvas and sent to the model with the tool output (`imagesForModel`,
// see src/tools/index.ts). Sources stay inside artifacts/shapes/.
import { randomBytes } from "node:crypto";
import {
  executeRenderShapeScript,
  RENDER_SHAPE_SCRIPT_DESCRIPTION,
  RENDER_SHAPE_SCRIPT_SCHEMA,
  RENDER_SHAPE_SCRIPT_TOOL_NAME,
} from "@gui-chat-plugin/shapescript/render";
import {
  isShapeArtifactPath,
  toArtifactsRelative,
} from "@gui-chat-plugin/shapescript";
import type { ToolDefinition } from "gui-chat-protocol";
import { artifactsFileOps } from "./workspace.js";
import { logger } from "../utils/logger.js";

// Renders get their own folder: a `.shape` is a source the user edits, a PNG
// is a by-product.
const RENDERS_DIR = "renders";

// The package's prompt tells the agent to read the PNG from disk.
const RENDER_SHAPE_SCRIPT_PROMPT =
  "Use renderShapeScript to CHECK a 3D model you wrote before presenting it: it renders the model to an image of four camera angles and displays it to the user. If you receive the image, inspect it and re-render as needed. Otherwise ask the user for visual feedback. Pass `path` for a model presentShapeScript already saved (artifacts/shapes/...), or `script` for one you haven't saved. If it reports that no browser is available, say so and continue with presentShapeScript rather than retrying.";

/** The tool definition the browser registers (GET /api/plugin-host-tools). */
export const RENDER_SHAPE_SCRIPT: ToolDefinition = {
  type: "function",
  name: RENDER_SHAPE_SCRIPT_TOOL_NAME,
  description: RENDER_SHAPE_SCRIPT_DESCRIPTION.replace(
    /Returns the image path — read that file to see the result\. /,
    "The user can see the image. Inspect it only if your session also receives it. ",
  ),
  prompt: RENDER_SHAPE_SCRIPT_PROMPT,
  parameters: RENDER_SHAPE_SCRIPT_SCHEMA,
};

async function readShape(filePath: string): Promise<string> {
  if (!isShapeArtifactPath(filePath)) {
    throw new Error(
      "`path` must be a .shape file under artifacts/shapes/, as returned by presentShapeScript",
    );
  }
  return artifactsFileOps.read(toArtifactsRelative(filePath));
}

/** Run one call. Failures come back as a message the model can act on. */
export async function renderShapeScript(
  args: Record<string, unknown>,
): Promise<unknown> {
  // Filled by saveImage when the sheet is rendered.
  const saved: { image?: { path: string; base64: string } } = {};
  let result: { message: string; rendered: boolean };
  try {
    result = await executeRenderShapeScript(
      {
        readShape,
        async saveImage(base64) {
          const rel = `${RENDERS_DIR}/${randomBytes(8).toString("hex")}.png`;
          await artifactsFileOps.write(rel, Buffer.from(base64, "base64"));
          saved.image = { path: `artifacts/${rel}`, base64 };
          return saved.image.path;
        },
        onWarning: (message) => logger.warn(`[renderShapeScript] ${message}`),
      },
      args,
    );
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { message: `renderShapeScript failed: ${reason}` };
  }
  const { image } = saved;
  if (!result.rendered || !image) return { message: result.message };
  const imageData = `data:image/png;base64,${image.base64}`;
  return {
    message: result.message.replace(
      /Read that file to see the model\.$/,
      "The render is displayed to the user. Only claim visual inspection if you received the image.",
    ),
    title: "ShapeScript render",
    data: { imageData, prompt: `ShapeScript render (${image.path})` },
    imagesForModel: [imageData],
    instructions:
      "If you received the render, inspect it and fix any problems before presenting with presentShapeScript. If the image is unavailable, ask the user for visual feedback.",
    instructionsRequired: true,
  };
}
