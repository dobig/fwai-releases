// fwai: the personal agent's 3D figure runs in a WebView from a script bundled at start
// (scripts/generate-agent-figure.mts), which the app imports as `@t3tools/mobile-agent-figure`.
const path = require("node:path");
const { pathToFileURL } = require("node:url");

module.exports = (config) => {
  config.resolver.extraNodeModules["@t3tools/mobile-agent-figure"] = path.join(
    __dirname,
    ".generated",
    "agent-figure",
  );
  return {
    generate: async () => {
      const script = path.join(__dirname, "scripts", "generate-agent-figure.mts");
      const { generateAgentFigureScript } = await import(pathToFileURL(script).href);
      await generateAgentFigureScript();
    },
  };
};
