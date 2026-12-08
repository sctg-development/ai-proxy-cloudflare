// MIT License
// Copyright (c) 2024-2026 Ronan Le Meillat - SCTG Development
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { cloudflare } from '@cloudflare/vite-plugin';
import { sctgChatbotWorkerAssets } from '@sctg/cline-chatbot/vite-plugin'

/**
 * Heavy, Node-only SDK providers that the Worker never uses. They are replaced
 * by a stub so the Worker bundle stays loadable in workerd. This list mirrors
 * the `alias` block of ../wrangler.jsonc (which only applies to `wrangler`'s own
 * bundler, not to Vite) and `stubbedModules` in ../vitest.config.mts — keep the
 * three in sync.
 */
const STUBBED_WORKER_MODULES = [
  '@ai-sdk/amazon-bedrock',
  '@aws-sdk/credential-providers',
  '@ai-sdk/google-vertex/anthropic',
  '@ai-sdk/google-vertex',
  '@jerome-benoit/sap-ai-provider',
  '@langfuse/otel',
  '@opentelemetry/sdk-trace-node',
  'ai-sdk-provider-claude-code',
  'ai-sdk-provider-codex-cli',
  'ai-sdk-provider-opencode-sdk',
  'dify-ai-provider',
];
const providerStub = fileURLToPath(new URL('../src/lib/stubs/unavailable-provider.cjs', import.meta.url));

/**
 * Origin of the dev server. The port is pinned (`strictPort`) because the UI is
 * built with this origin as its API base URL: if Vite silently moved to another
 * port, every API call would go to the wrong origin.
 */
const DEV_SERVER_PORT = 3000;
const DEV_SERVER_ORIGIN = `http://localhost:${DEV_SERVER_PORT}`;

/**
 * `UI_ONLY=1` builds the static UI alone (output in `dist/`), without the Worker
 * or the Cloudflare plugin. Used for the GitHub Pages publication, whose job
 * only installs the UI dependencies and does not need workerd.
 */
const UI_ONLY = process.env.UI_ONLY === '1';

/** Compatibility date used by `vite dev` only (see the cloudflare() call below). */
const DEV_COMPATIBILITY_DATE = '2025-10-01';

/** Id of the ESM stub served to the dev module runner (see the plugin below). */
const DEV_STUB_ID = '\0ai-proxy:unavailable-provider';

/**
 * Applies the stubs above to the `worker` Vite environment ONLY.
 *
 * Vite's `resolve.alias` is global (it would also rewrite the browser bundle,
 * where e.g. the chatbot may legitimately use these packages) and cannot be set
 * per environment, so the redirect is done by a plugin scoped with
 * `applyToEnvironment`.
 *
 * Build and dev need different stubs:
 *  - `vite build` bundles with Rolldown, which understands the CommonJS Proxy
 *    stub and satisfies any named import from it;
 *  - `vite dev` runs unbundled ES modules in workerd, which cannot execute a
 *    CommonJS file (`module is not defined`). A tiny ES module is served instead;
 *    its named exports are simply `undefined`, and any use throws a clear error
 *    from the default export or a "not a function" TypeError — these providers
 *    are never used by the Worker.
 */
const stubUnavailableWorkerModules: Plugin = {
  name: 'stub-unavailable-worker-modules',
  enforce: 'pre',
  applyToEnvironment: (environment) => environment.name === 'worker',
  resolveId(source) {
    if (!STUBBED_WORKER_MODULES.includes(source)) return undefined;
    return this.environment.mode === 'dev' ? DEV_STUB_ID : providerStub;
  },
  load(id) {
    if (id !== DEV_STUB_ID) return undefined;
    return `export default new Proxy({}, { get(_t, p) {
      if (typeof p === 'symbol' || p === 'then' || p === '__esModule') return undefined;
      return function stubbedProviderExport() {
        throw new Error('[ai-proxy] Provider module stubbed out of the Worker (tried to use "' + String(p) + '")');
      };
    } });`;
  },
};

