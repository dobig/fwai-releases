import {
  FWAI_PASSWORD_MIN_LENGTH,
  FWAI_PASSWORD_RESET_RESEND_SECONDS,
  type FwaiAccountSession,
  type FwaiAccountState,
  type FwaiInviteCodeField,
  fwaiPasswordResetEmail,
} from "@t3tools/client-runtime/account";
import { type ReactNode, useEffect, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ErrorBanner } from "../../components/ui/ErrorBanner";
import { Notice } from "../../components/ui/Notice";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { PRIVACY_POLICY_URL, TERMS_OF_SERVICE_URL } from "../settings/lib/legal-document-url";
import { fwaiAccountSession, useFwaiAccount } from "./fwaiAccount";
import { fwaiAccountGate } from "./fwaiAccountGateState";

/** Shows the app only to a signed-in account that is not definitely denied fwai access. */
export function FwaiAccountGate(props: { readonly children: ReactNode }) {
  const state = useFwaiAccount();
  // Kept here so returning from the code step does not clear it.
  const [username, setUsername] = useState("");
  const [form, setForm] = useState<"signIn" | "register" | "resetPassword">("signIn");
  const [notice, setNotice] = useState<string | null>(null);
  const gate = fwaiAccountGate(state);
  if (gate === "open" || !fwaiAccountSession || !state) return props.children;
  if (gate === "loading") return <View className="flex-1 bg-screen" />;

  return (
    <GateLayout>
      {state.status === "codeRequired" ? (
        <CodeStep session={fwaiAccountSession} state={state} />
      ) : state.status === "signedIn" ? (
        <SubscriptionRequired session={fwaiAccountSession} />
      ) : form === "register" ? (
        <RegisterStep
          session={fwaiAccountSession}
          onBack={() => setForm("signIn")}
          onCreated={(created) => {
            setUsername(created);
            setForm("signIn");
          }}
        />
      ) : form === "resetPassword" ? (
        <ResetPasswordStep
          session={fwaiAccountSession}
          initialEmail={fwaiPasswordResetEmail(username)}
          onBack={() => setForm("signIn")}
          onReset={(email) => {
            setUsername(email);
            setNotice("Password updated. Sign in with your new password.");
            setForm("signIn");
          }}
        />
      ) : (
        <PasswordStep
          session={fwaiAccountSession}
          username={username}
          onUsernameChange={setUsername}
          error={state.status === "signedOut" ? state.error : null}
          notice={notice}
          onSignIn={() => setNotice(null)}
          onCreateAccount={() => {
            fwaiAccountSession?.dismissError();
            setNotice(null);
            setForm("register");
          }}
          onForgotPassword={() => {
            fwaiAccountSession?.dismissError();
            setNotice(null);
            setForm("resetPassword");
          }}
        />
      )}
    </GateLayout>
  );
}

