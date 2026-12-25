/** A token as the native composer editors draw it; one without an icon is a coloured label. */
export interface FwaiComposerToken {
  readonly type: "chat-mention";
  readonly source: string;
  readonly start: number;
  readonly end: number;
  readonly label: string;
  readonly detail: string;
  readonly accent: string | undefined;
  readonly iconUri: null;
  readonly tintsIcon: false;
}

/** `undefined` keeps the editor's own tokens; an empty list draws none. */
export function fwaiTokensJson(
  tokens: ReadonlyArray<FwaiComposerToken> | undefined,
): string | undefined {
  return tokens === undefined ? undefined : JSON.stringify(tokens);
}
