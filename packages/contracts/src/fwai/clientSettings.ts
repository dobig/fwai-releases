import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** Spread into upstream's `ClientSettingsSchema`. */
export const FwaiClientSettingsFields = {
  /**
   * Off is general mode, for people who are not developers; on shows the developer features. Saved
   * settings always hold every key, so settings without this one are from before the modes existed:
   * their user keeps the interface they know.
   */
  fwaiProfessionalMode: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /** The personal agent's figure: 3D and moving, or a still icon. */
  fwaiAgentFigureMode: Schema.Literals(["live", "static"]).pipe(
    Schema.withDecodingDefault(Effect.succeed("live" as const)),
  ),
  /** Over the app, or hidden among the chat header's buttons. */
  fwaiAgentFigurePlace: Schema.Literals(["float", "bar"]).pipe(
    Schema.withDecodingDefault(Effect.succeed("float" as const)),
  ),
  /** Thread notifications skip finished turns; approvals, questions and failures still alert. */
  notificationsOnlyWhenNeeded: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),
} as const;

/**
 * What a new user starts with and "restore defaults" goes back to: general mode, in the system's
 * language, with formulas rendered. Settings saved without a language still decode as English, and
 * saved settings keep their Render math.
 */
export const FWAI_NEW_CLIENT_SETTINGS = {
  fwaiProfessionalMode: false,
  language: "system",
  mathRenderingEnabled: true,
} as const;
