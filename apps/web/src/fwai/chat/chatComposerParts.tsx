import type { ComponentProps, ReactNode } from "react";

import { composerMainSurfaceClassName } from "../../components/chat/ComposerSurface";
import { cn } from "../../lib/utils";

// fwai: the chat composer's inside, laid out as the thread composer's (ChatComposer.tsx): the
// main surface, the body that holds the draft, and the footer row with controls and send.

/**
 * The thread editor's typography and box (ComposerPromptEditorTiptap and the grid around it),
 * on a plain textarea: chat drafts carry no skills, contexts or slash commands.
 */
export const CHAT_COMPOSER_TEXTAREA_CLASS_NAME =
  "-m-1 block field-sizing-content max-h-52 min-h-[calc(2lh+--spacing(2))] w-[calc(100%+--spacing(2))] resize-none overflow-y-auto p-1 whitespace-pre-wrap wrap-break-word bg-transparent font-(family-name:--font-composer,var(--font-sans)) text-(length:--font-size-prompt,var(--text-sm)) leading-relaxed text-foreground outline-none placeholder:text-placeholder max-sm:pointer-coarse:text-(length:--font-size-prompt-touch)";

export function ChatComposerMain(props: {
  readonly editor: ReactNode;
  /** Above the draft, inside the body: attachment strip, mention picker. */
  readonly above?: ReactNode;
  /** The footer's leading control, as the thread composer's attachment button. */
  readonly leading?: ReactNode;
  /** The footer's trailing controls, before send. */
  readonly controls?: ReactNode;
  readonly send: ReactNode;
}) {
  return (
    <div data-chat-composer-main-surface="true" className={composerMainSurfaceClassName()}>
      <div data-chat-composer-surface="true" className="rounded-2xl">
        <div data-chat-composer-body="true" className="relative px-4 pt-3.5 pb-2 sm:pt-4">
          {props.above}
          {props.editor}
        </div>
        <div
          data-chat-composer-footer="true"
          className="flex min-w-0 flex-nowrap items-center overflow-visible px-2 pb-2"
        >
          {props.leading ? <div className="me-2">{props.leading}</div> : null}
          <div className="flex min-w-0 flex-1 flex-nowrap items-center justify-end gap-2">
            <div className="relative flex min-w-0 flex-1 items-center justify-end gap-0.5">
              {props.controls}
            </div>
            {props.send}
          </div>
        </div>
      </div>
    </div>
  );
}

/** The thread composer's round send button (ComposerPrimaryActions), without its run states. */
export function ChatSendButton(props: ComponentProps<"button"> & { readonly label: string }) {
  const { label, className, children, ...rest } = props;
  return (
    <button
      type="submit"
      aria-label={label}
      className={cn(
        "relative isolate flex h-9 w-9 items-center justify-center overflow-hidden rounded-full bg-message-action text-message-action-foreground shadow-xs transition-all duration-150 enabled:cursor-pointer enabled:shadow-message-action/24 enabled:inset-shadow-control-highlight hover:scale-105 hover:bg-message-action-hover active:inset-shadow-control-pressed active:shadow-none disabled:pointer-events-none disabled:bg-foreground/12 disabled:text-muted-foreground disabled:shadow-none disabled:hover:scale-100 sm:h-8 sm:w-8 [&_svg]:pointer-events-none",
        className,
      )}
      {...rest}
    >
      {children}
    </button>
  );
}
