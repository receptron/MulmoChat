import type {
  JsonSchemaProperty,
  ToolDefinition,
  ToolResult,
} from "gui-chat-protocol/vue";

// presentSpreadsheet's own definition is larger than everything else a voice
// session is allowed for its instructions and tools together, so the model
// gets the arguments most requests need. The server runs the package's
// execute(), which accepts the rest too; `help` tells the model about many of
// them.
export const SPREADSHEET_ARGUMENTS = [
  "title",
  "sheets",
  "path",
  "edits",
  "values",
  "help",
] as const;
export const SHEET_FIELDS = ["name", "data"] as const;
export const EDIT_FIELDS = [
  "op",
  "cell",
  "range",
  "from",
  "to",
  "by",
  "sheet",
  "name",
  "v",
  "f",
  "s",
  "rows",
  "find",
  "replacement",
] as const;

const EDIT_CELL_FIELDS = ["v", "f", "s"] as const;

const SHEETS_DESCRIPTION =
  "Sheets of a new workbook, each with a name and its rows of cells in data. To change a workbook already saved, give path and edits instead.";

const EDITS_DESCRIPTION = `With path: the changes, applied in order; when one cannot be applied, nothing is written, and two edits of one call can't write the same cell. A cell without a sheet name is on the first sheet. Ops: {"op": "set", "cell": "Data!B2", "v": 5, "f": "0.0%", "s": {"bold": true}} (an omitted v, f or s keeps the cell's own); {"op": "setRows", "cell": "Data!B2", "rows": [[{"v": 1}, {"v": 2}]]} (a block from that cell; set the cells one by one when some between them stay); {"op": "clear", "range": "Data!B2:D9"}; {"op": "fill", "from": "Data!D2", "range": "Data!D3:D100"} (relative references move, as in Excel's Fill Down); {"op": "insertRows", "range": "Data!5:7"}, also deleteRows, and insertColumns / deleteColumns with columns such as "Data!B:C" (formulas follow, and a later edit names cells where they are after it); {"op": "appendRows", "sheet": "Data", "rows": [[...]]}; {"op": "sort", "range": "Data!A2:F50", "by": [{"column": "C", "descending": true}]} (header row left out); {"op": "move", "range": "Data!A1:C9", "to": "Archive!E1"} (formulas reading the cells follow); {"op": "replace", "find": "Widget A", "replacement": "Widget B", "range": "Data!B:B"}; {"op": "addSheet", "name": "Q2", "rows": [[...]]}; {"op": "renameSheet", "sheet": "Old", "name": "New"}; {"op": "deleteSheet", "sheet": "Old"}. For a sheet's formatting rules, pivots, filters and other ops: "help": ["editing"].`;

// The package's own schemas for these two nest unions Gemini can't take.
const rowsOf = (cell: Properties): JsonSchemaProperty => ({
  type: "array",
  description: "Rows of cells, each with v and, if wanted, f and s.",
  items: { type: "array", items: { type: "object", properties: cell } },
});
const SORT_LEVELS: JsonSchemaProperty = {
  type: "array",
  items: {
    type: "object",
    properties: {
      column: { type: "string" },
      descending: { type: "boolean" },
    },
    required: ["column"],
  },
};

type Properties = Record<string, JsonSchemaProperty>;

const mapValues = (properties: Properties): Properties =>
  Object.fromEntries(
    Object.entries(properties).map(([name, schema]) => [
      name,
      withoutOneOf(schema),
    ]),
  );

/**
 * The schema without `oneOf`, which Gemini's Schema doesn't have: an object
 * form stands for its union, and a choice of plain values becomes `anyOf`.
 */
const withoutOneOf = (schema: JsonSchemaProperty): JsonSchemaProperty => {
  const { oneOf, ...rest } = schema;
  if (oneOf) {
    const objectForm = oneOf.find((member) => member.type === "object");
    return objectForm ? withoutOneOf(objectForm) : { ...rest, anyOf: oneOf };
  }
  return {
    ...schema,
    ...(schema.items && { items: withoutOneOf(schema.items) }),
    ...(schema.properties && { properties: mapValues(schema.properties) }),
  };
};

const pick = (properties: Properties, names: readonly string[]): Properties =>
  Object.fromEntries(
    Object.entries(properties).filter(([name]) => names.includes(name)),
  );

/** An array argument with only these fields of its items. */
const withItemFields = (
  argument: JsonSchemaProperty,
  fields: readonly string[],
  overrides: Properties = {},
): JsonSchemaProperty => ({
  ...argument,
  items: {
    ...argument.items,
    properties: mapValues({
      ...pick(argument.items?.properties ?? {}, fields),
      ...overrides,
    }),
  },
});

export const shortSpreadsheetDefinition = (
  definition: ToolDefinition,
): ToolDefinition => {
  const { parameters } = definition;
  if (!parameters) return definition;
  const { sheets, edits } = parameters.properties;
  return {
    ...definition,
    parameters: {
      ...parameters,
      properties: {
        ...pick(parameters.properties, SPREADSHEET_ARGUMENTS),
        ...(sheets && {
          sheets: {
            ...withItemFields(sheets, SHEET_FIELDS),
            description: SHEETS_DESCRIPTION,
          },
        }),
        ...(edits && {
          edits: {
            ...withItemFields(edits, EDIT_FIELDS, {
              by: SORT_LEVELS,
              rows: rowsOf(
                pick(edits.items?.properties ?? {}, EDIT_CELL_FIELDS),
              ),
            }),
            description: EDITS_DESCRIPTION,
          },
        }),
      },
    },
  };
};

/**
 * A result without `data` is guidance the model asked for with `help`: it has
 * to act on it even when the user suppresses instructions, or the chat stops.
 */
export const requireGuidance = <T, J>(
  result: ToolResult<T, J>,
): ToolResult<T, J> =>
  result.data === undefined
    ? { ...result, instructionsRequired: true }
    : result;
