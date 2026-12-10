import { defineConfig } from 'vitest/config'
import base from './vitest.config.js'

/**
 * The critical-path suite PRs run (`npm run test:critical`, coverage off), only what must never break:
 * - the app starts and serves its window: the shell, its first paint, its reserved boxes, the HTTP server and its guards;
 * - recording: the studio's logic, devices and routes, sessions and their recovery, a take recorded in Chromium and
 *   played back, the first chunk, captures and walkthroughs;
 * - the library: routes, store and model, and the library in Chromium (import, list, Trash, export);
 * - playback and sharing: the player, player links, the share listener, its wiring and its exports;
 * - agents: MCP, its tools, the HTTP server (with the window tools and the API reference check), Settings, Agents, and
 *   the agent kit and its launchers;
 * - documents, edits and captions at their core, the demos, Settings defaults, the browser extension's pairing, the
 *   desktop serve mode, version sites and notices.
 * About 200 s of tests in one worker, so the PR job is within 7 minutes even on two cores.
 *
 * Everything else runs in the full suite, `npm test`, which CI runs on pushes to main, every night and by hand
 * (.github/workflows/full-suite.yml). A new test file is in the full suite only until it is added here.
 */
const CRITICAL = [
  'shell', 'shell-first-paint', 'shell-reservations', 'http', 'hardening', 'server-file', 'desktop', 'launchers', 'cli-bits',
  'studio-logic', 'studio-devices', 'studio-feature', 'sessions', 'sessions-recovery', 'e2e-studio', 'first-chunk',
  'capture-meta', 'walkthrough', 'web-logic', 'person', 'wav', 'levels',
  'library-routes', 'library-store', 'library-model', 'library-e2e',
  'player-controls', 'player-controls-e2e', 'player-link', 'share-listener', 'share-wire', 'share-export',
  'mcp', 'mcp-tools', 'mcp-http-server', 'mcp-http-app', 'mcp-http-agents', 'mcp-http-e2e', 'mcp-standard', 'mcp-standard-app', 'agents', 'agents-kit',
  'agents-win-launch', 'integrations-sdk',
  'documents-routes', 'documents-package', 'edit-ops', 'transcripts-formats', 'captions-library', 'demos',
  'defaults-settings', 'apps-host-settings', 'extension-manifest', 'extension-pair', 'version-sites', 'notices',
]

export default defineConfig({
  ...base,
  test: {
    ...base.test,
    include: CRITICAL.map((name) => `tests/${name}.test.ts`),
  },
})
