import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_OPENAI_IMAGE_MODEL,
  OPENAI_IMAGE_MODELS,
  resolveOpenAIImageModel,
} from "../src/config/imageModels";
import { normalizeImageConfig } from "../src/tools/backend/imageGeneration";
import type { ImageGenerationConfigValue } from "../src/tools/backend/types";

const RETIRED_OPENAI_IMAGE_MODELS = [
  "gpt-image-1",
  "gpt-image-1-mini",
  "gpt-image-1.5",
] as const;

const OFFERED_OPENAI_IMAGE_MODELS = [
  "gpt-image-2",
  "gpt-image-2.5-flare",
  "gpt-image-2.5-sunburst",
] as const;

const savedConfig = (openaiModel: string) =>
  ({ backend: "openai", openaiModel }) as unknown as ImageGenerationConfigValue;

describe("OpenAI image model choices", () => {
  it("offers only supported models in the picker", () => {
    const ids: readonly string[] = OPENAI_IMAGE_MODELS.map((model) => model.id);
    for (const id of RETIRED_OPENAI_IMAGE_MODELS) {
      assert.ok(!ids.includes(id), `${id} should not be offered`);
    }
    for (const id of OFFERED_OPENAI_IMAGE_MODELS) {
      assert.ok(ids.includes(id), `${id} should be offered`);
    }
  });

  it("uses the default for fresh and retired saved choices", () => {
    assert.equal(
      normalizeImageConfig({ backend: "openai" }).openaiModel,
      DEFAULT_OPENAI_IMAGE_MODEL,
    );
    assert.equal(
      normalizeImageConfig("openai").openaiModel,
      DEFAULT_OPENAI_IMAGE_MODEL,
    );
    for (const id of RETIRED_OPENAI_IMAGE_MODELS) {
      assert.equal(resolveOpenAIImageModel(id), DEFAULT_OPENAI_IMAGE_MODEL);
      assert.equal(
        normalizeImageConfig(savedConfig(id)).openaiModel,
        DEFAULT_OPENAI_IMAGE_MODEL,
      );
    }
  });

  it("keeps supported saved choices", () => {
    for (const id of OFFERED_OPENAI_IMAGE_MODELS) {
      assert.equal(resolveOpenAIImageModel(id), id);
      assert.equal(normalizeImageConfig(savedConfig(id)).openaiModel, id);
    }
  });
});
