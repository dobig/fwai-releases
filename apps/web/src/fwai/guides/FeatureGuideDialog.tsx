import type { FeatureGuide } from "@t3tools/client-runtime/fwai/guides/featureGuides";
import { useGT, useMessages } from "gt-react";

import { Button } from "../../components/ui/button";
import {
  Dialog,
  DialogAction,
  DialogDescription,
  DialogPopup,
  DialogTitle,
} from "../../components/ui/dialog";
import { cn } from "../../lib/utils";
import "./featureGuide.css";

/** A guide's words and buttons below its picture area. Escape skips it; the backdrop does nothing. */
export function FeatureGuideDialog(props: {
  readonly guide: Pick<FeatureGuide, "pages" | "start">;
  readonly open: boolean;
  readonly page: number;
  /** Whether focus goes back to where it was. */
  readonly returnsFocus: boolean;
  readonly onStage: (element: HTMLElement | null) => void;
  readonly onPage: (page: number) => void;
  readonly onSkip: () => void;
  readonly onStart: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { guide, onStage, page } = props;
  const count = guide.pages.length;
  const shown = guide.pages[page] ?? guide.pages[0];
  const last = page === count - 1;
  return (
    <Dialog
      open={props.open}
      disablePointerDismissal
      onOpenChange={(open) => {
        if (!open) props.onSkip();
      }}
    >
      <DialogPopup
        data-fwai-feature-guide=""
        bottomStickOnMobile={false}
        showCloseButton={false}
        finalFocus={props.returnsFocus}
        className="max-w-[540px]"
      >
        <div
          ref={onStage}
          aria-hidden
          data-fwai-guide-stage=""
          className="relative h-75 min-h-28 shrink overflow-hidden sm:h-79"
        />
        <div
          aria-live="polite"
          className="min-h-0 shrink-[0.2] overflow-y-auto px-5.5 pt-5 sm:px-7 sm:pt-6"
        >
          <div key={page} data-fwai-guide-words="">
            <DialogTitle>{m(shown.title)}</DialogTitle>
            <DialogDescription className="mt-2 min-h-10">
              {m(shown.text.computer)}
            </DialogDescription>
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 px-5.5 pt-4 pb-5.5 sm:px-7 sm:pb-6">
          <div className="me-auto flex">
            {count > 1
              ? guide.pages.map((_, index) => (
                  <button
                    // oxlint-disable-next-line react/no-array-index-key -- a guide's pages never change places
                    key={index}
                    type="button"
                    aria-label={gt`Page ${{ page: index + 1 }} of ${{ count }}`}
                    aria-current={index === page ? "step" : undefined}
                    className="group flex h-6 cursor-pointer items-center rounded-sm px-1 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                    onClick={() => props.onPage(index)}
                  >
                    <span
                      className={cn(
                        "h-1.75 rounded-full transition-[width,background-color] motion-reduce:transition-none",
                        index === page
                          ? "w-5 bg-primary"
                          : "w-1.75 bg-muted-foreground/30 group-hover:bg-muted-foreground/60",
                      )}
                    />
                  </button>
                ))
              : null}
          </div>
          <Button
            variant="ghost"
            onClick={() => (page === 0 ? props.onSkip() : props.onPage(page - 1))}
          >
            {page === 0
              ? gt({ context: "feature guide" })`Skip`
              : gt({ context: "feature guide" })`Back`}
          </Button>
          <DialogAction onClick={() => (last ? props.onStart() : props.onPage(page + 1))}>
            {last ? m(guide.start) : gt({ context: "feature guide" })`Next`}
          </DialogAction>
        </div>
      </DialogPopup>
    </Dialog>
  );
}
