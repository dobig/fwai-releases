/**
 * The Voice tab: the conversation fills the page, one talk button sits in a dock at the
 * bottom with 听通知 and 重播 beside it, the current session is one row at the top that
 * opens the session list, and everything else is in the ··· menu.
 */
import * as Clipboard from "expo-clipboard";
import { type ComponentRef, useRef, useState, useSyncExternalStore } from "react";
import { Platform, Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { type AppSymbolName, SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Menu } from "../../components/ui/Menu";
import { Sheet } from "../../components/ui/Sheet";
import { cn } from "../../lib/cn";
import type { SessionRow } from "@t3tools/shared/voice/sessions";
import { workspaceDockBottomClearance } from "../layout/workspace/workspace-tabs-state";
import { LEVEL_BARS, voiceMode, type VoiceEntry, type VoiceModeState } from "./engine";

export function useVoiceModeState(): VoiceModeState {
  return useSyncExternalStore(voiceMode.subscribe, voiceMode.getSnapshot);
}

const BUTTON = 104;
const ACTIVE = new Set(["preparing", "queued", "starting", "running"]);

const isOpen = (state: VoiceModeState) => state.turn === "listening" || state.turn === "starting";

function stateLine(state: VoiceModeState): { readonly lead: string; readonly rest: string } {
  if (!state.micAllowed) return { lead: "没有麦克风权限", rest: "到 iPhone 设置 → fwai 里打开" };
  if (state.suspended) return { lead: "听写或视频正在用声音", rest: "用完会自己回来" };
  switch (state.turn) {
    case "starting":
      return { lead: "准备麦克风", rest: "" };
    case "listening":
      return state.replyingTo
        ? { lead: `在听你回复${state.replyingTo}`, rest: "不说就算了" }
        : { lead: "在听", rest: "说完停一下自动发送" };
    case "thinking":
      return { lead: "在想", rest: "" };
    case "idle":
      return state.speaking
        ? { lead: "在念", rest: "点一下打断，直接说" }
        : { lead: "点一下说话", rest: "耳机按一下也行" };
  }
}

function statusDot(session: SessionRow): string {
  if (session.status === "waiting") return "bg-warning";
  if (ACTIVE.has(session.status)) return "bg-primary";
  return "bg-subtle-strong";
}

function TopBar(props: { readonly state: VoiceModeState; readonly onSessions: () => void }) {
  const { state } = props;
  const current = state.sessions.find((session) => session.current);
  return (
    <View className="flex-row items-center gap-2 px-4">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`当前会话 ${current?.name ?? "还没选中"}，点一下切换`}
        onPress={props.onSessions}
        className="min-w-0 flex-1 flex-row items-center gap-2.5 rounded-[18px] border-continuous bg-grouped-card px-3.5 py-2.5 active:opacity-70"
      >
        {current ? <View className={cn("h-2 w-2 rounded-full", statusDot(current))} /> : null}
        <Text
          textRole="body"
          className="min-w-0 flex-1 font-t3-medium text-foreground"
          numberOfLines={1}
        >
          {current?.name ?? "还没选中会话"}
        </Text>
        {current ? (
          <Text textRole="label" className="text-foreground-muted" numberOfLines={1}>
            {current.computer ?? current.statusText}
          </Text>
        ) : null}
        <SymbolView name="chevron.down" size={12} tintColorClassName="accent-chevron" />
      </Pressable>
      <MoreMenu state={state} />
    </View>
  );
}

