// fwai: how a plugin tool's input schema reads in a review, for web and the phone to draw alike:
// each tool's title, name, full description, every argument with every nested description, and
// whether it only reads. Nothing is cut or folded away, because the owner approves exactly this
// for sessions to use without asking.
import { msg } from "gt-i18n";

export type FwaiSchemaNode = Readonly<Record<string, unknown>>;

export const isFwaiSchemaNode = (value: unknown): value is FwaiSchemaNode =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const fwaiSchemaBranches = (node: FwaiSchemaNode): ReadonlyArray<FwaiSchemaNode> =>
  [node.anyOf, node.oneOf].flatMap((list) =>
    Array.isArray(list) ? list.filter(isFwaiSchemaNode) : [],
  );

/** A short type expression: `string`, `"low" | "high"`, `object[]`. JSON type names stay English. */
export function fwaiSchemaTypeText(node: FwaiSchemaNode): string {
  if (Object.hasOwn(node, "const")) return JSON.stringify(node.const);
  if (Array.isArray(node.enum)) return node.enum.map((value) => JSON.stringify(value)).join(" | ");
  const branches = fwaiSchemaBranches(node);
  if (branches.length > 0) return branches.map(fwaiSchemaTypeText).join(" | ");
  if (node.type === "array") {
    const item = isFwaiSchemaNode(node.items) ? fwaiSchemaTypeText(node.items) : "any";
    return item.includes(" | ") ? `(${item})[]` : `${item}[]`;
  }
  return typeof node.type === "string" ? node.type : "any";
}

export const fwaiSchemaProperties = (
  node: FwaiSchemaNode,
): ReadonlyArray<readonly [string, FwaiSchemaNode]> =>
  isFwaiSchemaNode(node.properties)
    ? Object.entries(node.properties).flatMap(([name, child]) =>
        isFwaiSchemaNode(child) ? [[name, child] as const] : [],
      )
    : [];

export const fwaiSchemaDescription = (node: FwaiSchemaNode): string | null =>
  typeof node.description === "string" && node.description !== "" ? node.description : null;

export const fwaiSchemaHasConst = (node: FwaiSchemaNode) => Object.hasOwn(node, "const");
export const fwaiSchemaEnum = (node: FwaiSchemaNode) =>
  Array.isArray(node.enum) ? node.enum : null;

export const fwaiSchemaRequired = (node: FwaiSchemaNode): ReadonlyArray<unknown> =>
  Array.isArray(node.required) ? node.required : [];

/** Names `required` lists that `properties` does not define. */
export const fwaiSchemaUnlistedRequired = (node: FwaiSchemaNode): ReadonlyArray<string> => {
  const names = new Set(fwaiSchemaProperties(node).map(([name]) => name));
  return fwaiSchemaRequired(node).filter(
    (name): name is string => typeof name === "string" && !names.has(name),
  );
};

export interface FwaiSchemaTypeCoverage {
  readonly const: boolean;
  readonly enum: boolean;
  readonly branches: boolean;
  readonly items: boolean;
}

export const FWAI_SCHEMA_NOTHING_COVERED: FwaiSchemaTypeCoverage = {
  const: false,
  enum: false,
  branches: false,
  items: false,
};

/** Which keywords `fwaiSchemaTypeText` already prints for a node; the rest is shown as detail. */
export function fwaiSchemaCoveredByType(node: FwaiSchemaNode): FwaiSchemaTypeCoverage {
  const isConst = fwaiSchemaHasConst(node);
  const isEnum = !isConst && fwaiSchemaEnum(node) !== null;
  const branches = !isConst && !isEnum && fwaiSchemaBranches(node).length > 0;
  return {
    const: isConst,
    enum: isEnum,
    branches,
    items: !isConst && !isEnum && !branches && node.type === "array",
  };
}

// Every text-bearing keyword the contract's safe schema allows (description, property and
// required names, const, enum, items, anyOf/oneOf) must reach the owner at every level, the top
// level included, because approving sends `reviewedTools`.
export function fwaiSchemaHasInner(node: FwaiSchemaNode, covered: FwaiSchemaTypeCoverage): boolean {
  return (
    fwaiSchemaProperties(node).length > 0 ||
    fwaiSchemaUnlistedRequired(node).length > 0 ||
    (fwaiSchemaHasConst(node) && !covered.const) ||
    (fwaiSchemaEnum(node) !== null && !covered.enum) ||
    fwaiSchemaBranches(node).some((branch) => !covered.branches || fwaiSchemaHasDetail(branch)) ||
    (isFwaiSchemaNode(node.items) && (!covered.items || fwaiSchemaHasDetail(node.items)))
  );
}

/** Whether a node whose type text is already shown has anything more to show. */
export const fwaiSchemaHasDetail = (node: FwaiSchemaNode): boolean =>
  fwaiSchemaDescription(node) !== null || fwaiSchemaHasInner(node, fwaiSchemaCoveredByType(node));

/** The phone's words for a tool in a review; web draws the same with markup of its own. */
export const FWAI_PLUGIN_TOOL_COPY = {
  readOnly: msg("Only reads"),
  changesData: msg("Can change data"),
  added: msg({ context: "badge, a tool an update adds" })`New`,
  changed: msg({ context: "badge, a tool an update changes" })`Changed`,
  arguments: msg({ context: "heading, the inputs a tool takes" })`Arguments`,
  noArguments: msg("No arguments"),
  required: msg({ context: "a tool argument that must be given" })`required`,
  unlistedRequired: (names: string) => msg`Required but not listed: ${{ names }}`,
  mustBe: (value: string) => msg`Must be ${{ value }}`,
  oneOf: (values: string) => msg`One of ${{ values }}`,
  eachItemIs: (description: string) => msg`Each item: ${{ description }}`,
  eachItemType: (type: string) => msg`Each item ${{ type }}`,
  form: (form: number) => msg`Form ${{ form }}`,
};
