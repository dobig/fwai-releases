import * as FwaiGateway from "@t3tools/shared/fwaiGateway";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { HttpClient } from "effect/http";

import type { CloudAccountSource } from "../relay/cloudAccountService.ts";

/** Refresh this long before the gateway's stated expiry. */
const REFRESH_EARLY_MS = 60_000;
/** Foreground access checks closer together than this reuse the last answer. */
const ACCESS_CHECK_MIN_INTERVAL_MS = 30_000;

export interface FwaiAccountUser {
  readonly id: string;
  readonly username: string;
  readonly email: string | null;
}

/**
 * `unverified`: the gateway could not answer (unreachable, or introspection not
 * deployed yet). Treated as allowed so an outage does not lock users out; the
 * relay still checks every remote connection.
 */
export type FwaiAccess = "checking" | "allowed" | "denied" | "unverified";

export type FwaiAccountState =
  | { readonly status: "loading" }
  | { readonly status: "signedOut"; readonly error: string | null }
  | {
      readonly status: "codeRequired";
      readonly emailHint: string;
      readonly codeSent: boolean;
      readonly error: string | null;
    }
  | { readonly status: "signedIn"; readonly user: FwaiAccountUser; readonly access: FwaiAccess };

/**
 * Why deleting the account (llm_gateway#808) did not go ahead. `blocked` lists the gateway's
 * reasons (`org_owner_with_members`, `balance_remaining`, `enterprise_licence`, or one added later);
 * `failed` is signed out, unreachable, or an answer with no case here.
 */
export type FwaiAccountDeletionFailure =
  | { readonly _tag: "blocked"; readonly blockers: ReadonlyArray<string> }
  | { readonly _tag: "invalidCode" }
  | { readonly _tag: "cooldown" }
  | { readonly _tag: "noEmail" }
  | { readonly _tag: "failed"; readonly error: unknown };

/** How the sign-up form treats the invite code, from the gateway's invite gate and referral codes. */
export type FwaiInviteCodeField = "required" | "optional" | "hidden";

/** The gateway does not check password length; the clients do. */
export const FWAI_PASSWORD_MIN_LENGTH = 8;

export interface FwaiRegisterForm {
  readonly username: string;
  readonly email: string;
  readonly password: string;
  readonly inviteCode: string;
}

/**
 * `created`: the account exists and the follow-up sign-in has run; the session state shows where it
 * went (the code step, signed in, or signed out with its error). `rejected` keeps the sign-up form.
 */
export type FwaiRegisterResult =
  | { readonly _tag: "created"; readonly username: string }
  | { readonly _tag: "rejected"; readonly error: string; readonly inviteCodeRequired: boolean };

/** A failed read shows the code as optional, so a closed invite gate still lets people sign up. */
function fwaiInviteCodeField(
  registration: FwaiGateway.FwaiGatewayRegistration | null,
): FwaiInviteCodeField {
  if (registration === null) return "optional";
  if (registration.invite_code_required) return "required";
  return registration.referral_codes_enabled ? "optional" : "hidden";
}

/** What is wrong with a sign-up form before it is sent, or null. */
function fwaiRegisterInputProblem(
  input: FwaiRegisterForm,
  inviteCode: FwaiInviteCodeField,
): string | null {
  const username = input.username.trim();
  if (username === "" || input.email.trim() === "" || input.password === "") {
    return "Fill in every field.";
  }
  if (username.includes("@")) return "Usernames cannot contain @.";
  if (input.password.length < FWAI_PASSWORD_MIN_LENGTH) {
    return `Use at least ${FWAI_PASSWORD_MIN_LENGTH} characters for the password.`;
  }
  if (inviteCode === "required" && input.inviteCode.trim() === "") {
    return "An invite code is required to sign up.";
  }
  return null;
}

/** The gateway refuses another reset code this soon; the resend button waits as long. */
export const FWAI_PASSWORD_RESET_RESEND_SECONDS = 60;