function MoreMenu({ state }: { readonly state: VoiceModeState }) {
  const [log, setLog] = useState(false);
  return (
    <>
      <Menu
        accessibilityLabel="更多"
        actions={[
          {
            id: "passive",
            title: "被动：只响一声，不念",
            image: "moon",
            state: state.passive ? "on" : "off",
          },
          {
            id: "detail",
            title: "念得详细一点",
            image: "text.alignleft",
            state: state.detailed ? "on" : "off",
          },
          { id: "test", title: "试一下声音", image: "play" },
          { id: "log", title: "诊断日志", image: "doc.text" },
          { id: "stop", title: "关闭语音模式", image: "power", attributes: { destructive: true } },
        ]}
        onPressAction={({ nativeEvent }) => {
          switch (nativeEvent.event) {
            case "passive":
              return voiceMode.setPassive(!state.passive);
            case "detail":
              return voiceMode.setDetailed(!state.detailed);
            case "test":
              return void voiceMode.selfTest();
            case "log":
              return setLog(true);
            case "stop":
              return voiceMode.stop();
          }
        }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="更多"
          className="h-11 w-11 items-center justify-center rounded-full bg-grouped-card active:opacity-70"
        >
          <SymbolView name="ellipsis" size={18} tintColorClassName="accent-icon" />
        </Pressable>
      </Menu>
      {log ? <LogSheet state={state} onClose={() => setLog(false)} /> : null}
    </>
  );
}

function Conversation({ state }: { readonly state: VoiceModeState }) {
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  // Oldest at the top, the newest line at the bottom next to the button.
  const entries = state.entries.slice(0, 40).reverse();
  const speakingId = state.speaking ? state.entries.find((e) => e.kind === "said")?.id : null;
  const live = isOpen(state) || state.turn === "thinking" ? state.partial : "";
  return (
    <ScrollView
      ref={scroll}
      className="flex-1"
      contentContainerClassName="grow justify-end gap-3 px-5 pb-4 pt-3"
      onContentSizeChange={() => scroll.current?.scrollToEnd({ animated: true })}
    >
      {entries.length === 0 && !live ? (
        <Text textRole="body" className="text-center text-foreground-muted">
          哪个会话做完了、在问问题、等批准，都会在这里念给你听。点下面的按钮说话。
        </Text>
      ) : null}
      {entries.map((entry, index) => (
        <Line
          key={entry.id}
          entry={entry}
          speaking={entry.id === speakingId}
          faded={isOpen(state) && index < entries.length - 2}
        />
      ))}
      {live ? (
        <Text
          textRole="title"
          selectable
          className="self-end text-right font-t3-medium text-foreground"
        >
          {live}
        </Text>
      ) : null}
    </ScrollView>
  );
}

function Line(props: {
  readonly entry: VoiceEntry;
  readonly speaking: boolean;
  readonly faded: boolean;
}) {
  const { entry } = props;
  if (entry.kind === "heard") {
    return (
      <View className={cn("items-end", props.faded && "opacity-50")}>
        <View className="max-w-[85%] rounded-[20px] bg-user-bubble px-4 py-2.5">
          <Text textRole="body" selectable className="text-user-bubble-foreground">
            {entry.text}
          </Text>
          {entry.session ? (
            <Text textRole="label" className="text-user-bubble-foreground-muted">
              → {entry.session}
            </Text>
          ) : null}
        </View>
      </View>
    );
  }
  const error = entry.kind === "error";
  return (
    <View className={cn("max-w-[90%] gap-0.5", props.faded && "opacity-50")}>
      {error || props.speaking ? (
        <Text
          textRole="label"
          className={cn("font-t3-medium", error ? "text-warning-foreground" : "text-primary")}
        >
          {error ? "没念出来" : "正在念"}
        </Text>
      ) : null}
      <Text
        textRole="body"
        selectable
        className={error ? "text-warning-foreground" : "text-foreground"}
      >
        {entry.text}
      </Text>
    </View>
  );
}

const BAR_SLOTS = Array.from({ length: LEVEL_BARS }, (_, i) => `bar${i}`);

/** Bars that follow the mic while listening; a steady pattern while speech plays. */
function Bars(props: { readonly levels: ReadonlyArray<number>; readonly tint: string }) {
  const offset = props.levels.length - LEVEL_BARS;
  return (
    <View className="flex-row items-center gap-1" style={{ height: 40 }}>
      {BAR_SLOTS.map((slot, i) => (
        <View
          key={slot}
          className={cn("w-[5px] rounded-full", props.tint)}
          style={{ height: 8 + (props.levels[offset + i] ?? 0.15) * 32 }}
        />
      ))}
    </View>
  );
}

const SPEAKING_LEVELS = [0.3, 0.7, 1, 0.55, 0.8];

function TalkButton({ state }: { readonly state: VoiceModeState }) {
  const open = isOpen(state);
  const disabled = state.suspended || state.turn === "thinking" || !state.micAllowed;
  const speaking = state.turn === "idle" && state.speaking;
  return (
    <View
      className="items-center justify-center"
      style={{ width: BUTTON + 40, height: BUTTON + 40 }}
    >
      {state.turn === "listening" ? (
        <View
          pointerEvents="none"
          className="absolute rounded-full bg-danger opacity-20"
          style={{ width: BUTTON + 40, height: BUTTON + 40 }}
        />
      ) : null}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={stateLine(state).lead}
        disabled={disabled}
        onPress={() => voiceMode.toggleTurn()}
        className={cn(
          "items-center justify-center rounded-full",
          open ? "bg-danger" : speaking ? "border-2 border-primary bg-grouped-card" : "bg-primary",
          disabled ? "opacity-40" : "active:opacity-80",
        )}
        style={{ width: BUTTON, height: BUTTON }}
      >
        {state.turn === "listening" ? (
          <Bars levels={state.levels} tint="bg-danger-foreground" />
        ) : speaking ? (
          <Bars levels={SPEAKING_LEVELS} tint="bg-primary" />
        ) : (
          <SymbolView
            name={state.turn === "thinking" ? "ellipsis" : open ? "stop.fill" : "mic"}
            size={40}
            tintColorClassName={open ? "accent-danger-foreground" : "accent-primary-foreground"}
          />
        )}
      </Pressable>
    </View>
  );
}

function SideButton(props: {
  readonly icon: AppSymbolName;
  readonly label: string;
  readonly onPress: () => void;
  readonly disabled?: boolean;
  readonly badge?: number;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.badge ? `${props.label}，${props.badge} 条` : props.label}
      accessibilityState={{ disabled: Boolean(props.disabled) }}
      disabled={props.disabled}
      onPress={props.onPress}
      className={cn(
        "w-16 items-center gap-1.5",
        props.disabled ? "opacity-35" : "active:opacity-70",
      )}
    >
      <View className="h-14 w-14 items-center justify-center rounded-full bg-grouped-card">
        <SymbolView name={props.icon} size={22} tintColorClassName="accent-icon" />
        {props.badge ? (
          <View className="absolute -right-1 -top-1 min-w-5 items-center rounded-full bg-danger px-1.5">
            <Text textRole="label" className="font-t3-medium text-danger-foreground">
              {props.badge}
            </Text>
          </View>
        ) : null}
      </View>
      <Text textRole="label" className="text-foreground-muted">
        {props.label}
      </Text>
    </Pressable>
  );
}

