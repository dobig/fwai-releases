// fwai: the mobile sign-in terminal (e.g. ACP Registry OpenCode's `auth login`). TUI menus redraw
// in place, so the output goes through the native Ghostty view the thread terminal uses; builds
// without it fall back to plain text. The last printed link becomes "Open sign-in page".
import type { ProviderAuthResponse } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Platform, ScrollView, TextInput, View, type ScrollViewInstance } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { useAppearancePreferences } from "../../features/settings/appearance/AppearancePreferencesProvider";
import {
  resolveNativeTerminalSurfaceView,
  supportsNativeTerminalOutput,
  type NativeTerminalSurfaceHandle,
} from "../../features/terminal/nativeTerminalModule";
import {
  buildGhosttyThemeConfig,
  getMobileTerminalTheme,
} from "../../features/terminal/terminalTheme";

type TerminalResponse = Extract<ProviderAuthResponse, { type: "terminal" }>;

const CONTROL_SEQUENCES = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;
const URL_PATTERN = /https?:\/\/[^\s"'<>│]+/g;
const MAX_DATA = 4_096;

function terminalPlainText(output: string) {
  return output.replace(CONTROL_SEQUENCES, "");
}

/** The last link the sign-in terminal printed, or undefined. */
export function terminalSignInUrl(output: string) {
  const links = terminalPlainText(output).match(URL_PATTERN);
  return links?.at(-1)?.replace(/[.,;:)\]]+$/, "");
}

export function ProviderAuthTerminal(props: {
  readonly output: string;
  readonly outputOffset?: number | undefined;
  readonly disabled: boolean;
  readonly onRespond: (response: TerminalResponse) => Promise<boolean>;
}) {
  const gt = useGT();
  // Keys go out one at a time and in order; a dropped or reordered arrow desyncs the menu.
  const queue = useRef(Promise.resolve(true));
  const respond = (response: TerminalResponse) => {
    queue.current = queue.current.then(() => props.onRespond(response));
    return queue.current;
  };
  const send = (data: string) => {
    for (let index = 0; index < data.length; index += MAX_DATA)
      void respond({ type: "terminal", data: data.slice(index, index + MAX_DATA) });
  };
  const native = supportsNativeTerminalOutput() ? resolveNativeTerminalSurfaceView() : null;
  const [focusRequest, setFocusRequest] = useState(0);
  const key = (
    data: string,
    accessibilityLabel: string,
    look: "chevron.up" | "chevron.down" | string,
  ) => (
    <ControlPill
      {...(look === "chevron.up" || look === "chevron.down"
        ? { icon: look }
        : { variant: "pill" as const, label: look })}
      accessibilityLabel={accessibilityLabel}
      disabled={props.disabled}
      onPress={() => send(data)}
    />
  );
  return (
    <>
      {native ? (
        <NativeAuthTerminal
          view={native}
          output={props.output}
          outputOffset={props.outputOffset}
          readOnly={props.disabled}
          focusRequest={focusRequest}
          onInput={send}
          onResize={(cols, rows) =>
            void respond({ type: "terminal", data: "", size: { cols, rows } })
          }
        />
      ) : (
        <PlainAuthTerminal output={props.output} />
      )}
      <View className="flex-row items-center gap-2">
        {key("\x1b[A", gt`Move up`, "chevron.up")}
        {key("\x1b[B", gt`Move down`, "chevron.down")}
        {key("\r", gt`Enter`, "Enter")}
        {key("\x1b", gt`Escape`, "Esc")}
        {native ? (
          <ControlPill
            icon="keyboard"
            accessibilityLabel={gt`Show keyboard`}
            disabled={props.disabled}
            onPress={() => setFocusRequest((current) => current + 1)}
          />
        ) : null}
      </View>
      {native ? null : <ResponseField disabled={props.disabled} onSend={send} />}
    </>
  );
}