// https://vitejs.dev/config/
/**
 * Vite configuration for the ai-proxy UI **and** its Cloudflare Worker.
 *
 * `@cloudflare/vite-plugin` runs the Worker (../src/index.ts, configured by
 * ../wrangler.jsonc) inside workerd, in the same Vite dev server as the React
 * UI: `npm run dev` gives HMR on the UI and live reload of the Worker, with the
 * local KV / Durable Object / rate-limit bindings and `.dev.vars` secrets.
 * `vite build` produces the client assets plus the Worker bundle and a
 * deployable wrangler.json (see `npm run deploy` in the repository root).
 *
 * Build-time variables (`import.meta.env.*`):
 *  - `VAULT_URL`: base URL of the Worker API. During `vite dev` it is the dev
 *    server itself (same origin, so no CORS), which also runs the Worker; it
 *    defaults to the production Worker for a build. Override with the
 *    `VAULT_URL` env var (e.g. to point the dev UI at another Worker).
 *  - `EXA_FREE_TIER_GRANT`: free-tier grant used by the crawler cards.
 */
export default defineConfig(({ command }) => ({
  define: {
    'import.meta.env.VAULT_URL': JSON.stringify(
      process.env.VAULT_URL ?? (command === 'serve' ? DEV_SERVER_ORIGIN : 'https://ai-proxy.inet.pp.ua'),
    ),
    'import.meta.env.EXA_FREE_TIER_GRANT': JSON.stringify(parseInt(process.env.EXA_FREE_TIER_GRANT || '10') || 10),
  },
  plugins: [
    // React plugin enables JSX transform and Fast Refresh in development
    react(),
    // Tailwind CSS v4 Vite plugin — processes @import "tailwindcss" at build time
    tailwindcss(),
    // Runs / builds the Worker described by ../wrangler.jsonc. The config lives
    // one level up because the Worker is the repository's root project and the UI
    // a sub-package, hence the explicit configPath.
    ...(UI_ONLY ? [] : [stubUnavailableWorkerModules]),
    ...(UI_ONLY ? [] : [cloudflare({
      configPath: '../wrangler.jsonc',
      viteEnvironment: { name: 'worker' },
      // Keep the local KV / Durable Object state at the repository root (where the
      // wrangler CLI and scripts/init-dev-kv.mjs look), not under ui/ (the Vite
      // root, the plugin's default). Must match PERSIST_DIR in that script.
      persistState: { path: '../.wrangler/state' },
      // Dev only: `vite dev` pre-bundles the whole SDK, whose Node-only code
      // imports `node:os`; workerd only provides it natively from the
      // 2025-09-15 compatibility date. The production bundle tree-shakes that
      // code away, so the deployed Worker keeps the date of wrangler.jsonc and
      // its behaviour is unchanged.
      ...(command === 'serve' ? { config: { compatibility_date: DEV_COMPATIBILITY_DATE } } : {}),
    })]),
    // Copies @sctg/cline-chatbot's agent Web Worker + its sibling chunk
    // files (tool implementations, provider clients, etc.) into this app's
    // own build output. Without this, `vite build` never discovers those
    // files (they're only referenced by the worker's own pre-built internal
    // `import()` calls, invisible to Vite's static asset analysis), so they
    // 404 once deployed even though `vite`/dev mode works fine without it.
    //
    // With @cloudflare/vite-plugin the build has several environments (client +
    // worker) and this plugin copies into the output of EACH one. Restricted to the
    // client: otherwise ~30 MB of browser-only chunks end up as modules of the
    // deployed Worker.
    {
      ...sctgChatbotWorkerAssets(),
      applyToEnvironment: (environment) => environment.name === 'client',
    } satisfies Plugin,
  ],
  environments: {
    /** Worker environment: the `define` of `wrangler.jsonc` (the `alias` is the plugin above). */
    worker: {
      define: {
        'import.meta.url': "'file:///worker/index.js'",
      },
      // In dev, Vite pre-bundles the SDK with its own bundler (Rolldown), which
      // does not run the resolver plugin above: the real Node-only AWS / SAP /
      // Vertex clients would get bundled and crash at startup. The same stubs are
      // therefore registered as a Rolldown plugin for the pre-bundling step (a
      // bundler, so the CommonJS stub is fine here).
      optimizeDeps: {
        rolldownOptions: {
          plugins: [
            {
              name: 'stub-unavailable-worker-modules:prebundle',
              resolveId: (source: string) => (STUBBED_WORKER_MODULES.includes(source) ? providerStub : undefined),
            },
          ],
        },
      },
      build: { sourcemap: true },
    },
  },
  /** Dependencies to pre-bundle on dev server start. */
  optimizeDeps: {
     include: ['react', 'react-dom'],
  },
  /** Development server configuration. */
  server: {
    port: DEV_SERVER_PORT,
    strictPort: true,
  },
}));
