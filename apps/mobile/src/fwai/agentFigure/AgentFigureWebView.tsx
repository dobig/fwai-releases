import type { AgentFigureState } from "@t3tools/client-runtime/fwai/agent-figure-scene";
import agentFigureScript from "@t3tools/mobile-agent-figure";
import { useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
import { WebView } from "react-native-webview";

import { useControlTheme } from "../../components/ui/useControlTheme";
import {
  type AgentFigureCommand,
  agentFigureCommandScript,
  agentFigureDocument,
  rgbOfHex,
} from "./agentFigureDocument";

export interface AgentFigureWebViewRef {
  readonly swing: (pixels: number) => void;
  readonly look: (x: number, y: number) => void;
  readonly greet: () => void;
  readonly setState: (state: AgentFigureState) => void;
}

const send = (view: WebView<object> | null, command: AgentFigureCommand) =>
  view?.injectJavaScript(agentFigureCommandScript(command));

/** The 3D figure, in a WebView so that it needs no native 3D library and ships in an OTA update. */
export function AgentFigureWebView({
  ref,
  ...props
}: {
  readonly ref?: Ref<AgentFigureWebViewRef>;
  readonly state: AgentFigureState;
  readonly height: number;
  readonly icon: { readonly size: number; readonly centerFromBottom: number };
  readonly reducedMotion: boolean;
  readonly startShrink?: 0 | 1;
  readonly directed?: boolean;
  readonly onReady?: () => void;
  /** `fading` is on its way into its flat icon, `flat` gone into it. */
  readonly onShown: (shown: "whole" | "fading" | "flat") => void;
  readonly onUnavailable: () => void;
}) {
  const { colors } = useControlTheme();
  const color = colors["--color-primary"];
  const { arriving, held, lit, mood, seated, shrunk } = props.state;
  const view = useRef<WebView<object>>(null);
  const [source] = useState(() => ({
    html: agentFigureDocument(
      {
        height: props.height,
        icon: props.icon,
        color: rgbOfHex(color),
        state: props.state,
        reducedMotion: props.reducedMotion,
        ...(props.startShrink === undefined ? {} : { startShrink: props.startShrink }),
        ...(props.directed === undefined ? {} : { directed: props.directed }),
      },
      agentFigureScript,
    ),
  }));
  const [ready, setReady] = useState(false);
  useImperativeHandle(
    ref,
    () => ({
      swing: (pixels: number) => send(view.current, { type: "swing", pixels }),
      look: (x: number, y: number) => send(view.current, { type: "look", x, y }),
      greet: () => send(view.current, { type: "greet" }),
      setState: (state: AgentFigureState) => send(view.current, { type: "state", state }),
    }),
    [],
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hands the state to the scene drawing in the WebView
  useEffect(() => {
    if (!ready) return;
    const state = { arriving, held, lit, mood, seated, shrunk };
    send(view.current, { type: "state", state });
  }, [ready, arriving, held, lit, mood, seated, shrunk]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- repaints the scene in the WebView when the theme changes
  useEffect(() => {
    if (ready) send(view.current, { type: "color", color: rgbOfHex(color) });
  }, [ready, color]);
  return (
    <WebView<object>
      ref={view}
      source={source}
      pointerEvents="none"
      style={{ flex: 1, backgroundColor: "transparent" }}
      scrollEnabled={false}
      javaScriptEnabled
      originWhitelist={["*"]}
      accessible={false}
      importantForAccessibility="no-hide-descendants"
      onShouldStartLoadWithRequest={({ url }) => url === "about:blank" || url.startsWith("data:")}
      onLoadEnd={() => {
        setReady(true);
        props.onReady?.();
      }}
      onMessage={({ nativeEvent }) => {
        const { data } = nativeEvent;
        if (data === "whole" || data === "fading" || data === "flat") props.onShown(data);
        else props.onUnavailable();
      }}
      onError={props.onUnavailable}
      onContentProcessDidTerminate={props.onUnavailable}
      onRenderProcessGone={props.onUnavailable}
    />
  );
}
