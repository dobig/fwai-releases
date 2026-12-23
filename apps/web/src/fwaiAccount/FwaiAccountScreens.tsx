import {
  FWAI_PASSWORD_MIN_LENGTH,
  type FwaiAccountSession,
  type FwaiAccountUser,
  type FwaiInviteCodeField,
} from "@t3tools/client-runtime/account";
import {
  VAULT_SYNC_JOIN_CHOICE_DESCRIPTION,
  VAULT_SYNC_JOIN_CHOICE_LABEL,
} from "@t3tools/client-runtime/vault";
import { type SubmitEvent, useEffect, useState } from "react";

import { VAULT_JOIN_ON_LINK_STORAGE_KEY, VaultJoinOnLinkSchema } from "../cloud/connectAutoEnable";
import { Alert, AlertDescription } from "../components/ui/alert";
import { Button } from "../components/ui/button";
import { Checkbox } from "../components/ui/checkbox";
import { isElectron } from "../env";
import { removeLocalStorageItem, setLocalStorageItem } from "../hooks/useLocalStorage";
import { Input } from "../components/ui/input";
import { Label } from "../components/ui/label";
import { StandalonePage, StandalonePageHeader } from "../components/ui/standalone-page";
import { PRIVACY_POLICY_URL } from "../legalLinks";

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
  if (!message) return null;
  return (
    <Alert variant="error">
      <AlertDescription>{message}</AlertDescription>
    </Alert>
  );
}

/** The signed-out screens: sign-in, and the sign-up form it opens. */
export function FwaiSignedOutScreen({
  session,
  error,
}: {
  readonly session: FwaiAccountSession;
  readonly error: string | null;
}) {
  const [mode, setMode] = useState<"signIn" | "register">("signIn");
  const [username, setUsername] = useState("");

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
      username={username}
      onUsernameChange={setUsername}
      onCreateAccount={() => {
        session.dismissError();
        setMode("register");
      }}
    />
  );
}

function FwaiSignInScreen({
  session,
  error,
  username,
  onUsernameChange,
  onCreateAccount,
}: {
  readonly session: FwaiAccountSession;
  readonly error: string | null;
  readonly username: string;
  readonly onUsernameChange: (value: string) => void;
  readonly onCreateAccount: () => void;
}) {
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
      <StandalonePageHeader title="Sign in to fwai" description="Use your fwai account." />
      <form className="mt-6 space-y-4" onSubmit={submit}>
        <div className="space-y-2">
          <Label htmlFor="fwai-username">Username or email</Label>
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
          <Label htmlFor="fwai-password">Password</Label>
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
              <span>{VAULT_SYNC_JOIN_CHOICE_LABEL}</span>
              <span className="text-xs text-muted-foreground">
                {VAULT_SYNC_JOIN_CHOICE_DESCRIPTION}
              </span>
            </span>
          </label>
        ) : null}
        <ErrorAlert message={error} />
        <div className="flex flex-wrap gap-2">
          <Button type="submit" disabled={pending || username.trim() === "" || password === ""}>
            {pending ? "Signing in..." : "Sign in"}
          </Button>
          <Button variant="outline" disabled={pending} onClick={onCreateAccount}>
            Create account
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
        title="Create a fwai account"
        description="We will email you a code to confirm it."
      />
      <form className="mt-6 space-y-4" onSubmit={submit}>
        <div className="space-y-2">
          <Label htmlFor="fwai-register-username">Username</Label>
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
          <Label htmlFor="fwai-register-email">Email</Label>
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
          <Label htmlFor="fwai-register-password">Password</Label>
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
            At least {FWAI_PASSWORD_MIN_LENGTH} characters.
          </p>
        </div>
        {inviteField !== "hidden" ? (
          <div className="space-y-2">
            <Label htmlFor="fwai-register-invite">
              {inviteField === "required" ? "Invite code" : "Invite code (optional)"}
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
            I agree to the{" "}
            {PRIVACY_POLICY_URL ? (
              <a
                className="underline decoration-current/40 underline-offset-2 hover:text-muted-foreground"
                href={PRIVACY_POLICY_URL}
                target="_blank"
                rel="noreferrer noopener"
              >
                Privacy Policy
              </a>
            ) : (
              "Privacy Policy"
            )}
            .
          </span>
        </label>
        <ErrorAlert message={error} />
        <div className="flex flex-wrap gap-2">
          <Button type="submit" disabled={pending || !filled || !agreed}>
            {pending ? "Creating account..." : "Create account"}
          </Button>
          <Button variant="outline" disabled={pending} onClick={onBack}>
            Back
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
  const [code, setCode] = useState("");
  const [pending, run] = usePending();

  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    run(() => session.verifyCode(code));
  };

  return (
    <StandalonePage>
      <StandalonePageHeader
        title="Check your email"
        description={
          codeSent
            ? `Enter the code sent to ${emailHint}.`
            : `Enter the code sent to ${emailHint}. We already sent a code; it still works.`
        }
      />
      <form className="mt-6 space-y-4" onSubmit={submit}>
        <div className="space-y-2">
          <Label htmlFor="fwai-code">Code</Label>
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
            {pending ? "Verifying..." : "Verify"}
          </Button>
          <Button variant="outline" disabled={pending} onClick={() => session.cancelCode()}>
            Back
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
  const [checking, runCheck] = usePending();
  const [signingOut, runSignOut] = usePending();

  return (
    <StandalonePage>
      <StandalonePageHeader
        context={user.email ?? user.username}
        title="Subscription required"
        description="This account does not have access to fwai. It needs an active plan or a licence from your organisation."
      />
      <div className="mt-6 flex flex-wrap gap-2">
        <Button
          disabled={checking || signingOut}
          onClick={() => runCheck(() => session.checkAccess({ force: true }))}
        >
          {checking ? "Checking..." : "Check again"}
        </Button>
        <Button
          variant="outline"
          disabled={signingOut}
          onClick={() => runSignOut(() => session.signOut())}
        >
          Sign out
        </Button>
      </div>
    </StandalonePage>
  );
}
