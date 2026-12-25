const { AndroidConfig, withAndroidManifest, withExpoPlist } = require("expo/config-plugins");

// Expo's app config has no field for this switch. Without it expo-updates ignores the response's
// certificate_chain part and verifies with the embedded root, which only issues certificates.
const IOS_KEY = "EXUpdatesCodeSigningIncludeManifestResponseCertificateChain";
const ANDROID_KEY = "expo.modules.updates.CODE_SIGNING_INCLUDE_MANIFEST_RESPONSE_CERTIFICATE_CHAIN";

module.exports = function fwaiWithUpdatesCertificateChain(config) {
  const enabled = config.updates?.enabled !== false && !!config.updates?.codeSigningCertificate;

  config = withExpoPlist(config, (nextConfig) => {
    if (enabled) nextConfig.modResults[IOS_KEY] = true;
    else delete nextConfig.modResults[IOS_KEY];
    return nextConfig;
  });

  return withAndroidManifest(config, (nextConfig) => {
    const application = AndroidConfig.Manifest.getMainApplicationOrThrow(nextConfig.modResults);
    if (enabled) {
      AndroidConfig.Manifest.addMetaDataItemToMainApplication(application, ANDROID_KEY, "true");
    } else {
      AndroidConfig.Manifest.removeMetaDataItemFromMainApplication(application, ANDROID_KEY);
    }
    return nextConfig;
  });
};
