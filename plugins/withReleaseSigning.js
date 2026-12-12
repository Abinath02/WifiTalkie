// Expo config plugin (ADR-039): sign release builds with the team's upload key when the
// WT_UPLOAD_* Gradle properties are set (in ~/.gradle/gradle.properties, never in the repo);
// otherwise release builds fall back to the debug key so local builds still work.
const { withAppBuildGradle } = require('expo/config-plugins');

const MARKER = '// wt-release-signing';

const RELEASE_SIGNING = `
        release { ${MARKER}
            if (findProperty('WT_UPLOAD_STORE_FILE')) {
                storeFile file(findProperty('WT_UPLOAD_STORE_FILE'))
                storePassword findProperty('WT_UPLOAD_STORE_PASSWORD')
                keyAlias findProperty('WT_UPLOAD_KEY_ALIAS')
                keyPassword findProperty('WT_UPLOAD_KEY_PASSWORD')
            }
        }`;

/** Pure transform of android/app/build.gradle; idempotent. Throws if the template changed. */
function applyReleaseSigning(gradle) {
  if (gradle.includes(MARKER)) {
    return gradle;
  }
  const debugConfig = /(signingConfigs\s*\{\s*\n\s*debug\s*\{[^}]*\})/;
  if (!debugConfig.test(gradle)) {
    throw new Error('withReleaseSigning: signingConfigs.debug block not found');
  }
  let out = gradle.replace(debugConfig, `$1${RELEASE_SIGNING}`);
  const releaseUsesDebug =
    /(buildTypes\s*\{[\s\S]*?release\s*\{[\s\S]*?)signingConfig signingConfigs\.debug/;
  if (!releaseUsesDebug.test(out)) {
    throw new Error('withReleaseSigning: release signingConfig not found');
  }
  out = out.replace(
    releaseUsesDebug,
    "$1signingConfig findProperty('WT_UPLOAD_STORE_FILE') ? signingConfigs.release : signingConfigs.debug"
  );
  return out;
}

function withReleaseSigning(config) {
  return withAppBuildGradle(config, (cfg) => {
    cfg.modResults.contents = applyReleaseSigning(cfg.modResults.contents);
    return cfg;
  });
}

module.exports = withReleaseSigning;
module.exports.applyReleaseSigning = applyReleaseSigning;
