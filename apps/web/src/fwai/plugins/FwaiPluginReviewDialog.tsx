// fwai: the review dialog before a plugin revision runs. What it shows and what approving sends
// come from client-runtime's `fwaiPluginReview`, shared with the phone; this file only draws it.
import {
  FWAI_PLUGIN_CSP_LABELS,
  FWAI_PLUGIN_PERMISSION_LABELS,
  FWAI_PLUGIN_REVIEW_COPY as COPY,
  type FwaiPluginReviewApproval,
  fwaiPluginRemovedPermissionsText,
  fwaiPluginReview,
  fwaiPluginReviewApproval,
  fwaiPluginReviewTitle,
} from "@t3tools/client-runtime/fwai/plugins/review";
import type { FwaiPluginIncompatibleKvAction, FwaiPluginInspection } from "@t3tools/contracts";
import { useMessages } from "gt-react";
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

export type { FwaiPluginReviewApproval };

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
  const { inspection } = props;
  const review = fwaiPluginReview(inspection);
  const [kvAction, setKvAction] = useState<FwaiPluginIncompatibleKvAction>("keep");
  const toolsShown = review.tools.length > 0;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onCancel();
      }}
    >
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>{fwaiPluginReviewTitle(review, m)}</DialogTitle>
          {review.description !== null ? (
            <DialogDescription>{review.description}</DialogDescription>
          ) : null}
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-5">
            <Section title={m(COPY.permissions)}>
              {review.permissions.length === 0 ? (
                <p className="text-muted-foreground text-sm">{m(COPY.noPermissions)}</p>
              ) : (
                <ul className="space-y-1 text-sm" data-testid="fwai-plugin-review-permissions">
                  {review.permissions.map(({ permission, added }) => (
                    <li key={permission} className="flex items-center gap-2">
                      <span>{m(FWAI_PLUGIN_PERMISSION_LABELS[permission])}</span>
                      {added ? (
                        <Badge variant="warning" size="sm">
                          {m(COPY.newPermission)}
                        </Badge>
                      ) : null}
                    </li>
                  ))}
                </ul>
              )}
              {review.removedPermissions.length > 0 ? (
                <p className="text-muted-foreground text-xs">
                  {fwaiPluginRemovedPermissionsText(review, m)}
                </p>
              ) : null}
              {review.readsThreads ? <Warning>{m(COPY.readsThreads)}</Warning> : null}
              {review.usesModel ? <Warning>{m(COPY.usesModel)}</Warning> : null}
              {review.readsThreads && review.usesModel ? (
                <Warning>{m(COPY.sendsThreadsToModel)}</Warning>
              ) : null}
            </Section>

            {toolsShown || review.removedTools.length > 0 ? (
              <Section title={m(COPY.tools)}>
                {toolsShown ? (
                  <p className="text-muted-foreground text-xs">{m(COPY.toolsRunWithoutAsking)}</p>
                ) : null}
                {review.toolsCodeChanged ? <Warning>{m(COPY.toolsCodeChanged)}</Warning> : null}
                {toolsShown ? (
                  <FwaiPluginToolList
                    tools={review.tools}
                    {...(review.toolMarks ? { marks: review.toolMarks } : {})}
                  />
                ) : null}
                {review.removedTools.length > 0 ? (
                  <p className="break-words text-muted-foreground text-xs">
                    {m(COPY.removedTools(review.removedTools.join(", ")))}
                  </p>
                ) : null}
              </Section>
            ) : null}

            <Section title={m(COPY.network)}>
              {review.cspDomains.length === 0 && review.toolDomains.length === 0 ? (
                <p className="text-muted-foreground text-sm">{m(COPY.noDomains)}</p>
              ) : (
                <dl className="space-y-1 text-sm" data-testid="fwai-plugin-review-domains">
                  {review.cspDomains.map(({ kind, list }) => (
                    <div key={kind}>
                      <dt className="text-muted-foreground text-xs">
                        {m(FWAI_PLUGIN_CSP_LABELS[kind])}
                      </dt>
                      <dd className="break-all font-mono text-xs">{list.join(" ")}</dd>
                    </div>
                  ))}
                  {review.toolDomains.length > 0 ? (
                    <div data-testid="fwai-plugin-review-tool-domains">
                      <dt className="text-muted-foreground text-xs">{m(COPY.toolDomains)}</dt>
                      <dd className="flex flex-wrap gap-x-2 gap-y-0.5 text-xs">
                        {review.toolDomains.map(({ domain, added }) => (
                          <span key={domain} className="inline-flex min-w-0 items-center gap-1">
                            <span className="break-all font-mono">{domain}</span>
                            {added ? (
                              <Badge variant="warning" size="sm">
                                {m(COPY.newDomain)}
                              </Badge>
                            ) : null}
                          </span>
                        ))}
                      </dd>
                    </div>
                  ) : null}
                </dl>
              )}
              {review.removedToolDomains.length > 0 ? (
                <p className="break-all text-muted-foreground text-xs">
                  {m(COPY.removedToolDomains(review.removedToolDomains.join(" ")))}
                </p>
              ) : null}
              {review.toolsSendStoredData ? <Warning>{m(COPY.toolsSendStoredData)}</Warning> : null}
            </Section>

            {review.agentGuide !== null ? (
              <Section title={m(COPY.agentGuide)}>
                {review.agentGuide._tag === "diff" ? (
                  <div className="grid gap-2">
                    <p className="text-muted-foreground text-xs">{m(COPY.agentGuideBefore)}</p>
                    <pre className={textBlock}>{review.agentGuide.before}</pre>
                    <p className="text-muted-foreground text-xs">{m(COPY.agentGuideAfter)}</p>
                    <pre className={textBlock} data-testid="fwai-plugin-review-agent-guide">
                      {review.agentGuide.after}
                    </pre>
                  </div>
                ) : (
                  <pre className={textBlock} data-testid="fwai-plugin-review-agent-guide">
                    {review.agentGuide.text}
                  </pre>
                )}
              </Section>
            ) : null}

            {review.storedKeys !== null ? (
              <Section title={m(COPY.storedKeys)}>
                <ul className="space-y-0.5 font-mono text-xs">
                  {review.storedKeys.added.map((key) => (
                    <li key={`+${key}`}>+ {key}</li>
                  ))}
                  {review.storedKeys.removed.map((key) => (
                    <li key={`-${key}`}>− {key}</li>
                  ))}
                  {review.storedKeys.changed.map((key) => (
                    <li key={`~${key}`}>~ {key}</li>
                  ))}
                </ul>
              </Section>
            ) : null}

            {review.incompatibleData !== null ? (
              <Section title={m(COPY.incompatibleData)}>
                <p className="break-all font-mono text-xs">
                  {review.incompatibleData.keys.join(", ")}
                </p>
                <RadioGroup
                  value={kvAction}
                  onValueChange={(value) => setKvAction(value as FwaiPluginIncompatibleKvAction)}
                >
                  <label className="flex items-center gap-2 text-sm">
                    <Radio value="keep" />
                    {m(COPY.keepData)}
                  </label>
                  <label className="flex items-center gap-2 text-sm">
                    <Radio
                      value="delete_incompatible"
                      disabled={!review.incompatibleData.canDelete}
                    />
                    {m(COPY.deleteData)}
                  </label>
                </RadioGroup>
              </Section>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" />}>{m(COPY.cancel)}</DialogClose>
          <Button
            disabled={props.busy}
            onClick={() => props.onApprove(fwaiPluginReviewApproval(inspection, kvAction))}
          >
            {review.update ? m(COPY.approveUpdate) : m(COPY.install)}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
