import {
  FWAI_PASSWORD_MIN_LENGTH,
  FWAI_PASSWORD_RESET_RESEND_SECONDS,
  type FwaiAccountSession,
  type FwaiAccountUser,
  type FwaiInviteCodeField,
  fwaiPasswordResetEmail,
} from "@t3tools/client-runtime/account";
import {
  VAULT_SYNC_JOIN_CHOICE_DESCRIPTION,
  VAULT_SYNC_JOIN_CHOICE_LABEL,
} from "@t3tools/client-runtime/vault";
import { type SubmitEvent, useEffect, useState } from "react";
import { T, Var, useGT, useMessages } from "gt-react";

import { VAULT_JOIN_ON_LINK_STORAGE_KEY, VaultJoinOnLinkSchema } from "../cloud/connectAutoEnable";
import { Alert, AlertDescription } from "../components/ui/alert";
import { Button } from "../components/ui/button";
import { Checkbox } from "../components/ui/checkbox";
import { isElectron } from "../env";
import { removeLocalStorageItem, setLocalStorageItem } from "../hooks/useLocalStorage";
import { knownCopy } from "../fwai/knownCopy";
import { Input } from "../components/ui/input";
import { Label } from "../components/ui/label";
import { StandalonePage, StandalonePageHeader } from "../components/ui/standalone-page";
import { PRIVACY_POLICY_URL, TERMS_OF_SERVICE_URL } from "../legalLinks";

export function FwaiAccountLoadingScreen() {
  return <div className="h-full bg-background" aria-busy="true" />;
}

function usePending() {
  const [pending, setPending] = useState(false);
  const run = (operation: () => Promise<void>) => {
    if (pending) return;
    setPending(true);
    void operation().finally(() => setPending(false));
  };
  return [pending, run] as const;
}

function ErrorAlert({ message }: { readonly message: string | null }) {
  const m = useMessages();
  if (!message) return null;
  return (
    <Alert variant="error">
      <AlertDescription>{knownCopy(message, m)}</AlertDescription>
    </Alert>
  );
}

/** Seconds until the reset code may be sent again, and a restart for when it was sent. */
function useResendCountdown() {
  const [deadline, setDeadline] = useState(0);
  const [now, setNow] = useState(0);
  const secondsLeft = Math.max(0, Math.ceil((deadline - now) / 1000));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ticks a local clock until the countdown ends; no network
  useEffect(() => {
    if (deadline === 0) return;
    const timer = setInterval(() => {
      const tick = Date.now();
      setNow(tick);
      if (tick >= deadline) clearInterval(timer);
    }, 1000);
    return () => clearInterval(timer);
  }, [deadline]);
  const restart = () => {
    const sentAt = Date.now();
    setNow(sentAt);
    setDeadline(sentAt + FWAI_PASSWORD_RESET_RESEND_SECONDS * 1000);
  };
  return [secondsLeft, restart] as const;
}

/** The signed-out screens: sign-in, and the sign-up and password-reset forms it opens. */
export function FwaiSignedOutScreen({
  session,
  error,
}: {
  readonly session: FwaiAccountSession;
  readonly error: string | null;
}) {
  const gt = useGT();
  const [mode, setMode] = useState<"signIn" | "register" | "resetPassword">("signIn");
  const [username, setUsername] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const open = (next: "register" | "resetPassword") => {
    session.dismissError();
    setNotice(null);
    setMode(next);
  };

  if (mode === "resetPassword") {
    return (
      <FwaiResetPasswordScreen
        session={session}
        initialEmail={fwaiPasswordResetEmail(username)}
        onBack={() => setMode("signIn")}
        onReset={(email) => {
          setUsername(email);
          setNotice(gt`Password updated. Sign in with your new password.`);
          setMode("signIn");
        }}
      />
    );
  }
  if (mode === "register") {
    return (
      <FwaiRegisterScreen
        session={session}
        onBack={() => setMode("signIn")}
        onCreated={(created) => {
          setUsername(created);
          setMode("signIn");
        }}
      />
    );
  }
  return (
    <FwaiSignInScreen
      session={session}
      error={error}
      notice={notice}
      username={username}
      onUsernameChange={setUsername}
      onCreateAccount={() => open("register")}
      onForgotPassword={() => open("resetPassword")}
    />
  );
}

