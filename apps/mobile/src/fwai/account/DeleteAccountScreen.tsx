import { useNavigation } from "@react-navigation/native";
import type { FwaiAccountDeletionFailure } from "@t3tools/client-runtime/account";
import { fwaiSignInAgainNotice } from "@t3tools/client-runtime/fwai-gateway";
import { CHAT_COPY, RelayChatConversations } from "@t3tools/client-runtime/state/chat";
import * as Effect from "effect/Effect";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ErrorBanner } from "../../components/ui/ErrorBanner";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListSection } from "../../components/ui/ListSection";
import { fwaiAccountSession, useFwaiAccount } from "../../features/cloud/fwaiAccount";
import { chat } from "../../state/chat";
import { useAtomCommand } from "../../state/use-atom-command";
import { ChatSheet } from "../chat/ChatSheet";

type Step =
  | { readonly kind: "loading" }
  | { readonly kind: "unavailable" }
  | { readonly kind: "blocked"; readonly blockers: ReadonlyArray<string> }
  | { readonly kind: "ready" }
  | { readonly kind: "code" };

type Gt = ReturnType<typeof useGT>;

async function loadStep(): Promise<Step> {
  const result = await fwaiAccountSession?.deletionStatus();
  if (result?._tag === "eligible") return { kind: "ready" };
  if (result?._tag === "blocked") return { kind: "blocked", blockers: result.blockers };
  return { kind: "unavailable" };
}

function blockerText(blocker: string, gt: Gt): string {
  switch (blocker) {
    case "org_owner_with_members":
      return gt`You own an organization that still has other members. Transfer it or remove them first.`;
    case "balance_remaining":
      return gt`Your account still has a balance.`;
    case "enterprise_licence":
      return gt`Your account is licensed through an organization. Ask its administrator to remove you.`;
    default:
      return gt`Something else on this account prevents deleting it.`;
  }
}

function failureText(failure: FwaiAccountDeletionFailure, gt: Gt): string {
  switch (failure._tag) {
    case "invalidCode":
      return gt`That code is wrong or has expired.`;
    case "cooldown":
      return gt`Wait a minute before asking for another code.`;
    case "noEmail":
      return gt`This account has no email address, so it can't be deleted here.`;
    default:
      return gt`Something went wrong. Try again.`;
  }
}

/** Settings > fwai account: the way into deleting the account. */
export function FwaiDeleteAccountButton() {
  const gt = useGT();
  const navigation = useNavigation();
  return (
    <Button
      label={gt`Delete account`}
      tone="text"
      onPress={() => navigation.navigate("FwaiDeleteAccount")}
    />
  );
}

/**
 * Deleting the fwai account: what stops it, or what it means, then an emailed code and a
 * last confirmation. Once the gateway deletes it, this device's chat history goes and the app
 * returns to sign-in.
 */
