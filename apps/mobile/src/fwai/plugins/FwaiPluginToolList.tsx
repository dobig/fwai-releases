// fwai: a plugin's tools in the phone's review, as web shows them: each tool's title, name, full
// description, every argument with every nested description, and whether it only reads. Nothing
// is cut or folded away, because approving lets sessions use exactly this without asking.
import {
  FWAI_PLUGIN_TOOL_COPY as COPY,
  FWAI_SCHEMA_NOTHING_COVERED,
  type FwaiSchemaNode,
  fwaiSchemaBranches,
  fwaiSchemaCoveredByType,
  fwaiSchemaDescription,
  fwaiSchemaEnum,
  fwaiSchemaHasConst,
  fwaiSchemaHasDetail,
  fwaiSchemaHasInner,
  fwaiSchemaProperties,
  fwaiSchemaRequired,
  fwaiSchemaTypeText,
  fwaiSchemaUnlistedRequired,
  isFwaiSchemaNode,
} from "@t3tools/client-runtime/fwai/plugins/toolSchema";
import type { FwaiPluginTool } from "@t3tools/contracts";
import { useMessages } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";

const DETAIL = "font-sans text-xs leading-[18px] text-foreground-muted";
const CODE = "font-mono text-xs leading-[18px]";
const NESTED = "mt-1.5 gap-1.5 border-l border-border pl-3";

export function FwaiPluginBadge(props: {
  readonly label: string;
  readonly tone?: "warning" | "muted";
}) {
  return (
    <View
      className={cn(
        "rounded-full px-2 py-0.5",
        props.tone === "muted" ? "bg-subtle-strong" : "bg-warning/20",
      )}
    >
      <Text
        className={cn(
          "font-t3-medium text-2xs",
          props.tone === "muted" ? "text-foreground-secondary" : "text-warning-foreground",
        )}
      >
        {props.label}
      </Text>
    </View>
  );
}

function SchemaDetail(props: { readonly node: FwaiSchemaNode; readonly root?: boolean }) {
  const m = useMessages();
  const { node } = props;
  const root = props.root === true;
  const covered = root ? FWAI_SCHEMA_NOTHING_COVERED : fwaiSchemaCoveredByType(node);
  const items = isFwaiSchemaNode(node.items) ? node.items : null;
  const itemDescription = items === null ? null : fwaiSchemaDescription(items);
  const forms = fwaiSchemaBranches(node)
    .map((branch, index) => ({ branch, form: index + 1 }))
    .filter(({ branch }) => !covered.branches || fwaiSchemaHasDetail(branch));
  const properties = fwaiSchemaProperties(node);
  const unlistedRequired = fwaiSchemaUnlistedRequired(node);
  const values = fwaiSchemaEnum(node);
  const showConst = fwaiSchemaHasConst(node) && !covered.const;
  const showEnum = values !== null && !covered.enum;
  return (
    <>
      {properties.length > 0 ? (
        <View className={root ? "gap-1.5" : NESTED}>
          <SchemaFields node={node} />
        </View>
      ) : null}
      {unlistedRequired.length > 0 || showConst || showEnum ? (
        <View className={root ? "mt-1.5 gap-1.5" : NESTED}>
          {unlistedRequired.length > 0 ? (
            <Text selectable className={DETAIL}>
              {m(COPY.unlistedRequired(unlistedRequired.join(", ")))}
            </Text>
          ) : null}
          {showConst ? (
            <Text selectable className={DETAIL}>
              {m(COPY.mustBe(JSON.stringify(node.const)))}
            </Text>
          ) : null}
          {showEnum ? (
            <Text selectable className={DETAIL}>
              {m(COPY.oneOf(values.map((value) => JSON.stringify(value)).join(" | ")))}
            </Text>
          ) : null}
        </View>
      ) : null}
      {items !== null && covered.items && fwaiSchemaHasDetail(items) ? (
        <View className={NESTED}>
          {itemDescription !== null ? (
            <Text selectable className={DETAIL}>
              {m(COPY.eachItemIs(itemDescription))}
            </Text>
          ) : null}
          <SchemaDetail node={items} />
        </View>
      ) : null}
      {items !== null && !covered.items ? (
        <View className={NESTED}>
          <Text selectable className={DETAIL}>
            {m(COPY.eachItemType(fwaiSchemaTypeText(items)))}
          </Text>
          {itemDescription !== null ? (
            <Text selectable className={DETAIL}>
              {itemDescription}
            </Text>
          ) : null}
          <SchemaDetail node={items} />
        </View>
      ) : null}
      {forms.map(({ branch, form }) => {
        const description = fwaiSchemaDescription(branch);
        return (
          <View key={form} className={NESTED}>
            <Text selectable className={DETAIL}>
              {m(COPY.form(form))}{" "}
              <Text className={cn(CODE, "text-foreground-muted")}>
                {fwaiSchemaTypeText(branch)}
              </Text>
            </Text>
            {description !== null ? (
              <Text selectable className={DETAIL}>
                {description}
              </Text>
            ) : null}
            <SchemaDetail node={branch} />
          </View>
        );
      })}
    </>
  );
}

