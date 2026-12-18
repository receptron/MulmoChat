import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pluginCore, TOOL_DEFINITION } from "@gui-chat-plugin/spreadsheet";
import { PLUGIN_PACKAGES } from "../server/plugins/config";
import { createFileOps } from "../server/plugins/fileOps";
import {
  EDIT_FIELDS,
  SHEET_FIELDS,
  SPREADSHEET_ARGUMENTS,
  shortSpreadsheetDefinition,
} from "../src/tools/spreadsheetTool";

const MAX_DEFINITION_CHARACTERS = 14_000;

describe("shortSpreadsheetDefinition", () => {
  const short = shortSpreadsheetDefinition(TOOL_DEFINITION);
  const properties = short.parameters?.properties ?? {};
  const names = (value?: object) => Object.keys(value ?? {}).sort();

  it("offers every argument and field it names, so a package rename shows here", () => {
    assert.deepEqual(names(properties), [...SPREADSHEET_ARGUMENTS].sort());
    assert.deepEqual(
      names(properties.sheets?.items?.properties),
      [...SHEET_FIELDS].sort(),
    );
    assert.deepEqual(
      names(properties.edits?.items?.properties),
      [...EDIT_FIELDS].sort(),
    );
  });

  it("keeps the tool's name and required arguments, and leaves the package's definition as it was", () => {
    assert.equal(short.name, TOOL_DEFINITION.name);
    assert.deepEqual(
      short.parameters?.required,
      TOOL_DEFINITION.parameters?.required,
    );
    assert.ok(TOOL_DEFINITION.parameters?.properties.simulate);
  });

  it("stays small enough for a voice session", () => {
    assert.ok(JSON.stringify(short).length < MAX_DEFINITION_CHARACTERS);
  });

  it("answers a definition without parameters as it is", () => {
    const bare = { type: "function", name: "x", description: "y" } as const;
    assert.equal(shortSpreadsheetDefinition(bare), bare);
  });
});

describe("presentSpreadsheet on the server", () => {
  let root = "";
  before(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "mulmochat-spreadsheet-"));
  });
  after(() => rm(root, { recursive: true, force: true }));

  const run = (args: object) =>
    pluginCore.execute(
      { files: { artifacts: createFileOps(() => root, "artifacts") } } as never,
      args as never,
    );

  it("is one of the packages the server loads", () => {
    assert.ok(PLUGIN_PACKAGES.includes("@gui-chat-plugin/spreadsheet"));
  });

  it("saves a workbook, edits it in place, and loads it for the View", async () => {
    const created = await run({
      title: "Budget",
      sheets: [{ name: "Data", data: [[{ v: 1 }, { v: "=A1*2" }]] }],
    });
    const saved = (created.data as { sheets: unknown }).sheets;
    assert.match(String(saved), /^artifacts\/spreadsheets\/.+\.json$/);
    const edited = await run({
      title: "Budget",
      path: saved,
      edits: [{ op: "set", cell: "A1", v: 5 }],
      values: ["A1:B1"],
    });
    assert.deepEqual(edited.data, { sheets: saved });
    assert.match(edited.message, /\[\[5,10\]\]/);
    const loaded = await run({ kind: "loadSpreadsheet", path: saved });
    assert.match(JSON.stringify(loaded.data), /"v":5/);
  });

  it("answers help alone without data, which makes no card", async () => {
    const result = await run({ title: "Help", help: ["XLOOKUP"] });
    assert.equal(Object.hasOwn(result, "data"), false);
    assert.match(result.message, /XLOOKUP/);
  });
});