function GateLayout(props: { readonly children: ReactNode }) {
  const insets = useSafeAreaInsets();
  return (
    <KeyboardAvoidingView behavior="padding" className="flex-1 bg-screen">
      <ScrollView
        keyboardShouldPersistTaps="handled"
        contentContainerClassName="grow justify-center px-6"
        contentContainerStyle={{ paddingTop: insets.top + 24, paddingBottom: insets.bottom + 24 }}
      >
        <View className="w-full max-w-[420px] gap-4 self-center">{props.children}</View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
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

function PasswordStep(props: {
  readonly session: FwaiAccountSession;
  readonly username: string;
  readonly onUsernameChange: (value: string) => void;
  readonly error: string | null;
  readonly notice: string | null;
  readonly onSignIn: () => void;
  readonly onCreateAccount: () => void;
  readonly onForgotPassword: () => void;
}) {
  const { username } = props;
  const [password, setPassword] = useState("");
  const [pending, run] = usePending();
  const canSubmit = username.trim() !== "" && password !== "";
  const submit = () => {
    if (!canSubmit) return;
    props.onSignIn();
    run(() => props.session.signIn({ username, password }));
  };

  return (
    <>
      <Text textRole="largeTitle" className="font-t3-bold">
        Sign in to fwai
      </Text>
      {props.error ? (
        <ErrorBanner message={props.error} />
      ) : props.notice ? (
        <Notice message={props.notice} icon="checkmark.circle" />
      ) : null}
      <AppTextInput
        accessibilityLabel="Username or email"
        placeholder="Username or email"
        autoCapitalize="none"
        autoCorrect={false}
        autoComplete="username"
        textContentType="username"
        returnKeyType="next"
        editable={!pending}
        value={username}
        onChangeText={props.onUsernameChange}
      />
      <AppTextInput
        accessibilityLabel="Password"
        placeholder="Password"
        secureTextEntry
        autoCapitalize="none"
        autoCorrect={false}
        autoComplete="current-password"
        textContentType="password"
        returnKeyType="go"
        editable={!pending}
        value={password}
        onChangeText={setPassword}
        onSubmitEditing={submit}
      />
      <Button
        label="Sign in"
        tone="primary"
        fullWidth
        loading={pending}
        disabled={!canSubmit}
        onPress={submit}
      />
      <Button
        label="Forgot password?"
        tone="text"
        fullWidth
        disabled={pending}
        onPress={props.onForgotPassword}
      />
      <Button
        label="Create account"
        tone="text"
        fullWidth
        disabled={pending}
        onPress={props.onCreateAccount}
      />
    </>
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

function ResetPasswordStep(props: {
  readonly session: FwaiAccountSession;
  readonly initialEmail: string;
  readonly onBack: () => void;
  readonly onReset: (email: string) => void;
}) {
  const { session } = props;
  const [email, setEmail] = useState(props.initialEmail);
  // The address the code went to; the code step is shown once there is one.
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, run] = usePending();
  const [secondsLeft, restartCountdown] = useResendCountdown();

  const sendCode = () => {
    const to = sentTo ?? email;
    if (to.trim() === "") return;
    run(async () => {
      const result = await session.sendPasswordResetCode(to);
      if (result._tag === "failed") {
        setError(result.error);
        return;
      }
      setError(null);
      setCode("");
      setSentTo(result.email);
      restartCountdown();
    });
  };

  if (sentTo === null) {
    return (
      <>
        <Text textRole="largeTitle" className="font-t3-bold">
          Reset your password
        </Text>
        <Text className="text-foreground-muted">We will email you a code to reset it.</Text>
        {error ? <ErrorBanner message={error} /> : null}
        <AppTextInput
          accessibilityLabel="Email"
          placeholder="Email"
          autoCapitalize="none"
          autoCorrect={false}
          autoComplete="email"
          textContentType="emailAddress"
          keyboardType="email-address"
          returnKeyType="send"
          editable={!pending}
          value={email}
          onChangeText={setEmail}
          onSubmitEditing={sendCode}
        />
        <Button
          label="Send code"
          tone="primary"
          fullWidth
          loading={pending}
          disabled={email.trim() === ""}
          onPress={sendCode}
        />
        <Button label="Back" tone="text" fullWidth disabled={pending} onPress={props.onBack} />
      </>
    );
  }

  const canSubmit = code.trim() !== "" && password !== "";
  const submit = () => {
    if (!canSubmit) return;
    run(async () => {
      const result = await session.resetPassword({ email: sentTo, code, newPassword: password });
      if (result._tag === "reset") {
        props.onReset(result.email);
        return;
      }
      if (result.resendCode) setCode("");
      setError(result.error);
    });
  };

  return (
    <>
      <Text textRole="largeTitle" className="font-t3-bold">
        Check your email
      </Text>
      <Text className="text-foreground-muted">If an account uses {sentTo}, we sent it a code.</Text>
      {error ? <ErrorBanner message={error} /> : null}
      <AppTextInput
        accessibilityLabel="Code"
        placeholder="Code"
        autoCapitalize="none"
        autoCorrect={false}
        autoComplete="one-time-code"
        textContentType="oneTimeCode"
        keyboardType="number-pad"
        returnKeyType="next"
        editable={!pending}
        value={code}
        onChangeText={setCode}
      />
      <AppTextInput
        accessibilityLabel="New password"
        placeholder={`New password (at least ${FWAI_PASSWORD_MIN_LENGTH} characters)`}
        secureTextEntry
        autoCapitalize="none"
        autoCorrect={false}
        autoComplete="new-password"
        textContentType="newPassword"
        returnKeyType="go"
        editable={!pending}
        value={password}
        onChangeText={setPassword}
        onSubmitEditing={submit}
      />
      <Button
        label="Reset password"
        tone="primary"
        fullWidth
        loading={pending}
        disabled={!canSubmit}
        onPress={submit}
      />
      <Button
        label={secondsLeft > 0 ? `Resend code (${secondsLeft}s)` : "Resend code"}
        tone="text"
        fullWidth
        disabled={pending || secondsLeft > 0}
        onPress={sendCode}
      />
      <Button
        label="Change email"
        tone="text"
        fullWidth
        disabled={pending}
        onPress={() => {
          setError(null);
          setSentTo(null);
        }}
      />
    </>
  );
}

function RegisterStep(props: {
  readonly session: FwaiAccountSession;
  readonly onBack: () => void;
  readonly onCreated: (username: string) => void;
}) {
  const { session } = props;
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

  const canSubmit = agreed && username.trim() !== "" && email.trim() !== "" && password !== "";
  const submit = () => {
    if (!canSubmit) return;
    run(async () => {
      const result = await session.register(
        { username, email, password, inviteCode },
        inviteField ?? "optional",
      );
      if (result._tag === "created") {
        props.onCreated(result.username);
        return;
      }
      if (result.inviteCodeRequired) setInviteField("required");
      setError(result.error);
    });
  };
  const showInvite = inviteField !== "hidden";
  const openDocument = (url: string | null) => {
    if (url) void tryOpenExternalUrl(url);
  };

  return (
    <>
      <Text textRole="largeTitle" className="font-t3-bold">
        Create a fwai account
      </Text>
      <Text className="text-foreground-muted">We will email you a code to confirm it.</Text>
      {error ? <ErrorBanner message={error} /> : null}
      <AppTextInput
        accessibilityLabel="Username"
        placeholder="Username"
        autoCapitalize="none"
        autoCorrect={false}
        autoComplete="username-new"
        textContentType="username"
        returnKeyType="next"
        editable={!pending}
        value={username}
        onChangeText={setUsername}
      />
      <AppTextInput
        accessibilityLabel="Email"
        placeholder="Email"
        autoCapitalize="none"
        autoCorrect={false}
        autoComplete="email"
        textContentType="emailAddress"
        keyboardType="email-address"
        returnKeyType="next"
        editable={!pending}
        value={email}
        onChangeText={setEmail}
      />
      <AppTextInput
        accessibilityLabel="Password"
        placeholder={`Password (at least ${FWAI_PASSWORD_MIN_LENGTH} characters)`}
        secureTextEntry
        autoCapitalize="none"
        autoCorrect={false}
        autoComplete="new-password"
        textContentType="newPassword"
        returnKeyType={showInvite ? "next" : "go"}
        editable={!pending}
        value={password}
        onChangeText={setPassword}
        onSubmitEditing={showInvite ? undefined : submit}
      />
      {showInvite ? (
        <AppTextInput
          accessibilityLabel="Invite code"
          placeholder={inviteField === "required" ? "Invite code" : "Invite code (optional)"}
          autoCapitalize="none"
          autoCorrect={false}
          autoComplete="off"
          returnKeyType="go"
          editable={!pending}
          value={inviteCode}
          onChangeText={setInviteCode}
          onSubmitEditing={submit}
        />
      ) : null}
      <View className="flex-row items-start gap-3">
        <Pressable
          accessibilityRole="checkbox"
          accessibilityLabel="I agree to the Terms of Service and Privacy Policy"
          accessibilityState={{ checked: agreed, disabled: pending }}
          className="py-1 active:opacity-70"
          disabled={pending}
          onPress={() => setAgreed((value) => !value)}
        >
          <SymbolView
            name={agreed ? "checkmark.circle.fill" : "circle"}
            size={22}
            tintColorClassName={agreed ? "accent-icon" : "accent-foreground-muted"}
            type="monochrome"
          />
        </Pressable>
        {/* The links are nested spans so the sentence wraps; a tap elsewhere on it toggles.
            It stays accessible: iOS drops the nested link elements of a non-accessible Text. */}
        <Text
          className="flex-1 py-1 text-foreground"
          disabled={pending}
          suppressHighlighting
          onPress={() => setAgreed((value) => !value)}
        >
          I agree to the{" "}
          <Text
            accessibilityRole="link"
            className="text-foreground underline"
            onPress={() => openDocument(TERMS_OF_SERVICE_URL)}
          >
            Terms of Service
          </Text>{" "}
          and{" "}
          <Text
            accessibilityRole="link"
            className="text-foreground underline"
            onPress={() => openDocument(PRIVACY_POLICY_URL)}
          >
            Privacy Policy
          </Text>
          .
        </Text>
      </View>
      <Button
        label="Create account"
        tone="primary"
        fullWidth
        loading={pending}
        disabled={!canSubmit}
        onPress={submit}
      />
      <Button label="Back" tone="text" fullWidth disabled={pending} onPress={props.onBack} />
    </>
  );
}

function CodeStep(props: {
  readonly session: FwaiAccountSession;
  readonly state: Extract<FwaiAccountState, { status: "codeRequired" }>;
}) {
  const [code, setCode] = useState("");
  const [pending, run] = usePending();
  const submit = () => {
    if (code.trim() !== "") run(() => props.session.verifyCode(code));
  };

  return (
    <>
      <Text textRole="largeTitle" className="font-t3-bold">
        Check your email
      </Text>
      <Text className="text-foreground-muted">Enter the code sent to {props.state.emailHint}.</Text>
      {props.state.codeSent ? null : (
        <Text className="text-foreground-muted">We already sent a code; it still works.</Text>
      )}
      {props.state.error ? <ErrorBanner message={props.state.error} /> : null}
      <AppTextInput
        accessibilityLabel="Code"
        placeholder="Code"
        autoCapitalize="none"
        autoCorrect={false}
        autoComplete="one-time-code"
        textContentType="oneTimeCode"
        keyboardType="number-pad"
        returnKeyType="go"
        editable={!pending}
        value={code}
        onChangeText={setCode}
        onSubmitEditing={submit}
      />
      <Button
        label="Verify"
        tone="primary"
        fullWidth
        loading={pending}
        disabled={code.trim() === ""}
        onPress={submit}
      />
      <Button
        label="Back"
        tone="text"
        fullWidth
        disabled={pending}
        onPress={props.session.cancelCode}
      />
    </>
  );
}

function SubscriptionRequired(props: { readonly session: FwaiAccountSession }) {
  const [pending, run] = usePending();
  return (
    <>
      <Text textRole="largeTitle" className="font-t3-bold">
        Subscription required
      </Text>
      <Text className="text-foreground-muted">
        This account has no fwai access. It needs an active plan or an organisation licence.
      </Text>
      <Button
        label="Check again"
        tone="primary"
        fullWidth
        loading={pending}
        onPress={() => run(() => props.session.checkAccess({ force: true }))}
      />
      <Button
        label="Sign out"
        tone="text"
        fullWidth
        disabled={pending}
        onPress={() => void props.session.signOut()}
      />
    </>
  );
}
