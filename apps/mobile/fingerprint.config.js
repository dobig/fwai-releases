// @ts-check

// Include the major version, which Expo ignores, to prevent OTAs reaching older store binaries.
const version = require("./fwaiAppVersion.ts").fwaiAppVersion(process.env); // fwai: release version
const majorVersion = version?.match(/^(\d+)\./)?.[1];
if (!majorVersion) {
  throw new Error(`fingerprint.config.js: no major version in ${version}`); // fwai:
}

module.exports = {
  nativeModuleSourceType: "files",
  extraSources: [
    { type: "contents", id: "appMajorVersion", contents: majorVersion },
    // Expo skips symlinks when hashing local modules.
    {
      type: "file",
      filePath: "../../native/apple-speech/AppleSpeechEngine.swift",
      reasons: ["appleSpeech"],
    },
  ],
};