function FwaiSignInScreen({
  session,
  error,
  notice,
  username,
  onUsernameChange,
  onCreateAccount,
  onForgotPassword,
}: {
  readonly session: FwaiAccountSession;
  readonly error: string | null;
  readonly notice: string | null;
  readonly username: string;
  readonly onUsernameChange: (value: string) => void;
  readonly onCreateAccount: () => void;
  readonly onForgotPassword: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [password, setPassword] = useState("");
  const [joinSecretSharing, setJoinSecretSharing] = useState(false);
  const [pending, run] = usePending();

  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    // The desktop links its environment after sign-in; ConnectAutoEnableCoordinator applies this.
    if (isElectron) {
      if (joinSecretSharing) {
        setLocalStorageItem(VAULT_JOIN_ON_LINK_STORAGE_KEY, true, VaultJoinOnLinkSchema);
      } else {
        removeLocalStorageItem(VAULT_JOIN_ON_LINK_STORAGE_KEY);
      }
    }
    run(() => session.signIn({ username, password }));
  };

  return (
    <StandalonePage>
      <StandalonePageHeader title={gt`Sign in to fwai`} description={gt`Use your fwai account.`} />
      <form className="mt-6 space-y-4" onSubmit={submit}>
        <div className="space-y-2">
          <Label htmlFor="fwai-username">
            <T>Username or email</T>
          </Label>
          <Input
            id="fwai-username"
            nativeInput
            autoCapitalize="none"
            autoComplete="username"
            autoCorrect="off"
            spellCheck={false}
            disabled={pending}
            value={username}
            onChange={(event) => onUsernameChange(event.currentTarget.value)}
          />
        </div>
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <Label htmlFor="fwai-password">
              <T>Password</T>
            </Label>
            <Button variant="link" size="xs" disabled={pending} onClick={onForgotPassword}>
              <T>Forgot password?</T>
            </Button>
          </div>
          <Input
            id="fwai-password"
            nativeInput
            type="password"
            autoComplete="current-password"
            disabled={pending}
            value={password}
            onChange={(event) => setPassword(event.currentTarget.value)}
          />
        </div>
        {isElectron ? (
          <label className="flex cursor-pointer items-start gap-2 text-sm">
            <Checkbox
              checked={joinSecretSharing}
              disabled={pending}
              onCheckedChange={(checked) => setJoinSecretSharing(checked === true)}
            />
            <span className="flex flex-col gap-1">
              <span>{m(VAULT_SYNC_JOIN_CHOICE_LABEL)}</span>
              <span className="text-xs text-muted-foreground">
                {m(VAULT_SYNC_JOIN_CHOICE_DESCRIPTION)}
              </span>
            </span>
          </label>
        ) : null}
        <ErrorAlert message={error} />
        {error === null && notice !== null ? (
          <Alert variant="success">
            <AlertDescription>{notice}</AlertDescription>
          </Alert>
        ) : null}
        <div className="flex flex-wrap gap-2">
          <Button type="submit" disabled={pending || username.trim() === "" || password === ""}>
            {pending ? gt`Signing in...` : gt`Sign in`}
          </Button>
          <Button variant="outline" disabled={pending} onClick={onCreateAccount}>
            <T>Create account</T>
          </Button>
        </div>
      </form>
    </StandalonePage>
  );
}

