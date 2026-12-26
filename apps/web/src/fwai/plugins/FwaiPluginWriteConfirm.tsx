// fwai: the owner's confirmation before a plugin starts or continues a thread. It shows the whole
// text the plugin wants to send, as sent, and one question at a time.
import type { FwaiPluginWriteRequest } from "@t3tools/client-runtime/fwai/plugins/host";
import { T, Var } from "gt-react";
import { useSyncExternalStore } from "react";

import { Button } from "../../components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../components/ui/dialog";

interface Pending {
  readonly request: FwaiPluginWriteRequest;
  readonly resolve: (answer: boolean) => void;
}

let pending: Pending | null = null;
let hosts = 0;
const listeners = new Set<() => void>();
const publish = (next: Pending | null) => {
  pending = next;
  for (const listener of listeners) listener();
};

export const isFwaiPluginWriteConfirmActive = () => pending !== null;

/**
 * Undefined when no dialog host is mounted or one question is already open. Aborting `signal`
 * (the plugin closed) closes the question as declined.
 */
export function requestFwaiPluginWriteConfirm(
  request: FwaiPluginWriteRequest,
  signal: AbortSignal,
): Promise<boolean> | undefined {
  if (hosts === 0 || pending !== null || signal.aborted) return undefined;
  return new Promise((resolve) => {
    const shown: Pending = { request, resolve };
    signal.addEventListener("abort", () => answer(shown, false), { once: true });
    publish(shown);
  });
}

function answer(shown: Pending | null, value: boolean) {
  if (shown === null || pending !== shown) return;
  publish(null);
  shown.resolve(value);
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  hosts += 1;
  return () => {
    listeners.delete(listener);
    hosts -= 1;
    if (hosts === 0) answer(pending, false);
  };
};
const read = () => pending;

export function FwaiPluginWriteConfirmHost() {
  const shown = useSyncExternalStore(subscribe, read, read);
  const request = shown?.request;
  return (
    <Dialog
      open={shown !== null}
      onOpenChange={(open) => {
        if (!open) answer(shown, false);
      }}
    >
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>
            {request?._tag === "threads.create" ? (
              <T>
                Let <Var>{request.pluginName}</Var> start a thread in{" "}
                <Var>{request.projectName}</Var>?
              </T>
            ) : request?._tag === "threads.sendMessage" ? (
              <T>
                Let <Var>{request.pluginName}</Var> send this to <Var>{request.threadTitle}</Var>?
              </T>
            ) : null}
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <pre
            data-testid="fwai-plugin-write-text"
            className="max-h-[50vh] overflow-auto whitespace-pre-wrap break-words rounded-lg border bg-muted/40 p-3 font-mono text-xs"
          >
            {request?.text}
          </pre>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" />}>
            <T>Cancel</T>
          </DialogClose>
          <Button onClick={() => answer(shown, true)}>
            <T>Send</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
