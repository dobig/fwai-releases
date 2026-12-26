// fwai: a plugin's tools as the owner reviews them: each tool's title, name, full description,
// every argument with every nested description, and whether it only reads. Nothing is cut or
// folded away, because the owner approves exactly this for sessions to use without asking.
import type { FwaiPluginTool } from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";

import { Badge } from "../../components/ui/badge";

type SchemaNode = Readonly<Record<string, unknown>>;

const isNode = (value: unknown): value is SchemaNode =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const branchesOf = (node: SchemaNode): ReadonlyArray<SchemaNode> =>
  [node.anyOf, node.oneOf].flatMap((list) => (Array.isArray(list) ? list.filter(isNode) : []));

/** A short type expression: `string`, `"low" | "high"`, `object[]`. JSON type names stay English. */
function typeText(node: SchemaNode): string {
  if (Object.hasOwn(node, "const")) return JSON.stringify(node.const);
  if (Array.isArray(node.enum)) return node.enum.map((value) => JSON.stringify(value)).join(" | ");
  const branches = branchesOf(node);
  if (branches.length > 0) return branches.map(typeText).join(" | ");
  if (node.type === "array") {
    const item = isNode(node.items) ? typeText(node.items) : "any";
    return item.includes(" | ") ? `(${item})[]` : `${item}[]`;
  }
  return typeof node.type === "string" ? node.type : "any";
}

const propertiesOf = (node: SchemaNode): ReadonlyArray<readonly [string, SchemaNode]> =>
  isNode(node.properties)
    ? Object.entries(node.properties).flatMap(([name, child]) =>
        isNode(child) ? [[name, child] as const] : [],
      )
    : [];

const descriptionOf = (node: SchemaNode) =>
  typeof node.description === "string" && node.description !== "" ? node.description : null;

const hasConst = (node: SchemaNode) => Object.hasOwn(node, "const");
const enumOf = (node: SchemaNode) => (Array.isArray(node.enum) ? node.enum : null);

const unlistedRequiredOf = (node: SchemaNode): ReadonlyArray<string> => {
  const names = new Set(propertiesOf(node).map(([name]) => name));
  return Array.isArray(node.required)
    ? node.required.filter((name): name is string => typeof name === "string" && !names.has(name))
    : [];
};

interface TypeCoverage {
  readonly const: boolean;
  readonly enum: boolean;
  readonly branches: boolean;
  readonly items: boolean;
}

const NOTHING_COVERED: TypeCoverage = { const: false, enum: false, branches: false, items: false };

