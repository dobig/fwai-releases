import type { Rgb } from "@t3tools/client-runtime/fwai/agent-figure-colors";
import type { AgentFigureState } from "@t3tools/client-runtime/fwai/agent-figure-scene";

export interface AgentFigureSetup {
  readonly height: number;
  readonly icon: { readonly size: number; readonly centerFromBottom: number };
  readonly color: Rgb;
  readonly state: AgentFigureState;
  readonly reducedMotion: boolean;
  /** 0 starts it whole, where a figure already stood; otherwise it grows out of its icon. */
  readonly startShrink?: 0 | 1;
  /** Its host says when it greets. */
  readonly directed?: boolean;
}

export type AgentFigureCommand =
  | { readonly type: "state"; readonly state: AgentFigureState }
  | { readonly type: "color"; readonly color: Rgb }
  | { readonly type: "swing"; readonly pixels: number }
  | { readonly type: "look"; readonly x: number; readonly y: number }
  | { readonly type: "greet" };

const json = (value: unknown) => JSON.stringify(value).replace(/</g, "\\u003c");

export const agentFigureCommandScript = (command: AgentFigureCommand) =>
  `window.T3AgentFigure?.run(${json(command)});true;`;

export function agentFigureDocument(setup: AgentFigureSetup, script: string): string {
  const failure = 'window.ReactNativeWebView.postMessage("unavailable")';
  return `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no"><style>html,body{margin:0;background:transparent;overflow:hidden}</style></head><body><script>window.addEventListener("error",function(){${failure}});
${script.replace(/<\/script/gi, "<\\/script")}
try{T3AgentFigure.start(${json(setup)})}catch(error){${failure}}</script></body></html>`;
}

/** Theme variables are hex; anything else keeps fwai's own blue. */
export function rgbOfHex(hex: string): Rgb {
  const digits = /^#([0-9a-f]{6})/iu.exec(hex)?.[1] ?? "1b4ed8";
  const part = (at: number) => Number.parseInt(digits.slice(at, at + 2), 16) / 255;
  return [part(0), part(2), part(4)];
}