/** The sign-in field's value when it is an email address, to start a password reset with. */
export function fwaiPasswordResetEmail(signInName: string): string {
  const value = signInName.trim();
  return value.includes("@") ? value : "";
}

/** `sent` is also the answer for an address no account uses; the gateway does not say which. */
export type FwaiPasswordResetCodeResult =
  | { readonly _tag: "sent"; readonly email: string }
  | { readonly _tag: "failed"; readonly error: string };

/**
 * `reset`: the password is changed and every session of the account was revoked; sign in again.
 * `rejected` with `resendCode` means this code is spent (expired or too many tries).
 */
export type FwaiPasswordResetResult =
  | { readonly _tag: "reset"; readonly email: string }
  | { readonly _tag: "rejected"; readonly error: string; readonly resendCode: boolean };

/** Where the session is kept: the keychain on desktop and mobile, browser storage on web. */
export interface FwaiAccountStorage {
  readonly load: () => Promise<string | null>;
  readonly save: (value: string) => Promise<void>;
  readonly clear: () => Promise<void>;
}

export interface FwaiAccountSessionOptions {
  readonly gateway: FwaiGateway.FwaiGatewayConfig;
  readonly device: FwaiGateway.FwaiDeviceInfo;
  readonly storage: FwaiAccountStorage;
  readonly httpClient: Layer.Layer<HttpClient.HttpClient>;
  readonly now?: () => number;
  /** Failures that do not change what the user sees (storage, logout) are reported here. */
  readonly onBackgroundError?: (label: string, error: unknown) => void;
}

const PersistedSession = Schema.Struct({
  accessToken: Schema.String,
  refreshToken: Schema.String,
  /** Null when the gateway issued a non-expiring access token. */
  expiresAtEpochMs: Schema.NullOr(Schema.Number),
  user: Schema.Struct({
    id: Schema.String,
    username: Schema.String,
    email: Schema.NullOr(Schema.String),
  }),
});
type PersistedSession = typeof PersistedSession.Type;
const PersistedSessionJson = Schema.fromJsonString(PersistedSession);
const decodePersistedSession = Schema.decodeUnknownOption(PersistedSessionJson);
const encodePersistedSession = Schema.encodeSync(PersistedSessionJson);

export interface FwaiAccountSession extends CloudAccountSource {
  readonly getState: () => FwaiAccountState;
  readonly subscribe: (listener: () => void) => () => void;
  /** Loads the stored session. Safe to call more than once. */
  readonly start: () => Promise<void>;
  readonly signIn: (input: {
    readonly username: string;
    readonly password: string;
  }) => Promise<void>;
  /** How the sign-up form should show the invite code. Never fails. */
  readonly registrationOptions: () => Promise<FwaiInviteCodeField>;
  /**
   * Creates an account, then signs in with it as `signIn` does, so the gateway mails the code that
   * verifies the address. The session the sign-up returned is revoked, not kept.
   */
  readonly register: (
    input: FwaiRegisterForm,
    inviteCode: FwaiInviteCodeField,
  ) => Promise<FwaiRegisterResult>;
  /** Mails a password-reset code to the address, if an account uses it. Never fails. */
  readonly sendPasswordResetCode: (email: string) => Promise<FwaiPasswordResetCodeResult>;
  /** Sets a new password with the mailed code. Does not sign in. Never fails. */
  readonly resetPassword: (input: {
    readonly email: string;
    readonly code: string;
    readonly newPassword: string;
  }) => Promise<FwaiPasswordResetResult>;
  readonly verifyCode: (code: string) => Promise<void>;
  /** Clears a signed-out error, e.g. when the user leaves the sign-in form for sign-up. */
  readonly dismissError: () => void;
  /** Leaves the code step and returns to the password form. */
  readonly cancelCode: () => void;
  readonly signOut: () => Promise<void>;
  /** A current access token, refreshing first when it is about to expire. Null when signed out. */
  readonly getAccessToken: () => Promise<string | null>;
  /**
   * After the gateway answered 401 to `staleToken`: refreshes once (unless the session already
   * moved past that token) and returns the new token, or null once the session has ended.
   */
  readonly refreshAccessToken: (staleToken: string) => Promise<string | null>;
  /** Asks the gateway whether this account may use fwai. Throttled unless `force`. */
  readonly checkAccess: (options?: { readonly force?: boolean }) => Promise<void>;
  /** Whether the account may be deleted, asked before a code is mailed. */
  readonly deletionStatus: () => Promise<
    { readonly _tag: "eligible" } | FwaiAccountDeletionFailure
  >;
  /** Mails a deletion code to the account's address. */
  readonly sendDeletionCode: () => Promise<{ readonly _tag: "sent" } | FwaiAccountDeletionFailure>;
  /**
   * Deletes the account for good. On success the gateway has revoked every session, so this signs
   * out locally only. `signOut` receives that local sign-out to run itself, so it can clear this
   * device's data first under its own lock; it runs anyway if `signOut` fails or never calls it.
   */
  readonly deleteAccount: (
    code: string,
    options?: { readonly signOut?: (signOutLocally: () => Promise<void>) => Promise<void> },
  ) => Promise<{ readonly _tag: "deleted" } | FwaiAccountDeletionFailure>;
}