function SchemaFields(props: { readonly node: FwaiSchemaNode }) {
  const m = useMessages();
  const required = fwaiSchemaRequired(props.node);
  return fwaiSchemaProperties(props.node).map(([name, child]) => {
    const description = fwaiSchemaDescription(child);
    return (
      <View key={name}>
        <Text selectable className={CODE}>
          <Text className="text-foreground">{name}</Text>
          {"  "}
          <Text className="text-foreground-muted">{fwaiSchemaTypeText(child)}</Text>
          {required.includes(name) ? (
            <Text className="font-sans text-foreground-muted">{`  ${m(COPY.required)}`}</Text>
          ) : null}
        </Text>
        {description !== null ? (
          <Text selectable className={DETAIL}>
            {description}
          </Text>
        ) : null}
        <SchemaDetail node={child} />
      </View>
    );
  });
}

export interface FwaiPluginToolMarks {
  readonly added: ReadonlyArray<string>;
  readonly changed: ReadonlyArray<string>;
}

function ToolCard(props: {
  readonly tool: FwaiPluginTool;
  readonly marks: FwaiPluginToolMarks | null;
}) {
  const m = useMessages();
  const { tool, marks } = props;
  const schema = tool.inputSchema;
  const schemaDescription = fwaiSchemaDescription(schema);
  const hasArguments = fwaiSchemaHasInner(schema, FWAI_SCHEMA_NOTHING_COVERED);
  return (
    <View className="gap-2 rounded-2xl border border-border bg-card p-3">
      <View className="flex-row flex-wrap items-center gap-x-2 gap-y-1">
        {tool.title !== undefined ? (
          <>
            <Text selectable className="font-t3-medium text-sm text-foreground">
              {tool.title}
            </Text>
            <Text selectable className={cn(CODE, "text-foreground-muted")}>
              {tool.name}
            </Text>
          </>
        ) : (
          <Text selectable className="font-mono font-t3-medium text-sm text-foreground">
            {tool.name}
          </Text>
        )}
        <FwaiPluginBadge
          tone={tool.readOnly === true ? "muted" : "warning"}
          label={tool.readOnly === true ? m(COPY.readOnly) : m(COPY.changesData)}
        />
        {marks?.added.includes(tool.name) ? (
          <FwaiPluginBadge label={m(COPY.added)} />
        ) : marks?.changed.includes(tool.name) ? (
          <FwaiPluginBadge label={m(COPY.changed)} />
        ) : null}
      </View>
      <Text selectable className="font-sans text-sm leading-5 text-foreground">
        {tool.description}
      </Text>
      {schemaDescription !== null ? (
        <Text selectable className={DETAIL}>
          {schemaDescription}
        </Text>
      ) : null}
      {hasArguments ? (
        <View className="gap-1.5">
          <Text className={DETAIL}>{m(COPY.arguments)}</Text>
          <SchemaDetail node={schema} root />
        </View>
      ) : (
        <Text className={DETAIL}>{m(COPY.noArguments)}</Text>
      )}
    </View>
  );
}

export function FwaiPluginToolList(props: {
  readonly tools: ReadonlyArray<FwaiPluginTool>;
  readonly marks: FwaiPluginToolMarks | null;
}) {
  return (
    <View className="gap-2">
      {props.tools.map((tool) => (
        <ToolCard key={tool.name} tool={tool} marks={props.marks} />
      ))}
    </View>
  );
}
