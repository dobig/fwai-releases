import { makeTranscribe, type AsrSocket, type Transcribe } from "@t3tools/shared/voice/asr";
import { makeSynthesize, type StreamingFetch, type Synthesize } from "@t3tools/shared/voice/tts";
import { randomUUID } from "expo-crypto";
import { fetch as expoFetch } from "expo/fetch";

/** React Native's WebSocket takes headers as a third argument; the DOM typing does not. */
type HeaderWebSocket = new (
  url: string,
  protocols: ReadonlyArray<string> | undefined,
  options: { headers: Record<string, string> },
) => WebSocket;

/** Doubao ASR over React Native's WebSocket: binary frames only, both ways. */
export const transcribe: Transcribe = makeTranscribe({
  randomId: randomUUID,
  open: (url, headers, handlers) =>
    new Promise<AsrSocket>((resolve, reject) => {
      const ws = new (WebSocket as unknown as HeaderWebSocket)(url, undefined, { headers });
      ws.binaryType = "arraybuffer";
      let opened = false;
      ws.onopen = () => {
        opened = true;
        resolve({
          send: (frame) => ws.send(Uint8Array.from(frame).buffer),
          close: () => ws.close(),
        });
      };
      ws.onmessage = (event: MessageEvent) => {
        if (event.data instanceof ArrayBuffer) handlers.message(new Uint8Array(event.data));
      };
      ws.onerror = (event) => {
        const error = new Error(
          `语音识别连接失败${"message" in event ? `：${String(event.message)}` : ""}`,
        );
        if (opened) handlers.error(error);
        else reject(error);
      };
      ws.onclose = (event: CloseEvent) => {
        if (opened) handlers.close(event.code, event.reason ?? "");
        else reject(new Error(`语音识别连接被拒绝 ${event.code} ${event.reason ?? ""}`.trim()));
      };
    }),
});

/** Doubao TTS through `expo/fetch`, whose response body streams. */
export const synthesize: Synthesize = makeSynthesize(
  expoFetch as unknown as StreamingFetch,
  randomUUID,
);