function FwaiRegisterScreen({
  session,
  onBack,
  onCreated,
}: {
  readonly session: FwaiAccountSession;
  readonly onBack: () => void;
  readonly onCreated: (username: string) => void;
}) {
  const gt = useGT();
  const [username, setUsername] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [inviteCode, setInviteCode] = useState("");
  const [agreed, setAgreed] = useState(false);
  // Null until the gateway says; the form works meanwhile and treats the code as optional.
  const [inviteField, setInviteField] = useState<FwaiInviteCodeField | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, run] = usePending();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the gateway's sign-up options once
  useEffect(() => {
    let current = true;
    void session.registrationOptions().then((field) => {
      if (current) setInviteField((known) => (known === "required" ? known : field));
    });
    return () => {
      current = false;
    };
  }, [session]);

  const filled = username.trim() !== "" && email.trim() !== "" && password !== "";
  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!agreed) return;
    run(async () => {
      const result = await session.register(
        { username, email, password, inviteCode },
        inviteField ?? "optional",
      );
      if (result._tag === "created") {
        onCreated(result.username);
        return;
      }
      if (result.inviteCodeRequired) setInviteField("required");
      setError(result.error);
    });
  };

  return (
    <StandalonePage>
      <StandalonePageHeader
        title={gt`Create a fwai account`}
        description={gt`We will email you a code to confirm it.`}
      />
      <form className="mt-6 space-y-4" onSubmit={submit}>
        <div className="space-y-2">
          <Label htmlFor="fwai-register-username">
            <T>Username</T>
          </Label>
          <Input
            id="fwai-register-username"
            nativeInput
            autoCapitalize="none"
            autoComplete="username"
            autoCorrect="off"
            spellCheck={false}
            disabled={pending}
            value={username}
            onChange={(event) => setUsername(event.currentTarget.value)}
          />
        </div>
        <div className="space-y-2">
          <Label htmlFor="fwai-register-email">
            <T>Email</T>
          </Label>
          <Input
            id="fwai-register-email"
            nativeInput
            type="email"
            autoCapitalize="none"
            autoComplete="email"
            autoCorrect="off"
            spellCheck={false}
            disabled={pending}
            value={email}
            onChange={(event) => setEmail(event.currentTarget.value)}
          />
        </div>
        <div className="space-y-2">
          <Label htmlFor="fwai-register-password">
            <T>Password</T>
          </Label>
          <Input
            id="fwai-register-password"
            nativeInput
            type="password"
            autoComplete="new-password"
            disabled={pending}
            value={password}
            onChange={(event) => setPassword(event.currentTarget.value)}
          />
          <p className="text-xs text-muted-foreground">
            <T>
              At least <Var>{FWAI_PASSWORD_MIN_LENGTH}</Var> characters.
            </T>
          </p>
        </div>
        {inviteField !== "hidden" ? (
          <div className="space-y-2">
            <Label htmlFor="fwai-register-invite">
              {inviteField === "required" ? gt`Invite code` : gt`Invite code (optional)`}
            </Label>
            <Input
              id="fwai-register-invite"
              nativeInput
              autoCapitalize="none"
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
              disabled={pending}
              value={inviteCode}
              onChange={(event) => setInviteCode(event.currentTarget.value)}
            />
          </div>
        ) : null}
        <label className="flex cursor-pointer items-start gap-2 text-sm">
          <Checkbox
            checked={agreed}
            disabled={pending}
            onCheckedChange={(checked) => setAgreed(checked === true)}
          />
          <span>
            {PRIVACY_POLICY_URL ? (
              <T>
                I agree to the{" "}
                <a
                  className="underline decoration-current/40 underline-offset-2 hover:text-muted-foreground"
                  href={TERMS_OF_SERVICE_URL}
                  target="_blank"
                  rel="noreferrer noopener"
                >
                  Terms of Service
                </a>{" "}
                and{" "}
                <a
                  className="underline decoration-current/40 underline-offset-2 hover:text-muted-foreground"
                  href={PRIVACY_POLICY_URL}
                  target="_blank"
                  rel="noreferrer noopener"
                >
                  Privacy Policy
                </a>
                .
              </T>
            ) : (
              <T>
                I agree to the{" "}
                <a
                  className="underline decoration-current/40 underline-offset-2 hover:text-muted-foreground"
                  href={TERMS_OF_SERVICE_URL}
                  target="_blank"
                  rel="noreferrer noopener"
                >
                  Terms of Service
                </a>{" "}
                and Privacy Policy.
              </T>
            )}
          </span>
        </label>
        <ErrorAlert message={error} />
        <div className="flex flex-wrap gap-2">
          <Button type="submit" disabled={pending || !filled || !agreed}>
            {pending ? gt`Creating account...` : gt`Create account`}
          </Button>
          <Button variant="outline" disabled={pending} onClick={onBack}>
            <T>Back</T>
          </Button>
        </div>
      </form>
    </StandalonePage>
  );
}

