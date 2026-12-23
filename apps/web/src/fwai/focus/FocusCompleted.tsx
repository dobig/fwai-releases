// fwai: tasks that finished with a result the user has not seen, folded by default. Settling one,
// or all, shows the sidebar's undo, so a settle made here can be taken back. Only tasks this
// session may settle offer it; a settle that fails leaves its row and says why.
import type { FocusCompleted } from "@t3tools/client-runtime/fwai/focus/focusClassify";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useMessages } from "gt-react";
import { CheckIcon, ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "../../components/ui/button";
import { buildThreadRouteParams } from "../../threadRoutes";
import { FOCUS_COPY, focusCount } from "./focusCopy";
import { lastSentence } from "./focusView";

export function FocusCompletedSection(props: {
  readonly completed: ReadonlyArray<FocusCompleted>;
  /** Keys of the tasks this session may settle. */
  readonly settleable: ReadonlySet<string>;
  /** Why the last settle failed, if it did. */
  readonly error: string | null;
  readonly onSettle: (refs: ReadonlyArray<ScopedThreadRef>) => void;
}) {
  const m = useMessages();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  if (props.completed.length === 0) return null;
  const settleRefs = props.completed.flatMap((item) =>
    props.settleable.has(item.task.key) ? [item.task.ref] : [],
  );
  return (
    <section className="mt-6">
      <div className="flex items-center gap-2">
        <Button
          size="xs"
          variant="ghost-muted"
          aria-expanded={open}
          className="-ms-2"
          onClick={() => setOpen(!open)}
        >
          {open ? <ChevronDownIcon /> : <ChevronRightIcon />}
          {m(focusCount.completed(props.completed.length))}
        </Button>
        {open && settleRefs.length > 0 ? (
          <Button
            size="xs"
            variant="ghost-muted"
            className="ms-auto"
            onClick={() => props.onSettle(settleRefs)}
          >
            {m(FOCUS_COPY.settleAll)}
          </Button>
        ) : null}
      </div>
      {props.error !== null ? (
        <p role="alert" className="px-1 text-xs text-destructive-foreground">
          {props.error}
        </p>
      ) : null}
      {open ? (
        <ul className="mt-1 flex flex-col">
          {props.completed.map((item) => (
            <li
              key={item.task.key}
              className="group/completed flex min-w-0 items-center gap-1 rounded-lg pe-1 hover:bg-accent/50"
            >
              <button
                type="button"
                className="flex min-h-11 min-w-0 flex-1 cursor-pointer flex-col justify-center px-2 text-left outline-none focus-visible:underline"
                onClick={() =>
                  void navigate({
                    to: "/$environmentId/$threadId",
                    params: buildThreadRouteParams(item.task.ref),
                  })
                }
              >
                <span className="truncate text-sm">{item.task.title}</span>
                {item.summary !== null ? (
                  <span className="truncate text-xs text-muted-foreground">
                    {lastSentence(item.summary)}
                  </span>
                ) : null}
              </button>
              {props.settleable.has(item.task.key) ? (
                <Button
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label={m(FOCUS_COPY.settle)}
                  title={m(FOCUS_COPY.settle)}
                  onClick={() => props.onSettle([item.task.ref])}
                >
                  <CheckIcon />
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
