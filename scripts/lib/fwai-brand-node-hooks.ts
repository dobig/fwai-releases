// @effect-diagnostics nodeBuiltinImport:off - loaded with node --import before the server starts.
// fwai: `node --import` this to run server source with the build's branding (the server's `dev`
// script). Child processes do not inherit it.
import * as NodeModule from "node:module";
import * as NodeURL from "node:url";

import { fwaiBrandModule } from "./fwai-brand-transform.ts";

const decoder = new TextDecoder();

NodeModule.registerHooks({
  load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    if (!url.startsWith("file:") || result.source == null) return result;
    const source =
      typeof result.source === "string" ? result.source : decoder.decode(result.source);
    const branded = fwaiBrandModule(source, NodeURL.fileURLToPath(url));
    return branded === null ? result : { ...result, source: branded };
  },
});
