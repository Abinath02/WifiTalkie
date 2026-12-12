// eslint-disable-next-line @typescript-eslint/no-require-imports
const { applyReleaseSigning } = require('../withReleaseSigning') as {
  applyReleaseSigning: (gradle: string) => string;
};

const TEMPLATE = `android {
    signingConfigs {
        debug {
            storeFile file('debug.keystore')
            storePassword 'android'
            keyAlias 'androiddebugkey'
            keyPassword 'android'
        }
    }
    buildTypes {
        debug {
            signingConfig signingConfigs.debug
        }
        release {
            signingConfig signingConfigs.debug
            minifyEnabled enableMinifyInReleaseBuilds
        }
    }
}`;

describe('plugins/withReleaseSigning (ADR-039)', () => {
  it('adds a property-driven release config and keeps debug builds on the debug key', () => {
    const out = applyReleaseSigning(TEMPLATE);
    expect(out).toContain("storeFile file(findProperty('WT_UPLOAD_STORE_FILE'))");
    expect(out).toContain(
      "signingConfig findProperty('WT_UPLOAD_STORE_FILE') ? signingConfigs.release : signingConfigs.debug"
    );
    const debugType = out.slice(
      out.indexOf('buildTypes'),
      out.indexOf('release {', out.indexOf('buildTypes'))
    );
    expect(debugType).toContain('signingConfig signingConfigs.debug');
  });

  it('is idempotent and never embeds a secret', () => {
    const once = applyReleaseSigning(TEMPLATE);
    expect(applyReleaseSigning(once)).toBe(once);
    expect(once).not.toMatch(/WT_UPLOAD_STORE_PASSWORD'\s*=/);
  });

  it('fails loudly if the Expo template changes', () => {
    expect(() => applyReleaseSigning('android {}')).toThrow(/not found/);
  });

  it('is registered in app.json', () => {
    const app = require('../../app.json') as { expo: { plugins: string[] } };
    expect(app.expo.plugins).toContain('./plugins/withReleaseSigning');
  });
});
