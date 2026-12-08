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
// Fast access to the decrypted vault for CPU-constrained Workers.
//
// The vault is stored as an OpenSSL blob protected by a 100 000-iteration PBKDF2
// (see ai-enc.ts), which costs ~100-300 ms of CPU. A Workers Free request has a
// 10 ms budget and a freshly started isolate has no in-memory cache, so decrypting
// at request time makes cold requests die with "Error 1102".
//
// This module keeps a second copy of the DECRYPTED vault in KV, encrypted with
// AES-256-GCM under a key derived (HKDF, microseconds) from the server secret. It
// is safe to skip PBKDF2 here because PBKDF2's iterations only protect LOW-entropy
// passwords; the server secret is a long random token.
//
// Lookup order for one request:
//   1. isolate memory (same hash, < 5 min old)            → ~0 ms
//   2. KV fast copy (hash of the source blob matches)     → AES-GCM, ~1-2 ms
//   3. PBKDF2 decryption of the source blob (slow path)   → then (2) is rebuilt
//
// The fast copy is keyed by a hash of the SOURCE ciphertext, so editing the vault
// by any route invalidates it automatically: no invalidation hooks are needed.
//
// Only vaults the server secret can already decrypt (legacy and group vaults) get
// a fast KV copy. A per-user vault is encrypted with the USER's token; storing a
// copy readable with the server secret would change who can read it, so those use
// the isolate memory only.

import type { AiConfig } from '../types/ai-config';
import { decryptAiConfig } from './ai-enc';

/** How long a decrypted vault stays in isolate memory. Same as the SDK's own cache. */
const MEMORY_TTL_MS = 5 * 60 * 1000;

/** KV key prefix of the fast copies. */
const FAST_KV_PREFIX = 'fastvault:';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

interface MemoEntry {
  hash: string;
  config: AiConfig;
  storedAt: number;
}

/** Decrypted vaults kept per isolate, keyed by scope. */
const memory = new Map<string, MemoEntry>();

/** Shape of the KV fast copy. */
interface FastCopy {
  /** Format version. */
  v: 1;
  /** Hash of the source ciphertext this copy was built from. */
  h: string;
  /** Base64 AES-GCM IV. */
  iv: string;
  /** Base64 AES-GCM ciphertext (includes the tag). */
  ct: string;
}

/** What `loadVaultFast` needs to know about the caller's vault. */
export interface FastVaultSource {
  /** Isolation scope (`group:<id>`, `legacy`, `vault:<id>`). */
  scope: string;
  /** The source OpenSSL ciphertext read from KV. */
  ciphertext: string;
  /** Password decrypting `ciphertext` (slow path only). */
  password: string;
  /** Whether a KV fast copy may be kept (server-secret-decryptable vaults only). */
  allowKvCopy: boolean;
}

/** Collaborators, injectable for tests. */
export interface FastVaultDeps {
  kv: KVNamespace;
  /** Server secret the fast key is derived from (AI_JSON_CRYPTOKEN). */
  serverSecret: string;
  /** Schedules background work (`ctx.waitUntil`). */
  waitUntil?: (promise: Promise<unknown>) => void;
  /** Slow decryption, defaults to the PBKDF2 `decryptAiConfig`. */
  decrypt?: (ciphertext: string, password: string) => Promise<AiConfig>;
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function fromBase64(text: string): Uint8Array {
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}

/** First 16 bytes of the SHA-256 of a string, hex encoded. Identifies a ciphertext version. */
async function hashOf(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text)));
  return Array.from(digest.subarray(0, 16), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Derives the AES-GCM key of one scope from the server secret (HKDF-SHA256). */
async function deriveFastKey(serverSecret: string, scope: string): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey('raw', encoder.encode(serverSecret), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: encoder.encode('ai-proxy/fast-vault/v1'), info: encoder.encode(scope) },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

/** Encrypts the decrypted vault into a KV fast copy. */
async function buildFastCopy(config: AiConfig, hash: string, serverSecret: string, scope: string): Promise<FastCopy> {
  const key = await deriveFastKey(serverSecret, scope);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoder.encode(JSON.stringify(config))));
  return { v: 1, h: hash, iv: toBase64(iv), ct: toBase64(ct) };
}

/** Reads a KV fast copy; returns null when absent, stale or unreadable. */
async function readFastCopy(deps: FastVaultDeps, scope: string, hash: string): Promise<AiConfig | null> {
  try {
    const copy = (await deps.kv.get(FAST_KV_PREFIX + scope, 'json')) as FastCopy | null;
    if (!copy || copy.v !== 1 || copy.h !== hash) return null;
    const key = await deriveFastKey(deps.serverSecret, scope);
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromBase64(copy.iv) }, key, fromBase64(copy.ct));
    return JSON.parse(decoder.decode(plain)) as AiConfig;
  } catch {
    // Corrupt copy or changed server secret: fall back to the slow path.
    return null;
  }
}

/**
 * Returns the decrypted vault of a caller, as cheaply as possible (see the file
 * header for the lookup order).
 *
 * @param source What to decrypt and how to cache it.
 * @param deps   KV, server secret and optional collaborators.
 * @returns The decrypted vault.
 * @throws When the slow path fails (wrong password / corrupt blob).
 */
export async function loadVaultFast(source: FastVaultSource, deps: FastVaultDeps): Promise<AiConfig> {
  const hash = await hashOf(source.ciphertext);

  const cached = memory.get(source.scope);
  if (cached && cached.hash === hash && Date.now() - cached.storedAt < MEMORY_TTL_MS) {
    return cached.config;
  }

  if (source.allowKvCopy) {
    const fast = await readFastCopy(deps, source.scope, hash);
    if (fast) {
      memory.set(source.scope, { hash, config: fast, storedAt: Date.now() });
      return fast;
    }
  }

  // Slow path: PBKDF2. Rebuild the fast copy in the background for the next cold start.
  const config = await (deps.decrypt ?? decryptAiConfig)(source.ciphertext, source.password);
  memory.set(source.scope, { hash, config, storedAt: Date.now() });

  if (source.allowKvCopy) {
    const write = buildFastCopy(config, hash, deps.serverSecret, source.scope)
      .then((copy) => deps.kv.put(FAST_KV_PREFIX + source.scope, JSON.stringify(copy)))
      .catch((err) => console.error('fast vault copy not written:', err));
    if (deps.waitUntil) deps.waitUntil(write);
  }
  return config;
}

/** Empties the isolate memory. Test helper. */
export function resetFastVaultMemory(): void {
  memory.clear();
}
