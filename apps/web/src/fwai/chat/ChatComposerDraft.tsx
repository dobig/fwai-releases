import { chatMentionRanges, type ChatMentionCandidate } from "@t3tools/client-runtime/state/chat";
import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
  type RefObject,
} from "react";

import { observeResize } from "../../lib/observeResize";
import { cn } from "../../lib/utils";

/**
 * The thread editor's typography and box (ComposerPromptEditorTiptap and the grid around it),
 * shared by the textarea and the mirror that marks mentions behind it.
 */
const DRAFT_TEXT_CLASS_NAME =
  "m-0 block w-full p-1 whitespace-pre-wrap wrap-break-word font-(family-name:--font-composer,var(--font-sans)) text-(length:--font-size-prompt,var(--text-sm)) leading-relaxed max-sm:pointer-coarse:text-(length:--font-size-prompt-touch)";

function mirrorContent(
  draft: string,
  ranges: ReturnType<typeof chatMentionRanges>,
): ReadonlyArray<ReactNode> {
  const pieces: Array<ReactNode> = [];
  let at = 0;
  for (const range of ranges) {
    if (range.start > at) pieces.push(draft.slice(at, range.start));
    pieces.push(
      <span
        key={range.start}
        data-chat-mention={range.candidate.kind ?? "user"}
        className="rounded bg-primary/10 text-primary"
      >
        {range.source}
      </span>,
    );
    at = range.end;
  }
  if (at < draft.length) pieces.push(draft.slice(at));
  // A trailing line break needs something after it to keep the empty last line's height.
  if (draft.endsWith("\n")) pieces.push("\u200b");
  return pieces;
}

/**
 * A chat draft: a plain textarea, with the `@name`s of the group's members and AIs marked by a
 * mirror drawn behind its transparent text. Unlike mobile's atomic chips, a name at the very end
 * is marked at once, as the text stays editable. Without a mention, and while an IME composes,
 * the textarea draws its own text, so the native composition underline is never covered.
 */
export function ChatComposerDraft({
  textareaRef,
  candidates,
  value,
  onSelect,
  onFocus,
  onScroll,
  onCompositionStart,
  onCompositionEnd,
  ...props
}: Omit<ComponentProps<"textarea">, "ref" | "value" | "className" | "dir"> & {
  readonly textareaRef: RefObject<HTMLTextAreaElement | null>;
  readonly value: string;
  readonly candidates: ReadonlyArray<ChatMentionCandidate>;
}) {
  const [composing, setComposing] = useState(false);
  const mirrorRef = useRef<HTMLDivElement>(null);
  const ranges = chatMentionRanges(value, candidates);
  const mirroring = ranges.length > 0 && !composing;
  const syncMirror = () => {
    const textarea = textareaRef.current;
    const mirror = mirrorRef.current;
    if (textarea === null || mirror === null) return;
    const scrollbar = textarea.offsetWidth - textarea.clientWidth;
    mirror.style.paddingInlineEnd = `calc(var(--spacing) + ${scrollbar}px)`;
    mirror.scrollTop = textarea.scrollTop;
    mirror.scrollLeft = textarea.scrollLeft;
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- aligns the mirror with the textarea's scroll after the draft changes or the mirror mounts
  useLayoutEffect(syncMirror, [value, mirroring]);
  const onResize = useEffectEvent(syncMirror);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a resized textarea moves its scroll and scrollbar
  useEffect(() => {
    const textarea = textareaRef.current;
    if (textarea === null) return;
    return observeResize(textarea, () => onResize());
  }, [textareaRef]);
  return (
    <div className="relative -m-1 w-[calc(100%+--spacing(2))]">
      {mirroring ? (
        <div
          ref={mirrorRef}
          aria-hidden
          dir="auto"
          data-chat-composer-mirror="true"
          className={cn(
            DRAFT_TEXT_CLASS_NAME,
            "pointer-events-none absolute inset-0 overflow-hidden text-foreground [unicode-bidi:plaintext]",
          )}
        >
          {mirrorContent(value, ranges)}
        </div>
      ) : null}
      <textarea
        {...props}
        ref={textareaRef}
        dir="auto"
        value={value}
        className={cn(
          DRAFT_TEXT_CLASS_NAME,
          "relative field-sizing-content max-h-52 min-h-[calc(2lh+--spacing(2))] resize-none overflow-y-auto bg-transparent outline-none placeholder:text-placeholder",
          mirroring
            ? "text-transparent caret-foreground selection:bg-primary/25 selection:text-transparent"
            : "text-foreground",
        )}
        onSelect={(event) => {
          onSelect?.(event);
          syncMirror();
        }}
        onFocus={(event) => {
          onFocus?.(event);
          syncMirror();
        }}
        onScroll={(event) => {
          onScroll?.(event);
          syncMirror();
        }}
        onCompositionStart={(event) => {
          onCompositionStart?.(event);
          setComposing(true);
        }}
        onCompositionEnd={(event) => {
          onCompositionEnd?.(event);
          setComposing(false);
        }}
      />
    </div>
  );
}
