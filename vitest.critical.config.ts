import { defineConfig } from 'vitest/config'
import base from './vitest.config.js'

/**
 * The critical-path suite PRs run (`npm run test:critical`, coverage off): the window starts and paints its shell, the
 * library (routes, store, the library in Chromium: import, list, Trash, export), a studio take recorded in Chromium and
 * played back, the player, the share listener, MCP and the agents (tools, the HTTP server with the window tools and the
 * API reference check), demos, Settings defaults, version sites and notices, plus every file that took 5 s or less in
 * CI. Picked by the per-file times of PR #13's CI run so the PR job stays within 7 minutes.
 *
 * Everything else (the live streaming, clips, long media and export files, phone and Android, the relay, SAML and SCIM
 * end to end, analytics, the notetaker and the other slow browser files) runs in the full suite, `npm test`, which CI
 * runs on pushes to main, every night and by hand (.github/workflows/full-suite.yml). A new test file is in the full
 * suite only until it is added here.
 */
const CRITICAL = [
  'agent-work-item-audit', 'agent-work-item', 'agents-kit', 'agents-win-launch', 'agents', 'ai-engine', 'ai-semantic-cross',
  'ai-semantic-embed', 'ai-semantic-index', 'ai-voice', 'analytics-bigquery', 'analytics-facts', 'analytics-folder',
  'analytics-formats', 'analytics-mcp', 'analytics-snowflake', 'analytics-webhook', 'anchors', 'annotate-routes',
  'annotate-track', 'apps-crm-cross', 'apps-crm-hubspot', 'apps-crm-salesforce', 'apps-dev-cross', 'apps-dev-github',
  'apps-dev-gitlab', 'apps-dev-jira', 'apps-dev-linear', 'apps-embeds-figma', 'apps-embeds-oembed', 'apps-formmd-share',
  'apps-google-endpoints', 'apps-google-manifest', 'apps-google-token', 'apps-host-relay', 'apps-host-settings',
  'apps-host-tunnel', 'apps-slack-engage', 'apps-slack-flow', 'apps-slack-signature', 'apps-support-intercom',
  'apps-support-share', 'apps-support-zendesk', 'audit2-guide', 'audit2-redact', 'audit2-variants', 'autozoom-audit',
  'autozoom-clicks', 'autozoom-plan', 'avatar-motion', 'avatar-photo', 'avatar-tts', 'avatar-visemes', 'bridgescope-audit',
  'bridgescope-bridge', 'captions-library', 'capture-meta', 'cli-bits', 'clips-picker', 'dedupe-routes', 'defaults-settings',
  'demoplus-relay', 'demoplus-unit', 'demos', 'desktop-native-display', 'desktop-native-plans', 'desktop-native-routes',
  'desktop-webm-holes', 'desktop-x11-feed', 'documents-deeplink', 'documents-noise-export', 'documents-package',
  'documents-routes', 'documents-zip', 'e2e-studio', 'edit-ops', 'edit-web', 'effects-noise-dsp', 'effects-noise-routes',
  'effects-pipeline', 'effects-routes', 'effects-schema', 'engage-handlers', 'engage-insights', 'engage-share-events',
  'exportparity-schema', 'extension-audit070', 'extension-manifest', 'extension-pair', 'extension-record', 'first-chunk',
  'guests', 'handoff', 'hardening', 'http', 'integrations-formmd-video-fake', 'integrations-formmd', 'integrations-notices',
  'integrations-routes', 'integrations-sdk', 'integrations-units', 'interactive-audit', 'interactive-build', 'keycast-audit',
  'keycast-math', 'launchers', 'leftovers-routes', 'levels', 'library-e2e', 'library-model', 'library-routes', 'library-store',
  'live-keyargv-audit', 'live-keyargv-rtmp', 'live-link-http', 'mail-api', 'mail-cross', 'mail-e2e', 'mail-seams',
  'mail-smtp', 'mail-templates', 'master', 'mcp-http-agents', 'mcp-http-app', 'mcp-http-e2e', 'mcp-http-server',
  'mcp-new-tools-audit', 'mcp-tools', 'mcp', 'meetings-calendars', 'meetings-units', 'meetings-web', 'missing-apply',
  'missing-bugreport', 'missing-web', 'mp4-ingest', 'notices', 'objects-content-audit', 'objects-folders-audit',
  'objects-mcp', 'objects-redact', 'person', 'phone-capture-client', 'phone-client', 'phone-pwa-server', 'phone-scrcpy',
  'phone-server', 'phone-sources', 'player-controls-e2e', 'player-controls', 'player-link-browser', 'player-link-store',
  'player-link', 'recsdk-jwt', 'redact-scan', 'redact-transcript', 'redactmore-words', 'relay-apps', 'relay-auth',
  'relay-gates', 'relay-publish', 'relay-seal', 'relay-sign-in', 'relay-sync', 'relay-vault-seam', 'relay-vault',
  'remotemcp-oauth', 'remotemcp-tools', 'runner-screencast', 'runner-unit', 'saml-attacks', 'saml-audit070', 'saml-fixtures',
  'saml-flow', 'saml-idp-initiated', 'saml-plus-sealed', 'saml-sealed', 'saml-state-age', 'script-logic', 'sessions-recovery',
  'sessions', 'share-export', 'share-listener', 'share-wire', 'shell-first-paint', 'shell-reservations', 'shell',
  'ssoscim-flow', 'studio-devices', 'studio-feature', 'studio-logic', 'teamsync-e2e', 'teamsync-folder-names',
  'teamsync-folder-place', 'teamsync-folder', 'teamsync-relay', 'transcripts-auto-keep', 'transcripts-formats',
  'transcripts-routes', 'transcripts-web', 'transcripts-whisper-engine', 'transcripts-whisper-models',
  'transcripts-whisper-tracks', 'tunnel-mcp', 'tunnel-providers', 'variants-unit', 'version-sites', 'viewer-auth-engage',
  'viewer-auth-magic', 'viewer-auth-oidc', 'viewer-auth-privacy', 'viewer-auth-sessions', 'walkthrough', 'wav', 'web-logic',
  'workspace-live-edges', 'workspace-live-switch', 'workspace-one-owner', 'workspace-roles-activity',
  'workspace-roles-invite', 'workspace-roles-leaving', 'workspace-roles-permissions', 'workspace-roles-relay',
  'workspace-roles-spaces', 'workspace-server', 'workspace-share-policy', 'wtdiff-bugcode', 'wtdiff-compare',
  'wtdiff-schedule', 'zoom-api', 'zoom-auto', 'zoom-import',
]

export default defineConfig({
  ...base,
  test: {
    ...base.test,
    include: CRITICAL.map((name) => `tests/${name}.test.ts`),
  },
})
