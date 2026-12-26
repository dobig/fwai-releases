// fwai: one frame for every card that waits on the user's answer, drawn like the thread's own
// approval card: an icon that tells approvals (shield), permission and vault requests (key) and
// the AI's questions (question mark) apart, the title, the request in a box, and the answers at the
// bottom right, the main one last and the rarer ones behind ⋯.
import { msg, useGT, useMessages } from "gt-react";
import { CircleHelpIcon, EllipsisIcon, KeyRoundIcon, ShieldIcon } from "lucide-react";
import { useId, type ComponentProps, type ReactNode } from "react";

import { composerFloatingLayerProps } from "../../components/chat/composerEventScope";
import { Button } from "../../components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../../components/ui/menu";
import { cn } from "../../lib/utils";

export type FwaiDecisionKind = "approval" | "permission" | "question";

const ICONS = {
  approval: { Icon: ShieldIcon, className: "text-warning" },
  permission: { Icon: KeyRoundIcon, className: "text-warning" },
  question: { Icon: CircleHelpIcon, className: "text-info" },
} satisfies Record<FwaiDecisionKind, { Icon: typeof ShieldIcon; className: string }>;

export const FWAI_DECISION_COPY = {
  aiQuestion: msg({ context: "label on a question an AI asks the user" })`AI question`,
};

function FwaiDecisionIcon(props: { readonly kind: FwaiDecisionKind; readonly className?: string }) {
  const { Icon, className } = ICONS[props.kind];
  return <Icon aria-hidden className={cn("size-4 shrink-0", className, props.className)} />;
}

export function FwaiDecisionCard(
  props: {
    readonly kind: FwaiDecisionKind;
    readonly title: ReactNode;
    /** Muted, beside the title: the group, app or task it comes from. */
    readonly aside?: ReactNode;
    /** At the end of the title row, e.g. ⓘ or Reply. */
    readonly trailing?: ReactNode;
    readonly titleClassName?: string;
    readonly children?: ReactNode;
  } & Omit<ComponentProps<"div">, "title" | "children">,
) {
  const { kind, title, aside, trailing, titleClassName, className, children, ...rest } = props;
  const titleId = useId();
  return (
    <div
      role="group"
      aria-labelledby={rest["aria-label"] === undefined ? titleId : undefined}
      {...rest}
      className={cn(
        "flex min-w-0 flex-col gap-2.5 rounded-xl border border-border/60 bg-card p-3 text-xs",
        className,
      )}
    >
      <div className="flex min-w-0 items-start gap-x-2">
        <div className="flex min-w-0 flex-1 items-start gap-2">
          <FwaiDecisionIcon kind={kind} className="mt-0.5" />
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <span
              id={titleId}
              className={cn(
                "min-w-0 text-sm font-medium text-foreground wrap-anywhere",
                titleClassName,
              )}
            >
              {title}
            </span>
            {aside === undefined || aside === null ? null : (
              <span className="min-w-0 truncate text-muted-foreground">{aside}</span>
            )}
          </div>
        </div>
        {trailing === undefined ? null : (
          <span className="-my-1 flex shrink-0 items-center gap-1">{trailing}</span>
        )}
      </div>
      {children}
    </div>
  );
}

/** The request itself, set apart from the card's notes and answers. */
export function FwaiDecisionCardBox(props: ComponentProps<"div">) {
  const { className, ...rest } = props;
  return (
    <div
      {...rest}
      className={cn(
        "flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-background px-2.5 py-2",
        className,
      )}
    />
  );
}

/** The answers, at the bottom right; `status` (e.g. "Waiting for the owner") sits at the left. */
export function FwaiDecisionCardActions(props: {
  readonly status?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-wrap items-center justify-end gap-2">
      {props.status === undefined || props.status === null || props.status === false ? null : (
        <span className="me-auto text-muted-foreground">{props.status}</span>
      )}
      {props.children}
    </div>
  );
}

export interface FwaiDecisionMoreItem {
  readonly key: string;
  readonly label: string;
  readonly onClick: () => void;
  readonly disabled?: boolean;
}

/** ⋯ with the rarer answers, named and laid out like the thread approval card's. */
export function FwaiDecisionMoreMenu(props: {
  readonly items: ReadonlyArray<FwaiDecisionMoreItem>;
  readonly disabled?: boolean;
}) {
  const gt = useGT();
  if (props.items.length === 0) return null;
  return (
    <Menu>
      <MenuTrigger
        disabled={props.disabled === true}
        render={<Button size="icon-sm" variant="outline" aria-label={gt`More approval options`} />}
      >
        <EllipsisIcon />
      </MenuTrigger>
      <MenuPopup {...composerFloatingLayerProps} side="top" align="end" width="content">
        {props.items.map((item) => (
          <MenuItem
            key={item.key}
            disabled={props.disabled === true || item.disabled === true}
            onClick={item.onClick}
          >
            <span className="min-w-0 whitespace-normal wrap-break-word">{item.label}</span>
          </MenuItem>
        ))}
      </MenuPopup>
    </Menu>
  );
}

/** Before the header the AI wrote on its question, in the composer's question panel. */
export function FwaiAiQuestionLabel() {
  const m = useMessages();
  return (
    <span className="flex shrink-0 items-center gap-1 font-medium text-foreground">
      <FwaiDecisionIcon kind="question" className="size-3.5" />
      {m(FWAI_DECISION_COPY.aiQuestion)}
    </span>
  );
}
