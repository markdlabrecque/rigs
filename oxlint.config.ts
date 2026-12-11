import cloudflare from '@cloudflare/oxlint-config';
import { defineConfig } from 'oxlint';

export default defineConfig({
  extends: [cloudflare],
  // Oxlint reads these from the root config only, so the preset's values are repeated here.
  env: cloudflare.env,
  ignorePatterns: [
    ...cloudflare.ignorePatterns,
    'spike/**',
    '.turbo/**',
    'packages/app/src-tauri/target/**',
    'packages/app/src-tauri/gen/**',
    'packages/app/src-tauri/binaries/**',
  ],
  rules: {
    // A `default` branch must not stand in for missing union members: a new seat or message state should
    // fail the lint everywhere it isn't handled.
    'typescript/switch-exhaustiveness-check': ['error', { considerDefaultExhaustiveForUnions: false }],
  },
});