function NativeAuthTerminal(props: {
  readonly view: NonNullable<ReturnType<typeof resolveNativeTerminalSurfaceView>>;
  readonly output: string;
  readonly outputOffset: number | undefined;
  readonly readOnly: boolean;
  readonly focusRequest: number;
  readonly onInput: (data: string) => void;
  readonly onResize: (cols: number, rows: number) => void;
}) {
  const NativeView = props.view;
  const { themeAppearance, themeId, monoFontFamily } = useAppearancePreferences();
  const theme = getMobileTerminalTheme(themeId, themeAppearance);
  const ref = useRef<NativeTerminalSurfaceHandle>(null);
  const [ready, setReady] = useState(false);
  const written = useRef(0);
  const writing = useRef(Promise.resolve());
  const offset = props.outputOffset ?? props.output.length;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- streams new sign-in output into the imperative native terminal view
  useEffect(() => {
    const view = ref.current;
    if (!ready || view === null) return;
    const delta = offset - written.current;
    if (delta === 0) return;
    // The server keeps only a tail of the transcript; a gap redraws it from what is left.
    const [data, reset] =
      delta > 0 && delta <= props.output.length
        ? [props.output.slice(-delta), false]
        : [props.output, true];
    written.current = offset;
    writing.current = writing.current
      .then(() => view.writeOutput(data, reset))
      .catch((error: unknown) => console.error("Provider sign-in output failed", error));
  }, [ready, offset, props.output]);
  return (
    <View className="h-72 overflow-hidden rounded-lg" style={{ backgroundColor: theme.background }}>
      <NativeView
        ref={ref}
        appearanceScheme={themeAppearance}
        autoFocus={false}
        readOnly={props.readOnly}
        focusRequest={props.readOnly ? 0 : props.focusRequest}
        backgroundColor={theme.background}
        foregroundColor={theme.foreground}
        mutedForegroundColor={theme.mutedForeground}
        themeConfig={buildGhosttyThemeConfig(theme)}
        terminalKey="provider-auth"
        initialBuffer=""
        fontSize={12}
        fontFamily={monoFontFamily}
        sharedGrid={[]}
        style={{ flex: 1 }}
        onInput={(event) => {
          if (event.nativeEvent.data) props.onInput(event.nativeEvent.data);
        }}
        onPaste={(event) => props.onInput(event.nativeEvent.text)}
        onResize={(event) => {
          setReady(true);
          props.onResize(event.nativeEvent.cols, event.nativeEvent.rows);
        }}
      />
    </View>
  );
}

function PlainAuthTerminal(props: { readonly output: string }) {
  const scroll = useRef<ScrollViewInstance>(null);
  const [transcriptHeight, setTranscriptHeight] = useState<number>();
  return (
    <ScrollView
      ref={scroll}
      className="max-h-64"
      nestedScrollEnabled
      onContentSizeChange={() => scroll.current?.scrollToEnd({ animated: false })}
    >
      {/* iOS Text `selectable` only copies the whole block; a read-only UITextView selects ranges. */}
      {Platform.OS === "ios" ? (
        <TextInput
          multiline
          readOnly
          scrollEnabled={false}
          className="p-0 font-mono text-sm text-foreground"
          style={{ height: transcriptHeight }}
          onContentSizeChange={(event) =>
            setTranscriptHeight(Math.ceil(event.nativeEvent.contentSize.height))
          }
          value={terminalPlainText(props.output)}
        />
      ) : (
        <Text selectable className="font-mono text-sm text-foreground">
          {terminalPlainText(props.output)}
        </Text>
      )}
    </ScrollView>
  );
}

function ResponseField(props: {
  readonly disabled: boolean;
  readonly onSend: (data: string) => void;
}) {
  const gt = useGT();
  const [input, setInput] = useState("");
  const [hidden, setHidden] = useState(false);
  return (
    <>
      <View className="flex-row items-center gap-2">
        <TextInput
          accessibilityLabel={gt`Terminal response`}
          className="min-w-0 flex-1 rounded-lg border border-border-subtle px-3 py-2 text-base text-foreground"
          placeholderTextColorClassName="accent-foreground-muted"
          placeholder={gt`Terminal response`}
          secureTextEntry={hidden}
          autoCapitalize="none"
          autoCorrect={false}
          editable={!props.disabled}
          maxLength={4_095}
          value={input}
          onChangeText={setInput}
        />
        <ControlPill
          icon={hidden ? "eye" : "eye.slash"}
          accessibilityLabel={hidden ? gt`Show` : gt`Hide`}
          onPress={() => setHidden(!hidden)}
        />
      </View>
      <ListActionRow
        icon="arrow.up"
        label={gt`Send response`}
        disabled={props.disabled}
        onPress={() => {
          props.onSend(`${input}\r`);
          setInput("");
        }}
      />
    </>
  );
}