function Dock(props: { readonly state: VoiceModeState; readonly bottom: number }) {
  const { state } = props;
  const busy = state.suspended || state.turn === "thinking";
  const line = stateLine(state);
  const unread = state.sessions.reduce((sum, session) => sum + session.unread, 0);
  const speaking = state.turn === "idle" && state.speaking;
  return (
    <View className="items-center gap-1 pt-1" style={{ paddingBottom: props.bottom }}>
      <Text textRole="footnote" className="text-foreground-muted">
        <Text
          textRole="footnote"
          className={cn(
            "font-t3-medium",
            isOpen(state) ? "text-danger" : speaking ? "text-primary" : "text-foreground",
          )}
        >
          {line.lead}
        </Text>
        {line.rest ? ` · ${line.rest}` : ""}
      </Text>
      <View className="flex-row items-center justify-center gap-4">
        {speaking ? (
          <SideButton icon="stop.fill" label="别念了" onPress={() => voiceMode.silence()} />
        ) : (
          <SideButton
            icon="bell.badge"
            label="听通知"
            badge={unread}
            disabled={busy || isOpen(state)}
            onPress={() => voiceMode.readInbox()}
          />
        )}
        <TalkButton state={state} />
        <SideButton
          icon="arrow.clockwise"
          label="重播"
          disabled={busy || state.turn !== "idle"}
          onPress={() => voiceMode.replay()}
        />
      </View>
    </View>
  );
}

