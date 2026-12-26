// fwai: what the owner approves before a plugin revision runs: every permission and outside
// domain it asks for, what those let it do with threads and the model, every tool it gives
// sessions, the agent guide in full, and for an update what changed and what to do with stored
// data the new revision rejects.
import type {
  FwaiPluginIncompatibleKvAction,
  FwaiPluginInspection,
  FwaiPluginPermission,
} from "@t3tools/contracts";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { TriangleAlertIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../components/ui/dialog";
import { Radio, RadioGroup } from "../../components/ui/radio-group";
import { FwaiPluginToolList } from "./FwaiPluginToolList";

const FWAI_PLUGIN_PERMISSION_LABELS = {
  "environment:read": msg("Read this environment's name and project names"),
  "threads:read": msg("Read your threads and their messages, and open a thread"),
  "threads:write": msg("Start threads and send messages, after you confirm each one"),
  "model:generate": msg("Generate text with this environment's model"),
  "storage:kv": msg("Keep its own data on this environment"),
} satisfies Record<FwaiPluginPermission, string>;

const CSP_LABELS = {
  connectDomains: msg("Connects to"),
  resourceDomains: msg("Loads scripts, styles and media from"),
  frameDomains: msg("Embeds pages from"),
  baseUriDomains: msg("Uses as base URL"),
} as const;

export interface FwaiPluginReviewApproval {
  readonly incompatibleKvAction?: FwaiPluginIncompatibleKvAction;
  readonly expectedKvSeq?: number;
  /** Sent only when the dialog showed the revision's tools; the server refuses tools without it. */
  readonly reviewedTools?: true;
}

function Section(props: { readonly title: ReactNode; readonly children: ReactNode }) {
  return (
    <section className="space-y-1.5">
      <h3 className="font-medium text-foreground text-sm">{props.title}</h3>
      {props.children}
    </section>
  );
}

function Warning(props: { readonly children: ReactNode }) {
  return (
    <p className="flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/8 px-3 py-2 text-foreground text-xs">
      <TriangleAlertIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-warning" />
      <span>{props.children}</span>
    </p>
  );
}

const textBlock =
  "max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg border bg-muted/40 p-3 font-mono text-xs";

export function FwaiPluginReviewDialog(props: {
  readonly inspection: FwaiPluginInspection;
  readonly busy: boolean;
  readonly onCancel: () => void;
  readonly onApprove: (approval: FwaiPluginReviewApproval) => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const { inspection } = props;
  const { manifest } = inspection;
  const update = inspection.existingPlugin?.activeRevision != null;
  const [kvAction, setKvAction] = useState<FwaiPluginIncompatibleKvAction>("keep");
  const permissions = manifest.permissions;
  const reads = permissions.includes("threads:read");
  const generates = permissions.includes("model:generate");
  const csp = manifest.csp ?? {};
  const domains = (Object.keys(CSP_LABELS) as Array<keyof typeof CSP_LABELS>).flatMap((kind) => {
    const list = csp[kind] ?? [];
    return list.length === 0 ? [] : [{ kind, list }];
  });
  const kvDiff = inspection.kvSchemaDiff;
  const kvChanged = kvDiff.added.length + kvDiff.removed.length + kvDiff.changed.length > 0;
  const incompatible = inspection.incompatibleKvKeys;
  const canDelete = inspection.inspectedKvSeq !== null;
  const tools = manifest.tools ?? [];
  const toolsDiff = update ? inspection.toolsDiff : undefined;
  const removedTools = (toolsDiff?.removed ?? []).map((name) => {
    const title = inspection.existingPlugin?.manifest?.tools?.find(
      (tool) => tool.name === name,
    )?.title;
    return title === undefined ? name : `${title} (${name})`;
  });
  const toolDomains = manifest.toolDomains ?? [];
  const toolDomainsDiff = update ? inspection.toolDomainsDiff : undefined;
  const toolsShown = tools.length > 0;

  const approve = () => {
    const reviewed = toolsShown ? ({ reviewedTools: true } as const) : {};
    if (incompatible.length === 0) return props.onApprove(reviewed);
    if (kvAction === "delete_incompatible" && inspection.inspectedKvSeq !== null) {
      return props.onApprove({
        incompatibleKvAction: "delete_incompatible",
        expectedKvSeq: inspection.inspectedKvSeq,
        ...reviewed,
      });
    }
    return props.onApprove({ incompatibleKvAction: "keep", ...reviewed });
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onCancel();
      }}
    >
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>
            {update ? (
              <T>
                Update <Var>{manifest.name}</Var> to <Var>{manifest.version}</Var>?
              </T>
            ) : (
              <T>
                Install <Var>{manifest.name}</Var> <Var>{manifest.version}</Var>?
              </T>
            )}
          </DialogTitle>
          {manifest.description ? (
            <DialogDescription>{manifest.description}</DialogDescription>
          ) : null}
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-5">
            <Section title={<T>Permissions</T>}>
              {permissions.length === 0 ? (
                <p className="text-muted-foreground text-sm">
                  <T>No permissions requested</T>
                </p>
              ) : (
                <ul className="space-y-1 text-sm" data-testid="fwai-plugin-review-permissions">
                  {permissions.map((permission) => (
                    <li key={permission} className="flex items-center gap-2">
                      <span>{m(FWAI_PLUGIN_PERMISSION_LABELS[permission])}</span>
                      {update && inspection.permissionDiff.added.includes(permission) ? (
                        <Badge variant="warning" size="sm">
                          {gt({ context: "badge, a permission an update adds" })`New`}
                        </Badge>
                      ) : null}
                    </li>
                  ))}
                </ul>
              )}
              {update && inspection.permissionDiff.removed.length > 0 ? (
                <p className="text-muted-foreground text-xs">
                  <T>
                    No longer asks to:{" "}
                    <Var>
                      {inspection.permissionDiff.removed
                        .map((permission) => m(FWAI_PLUGIN_PERMISSION_LABELS[permission]))
                        .join("; ")}
                    </Var>
                  </T>
                </p>
              ) : null}
              {reads ? (
                <Warning>
                  <T>It can read what your threads say and pass it to any domain it can reach.</T>
                </Warning>
              ) : null}
              {generates ? (
                <Warning>
                  <T>
                    It runs prompts on this environment's text generation model (through the gateway
                    when gateway routing is on), which uses your model quota.
                  </T>
                </Warning>
              ) : null}
              {reads && generates ? (
                <Warning>
                  <T>It can send what it reads from your threads to that model's provider.</T>
                </Warning>
              ) : null}
            </Section>

            {toolsShown || removedTools.length > 0 ? (
              <Section title={<T>Tools for your sessions</T>}>
                {toolsShown ? (
                  <p className="text-muted-foreground text-xs">
                    <T>Once approved, your sessions use these without asking.</T>
                  </p>
                ) : null}
                {toolsShown && toolsDiff?.codeChanged ? (
                  <Warning>
                    <T>The tools' code changed.</T>
                  </Warning>
                ) : null}
                {toolsShown ? (
                  <FwaiPluginToolList tools={tools} {...(toolsDiff ? { marks: toolsDiff } : {})} />
                ) : null}
                {removedTools.length > 0 ? (
                  <p className="break-words text-muted-foreground text-xs">
                    <T>
                      Removed tools: <Var>{removedTools.join(", ")}</Var>
                    </T>
                  </p>
                ) : null}
              </Section>
            ) : null}

            <Section title={<T>Network</T>}>
              {domains.length === 0 && toolDomains.length === 0 ? (
                <p className="text-muted-foreground text-sm">
                  <T>Requests no outside HTTP or WebSocket domains</T>
                </p>
              ) : (
                <dl className="space-y-1 text-sm" data-testid="fwai-plugin-review-domains">
                  {domains.map(({ kind, list }) => (
                    <div key={kind}>
                      <dt className="text-muted-foreground text-xs">{m(CSP_LABELS[kind])}</dt>
                      <dd className="break-all font-mono text-xs">{list.join(" ")}</dd>
                    </div>
                  ))}
                  {toolDomains.length > 0 ? (
                    <div data-testid="fwai-plugin-review-tool-domains">
                      <dt className="text-muted-foreground text-xs">
                        <T>Its tools connect to</T>
                      </dt>
                      <dd className="flex flex-wrap gap-x-2 gap-y-0.5 text-xs">
                        {toolDomains.map((domain) => (
                          <span key={domain} className="inline-flex min-w-0 items-center gap-1">
                            <span className="break-all font-mono">{domain}</span>
                            {toolDomainsDiff?.added.includes(domain) ? (
                              <Badge variant="warning" size="sm">
                                {gt({ context: "badge, a domain an update adds" })`New`}
                              </Badge>
                            ) : null}
                          </span>
                        ))}
                      </dd>
                    </div>
                  ) : null}
                </dl>
              )}
              {toolDomainsDiff !== undefined && toolDomainsDiff.removed.length > 0 ? (
                <p className="break-all text-muted-foreground text-xs">
                  <T>
                    Its tools no longer connect to: <Var>{toolDomainsDiff.removed.join(" ")}</Var>
                  </T>
                </p>
              ) : null}
              {toolDomains.length > 0 && permissions.includes("storage:kv") ? (
                <Warning>
                  <T>
                    Its tools can read the data it keeps on this environment and send it to these
                    domains.
                  </T>
                </Warning>
              ) : null}
            </Section>

            {manifest.agentGuide !== undefined || inspection.agentGuideDiff.changed ? (
              <Section title={<T>Shown to your session agents</T>}>
                {update && inspection.agentGuideDiff.changed ? (
                  <div className="grid gap-2">
                    <p className="text-muted-foreground text-xs">
                      {gt({ context: "the agent guide before an update" })`Before`}
                    </p>
                    <pre className={textBlock}>{inspection.agentGuideDiff.before ?? ""}</pre>
                    <p className="text-muted-foreground text-xs">
                      {gt({ context: "the agent guide after an update" })`After`}
                    </p>
                    <pre className={textBlock} data-testid="fwai-plugin-review-agent-guide">
                      {inspection.agentGuideDiff.after ?? ""}
                    </pre>
                  </div>
                ) : (
                  <pre className={textBlock} data-testid="fwai-plugin-review-agent-guide">
                    {manifest.agentGuide}
                  </pre>
                )}
              </Section>
            ) : null}

            {update && kvChanged ? (
              <Section title={<T>Stored data keys</T>}>
                <ul className="space-y-0.5 font-mono text-xs">
                  {kvDiff.added.map((key) => (
                    <li key={`+${key}`}>+ {key}</li>
                  ))}
                  {kvDiff.removed.map((key) => (
                    <li key={`-${key}`}>− {key}</li>
                  ))}
                  {kvDiff.changed.map((key) => (
                    <li key={`~${key}`}>~ {key}</li>
                  ))}
                </ul>
              </Section>
            ) : null}

            {incompatible.length > 0 ? (
              <Section title={<T>Data this version does not accept</T>}>
                <p className="break-all font-mono text-xs">{incompatible.join(", ")}</p>
                <RadioGroup
                  value={kvAction}
                  onValueChange={(value) => setKvAction(value as FwaiPluginIncompatibleKvAction)}
                >
                  <label className="flex items-center gap-2 text-sm">
                    <Radio value="keep" />
                    <T>Keep the existing data and approve</T>
                  </label>
                  <label className="flex items-center gap-2 text-sm">
                    <Radio value="delete_incompatible" disabled={!canDelete} />
                    <T>Delete these keys and approve</T>
                  </label>
                </RadioGroup>
              </Section>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" />}>
            <T>Cancel</T>
          </DialogClose>
          <Button disabled={props.busy} onClick={approve}>
            {update ? <T>Approve update</T> : gt({ context: "button, installs a plugin" })`Install`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