/** Which keywords `typeText` already prints for a node; the rest is rendered as detail. */
function coveredByType(node: SchemaNode): TypeCoverage {
  const isConst = hasConst(node);
  const isEnum = !isConst && enumOf(node) !== null;
  const branches = !isConst && !isEnum && branchesOf(node).length > 0;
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
function hasInner(node: SchemaNode, covered: TypeCoverage): boolean {
  return (
    propertiesOf(node).length > 0 ||
    unlistedRequiredOf(node).length > 0 ||
    (hasConst(node) && !covered.const) ||
    (enumOf(node) !== null && !covered.enum) ||
    branchesOf(node).some((branch) => !covered.branches || hasDetail(branch)) ||
    (isNode(node.items) && (!covered.items || hasDetail(node.items)))
  );
}

/** Whether a node whose type text is already shown has anything more to show. */
const hasDetail = (node: SchemaNode): boolean =>
  descriptionOf(node) !== null || hasInner(node, coveredByType(node));

const detailText = "whitespace-pre-wrap break-words text-muted-foreground text-xs";
const valueCode = "break-all font-mono";

/**
 * What lies inside an argument: its object fields, its items, its alternative forms, and any
 * value or name its type text does not show. The root's type text is never shown.
 */
function SchemaDetail(props: { readonly node: SchemaNode; readonly root?: boolean }) {
  const { node } = props;
  const root = props.root === true;
  const covered = root ? NOTHING_COVERED : coveredByType(node);
  const items = isNode(node.items) ? node.items : null;
  const itemDescription = items === null ? null : descriptionOf(items);
  const forms = branchesOf(node)
    .map((branch, index) => ({ branch, form: index + 1 }))
    .filter(({ branch }) => !covered.branches || hasDetail(branch));
  const properties = propertiesOf(node);
  const unlistedRequired = unlistedRequiredOf(node);
  const values = enumOf(node);
  return (
    <>
      {properties.length > 0 ? (
        <div className={root ? undefined : "mt-1.5 border-l pl-3"}>
          <SchemaFields node={node} />
        </div>
      ) : null}
      {unlistedRequired.length > 0 ||
      (hasConst(node) && !covered.const) ||
      (values !== null && !covered.enum) ? (
        <div className={root ? "mt-1.5 space-y-1.5" : "mt-1.5 space-y-1.5 border-l pl-3"}>
          {unlistedRequired.length > 0 ? (
            <p className="text-muted-foreground text-xs">
              <T>
                Required but not listed:{" "}
                <Var>
                  <code className={valueCode}>{unlistedRequired.join(", ")}</code>
                </Var>
              </T>
            </p>
          ) : null}
          {hasConst(node) && !covered.const ? (
            <p className="text-muted-foreground text-xs">
              <T>
                Must be{" "}
                <Var>
                  <code className={valueCode}>{JSON.stringify(node.const)}</code>
                </Var>
              </T>
            </p>
          ) : null}
          {values !== null && !covered.enum ? (
            <p className="text-muted-foreground text-xs">
              <T>
                One of{" "}
                <Var>
                  <code className={valueCode}>
                    {values.map((value) => JSON.stringify(value)).join(" | ")}
                  </code>
                </Var>
              </T>
            </p>
          ) : null}
        </div>
      ) : null}
      {items !== null && covered.items && hasDetail(items) ? (
        <div className="mt-1.5 border-l pl-3">
          {itemDescription !== null ? (
            <p className={detailText}>
              <T>
                Each item: <Var>{itemDescription}</Var>
              </T>
            </p>
          ) : null}
          <SchemaDetail node={items} />
        </div>
      ) : null}
      {items !== null && !covered.items ? (
        <div className="mt-1.5 border-l pl-3">
          <p className="text-muted-foreground text-xs">
            <T>
              Each item{" "}
              <Var>
                <code className={valueCode}>{typeText(items)}</code>
              </Var>
            </T>
          </p>
          {itemDescription !== null ? <p className={detailText}>{itemDescription}</p> : null}
          <SchemaDetail node={items} />
        </div>
      ) : null}
      {forms.map(({ branch, form }) => {
        const description = descriptionOf(branch);
        return (
          <div key={form} className="mt-1.5 border-l pl-3">
            <p className="text-muted-foreground text-xs">
              <T>
                Form <Var>{form}</Var>
              </T>{" "}
              <code className={valueCode}>{typeText(branch)}</code>
            </p>
            {description !== null ? <p className={detailText}>{description}</p> : null}
            <SchemaDetail node={branch} />
          </div>
        );
      })}
    </>
  );
}

function SchemaFields(props: { readonly node: SchemaNode }) {
  const gt = useGT();
  const required = Array.isArray(props.node.required) ? props.node.required : [];
  return (
    <ul className="space-y-1.5">
      {propertiesOf(props.node).map(([name, child]) => {
        const description = descriptionOf(child);
        return (
          <li key={name}>
            <p className="flex flex-wrap items-baseline gap-x-2 text-xs">
              <code className="break-all font-mono text-foreground">{name}</code>
              <code className="break-all font-mono text-muted-foreground">{typeText(child)}</code>
              {required.includes(name) ? (
                <span className="text-muted-foreground">
                  {gt({ context: "a tool argument that must be given" })`required`}
                </span>
              ) : null}
            </p>
            {description !== null ? <p className={detailText}>{description}</p> : null}
            <SchemaDetail node={child} />
          </li>
        );
      })}
    </ul>
  );
}

interface FwaiPluginToolMarks {
  readonly added: ReadonlyArray<string>;
  readonly changed: ReadonlyArray<string>;
}

function ToolCard(props: { readonly tool: FwaiPluginTool; readonly marks?: FwaiPluginToolMarks }) {
  const gt = useGT();
  const { tool, marks } = props;
  const schema = tool.inputSchema;
  const schemaDescription = descriptionOf(schema);
  const hasArguments = hasInner(schema, NOTHING_COVERED);
  return (
    <li className="space-y-2 rounded-lg border p-3" data-testid="fwai-plugin-tool">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        {tool.title !== undefined ? (
          <>
            <span className="break-words font-medium text-sm">{tool.title}</span>
            <code className="break-all font-mono text-muted-foreground text-xs">{tool.name}</code>
          </>
        ) : (
          <code className="break-all font-medium font-mono text-sm">{tool.name}</code>
        )}
        <Badge variant={tool.readOnly === true ? "secondary" : "outline"} size="sm">
          {tool.readOnly === true ? <T>Only reads</T> : <T>Can change data</T>}
        </Badge>
        {marks?.added.includes(tool.name) ? (
          <Badge variant="warning" size="sm">
            {gt({ context: "badge, a tool an update adds" })`New`}
          </Badge>
        ) : marks?.changed.includes(tool.name) ? (
          <Badge variant="warning" size="sm">
            {gt({ context: "badge, a tool an update changes" })`Changed`}
          </Badge>
        ) : null}
      </div>
      <p className="whitespace-pre-wrap break-words text-sm">{tool.description}</p>
      {schemaDescription !== null ? <p className={detailText}>{schemaDescription}</p> : null}
      {hasArguments ? (
        <div className="space-y-1.5">
          <p className="text-muted-foreground text-xs">
            {gt({ context: "heading, the inputs a tool takes" })`Arguments`}
          </p>
          <SchemaDetail node={schema} root />
        </div>
      ) : (
        <p className="text-muted-foreground text-xs">
          <T>No arguments</T>
        </p>
      )}
    </li>
  );
}

export function FwaiPluginToolList(props: {
  readonly tools: ReadonlyArray<FwaiPluginTool>;
  readonly marks?: FwaiPluginToolMarks;
}) {
  return (
    <ul className="space-y-2" data-testid="fwai-plugin-tools">
      {props.tools.map((tool) => (
        <ToolCard key={tool.name} tool={tool} {...(props.marks ? { marks: props.marks } : {})} />
      ))}
    </ul>
  );
}
