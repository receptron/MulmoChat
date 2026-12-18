import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pluginCore, TOOL_DEFINITION } from "@gui-chat-plugin/spreadsheet";
import { PLUGIN_PACKAGES } from "../server/plugins/config";
import { createFileOps } from "../server/plugins/fileOps";
import {
  convertToGoogleToolFormat,
  type OpenAITool,
} from "../src/utils/toolConverter";
import {
  EDIT_FIELDS,
  SHEET_FIELDS,
  SPREADSHEET_ARGUMENTS,
  requireGuidance,
  shortSpreadsheetDefinition,
} from "../src/tools/spreadsheetTool";

const MAX_DEFINITION_CHARACTERS = 14_000;

describe("shortSpreadsheetDefinition", () => {
  const short = shortSpreadsheetDefinition(TOOL_DEFINITION);
  const properties = short.parameters?.properties ?? {};
  const names = (value?: object) => Object.keys(value ?? {}).sort();

  it("offers every argument and field it names", () => {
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

  it("names only arguments and fields the package has", () => {
    const whole = TOOL_DEFINITION.parameters?.properties ?? {};
    const missing = (wanted: readonly string[], from?: object) =>
      wanted.filter((name) => !Object.hasOwn(from ?? {}, name));
    assert.deepEqual(missing(SPREADSHEET_ARGUMENTS, whole), []);
    assert.deepEqual(
      missing(SHEET_FIELDS, whole.sheets?.items?.properties),
      [],
    );
    assert.deepEqual(missing(EDIT_FIELDS, whole.edits?.items?.properties), []);
  });

  it("never shows a null cell, which its schema refuses", () => {
    assert.doesNotMatch(properties.edits?.description ?? "", /null/);
  });

  it("keeps the tool's name and required arguments, and leaves the package's definition as it was", () => {
    assert.equal(short.name, TOOL_DEFINITION.name);
    assert.deepEqual(
      short.parameters?.required,
      TOOL_DEFINITION.parameters?.required,
    );
    const before = structuredClone(TOOL_DEFINITION);
    shortSpreadsheetDefinition(TOOL_DEFINITION);
    assert.deepEqual(TOOL_DEFINITION, before);
  });

  it("stays under its size limit", () => {
    assert.ok(JSON.stringify(short).length < MAX_DEFINITION_CHARACTERS);
  });

  it("holds no union or empty list Gemini's schema can't express", () => {
    const visit = (value: unknown): void => {
      if (typeof value !== "object" || value === null) return;
      if (Array.isArray(value)) return value.forEach(visit);
      const schema = value as Record<string, unknown>;
      assert.equal(Object.hasOwn(schema, "oneOf"), false);
      assert.notEqual(schema.type, "null");
      if (schema.type === "array") assert.ok(schema.items);
      Object.values(schema).forEach(visit);
    };
    visit(properties);
  });

  it("keeps its edit fields typed for Gemini Live", () => {
    const [live] = convertToGoogleToolFormat([short as OpenAITool]);
    const fields = live?.parameters.properties?.edits?.items?.properties ?? {};
    assert.deepEqual(
      Object.keys(fields).filter((name) => !fields[name]?.type),
      ["v"],
    );
  });

  it("answers a definition without parameters as it is", () => {
    const bare = { type: "function", name: "x", description: "y" } as const;
    assert.equal(shortSpreadsheetDefinition(bare), bare);
  });
});

describe("the spreadsheet package with the server's files", () => {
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
    const load = async () =>
      (await run({ kind: "loadSpreadsheet", path: saved })).data as {
        sheets: { name: string; data: unknown[][] }[];
        version: string;
      };
    const { sheets, version } = await load();
    assert.deepEqual(sheets[0]?.data[0]?.[0], { v: 5 });

    const save = { kind: "saveSpreadsheet", path: saved, baseVersion: version };
    const byHand = [{ name: "Data", data: [[{ v: 7 }]] }];
    await run({ ...save, sheets: byHand });
    assert.deepEqual((await load()).sheets, byHand);
    const stale = await run({ ...save, sheets });
    assert.equal((stale.data as { conflict?: boolean }).conflict, true);
    assert.deepEqual((await load()).sheets, byHand);
  });

  it("takes the edits the short definition describes", async () => {
    const created = await run({
      title: "T",
      sheets: [{ name: "Data", data: [[{ v: "b" }], [{ v: "a" }]] }],
    });
    const edit = (edits: object[], values: string[]) =>
      run({
        title: "T",
        path: (created.data as { sheets: unknown }).sheets,
        edits,
        values,
      });
    assert.equal(requireGuidance(created), created);
    await edit(
      [
        { op: "sort", range: "Data!A1:A2", by: [{ column: "A" }] },
        {
          op: "appendRows",
          sheet: "Data",
          rows: [[{ v: "c", f: "@", s: { bold: true } }]],
        },
      ],
      [],
    );
    const edited = await edit(
      [
        { op: "replace", find: "c", replacement: "d", range: "Data!A1:A3" },
        { op: "addSheet", name: "Archive" },
        { op: "insertRows", range: "Data!1:1" },
      ],
      ["Data!A2:A4"],
    );
    const moved = await edit(
      [{ op: "move", range: "Data!A2:A4", to: "Archive!B1" }],
      ["Archive!B1:B3"],
    );
    assert.match(moved.message, /\[\["a"\],\["b"\],\["d"\]\]/);
    assert.match(edited.message, /\[\["a"\],\["b"\],\["d"\]\]/);
  });

  it("answers help alone without data, which makes no card", async () => {
    const result = await run({ title: "Help", help: ["XLOOKUP"] });
    assert.equal(Object.hasOwn(result, "data"), false);
    assert.match(result.message, /XLOOKUP \(.*arguments\)/);
    assert.equal(requireGuidance(result).instructionsRequired, true);
  });
});
