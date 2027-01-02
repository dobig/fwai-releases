// fwai: loading more of fwai Bot's window by itself. A page can hold only turns the window leaves out,
// such as schedules with nothing to say, so there is nothing to scroll and no way to ask for more.

/** A page holds up to 150 turns; past this many without a screenful, the user scrolls for more. */
export const BOT_HISTORY_FILL_PAGES = 12;

export interface BotHistoryFill {
  readonly threadKey: string;
  readonly pages: number;
  /** The oldest item when a page was last asked for: one that brings nothing older is the last. */
  readonly askedAt: string | null;
}
export const NO_FILL: BotHistoryFill = { threadKey: "", pages: 0, askedAt: null };

export function fillBotHistory(
  state: BotHistoryFill,
  input: {
    readonly threadKey: string;
    /** The oldest item loaded, shown or not; undefined in any other thread. */
    readonly oldest: string | null | undefined;
    readonly hasMore: boolean;
    readonly loading: boolean;
    readonly error: string | null;
    readonly fillsScreen: boolean;
  },
): { readonly state: BotHistoryFill; readonly load: boolean } {
  const own =
    state.threadKey === input.threadKey ? state : { ...NO_FILL, threadKey: input.threadKey };
  if (
    input.oldest === undefined ||
    input.oldest === null ||
    !input.hasMore ||
    input.loading ||
    input.error !== null ||
    input.fillsScreen ||
    own.askedAt === input.oldest ||
    own.pages >= BOT_HISTORY_FILL_PAGES
  )
    return { state: own, load: false };
  return { state: { ...own, pages: own.pages + 1, askedAt: input.oldest }, load: true };
}
