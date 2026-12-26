// fwai: the `window.fwai` bridge a plugin document talks to. The server injects the SDK below into
// every plugin document; each client's host (`makeFwaiPluginHost`) answers it. Requests and
// replies are JSON-RPC 2.0 over the frame's parent, which the MCP app document bootstrap binds
// to the document, so a navigated or replaced document loses the bridge.

export const FWAI_PLUGIN_METHOD_PREFIX = "fwai/";

export const FWAI_PLUGIN_METHODS = [
  "getContext",
  "environment.getInfo",
  "threads.list",
  "threads.getMessages",
  "threads.subscribe",
  "threads.create",
  "threads.sendMessage",
  "navigation.openThread",
  "model.generate",
  "storage.get",
  "storage.set",
  "storage.delete",
  "storage.list",
  "storage.subscribe",
] as const;
export type FwaiPluginMethod = (typeof FWAI_PLUGIN_METHODS)[number];

/** Host to plugin. The theme one is the MCP app method, so the theme bootstrap follows it too. */
export const FWAI_PLUGIN_NOTIFICATIONS = {
  theme: "ui/notifications/host-context-changed",
  storage: "fwai/notifications/storage",
  threads: "fwai/notifications/threads",
} as const;

/** Both frames of a plugin view, on every client: never allow-same-origin. */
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

/** The relay frame's policy: it may frame the signed plugin document and nothing else. */
export function fwaiPluginRelayCsp(src: string): string {
  return `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-src ${fwaiPluginFrameSource(src)};`;
}

const SDK = `<script>(function(){
var host=window.parent,next=0,pending=new Map();
var listeners={theme:new Set(),storage:new Set(),threads:new Set()};
function call(method,params){
  return new Promise(function(resolve,reject){
    var id="fwai-"+(++next);
    pending.set(id,{resolve:resolve,reject:reject});
    host.postMessage({jsonrpc:"2.0",id:id,method:${JSON.stringify(FWAI_PLUGIN_METHOD_PREFIX)}+method,params:params===undefined?{}:params},"*");
  });
}
function emit(set,value){set.forEach(function(listener){try{listener(value);}catch(error){setTimeout(function(){throw error;});}});}
function listen(kind,method,listener){
  if(typeof listener!=="function")return Promise.reject(new TypeError("listener must be a function"));
  return (method?call(method):Promise.resolve()).then(function(){
    listeners[kind].add(listener);
    return function(){listeners[kind].delete(listener);};
  });
}
window.addEventListener("message",function(event){
  if(event.source!==host)return;
  var m=event.data;
  if(!m||m.jsonrpc!=="2.0")return;
  if(m.method===undefined){
    var waiting=pending.get(m.id);
    if(!waiting)return;
    pending.delete(m.id);
    if(m.error){var e=new Error(String(m.error.message));e.code=m.error.code;waiting.reject(e);}
    else waiting.resolve(m.result);
    return;
  }
  var p=m.params||{};
  if(m.method===${JSON.stringify(FWAI_PLUGIN_NOTIFICATIONS.theme)})emit(listeners.theme,{appearance:p.theme,variables:(p.styles&&p.styles.variables)||{}});
  else if(m.method===${JSON.stringify(FWAI_PLUGIN_NOTIFICATIONS.storage)})emit(listeners.storage,p);
  else if(m.method===${JSON.stringify(FWAI_PLUGIN_NOTIFICATIONS.threads)})emit(listeners.threads,p);
});
var fwai={
  getContext:function(){return call("getContext");},
  onThemeChange:function(listener){return listen("theme",null,listener);},
  environment:{getInfo:function(){return call("environment.getInfo");}},
  threads:{
    list:function(options){return call("threads.list",options||{});},
    getMessages:function(options){return call("threads.getMessages",options||{});},
    subscribe:function(listener){return listen("threads","threads.subscribe",listener);},
    create:function(options){return call("threads.create",options||{});},
    sendMessage:function(options){return call("threads.sendMessage",options||{});}
  },
  navigation:{openThread:function(options){return call("navigation.openThread",options||{});}},
  model:{generate:function(options){return call("model.generate",options||{});}},
  storage:{
    get:function(key){return call("storage.get",{key:key});},
    set:function(key,value,options){return call("storage.set",{key:key,value:value,expectedRevision:options&&options.expectedRevision});},
    delete:function(key,options){return call("storage.delete",{key:key,expectedRevision:options&&options.expectedRevision});},
    list:function(options){return call("storage.list",options||{});},
    subscribe:function(listener){return listen("storage","storage.subscribe",listener);}
  }
};
Object.defineProperty(window,"fwai",{value:Object.freeze(fwai),enumerable:true});
})();</script>`;

/** Puts the SDK right after the document's CSP, ahead of the plugin's own scripts. */
export function injectFwaiPluginSdk(html: string): string {
  const prefix =
    /^(?:\uFEFF?\s*<!doctype[^>]*>\s*)?(?:<meta http-equiv="Content-Security-Policy" content="[^"]*">)?/i.exec(
      html,
    )![0];
  return `${prefix || "<!doctype html>"}${SDK}${html.slice(prefix.length)}`;
}
