# presentSpreadsheet on @gui-chat-plugin/spreadsheet 6.2 (#339)

## Why raising the version isn't enough

- The model changes a saved workbook with `path` and `edits`, which need `context.files.artifacts`. Only server-run
  plugins get it, and presentSpreadsheet ran in the browser.
- The package's tool definition is now larger than OpenAI's documented limit for a Realtime session's instructions and
  tools together.

## Changes

- `package.json`: `@gui-chat-plugin/spreadsheet` ^6.2.0.
- `server/plugins/config.ts` and `src/tools/index.ts`: presentSpreadsheet runs on the server, as presentChart does.
- `src/tools/spreadsheetTool.ts`: the definition the model gets, picked from the package's. The server runs the
  package's `execute()`, so arguments left out still work, and the model reads about many of them through `help`. Its
  unions are ones Gemini's schema can express.
- No waiting message: the package's says a spreadsheet was created, also for an edit or a `help` call.
- `docs/architecture.md`.

## Not needed

A call with `help` alone answers without `data`, and `useToolResults` already makes no card for such a result.

## Left for later

The definition's size is the package's to fix; a shorter one there would replace `spreadsheetTool.ts`.