function SessionSheet(props: {
  readonly sessions: ReadonlyArray<SessionRow>;
  readonly onClose: () => void;
}) {
  const insets = useSafeAreaInsets();
  const busy = props.sessions.filter((s) => s.status === "waiting" || ACTIVE.has(s.status));
  const rest = props.sessions.filter((s) => !busy.includes(s)).slice(0, 30);
  const pick = (id: string) => {
    voiceMode.select(id);
    props.onClose();
  };
  return (
    <Sheet title="切换会话" onClose={props.onClose}>
      <ScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior={Platform.OS === "ios" ? "automatic" : "never"}
        contentContainerClassName="gap-4 px-4 pt-2"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 16 }}
      >
        <Text textRole="footnote" className="px-1 text-foreground-muted">
          也可以直接说“切到前端”。
        </Text>
        {props.sessions.length === 0 ? (
          <Text textRole="footnote" className="px-1 text-foreground-muted">
            还没有会话。确认电脑上的 fwai 开着，并且这台手机连上了它。
          </Text>
        ) : null}
        <SessionGroup title="在跑 / 等你" sessions={busy} onPick={pick} />
        <SessionGroup title="最近" sessions={rest} onPick={pick} />
      </ScrollView>
    </Sheet>
  );
}

function SessionGroup(props: {
  readonly title: string;
  readonly sessions: ReadonlyArray<SessionRow>;
  readonly onPick: (id: string) => void;
}) {
  if (props.sessions.length === 0) return null;
  return (
    <View className="gap-1.5">
      <Text textRole="label" className="px-1 font-t3-medium text-foreground-tertiary">
        {props.title}
      </Text>
      <View className="overflow-hidden rounded-[20px] border-continuous bg-grouped-card">
        {props.sessions.map((session, index) => (
          <Pressable
            key={session.id}
            accessibilityRole="button"
            accessibilityLabel={`切到 ${session.name}`}
            onPress={() => props.onPick(session.id)}
            className={cn(
              "flex-row items-center gap-3 px-4 py-3 active:bg-row-hover",
              index > 0 && "border-t border-separator",
              session.current && "bg-subtle",
            )}
          >
            <View className={cn("h-2.5 w-2.5 rounded-full", statusDot(session))} />
            <View className="min-w-0 flex-1">
              <Text textRole="body" className="text-foreground" numberOfLines={1}>
                {session.name}
              </Text>
              <Text textRole="label" className="text-foreground-muted" numberOfLines={1}>
                {[session.statusText, session.computer].filter(Boolean).join(" · ")}
              </Text>
            </View>
            {session.unread > 0 ? (
              <View className="min-w-6 items-center rounded-full bg-danger px-2 py-0.5">
                <Text textRole="label" className="font-t3-medium text-danger-foreground">
                  {session.unread}
                </Text>
              </View>
            ) : session.current ? (
              <Text textRole="label" className="text-foreground-muted">
                当前
              </Text>
            ) : null}
          </Pressable>
        ))}
      </View>
    </View>
  );
}

function LogSheet(props: { readonly state: VoiceModeState; readonly onClose: () => void }) {
  const insets = useSafeAreaInsets();
  const [copied, setCopied] = useState<"copied" | "failed" | null>(null);
  const { debug } = props.state;
  // The whole kept log (up to 300 lines), oldest first.
  const copy = () =>
    void Clipboard.setStringAsync(
      [...debug]
        .reverse()
        .map((line) => line.text)
        .join("\n"),
    ).then(
      () => setCopied("copied"),
      () => setCopied("failed"),
    );
  return (
    <Sheet title="诊断日志" onClose={props.onClose}>
      <ScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior={Platform.OS === "ios" ? "automatic" : "never"}
        contentContainerClassName="gap-3 px-4 pt-2"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 16 }}
      >
        <Button
          label={copied === "copied" ? "已复制" : copied === "failed" ? "复制失败" : "复制全部"}
          icon="doc.on.doc"
          fullWidth
          disabled={debug.length === 0}
          onPress={copy}
        />
        {debug.length === 0 ? (
          <Text textRole="footnote" className="text-foreground-muted">
            还没有日志。
          </Text>
        ) : (
          <Text textRole="caption" selectable className="text-foreground-secondary">
            {debug.map((line) => line.text).join("\n")}
          </Text>
        )}
      </ScrollView>
    </Sheet>
  );
}

