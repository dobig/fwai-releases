/** The pill composer's text, where its caret is, and a caret move the input has yet to take. */
export interface ComposerDraft {
  readonly text: string;
  readonly caret: number;
  /** Set once to move the caret after an insert; released on the input's next event. */
  readonly selection: { readonly start: number; readonly end: number } | undefined;
  /** The draft and caret at which the person closed the @ picker; any edit reopens it. */
  readonly dismissed: string | null;
}

export const EMPTY_COMPOSER_DRAFT: ComposerDraft = {
  text: "",
  caret: 0,
  selection: undefined,
  dismissed: null,
};

export type ComposerDraftAction =
  | { readonly type: "change"; readonly text: string }
  | { readonly type: "select"; readonly caret: number }
  | { readonly type: "insert"; readonly text: string; readonly caret: number }
  | { readonly type: "dismiss" }
  | { readonly type: "clear" };

export function composerDraftKey(draft: ComposerDraft): string {
  return `${draft.caret}:${draft.text}`;
}

export function composerDraftReducer(
  draft: ComposerDraft,
  action: ComposerDraftAction,
): ComposerDraft {
  switch (action.type) {
    case "change":
      // The selection event follows; until then the caret sits after what was typed. A caret
      // move still pending would pull the next keystroke back to it.
      return {
        ...draft,
        text: action.text,
        caret: Math.max(0, draft.caret + action.text.length - draft.text.length),
        selection: undefined,
      };
    case "select":
      return { ...draft, caret: action.caret, selection: undefined };
    case "insert":
      return {
        ...draft,
        text: action.text,
        caret: action.caret,
        selection: { start: action.caret, end: action.caret },
        dismissed: null,
      };
    case "dismiss":
      return { ...draft, dismissed: composerDraftKey(draft) };
    case "clear":
      // No controlled selection: with the caret already at 0 the input sends no selection
      // event to release one, and the next message would start typing at 0.
      return EMPTY_COMPOSER_DRAFT;
  }
}