function FwaiResetPasswordScreen({
  session,
  initialEmail,
  onBack,
  onReset,
}: {
  readonly session: FwaiAccountSession;
  readonly initialEmail: string;
  readonly onBack: () => void;
  readonly onReset: (email: string) => void;
}) {
  const gt = useGT();
  const [email, setEmail] = useState(initialEmail);
  // The address the code went to; the code step is shown once there is one.
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, run] = usePending();
  const [secondsLeft, restartCountdown] = useResendCountdown();

  const sendCode = () =>
    run(async () => {
      const result = await session.sendPasswordResetCode(sentTo ?? email);
      if (result._tag === "failed") {
        setError(result.error);
        return;
      }
      setError(null);
      setCode("");
      setSentTo(result.email);
      restartCountdown();
    });

  if (sentTo === null) {
    return (
      <StandalonePage>
        <StandalonePageHeader
          title={gt`Reset your password`}
          description={gt`We will email you a code to reset it.`}
        />
        <form
          className="mt-6 space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            sendCode();
          }}
        >
          <div className="space-y-2">
            <Label htmlFor="fwai-reset-email">
              <T>Email</T>
            </Label>
            <Input
              id="fwai-reset-email"
              nativeInput
              type="email"
              autoCapitalize="none"
              autoComplete="email"
              autoCorrect="off"
              spellCheck={false}
              disabled={pending}
              value={email}
              onChange={(event) => setEmail(event.currentTarget.value)}
            />
          </div>
          <ErrorAlert message={error} />
          <div className="flex flex-wrap gap-2">
            <Button type="submit" disabled={pending || email.trim() === ""}>
              {pending ? gt`Sending...` : gt`Send code`}
            </Button>
            <Button variant="outline" disabled={pending} onClick={onBack}>
              <T>Back</T>
            </Button>
          </div>
        </form>
      </StandalonePage>
    );
  }

  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    run(async () => {
      const result = await session.resetPassword({ email: sentTo, code, newPassword: password });
      if (result._tag === "reset") {
        onReset(result.email);
        return;
      }
      if (result.resendCode) setCode("");
      setError(result.error);
    });
  };

  return (
    <StandalonePage>
      <StandalonePageHeader
        title={gt`Check your email`}
        description={gt`If an account uses ${{ email: sentTo }}, we sent it a code.`}
      />
      <form className="mt-6 space-y-4" onSubmit={submit}>
        <div className="space-y-2">
          <Label htmlFor="fwai-reset-code">
            <T>Code</T>
          </Label>
          <Input
            id="fwai-reset-code"
            nativeInput
            autoComplete="one-time-code"
            inputMode="numeric"
            spellCheck={false}
            disabled={pending}
            value={code}
            onChange={(event) => setCode(event.currentTarget.value)}
          />
        </div>
        <div className="space-y-2">
          <Label htmlFor="fwai-reset-password">
            <T>New password</T>
          </Label>
          <Input
            id="fwai-reset-password"
            nativeInput
            type="password"
            autoComplete="new-password"
            disabled={pending}
            value={password}
            onChange={(event) => setPassword(event.currentTarget.value)}
          />
          <p className="text-xs text-muted-foreground">
            <T>
              At least <Var>{FWAI_PASSWORD_MIN_LENGTH}</Var> characters.
            </T>
          </p>
        </div>
        <ErrorAlert message={error} />
        <div className="flex flex-wrap gap-2">
          <Button type="submit" disabled={pending || code.trim() === "" || password === ""}>
            {pending ? gt`Resetting...` : gt`Reset password`}
          </Button>
          <Button variant="outline" disabled={pending || secondsLeft > 0} onClick={sendCode}>
            {secondsLeft > 0 ? gt`Resend code (${{ seconds: secondsLeft }}s)` : gt`Resend code`}
          </Button>
          <Button
            variant="outline"
            disabled={pending}
            onClick={() => {
              setError(null);
              setSentTo(null);
            }}
          >
            <T>Change email</T>
          </Button>
        </div>
      </form>
    </StandalonePage>
  );
}

export function FwaiSignInCodeScreen({
  session,
  emailHint,
  codeSent,
  error,
}: {
  readonly session: FwaiAccountSession;
  readonly emailHint: string;
  readonly codeSent: boolean;
  readonly error: string | null;
}) {
  const gt = useGT();
  const [code, setCode] = useState("");
  const [pending, run] = usePending();

  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    run(() => session.verifyCode(code));
  };

  return (
    <StandalonePage>
      <StandalonePageHeader
        title={gt`Check your email`}
        description={
          codeSent
            ? gt`Enter the code sent to ${{ email: emailHint }}.`
            : gt`Enter the code sent to ${{ email: emailHint }}. We already sent a code; it still works.`
        }
      />
      <form className="mt-6 space-y-4" onSubmit={submit}>
        <div className="space-y-2">
          <Label htmlFor="fwai-code">
            <T>Code</T>
          </Label>
          <Input
            id="fwai-code"
            nativeInput
            autoComplete="one-time-code"
            inputMode="numeric"
            spellCheck={false}
            disabled={pending}
            value={code}
            onChange={(event) => setCode(event.currentTarget.value)}
          />
        </div>
        <ErrorAlert message={error} />
        <div className="flex flex-wrap gap-2">
          <Button type="submit" disabled={pending || code.trim() === ""}>
            {pending ? gt`Verifying...` : gt`Verify`}
          </Button>
          <Button variant="outline" disabled={pending} onClick={() => session.cancelCode()}>
            <T>Back</T>
          </Button>
        </div>
      </form>
    </StandalonePage>
  );
}

export function FwaiSubscriptionRequiredScreen({
  session,
  user,
}: {
  readonly session: FwaiAccountSession;
  readonly user: FwaiAccountUser;
}) {
  const gt = useGT();
  const [checking, runCheck] = usePending();
  const [signingOut, runSignOut] = usePending();

  return (
    <StandalonePage>
      <StandalonePageHeader
        context={user.email ?? user.username}
        title={gt`Subscription required`}
        description={gt`This account does not have access to fwai. It needs an active plan or a licence from your organisation.`}
      />
      <div className="mt-6 flex flex-wrap gap-2">
        <Button
          disabled={checking || signingOut}
          onClick={() => runCheck(() => session.checkAccess({ force: true }))}
        >
          {checking ? gt`Checking...` : gt`Check again`}
        </Button>
        <Button
          variant="outline"
          disabled={signingOut}
          onClick={() => runSignOut(() => session.signOut())}
        >
          <T>Sign out</T>
        </Button>
      </div>
    </StandalonePage>
  );
}
