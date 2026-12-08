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
// Fast decrypted-vault access (PBKDF2 avoided on cold isolates).

import { beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';

import { encryptVault } from '../src/lib/ai-enc';
import { loadVaultFast, resetFastVaultMemory, type FastVaultDeps } from '../src/lib/fast-vault';
import type { AiConfig } from '../src/types/ai-config';

const vault = (marker: string): AiConfig => ({
  version: 1,
  providers: { p: { protocol: 'openai', endpoint: 'https://x.test/v1', keys: [{ key: `k-${marker}` }], models: [] } },
  crawlers: {},
});

/** Deps with a decrypt stub that counts calls and returns a known vault. */
function makeDeps(serverSecret = 'server-secret') {
  const pending: Promise<unknown>[] = [];
  let decrypts = 0;
  const deps: FastVaultDeps = {
    kv: env.KV_AI_PROXY,
    serverSecret,
    waitUntil: (p) => void pending.push(p),
    decrypt: async (ciphertext) => {
      decrypts++;
      return vault(ciphertext);
    },
  };
  return { deps, decrypts: () => decrypts, flush: () => Promise.all(pending.splice(0)) };
}

beforeEach(() => resetFastVaultMemory());

describe('loadVaultFast', () => {
  it('decrypts once, then serves from isolate memory', async () => {
    const { deps, decrypts, flush } = makeDeps();
    const src = { scope: 'group:fv-1', ciphertext: 'blob-A', password: 'pw', allowKvCopy: true };
    const first = await loadVaultFast(src, deps);
    await flush();
    const second = await loadVaultFast(src, deps);
    expect(first.providers.p.keys[0].key).toBe('k-blob-A');
    expect(second).toBe(first);
    expect(decrypts()).toBe(1);
  });

  it('a cold isolate reads the KV fast copy instead of running PBKDF2', async () => {
    const { deps, decrypts, flush } = makeDeps();
    const src = { scope: 'group:fv-2', ciphertext: 'blob-B', password: 'pw', allowKvCopy: true };
    await loadVaultFast(src, deps);
    await flush(); // the fast copy is written in the background
    expect(await env.KV_AI_PROXY.get('fastvault:group:fv-2')).toBeTruthy();

    resetFastVaultMemory(); // simulate a freshly started isolate
    const cold = await loadVaultFast(src, deps);
    expect(cold.providers.p.keys[0].key).toBe('k-blob-B');
    expect(decrypts()).toBe(1); // still only the initial slow decryption
  });

  it('never stores the vault in clear in KV', async () => {
    const { deps, flush } = makeDeps();
    await loadVaultFast({ scope: 'group:fv-3', ciphertext: 'blob-C', password: 'pw', allowKvCopy: true }, deps);
    await flush();
    const raw = (await env.KV_AI_PROXY.get('fastvault:group:fv-3')) as string;
    expect(raw).not.toContain('k-blob-C');
    expect(raw).not.toContain('openai');
  });

  it('invalidates itself when the source ciphertext changes', async () => {
    const { deps, decrypts, flush } = makeDeps();
    const base = { scope: 'group:fv-4', password: 'pw', allowKvCopy: true };
    await loadVaultFast({ ...base, ciphertext: 'v1' }, deps);
    await flush();
    resetFastVaultMemory();
    const updated = await loadVaultFast({ ...base, ciphertext: 'v2' }, deps);
    expect(updated.providers.p.keys[0].key).toBe('k-v2'); // not the stale v1 copy
    expect(decrypts()).toBe(2);
  });

  it('does not keep a KV copy for vaults the server secret cannot read (per-user vaults)', async () => {
    const { deps, decrypts, flush } = makeDeps();
    const src = { scope: 'vault:fv-5', ciphertext: 'blob-E', password: 'user-token', allowKvCopy: false };
    await loadVaultFast(src, deps);
    await flush();
    expect(await env.KV_AI_PROXY.get('fastvault:vault:fv-5')).toBeNull();
    resetFastVaultMemory();
    await loadVaultFast(src, deps);
    expect(decrypts()).toBe(2); // no KV copy: a cold isolate decrypts again
  });

  it('ignores a fast copy written under another server secret', async () => {
    const a = makeDeps('secret-one');
    const src = { scope: 'group:fv-6', ciphertext: 'blob-F', password: 'pw', allowKvCopy: true };
    await loadVaultFast(src, a.deps);
    await a.flush();
    resetFastVaultMemory();
    const b = makeDeps('secret-two');
    const cfg = await loadVaultFast(src, b.deps);
    expect(cfg.providers.p.keys[0].key).toBe('k-blob-F');
    expect(b.decrypts()).toBe(1); // could not read the copy → slow path
  });

  it('works end to end with the real OpenSSL-compatible decryption', async () => {
    const ciphertext = await encryptVault(JSON.stringify(vault('real')), 'real-password');
    const deps: FastVaultDeps = { kv: env.KV_AI_PROXY, serverSecret: 'server-secret' };
    const cfg = await loadVaultFast({ scope: 'group:fv-7', ciphertext, password: 'real-password', allowKvCopy: false }, deps);
    expect(cfg.providers.p.keys[0].key).toBe('k-real');
  });
});