export function DeleteAccountScreen() {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const account = useFwaiAccount();
  const session = fwaiAccountSession;
  const deleteLocalHistory = useAtomCommand(chat.deleteLocalHistory, {
    label: m(CHAT_COPY.deleteLocalHistoryFailed),
  });
  const [step, setStep] = useState<Step>({ kind: "loading" });
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"send" | "delete" | null>(null);
  // State updates land a render late; this stops a second tap from starting a second request.
  const pendingRef = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the gateway once, when the sheet opens, whether the account may be deleted
  useEffect(() => {
    let active = true;
    void loadStep().then((next) => {
      if (active) setStep(next);
    });
    return () => {
      active = false;
    };
  }, []);

  if (!session || account?.status !== "signedIn") return null;
  const email = account.user.email;

  const sendCode = async () => {
    if (pendingRef.current) return;
    pendingRef.current = true;
    setBusy("send");
    setError(null);
    const result = await session.sendDeletionCode();
    pendingRef.current = false;
    setBusy(null);
    if (result._tag === "sent") {
      setCode("");
      setStep({ kind: "code" });
      return;
    }
    if (result._tag === "blocked") {
      setStep({ kind: "blocked", blockers: result.blockers });
      return;
    }
    setError(failureText(result, gt));
  };

  const deleteNow = async () => {
    setBusy("delete");
    setError(null);
    // As signing out with "also delete": the chat history goes and the sign-out runs under one
    // lock, so nothing reopens the store in between.
    const result = await session.deleteAccount(code, {
      signOut: async (signOutLocally) => {
        fwaiSignInAgainNotice.clear();
        await deleteLocalHistory({
          signOut: Effect.tryPromise({
            try: signOutLocally,
            catch: (cause) => new RelayChatConversations.ChatSignOutError({ cause }),
          }),
        });
      },
    });
    if (result._tag === "deleted") return;
    pendingRef.current = false;
    setBusy(null);
    if (result._tag === "blocked") {
      setStep({ kind: "blocked", blockers: result.blockers });
      return;
    }
    setError(failureText(result, gt));
  };

  const confirmDelete = () => {
    if (pendingRef.current) return;
    pendingRef.current = true;
    // Dialog routes Android's Back and outside tap to onCancel too, which frees the lock.
    Dialog.confirm({
      title: gt`Delete your account permanently?`,
      cancelText: gt`Cancel`,
      confirmText: gt({ context: "button, permanently deletes the account" })`Delete`,
      destructive: true,
      onCancel: () => {
        pendingRef.current = false;
      },
      onConfirm: () => void deleteNow(),
    });
  };

  return (
    <ChatSheet
      title={gt`Delete account`}
      onClose={() => navigation.goBack()}
      dismissDisabled={busy === "delete"}
    >
      {step.kind === "loading" ? (
        <View className="items-center py-8">
          <AppActivityIndicator />
        </View>
      ) : null}
      {step.kind === "unavailable" ? (
        <View className="gap-3">
          <ErrorBanner message={gt`Something went wrong. Try again.`} />
          <Button
            label={gt`Try again`}
            tone="secondary"
            onPress={() => {
              setStep({ kind: "loading" });
              void loadStep().then(setStep);
            }}
          />
        </View>
      ) : null}
      {step.kind === "blocked" ? (
        <ListSection title={gt`This account can't be deleted yet`}>
          {(step.blockers.length > 0 ? step.blockers : [""]).map((blocker, index) => (
            <View
              key={blocker}
              className={
                index === 0
                  ? "bg-grouped-card px-4 py-3"
                  : "border-t border-border bg-grouped-card px-4 py-3"
              }
            >
              <Text className="text-base text-foreground">{blockerText(blocker, gt)}</Text>
            </View>
          ))}
        </ListSection>
      ) : null}
      {step.kind === "ready" ? (
        <View className="gap-4">
          <ListSection>
            <View className="bg-grouped-card px-4 py-3">
              <Text className="text-base text-foreground">
                {gt`Deleting your account is permanent and can't be undone. You won't be able to sign in again, and your plan, chats and everything else on this account stop working.`}
              </Text>
            </View>
          </ListSection>
          {error ? <ErrorBanner message={error} /> : null}
          <Button
            label={gt`Send code`}
            tone="primary"
            fullWidth
            loading={busy === "send"}
            disabled={busy !== null}
            onPress={() => void sendCode()}
          />
        </View>
      ) : null}
      {step.kind === "code" ? (
        <View className="gap-4">
          <ListSection
            footer={
              email
                ? gt`Enter the code sent to ${{ email }}.`
                : gt`Enter the code sent to your email.`
            }
          >
            <View className="bg-grouped-card px-4 py-1">
              <TextInput
                accessibilityLabel={gt({ context: "email verification code field" })`Code`}
                placeholder={gt({ context: "email verification code field" })`Code`}
                placeholderTextColorClassName="accent-foreground-muted"
                autoFocus
                keyboardType="number-pad"
                textContentType="oneTimeCode"
                autoComplete="one-time-code"
                editable={busy === null}
                value={code}
                onChangeText={(text) => {
                  setCode(text.replace(/\s/g, ""));
                  setError(null);
                }}
                className="min-h-11 border-0 bg-transparent py-2.5 text-base text-foreground"
              />
            </View>
          </ListSection>
          {error ? <ErrorBanner message={error} /> : null}
          <ListSection>
            <ListActionRow
              icon="arrow.clockwise"
              label={gt`Send a new code`}
              loading={busy === "send"}
              disabled={busy !== null}
              onPress={() => void sendCode()}
            />
          </ListSection>
          <Button
            label={gt`Delete permanently`}
            tone="danger"
            fullWidth
            loading={busy === "delete"}
            disabled={busy !== null || code.trim().length === 0}
            onPress={confirmDelete}
          />
        </View>
      ) : null}
    </ChatSheet>
  );
}
