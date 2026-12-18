import type { JsonSchemaProperty, ToolDefinition } from "gui-chat-protocol/vue";

// presentSpreadsheet's own definition is larger than everything else a voice
// session is allowed for its instructions and tools together, so the model
// gets the arguments most requests need. The server runs the package's
// execute(), which accepts the rest too: `help` tells the model about them.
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
] as const;

const SHEETS_DESCRIPTION =
  "Sheets of a new workbook, each with a name and its rows of cells in data. To change a workbook already saved, give path and edits instead.";

const EDITS_DESCRIPTION = `With path: the changes, applied in order; when one cannot be applied, nothing is written. A cell without a sheet name is on the first sheet. Ops: {"op": "set", "cell": "Data!B2", "v": 5, "f": "0.0%", "s": {"bold": true}} (an omitted v, f or s keeps the cell's own); {"op": "setRows", "cell": "Data!B2", "rows": [[{"v": 1}, null]]} (a block from that cell; null leaves a cell as it is); {"op": "clear", "range": "Data!B2:D9"}; {"op": "fill", "from": "Data!D2", "range": "Data!D3:D100"} (relative references move, as in Excel's Fill Down); {"op": "insertRows", "range": "Data!5:7"}, also deleteRows, and insertColumns / deleteColumns with columns such as "Data!B:C" (formulas follow, and a later edit names cells where they are after it); {"op": "appendRows", "sheet": "Data", "rows": [[...]]}; {"op": "sort", "range": "Data!A2:F50", "by": [{"column": "C", "descending": true}]} (header row left out); {"op": "addSheet", "name": "Q2", "rows": [[...]]}; {"op": "renameSheet", "sheet": "Old", "name": "New"}; {"op": "deleteSheet", "sheet": "Old"}. More ops (move, replace, setSheet, removeDuplicates, …): "help": ["editing"].`;

type Properties = Record<string, JsonSchemaProperty>;

const pick = (properties: Properties, names: readonly string[]): Properties =>
  Object.fromEntries(
    Object.entries(properties).filter(([name]) => names.includes(name)),
  );

/** An array argument with only these fields of its items. */
const withItemFields = (
  argument: JsonSchemaProperty,
  fields: readonly string[],
  description: string,
): JsonSchemaProperty => ({
  ...argument,
  description,
  items: {
    ...argument.items,
    properties: pick(argument.items?.properties ?? {}, fields),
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
          sheets: withItemFields(sheets, SHEET_FIELDS, SHEETS_DESCRIPTION),
        }),
        ...(edits && {
          edits: withItemFields(edits, EDIT_FIELDS, EDITS_DESCRIPTION),
        }),
      },
    },
  };
};
