// fwai: the phone's outer plugin document, loaded inline into the WebView. Like the web relay
// (apps/web/src/fwai/plugins/fwaiPluginRelayDocument.ts) its CSP lets the inner, sandboxed frame
// load only the signed plugin document, so the plugin cannot navigate itself anywhere else. Android
// exposes ReactNativeWebView to every frame, so the app trusts only messages carrying the secret.
import { FWAI_PLUGIN_FRAME_SANDBOX, fwaiPluginRelayCsp } from "@t3tools/shared/fwaiPluginBridge";
import { MCP_APP_DOCUMENT_MESSAGE, MCP_APP_DOCUMENT_TIMEOUT_MS } from "@t3tools/shared/mcpApp";

const scriptValue = (value: string) => JSON.stringify(value).replace(/</g, "\\u003c");
const attribute = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

/** The global the app injects replies through. */
export const FWAI_PLUGIN_RECEIVE = "__fwaiPluginReceive";

/** What the relay posts to the app; anything else from the WebView is ignored. */
export type FwaiPluginRelayEnvelope =
  | { readonly secret: string; readonly message: unknown; readonly active: boolean }
  | { readonly secret: string; readonly stop: "navigated" | "unlinked" | "blocked" };

export function fwaiPluginRelayDocument(input: {
  readonly src: string;
  readonly secret: string;
  readonly proof: string;
}): string {
  // oxlint-disable-next-line t3code/no-untranslated-copy -- The relay contains only HTML and JavaScript.
  return `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${attribute(fwaiPluginRelayCsp(input.src))}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>html,body{margin:0;height:100%;background:transparent;overflow:hidden}iframe{border:0;display:block;width:100%;height:100%}</style></head>
<body><script>(function(){
var secret=${scriptValue(input.secret)},proof=${scriptValue(input.proof)};
var frame=document.createElement("iframe"),port,live=true,loaded=false,timeout,unconfirmed=new Map(),probe=0;
var send=function(data){data.secret=secret;window.ReactNativeWebView.postMessage(JSON.stringify(data));};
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
window.addEventListener("pagehide",function(e){if(e.isTrusted)stop(port?"navigated":"unlinked");});
frame.addEventListener("load",function(){
  if(!live)return;
  if(loaded)stop(port?"navigated":"unlinked");
  else if(!port)timeout=setTimeout(function(){stop("unlinked");},${MCP_APP_DOCUMENT_TIMEOUT_MS});
  loaded=true;
});
window.addEventListener("message",function(e){
  if(!live||e.source!==frame.contentWindow)return;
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
window[${scriptValue(FWAI_PLUGIN_RECEIVE)}]=function(m){if(live&&port)port.postMessage({message:m,origin:"null"});};
frame.setAttribute("sandbox",${scriptValue(FWAI_PLUGIN_FRAME_SANDBOX)});
frame.setAttribute("referrerpolicy","no-referrer");
frame.setAttribute("title","plugin");
frame.src=${scriptValue(input.src)};
document.body.append(frame);
})();</script></body></html>`;
}