function isUnauthorized(exit: Exit.Exit<unknown, FwaiGateway.FwaiGatewayError>): boolean {
  return Exit.isFailure(exit) && Option.getOrUndefined(Exit.findErrorOption(exit))?.status === 401;
}

export function createFwaiAccountSession(options: FwaiAccountSessionOptions): FwaiAccountSession {
  // oxlint-disable-next-line effecttsgo/global-date -- the session runs on plain promises in the clients
  const now = options.now ?? (() => Date.now());
  const reportBackground = options.onBackgroundError ?? (() => undefined);
  const run = <A>(effect: Effect.Effect<A, FwaiGateway.FwaiGatewayError, HttpClient.HttpClient>) =>
    Effect.runPromiseExit(Effect.provide(effect, options.httpClient));

  let state: FwaiAccountState = { status: "loading" };
  let session: PersistedSession | null = null;
  let challengeId: string | null = null;
  // Bumped whenever the signed-in session is replaced, so late results for an
  // older session (a refresh, an access check) are dropped.
  let generation = 0;
  let starting: Promise<void> | null = null;
  let refreshing: Promise<PersistedSession | null> | null = null;
  let checking: Promise<void> | null = null;
  let lastAccessCheckAt: number | null = null;
  const listeners = new Set<() => void>();

  const setState = (next: FwaiAccountState) => {
    state = next;
    for (const listener of listeners) listener();
  };

  const persist = async (next: PersistedSession) => {
    try {
      await options.storage.save(encodePersistedSession(next));
    } catch (error) {
      reportBackground("save fwai session", error);
    }
  };

  const signedInState = (access: FwaiAccess): FwaiAccountState =>
    session
      ? { status: "signedIn", user: session.user, access }
      : { status: "signedOut", error: null };

  const clearLocal = async (error: string | null = null) => {
    generation += 1;
    session = null;
    challengeId = null;
    lastAccessCheckAt = null;
    setState({ status: "signedOut", error });
    try {
      await options.storage.clear();
    } catch (cause) {
      reportBackground("clear fwai session", cause);
    }
  };

  const expiresAt = (expiresIn: number) => (expiresIn > 0 ? now() + expiresIn * 1_000 : null);

  const adopt = async (response: FwaiGateway.FwaiGatewayLoginResponse) => {
    generation += 1;
    challengeId = null;
    lastAccessCheckAt = null;
    session = {
      accessToken: response.access_token,
      refreshToken: response.refresh_token,
      expiresAtEpochMs: expiresAt(response.expires_in),
      user: {
        id: response.user.id,
        username: response.user.username,
        email: response.user.email || null,
      },
    };
    setState(signedInState("checking"));
    await persist(session);
    void checkAccess({ force: true });
  };

  const refreshNow = (): Promise<PersistedSession | null> => {
    if (refreshing) return refreshing;
    const current = session;
    if (!current) return Promise.resolve(null);
    const refreshGeneration = generation;
    const operation = (async () => {
      const exit = await run(FwaiGateway.refresh(options.gateway, current.refreshToken));
      if (refreshGeneration !== generation) return session;
      if (Exit.isSuccess(exit)) {
        // The gateway rotates the refresh token on every use; the old one is dead now.
        session = {
          ...current,
          accessToken: exit.value.access_token,
          refreshToken: exit.value.refresh_token,
          expiresAtEpochMs: expiresAt(exit.value.expires_in),
        };
        await persist(session);
        return session;
      }
      const error = Option.getOrUndefined(Exit.findErrorOption(exit));
      if (error && FwaiGateway.isPermanentFwaiRefreshFailure(error)) {
        await clearLocal("Your session ended. Sign in again.");
        return null;
      }
      throw error ?? Cause.squash(exit.cause);
    })();
    refreshing = operation;
    void operation.then(
      () => {
        if (refreshing === operation) refreshing = null;
      },
      () => {
        if (refreshing === operation) refreshing = null;
      },
    );
    return operation;
  };

  const getAccessToken = async (): Promise<string | null> => {
    if (!session) return null;
    if (session.expiresAtEpochMs !== null && now() >= session.expiresAtEpochMs - REFRESH_EARLY_MS) {
      return (await refreshNow())?.accessToken ?? null;
    }
    return session.accessToken;
  };

  const refreshAccessToken = async (staleToken: string): Promise<string | null> => {
    if (!session) return null;
    if (session.accessToken !== staleToken) return session.accessToken;
    return (await refreshNow())?.accessToken ?? null;
  };

  const introspectWith = async (token: string) =>
    run(FwaiGateway.introspect(options.gateway, token));

  const runAccessCheck = async () => {
    const checkGeneration = generation;
    const current = () => checkGeneration === generation && state.status === "signedIn";
    const keepOrUnverified = () => {
      if (!current() || state.status !== "signedIn") return;
      if (state.access === "checking") setState(signedInState("unverified"));
    };

    let token: string | null;
    try {
      token = await getAccessToken();
    } catch (error) {
      reportBackground("refresh fwai session", error);
      keepOrUnverified();
      return;
    }
    if (!token || !current()) return;

    let exit = await introspectWith(token);
    let failure = Exit.isFailure(exit)
      ? Option.getOrUndefined(Exit.findErrorOption(exit))
      : undefined;
    if (failure?.status === 401) {
      // The access token was revoked or rotated elsewhere; one refresh decides.
      let refreshed: PersistedSession | null;
      try {
        refreshed = await refreshNow();
      } catch (error) {
        reportBackground("refresh fwai session", error);
        keepOrUnverified();
        return;
      }
      if (!refreshed || !current()) return;
      exit = await introspectWith(refreshed.accessToken);
      failure = Exit.isFailure(exit)
        ? Option.getOrUndefined(Exit.findErrorOption(exit))
        : undefined;
      if (failure?.status === 401) {
        if (current()) await clearLocal("Your session ended. Sign in again.");
        return;
      }
    }
    if (!current()) return;
    lastAccessCheckAt = now();
    if (Exit.isSuccess(exit)) {
      if (!exit.value.active) {
        await clearLocal("This account is no longer active.");
        return;
      }
      setState(signedInState(exit.value.fwai_access.allowed ? "allowed" : "denied"));
      return;
    }
    // 404 means the gateway has no introspection yet (llm_gateway#514); anything
    // else is an outage. Neither may lock the user out.
    reportBackground(
      "check fwai access",
      failure ?? (Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined),
    );
    keepOrUnverified();
  };

  const checkAccess = (checkOptions?: { readonly force?: boolean }): Promise<void> => {
    if (!session) return Promise.resolve();
    if (checking) return checking;
    if (
      !checkOptions?.force &&
      lastAccessCheckAt !== null &&
      now() - lastAccessCheckAt < ACCESS_CHECK_MIN_INTERVAL_MS
    ) {
      return Promise.resolve();
    }
    const operation = runAccessCheck().finally(() => {
      if (checking === operation) checking = null;
    });
    checking = operation;
    return operation;
  };

  const start = (): Promise<void> => {
    if (starting) return starting;
    starting = (async () => {
      let stored: string | null = null;
      try {
        stored = await options.storage.load();
      } catch (error) {
        reportBackground("load fwai session", error);
      }
      if (state.status !== "loading") return;
      const decoded = stored === null ? Option.none() : decodePersistedSession(stored);
      if (Option.isNone(decoded)) {
        setState({ status: "signedOut", error: null });
        return;
      }
      session = decoded.value;
      setState(signedInState("checking"));
      void checkAccess({ force: true });
    })();
    return starting;
  };

  const signIn = async (input: { readonly username: string; readonly password: string }) => {
    const exit = await run(
      FwaiGateway.login(options.gateway, {
        username: input.username.trim(),
        password: input.password,
        device: options.device,
      }),
    );
    if (Exit.isFailure(exit)) {
      const error = Option.getOrUndefined(Exit.findErrorOption(exit));
      setState({
        status: "signedOut",
        error: error ? FwaiGateway.describeFwaiSignInError(error) : "Sign-in failed. Try again.",
      });
      return;
    }
    if (exit.value._tag === "Session") {
      await adopt(exit.value.session);
      return;
    }
    challengeId = exit.value.challenge.challenge_id;
    setState({
      status: "codeRequired",
      emailHint: exit.value.challenge.email_hint,
      codeSent: exit.value.challenge.sent,
      error: null,
    });
  };

  const registrationOptions = async (): Promise<FwaiInviteCodeField> => {
    const exit = await run(FwaiGateway.getRegistration(options.gateway));
    if (Exit.isSuccess(exit)) return fwaiInviteCodeField(exit.value);
    reportBackground("read fwai registration options", Cause.squash(exit.cause));
    return fwaiInviteCodeField(null);
  };

  const register = async (
    input: FwaiRegisterForm,
    inviteCode: FwaiInviteCodeField,
  ): Promise<FwaiRegisterResult> => {
    const problem = fwaiRegisterInputProblem(input, inviteCode);
    if (problem !== null) return { _tag: "rejected", error: problem, inviteCodeRequired: false };
    const username = input.username.trim();
    const code = input.inviteCode.trim();
    const exit = await run(
      FwaiGateway.register(options.gateway, {
        username,
        email: input.email.trim(),
        password: input.password,
        ...(code === "" ? {} : { inviteCode: code }),
        device: options.device,
      }),
    );
    if (Exit.isFailure(exit)) {
      const error = Option.getOrUndefined(Exit.findErrorOption(exit));
      return {
        _tag: "rejected",
        error: error
          ? FwaiGateway.describeFwaiRegisterError(error)
          : "Could not create the account. Try again.",
        inviteCodeRequired: error?.code === "invite_code_required",
      };
    }
    const { accessToken } = exit.value;
    if (accessToken !== null) {
      void run(FwaiGateway.logout(options.gateway, accessToken)).then((logoutExit) => {
        if (Exit.isFailure(logoutExit)) {
          reportBackground("revoke the fwai sign-up session", Cause.squash(logoutExit.cause));
        }
      });
    }
    await signIn({ username, password: input.password });
    return { _tag: "created", username };
  };

  const sendPasswordResetCode = async (input: string): Promise<FwaiPasswordResetCodeResult> => {
    const email = input.trim();
    if (email === "") return { _tag: "failed", error: "Enter your email address." };
    if (!email.includes("@")) return { _tag: "failed", error: "Enter a valid email address." };
    const exit = await run(FwaiGateway.forgotPassword(options.gateway, email));
    if (Exit.isSuccess(exit)) return { _tag: "sent", email };
    const error = Option.getOrUndefined(Exit.findErrorOption(exit));
    return {
      _tag: "failed",
      error: error
        ? FwaiGateway.describeFwaiPasswordResetError(error)
        : "Could not send the code. Try again.",
    };
  };

  const resetPassword = async (input: {
    readonly email: string;
    readonly code: string;
    readonly newPassword: string;
  }): Promise<FwaiPasswordResetResult> => {
    const email = input.email.trim();
    const code = input.code.trim();
    if (email === "" || code === "" || input.newPassword === "") {
      return { _tag: "rejected", error: "Fill in every field.", resendCode: false };
    }
    if (input.newPassword.length < FWAI_PASSWORD_MIN_LENGTH) {
      return {
        _tag: "rejected",
        error: `Use at least ${FWAI_PASSWORD_MIN_LENGTH} characters for the password.`,
        resendCode: false,
      };
    }
    const exit = await run(
      FwaiGateway.resetPassword(options.gateway, { email, code, newPassword: input.newPassword }),
    );
    if (Exit.isSuccess(exit)) return { _tag: "reset", email };
    const error = Option.getOrUndefined(Exit.findErrorOption(exit));
    return {
      _tag: "rejected",
      error: error
        ? FwaiGateway.describeFwaiPasswordResetError(error)
        : "Could not reset the password. Try again.",
      resendCode: error?.code === "code_expired" || error?.code === "too_many_attempts",
    };
  };

  const verifyCode = async (code: string) => {
    if (state.status !== "codeRequired" || challengeId === null) return;
    const pending = state;
    const exit = await run(
      FwaiGateway.verifyLogin(options.gateway, { challengeId, code: code.trim() }),
    );
    if (state !== pending) return;
    if (Exit.isSuccess(exit)) {
      await adopt(exit.value);
      return;
    }
    const error = Option.getOrUndefined(Exit.findErrorOption(exit));
    const message = error
      ? FwaiGateway.describeFwaiSignInError(error)
      : "Sign-in failed. Try again.";
    // A wrong code may be retried; every other answer means starting over.
    if (error && (error.code === "invalid_code" || error.status === undefined)) {
      setState({ ...pending, error: message });
      return;
    }
    challengeId = null;
    setState({ status: "signedOut", error: message });
  };

  const dismissError = () => {
    if (state.status === "signedOut" && state.error !== null) {
      setState({ status: "signedOut", error: null });
    }
  };

  const cancelCode = () => {
    if (state.status !== "codeRequired") return;
    challengeId = null;
    setState({ status: "signedOut", error: null });
  };

  const signOut = async () => {
    const current = session;
    await clearLocal();
    if (!current) return;
    const exit = await run(FwaiGateway.logout(options.gateway, current.accessToken));
    if (Exit.isFailure(exit))
      reportBackground("sign out of fwai gateway", Cause.squash(exit.cause));
  };

  const deletionFailure = (
    exit: Exit.Failure<unknown, FwaiGateway.FwaiGatewayError>,
  ): FwaiAccountDeletionFailure => {
    const error = Option.getOrUndefined(Exit.findErrorOption(exit));
    switch (error?.code) {
      case "deletion_blocked":
        return { _tag: "blocked", blockers: error.blockers ?? [] };
      case "invalid_code":
        return { _tag: "invalidCode" };
      case "code_send_cooldown":
        return { _tag: "cooldown" };
      case "no_email":
        return { _tag: "noEmail" };
      default:
        return { _tag: "failed", error: error ?? Cause.squash(exit.cause) };
    }
  };

  const signedOutFailure = (): FwaiAccountDeletionFailure => ({
    _tag: "failed",
    error: new Error("Signed out of fwai."),
  });

  /** One account request, retried once after a refresh when the gateway answers 401. */
  const withSession = async <A>(
    request: (
      token: string,
    ) => Effect.Effect<A, FwaiGateway.FwaiGatewayError, HttpClient.HttpClient>,
  ): Promise<Exit.Exit<A, FwaiGateway.FwaiGatewayError> | FwaiAccountDeletionFailure> => {
    let token: string | null;
    try {
      token = await getAccessToken();
    } catch (error) {
      return { _tag: "failed", error };
    }
    if (token === null) return signedOutFailure();
    const exit = await run(request(token));
    if (!isUnauthorized(exit)) return exit;
    // The access token was revoked or rotated elsewhere; one refresh decides.
    let refreshed: PersistedSession | null;
    try {
      refreshed = await refreshNow();
    } catch (error) {
      return { _tag: "failed", error };
    }
    if (!refreshed) return signedOutFailure();
    const retried = await run(request(refreshed.accessToken));
    if (isUnauthorized(retried)) {
      await clearLocal("Your session ended. Sign in again.");
      return signedOutFailure();
    }
    return retried;
  };

  const deletionStatus = async () => {
    const exit = await withSession((token) =>
      FwaiGateway.getAccountDeletion(options.gateway, token),
    );
    if (!Exit.isExit(exit)) return exit;
    if (Exit.isFailure(exit)) return deletionFailure(exit);
    return exit.value.eligible
      ? { _tag: "eligible" as const }
      : { _tag: "blocked" as const, blockers: exit.value.blockers };
  };

  const sendDeletionCode = async () => {
    const exit = await withSession((token) =>
      FwaiGateway.sendAccountDeletionCode(options.gateway, token),
    );
    if (!Exit.isExit(exit)) return exit;
    return Exit.isSuccess(exit) ? { _tag: "sent" as const } : deletionFailure(exit);
  };

  const deleteAccount = async (
    code: string,
    deleteOptions?: {
      readonly signOut?: (signOutLocally: () => Promise<void>) => Promise<void>;
    },
  ) => {
    const exit = await withSession((token) =>
      FwaiGateway.deleteAccount(options.gateway, token, code.trim()),
    );
    if (!Exit.isExit(exit)) return exit;
    if (Exit.isFailure(exit)) return deletionFailure(exit);
    // No logout call: the gateway already revoked this session with the account.
    let signedOut = false;
    const signOutLocally = async () => {
      if (signedOut) return;
      signedOut = true;
      await clearLocal();
    };
    try {
      await deleteOptions?.signOut?.(signOutLocally);
    } catch (error) {
      reportBackground("clean up after deleting the fwai account", error);
    }
    await signOutLocally();
    return { _tag: "deleted" as const };
  };

  const accountResources = () => ({
    user:
      state.status === "loading"
        ? undefined
        : state.status === "signedIn"
          ? { id: state.user.id }
          : null,
  });

  return {
    getState: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    addListener: (listener) => {
      const notify = () => listener(accountResources());
      listeners.add(notify);
      notify();
      return () => listeners.delete(notify);
    },
    start,
    signIn,
    registrationOptions,
    register,
    sendPasswordResetCode,
    resetPassword,
    verifyCode,
    dismissError,
    cancelCode,
    signOut,
    getAccessToken,
    refreshAccessToken,
    checkAccess,
    deletionStatus,
    sendDeletionCode,
    deleteAccount,
  };
}

/** Whether the app should be usable: anything but a definite "no access". */
export function fwaiAccessPermitsUse(access: FwaiAccess): boolean {
  return access !== "denied";
}
