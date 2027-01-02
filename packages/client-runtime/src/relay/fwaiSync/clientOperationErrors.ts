import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import { markedTextEnglish, type MarkedText } from "../../errors/translatable.ts";

// fwai: how an operation on the clients' message channel can end other than done.

/** Not sent: there was no network. */
export class ClientOperationOffline extends Schema.TaggedError<ClientOperationOffline>()(
  "ClientOperationOffline",
  {},
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [msg("No network connection.")];
  }
}

/** Sent without an answer: it may or may not have happened; the next sync shows which. */
export class ClientOperationUnknown extends Schema.TaggedError<ClientOperationUnknown>()(
  "ClientOperationUnknown",
  {},
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [msg("Result unknown")];
  }
}

/** The relay said no; `message` is its own sentence, as the old endpoint answered. */
export class ClientOperationRefused extends Schema.TaggedError<ClientOperationRefused>()(
  "ClientOperationRefused",
  { code: Schema.String, message: Schema.String },
) {}

export const isClientOperationUnknown = Schema.is(ClientOperationUnknown);
