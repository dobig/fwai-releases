// fwai: the outer frame of a plugin view. It holds the plugin document in an inner frame its CSP
// lets load only the signed document URL, so the plugin cannot navigate itself (location.href,
// <meta refresh>) anywhere else, and relays the bridge to the app tagged with a per-view token.
// Both frames are sandboxed without allow-same-origin: neither can reach the app's session.
import { MCP_APP_DOCUMENT_MESSAGE, MCP_APP_DOCUMENT_TIMEOUT_MS } from "@t3tools/shared/mcpApp";

export const FWAI_PLUGIN_FRAME_SANDBOX = "allow-scripts allow-forms";

/**
 * The CSP source for exactly the signed document: its origin and path. A path without a
 * trailing slash matches only itself, and CSP ignores the query, which carries the color scheme.
 */
function fwaiPluginFrameSource(src: string): string {
  const url = new URL(src);
  const escaped = url.pathname.replace(
    /[;,\s']/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`,
  );
  return `${url.origin}${escaped}`;
}

export function fwaiPluginRelayCsp(src: string): string {
  return `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-src ${fwaiPluginFrameSource(src)};`;
}

const scriptValue = (value: string) => JSON.stringify(value).replace(/</g, "\\u003c");
const attribute = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

/** What the relay posts to the app; anything else from the frame is ignored. */
export type FwaiPluginRelayMessage =
  | { readonly fwaiRelay: string; readonly message: unknown; readonly active: boolean }
  | { readonly fwaiRelay: string; readonly stop: "navigated" | "unlinked" | "blocked" };

export function fwaiPluginRelayDocument(input: {
  readonly src: string;
  readonly token: string;
  readonly proof: string;
}): string {
  // oxlint-disable-next-line t3code/no-untranslated-copy -- The relay contains only HTML and JavaScript.
  return `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${attribute(fwaiPluginRelayCsp(input.src))}">
<style>html,body{margin:0;height:100%;background:transparent;overflow:hidden}iframe{border:0;display:block;width:100%;height:100%}</style></head>
<body><script>(function(){
var app=window.parent,token=${scriptValue(input.token)},proof=${scriptValue(input.proof)};
var frame=document.createElement("iframe"),port,live=true,loaded=false,timeout,unconfirmed=new Map(),probe=0;
var send=function(data){data.fwaiRelay=token;app.postMessage(data,"*");};
var dispose=function(){
  live=false;
  clearTimeout(timeout);
  if(port){port.onmessage=null;port.close();port=undefined;}
  unconfirmed.clear();
};
var stop=function(reason){if(!live)return;dispose();send({stop:reason});};
document.addEventListener("securitypolicyviolation",function(e){
  if(e.effectiveDirective==="frame-src")stop("blocked");
});
frame.addEventListener("load",function(){
  if(!live)return;
  if(loaded)stop(port?"navigated":"unlinked");
  else if(!port)timeout=setTimeout(function(){stop("unlinked");},${MCP_APP_DOCUMENT_TIMEOUT_MS});
  loaded=true;
});
window.addEventListener("message",function(e){
  if(!live)return;
  if(e.source===app){
    if(port&&e.data&&e.data.fwaiRelay===token)port.postMessage({message:e.data.message,origin:"null"});
    return;
  }
  if(e.source!==frame.contentWindow)return;
  if(!port){
    if(!e.data||e.data.t3!==${scriptValue(MCP_APP_DOCUMENT_MESSAGE)}||e.data.proof!==proof||e.ports.length!==1){
      for(var candidate of e.ports)candidate.close();
      stop("unlinked");
      return;
    }
    clearTimeout(timeout);
    port=e.ports[0];
    port.onmessage=function(r){
      if(!live||!r.data)return;
      if(r.data.closed===true){stop("navigated");return;}
      var key=r.data.alive;
      if(!unconfirmed.has(key))return;
      var message=unconfirmed.get(key);
      unconfirmed.delete(key);
      var u=navigator.userActivation;
      send({message:message,active:!!(u&&u.isActive)&&document.activeElement===frame});
    };
    return;
  }
  if(unconfirmed.size>=256)return;
  unconfirmed.set(probe,e.data);
  port.postMessage({alive:probe++});
});
frame.setAttribute("sandbox",${scriptValue(FWAI_PLUGIN_FRAME_SANDBOX)});
frame.setAttribute("referrerpolicy","no-referrer");
frame.setAttribute("title","plugin");
frame.src=${scriptValue(input.src)};
document.body.append(frame);
})();</script></body></html>`;
}
