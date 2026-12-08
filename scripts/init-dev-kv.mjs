#!/usr/bin/env node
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
/**
 * Minimal initialisation of the LOCAL dev KV (run automatically by `npm run dev`
 * through the `predev` script).
 *
 * Problem: on a fresh checkout the local KV is empty, so the Worker answers
 * `404 Vault not found` to `GET /ai.json.enc` and the UI cannot log in even with
 * the right token. This script seeds the one thing the UI needs: an EMPTY vault
 * (`{version:1, providers:{}, crawlers:{}}`) encrypted with `AI_JSON_CRYPTOKEN`
 * (from `.dev.vars`) under the legacy key `vault:ai.json.enc`. You then fill it
 * from the UI ("Save Vault") like on a new deployment.
 *
 * Design notes:
 *  - Idempotent and non-destructive: nothing is written when the key already
 *    exists, so an existing local vault is never overwritten.
 *  - No user is created: the master token (`AI_JSON_CRYPTOKEN`) is accepted by
 *    the Worker as a superadmin ("legacy admin"), which is enough to bootstrap.
 *  - Local only: every wrangler call uses `--local`, it can never touch the
 *    remote KV namespace.
 *  - Never prints the token. Failures only warn (exit code 0) so that
 *    `npm run dev` still starts.
 *  - The state directory MUST match `persistState` in ui/vite.config.ts.
 */

import { execFileSync } from 'node:child_process';
import { createCipheriv, pbkdf2Sync, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
/** Local state directory shared with the Vite plugin (`persistState`). */
const PERSIST_DIR = '.wrangler/state';
/** KV binding declared in wrangler.jsonc. */
const KV_BINDING = 'KV_AI_PROXY';
/** KV key of the legacy vault (see AI_JSON_ENC_KV_KEY in src/index.ts). */
const VAULT_KEY = 'vault:ai.json.enc';

/**
 * Read one variable from a dotenv-style file (`KEY=value`, optional quotes).
 *
 * @param file Path of the file.
 * @param name Variable name.
 * @returns The value, or undefined when the file or the variable is missing.
 */
function readDevVar(file, name) {
  if (!existsSync(file)) return undefined;
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (match && match[1] === name) return match[2].trim().replace(/^(['"])(.*)\1$/, '$2');
  }
  return undefined;
}

/**
 * Encrypt text like `openssl enc -aes-256-cbc -a -pbkdf2 -iter 100000 -md sha256`
 * (the format read by the Worker, see encryptVault in src/lib/ai-enc.ts).
 *
 * @param plaintext Text to encrypt.
 * @param password  Encryption password.
 * @returns Base64 of `"Salted__" + salt + ciphertext`, wrapped at 64 columns.
 */
function encryptOpenSsl(plaintext, password) {
  const salt = randomBytes(8);
  const keyIv = pbkdf2Sync(password, salt, 100_000, 48, 'sha256');
  const cipher = createCipheriv('aes-256-cbc', keyIv.subarray(0, 32), keyIv.subarray(32, 48));
  const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const b64 = Buffer.concat([Buffer.from('Salted__'), salt, body]).toString('base64');
  return b64.match(/.{1,64}/g).join('\n');
}

/** Run the local wrangler CLI from the repository root. */
function wrangler(args) {
  return execFileSync(join(ROOT, 'node_modules', '.bin', 'wrangler'), args, {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
  });
}

/** Common wrangler flags: the binding, local storage, shared state directory. */
const LOCAL_FLAGS = ['--binding', KV_BINDING, '--local', '--persist-to', PERSIST_DIR];

function main() {
  const token = readDevVar(join(ROOT, '.dev.vars'), 'AI_JSON_CRYPTOKEN');
  if (!token || token === 'your_crypto_token_here') {
    console.warn('[init-dev-kv] AI_JSON_CRYPTOKEN is not set in .dev.vars: skipping the local vault initialisation.');
    return;
  }

  // Already initialised? Careful: for a missing key `wrangler kv key get` does NOT
  // fail, it prints "Value not found" and exits 0, so the output must be checked.
  try {
    if (wrangler(['kv', 'key', 'get', VAULT_KEY, ...LOCAL_FLAGS]).trim() !== 'Value not found') return;
  } catch {
    // Unreadable state: try to seed below.
  }

  const emptyVault = JSON.stringify({ version: 1, providers: {}, crawlers: {} });
  const dir = mkdtempSync(join(tmpdir(), 'ai-proxy-dev-kv-'));
  const file = join(dir, 'vault.enc');
  try {
    writeFileSync(file, encryptOpenSsl(emptyVault, token), { mode: 0o600 });
    wrangler(['kv', 'key', 'put', VAULT_KEY, '--path', file, ...LOCAL_FLAGS]);
    console.log(`[init-dev-kv] Seeded an empty local vault (${VAULT_KEY}). Log in with AI_JSON_CRYPTOKEN from .dev.vars.`);
  } catch (err) {
    console.warn(`[init-dev-kv] Could not seed the local vault: ${err instanceof Error ? err.message.split('\n')[0] : err}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

main();