function Off({ state }: { readonly state: VoiceModeState }) {
  const [log, setLog] = useState(false);
  return (
    <View className="gap-6 px-5 pt-6">
      <View className="items-center gap-4 rounded-[28px] border-continuous bg-grouped-card px-6 py-8">
        <View className="h-20 w-20 items-center justify-center rounded-full bg-primary">
          <SymbolView name="mic" size={36} tintColorClassName="accent-primary-foreground" />
        </View>
        <Text textRole="title" className="font-t3-medium text-foreground">
          语音模式
        </Text>
        <Text textRole="footnote" className="text-center text-foreground-muted">
          所有连上的电脑里，哪个会话做完了、在问问题、等批准，都会念给你听，你直接说话回答。锁屏和耳机按键也能用。
        </Text>
        <View className="w-full gap-2 pt-2">
          <Button
            label="开启语音模式"
            icon="mic"
            fullWidth
            onPress={() => void voiceMode.start()}
          />
          {state.available ? null : (
            <Button
              label="重新检查"
              tone="text"
              fullWidth
              onPress={() => void voiceMode.refreshAvailability(true)}
            />
          )}
        </View>
      </View>
      {state.problem || !state.micAllowed ? (
        <View className="flex-row items-start gap-3 rounded-[20px] border border-warning-border bg-warning px-4 py-3">
          <SymbolView
            name="exclamationmark.triangle"
            size={17}
            tintColorClassName="accent-warning-foreground"
          />
          <Text textRole="footnote" className="flex-1 text-warning-foreground">
            {state.micAllowed ? state.problem : "没有麦克风权限：到 iPhone 设置 → fwai 里打开。"}
          </Text>
        </View>
      ) : null}
      {state.debug.length > 0 ? (
        <Button label="诊断日志" tone="text" onPress={() => setLog(true)} />
      ) : null}
      {log ? <LogSheet state={state} onClose={() => setLog(false)} /> : null}
    </View>
  );
}

export function VoiceModeScreen() {
  const state = useVoiceModeState();
  const insets = useSafeAreaInsets();
  const [sessions, setSessions] = useState(false);
  const top = insets.top + 52;
  if (!state.running) {
    return (
      <ScrollView
        className="flex-1 bg-screen"
        contentContainerStyle={{ paddingTop: top, paddingBottom: insets.bottom + 120 }}
      >
        <Off state={state} />
      </ScrollView>
    );
  }
  return (
    <View className="flex-1 bg-screen" style={{ paddingTop: top }}>
      <TopBar state={state} onSessions={() => setSessions(true)} />
      <Conversation state={state} />
      <Dock
        state={state}
        bottom={workspaceDockBottomClearance({ bottomInset: insets.bottom, keyboardHeight: 0 })}
      />
      {sessions ? (
        <SessionSheet sessions={state.sessions} onClose={() => setSessions(false)} />
      ) : null}
    </View>
  );
}

/** Shown on the other tabs while voice mode runs; tapping it opens the voice tab. */
export function VoiceModePill(props: { readonly onPress: () => void }) {
  const state = useVoiceModeState();
  if (!state.running) return null;
  const listening = isOpen(state);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="语音模式开着，打开语音页"
      onPress={props.onPress}
      className={cn(
        "absolute right-4 top-2 z-10 flex-row items-center gap-1.5 rounded-full px-3 py-1.5",
        listening ? "bg-danger" : "bg-subtle",
      )}
    >
      <SymbolView
        name="mic"
        size={12}
        tintColorClassName={listening ? "accent-danger-foreground" : "accent-icon"}
      />
      <Text textRole="label" className={listening ? "text-danger-foreground" : "text-foreground"}>
        {state.suspended ? "语音暂停" : listening ? "在听" : state.speaking ? "在念" : "语音"}
      </Text>
    </Pressable>
  );
}
