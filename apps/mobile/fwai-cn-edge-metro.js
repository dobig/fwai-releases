// fwai: app code that imports `expo/fetch` (voice, speech, assets) gets src/fwai/expoFetch.ts,
// which sends relay and T3 Connect requests through the China edge. The shim itself and
// node_modules still resolve the real module.
const path = require("node:path");

const SHIM = path.join(__dirname, "src", "fwai", "expoFetch.ts");

module.exports = function withCnEdgeExpoFetch(config) {
  const resolveRequest = config.resolver.resolveRequest;
  config.resolver.resolveRequest = (context, moduleName, platform) => {
    const origin = context.originModulePath;
    if (moduleName === "expo/fetch" && origin !== SHIM && !origin.includes("node_modules")) {
      return { type: "sourceFile", filePath: SHIM };
    }
    return (resolveRequest ?? context.resolveRequest)(context, moduleName, platform);
  };
  return config;
};
