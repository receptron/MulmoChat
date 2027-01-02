# Remove gpt-image-2 from the image model picker (#362)

OpenAI shuts the model down on 2027-02-10.

1. Drop it from `OPENAI_IMAGE_MODELS` in `src/config/imageModels.ts`.
2. Saved `gpt-image-2` choices fall back to the default through the existing
   `resolveOpenAIImageModel`; no new migration code.
3. In `test/test_imageModels.ts`, move the ID from the offered list to the
   retired list, which covers the picker and the saved-choice fallback.

Not included: offering the `gpt-image-2.6-*` models, which needs a check
against the real API.
