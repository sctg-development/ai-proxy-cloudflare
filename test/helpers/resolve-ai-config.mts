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
// Test helper (runs in Node, at vitest config time — NOT in the Workers runtime).
//
// Resolves the AI vault ("ai.json") used by the integration tests:
//   1. If KEYPOOL_VAULT_URL and KEYPOOL_LIVE_SECRET are set and allow
//      downloading + decrypting the current vault, that live vault is used, so
//      the tests exercise the real provider/model catalogue.
//   2. Otherwise (CI, fresh clone, offline, wrong secret) it falls back to the
//      committed, secret-free `ai.sample.json`.
//
// SECURITY: the decrypted live vault contains real API keys. It is kept in
// memory only (served to tests through a virtual module, see
// vitest.config.mts) and is never written to disk or logged. Only the *source*
// ("live" or "sample") is reported.

import { createDecipheriv, pbkdf2Sync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** Where the vault used by the tests came from. */
export type AiConfigSource = 'live' | 'sample';

export interface ResolvedAiConfig {
  /** Parsed vault JSON. */
  config: unknown;
  source: AiConfigSource;
}

/**
 * Decrypt an OpenSSL `enc -aes-256-cbc -pbkdf2 -iter 100000 -md sha256 -a`
 * blob (same format as src/lib/ai-enc.ts and scripts/shell_vault.sh).
 *
 * @param blob     Base64 text, possibly wrapped over several lines.
 * @param password Decryption password.
 * @throws         When the container is malformed or the password is wrong.
 */
export function decryptOpenSslBlob(blob: string, password: string): string {
  const raw = Buffer.from(blob.replace(/\s+/g, ''), 'base64');
  if (raw.subarray(0, 8).toString('ascii') !== 'Salted__') {
    throw new Error('not an OpenSSL salted container');
  }
  const salt = raw.subarray(8, 16);
  // 48 bytes = 32-byte AES key + 16-byte IV, as derived by `openssl enc -pbkdf2`.
  const keyIv = pbkdf2Sync(password, salt, 100_000, 48, 'sha256');
  const decipher = createDecipheriv('aes-256-cbc', keyIv.subarray(0, 32), keyIv.subarray(32, 48));
  return Buffer.concat([decipher.update(raw.subarray(16)), decipher.final()]).toString('utf8');
}

/** Load the committed, secret-free sample vault. */
function loadSample(): unknown {
  const path = fileURLToPath(new URL('../../ai.sample.json', import.meta.url));
  return JSON.parse(readFileSync(path, 'utf8'));
}

/**
 * Resolve the vault for the tests (live vault if reachable, sample otherwise).
 * Never throws: any failure on the live path silently selects the sample, so a
 * missing network or an expired secret cannot break a fresh checkout.
 */
export async function resolveAiConfig(
  env: Record<string, string | undefined> = process.env,
): Promise<ResolvedAiConfig> {
  const url = env.KEYPOOL_VAULT_URL;
  const secret = env.KEYPOOL_LIVE_SECRET;

  if (url && secret) {
    try {
      // The Worker re-encrypts the vault for the caller only when the request
      // carries `Authorization: Bearer <secret>`.
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${secret}` },
        signal: AbortSignal.timeout(5000),
      });
      if (res.ok) {
        const config = JSON.parse(decryptOpenSslBlob(await res.text(), secret));
        // Sanity check: a decryptable-but-wrong payload must not replace the sample.
        if (config && typeof config === 'object' && (config as { providers?: unknown }).providers) {
          return { config, source: 'live' };
        }
      }
    } catch {
      // Fall through to the sample. The error is deliberately not printed: it
      // could echo the URL or secret.
    }
  }

  return { config: loadSample(), source: 'sample' };
}
