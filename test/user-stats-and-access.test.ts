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
// Model allow-lists, email field, per-user stats and key affinity.

import { beforeAll, describe, expect, it } from 'vitest';
import { env, SELF } from 'cloudflare:test';

import { isModelAllowed, matchesAnyPattern, parseAllowedModels, parseEmail } from '../src/lib/model-access';
import { computeAffinityKey } from '../src/lib/affinity';
import { getUserUsageStats, recordUserUsage } from '../src/lib/usage-db';

const BASE = 'https://example.com';
const SUPERADMIN_KEY = 'kp_test_superadmin_key_ma';

function authed(token: string, init: RequestInit = {}): RequestInit {
  return {
    ...init,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
  };
}

describe('model-access helpers', () => {
  it('matches glob patterns on composite ids', () => {
    expect(matchesAnyPattern(['mistral/*'], 'mistral/devstral-latest')).toBe(true);
    expect(matchesAnyPattern(['mistral/*'], 'groq/llama')).toBe(false);
    expect(matchesAnyPattern(['*/gpt-4o-mini'], 'openai/gpt-4o-mini')).toBe(true);
    // Regex metacharacters in a pattern are literal
    expect(matchesAnyPattern(['groq/llama-3.3-70b'], 'groq/llama-3x3-70b')).toBe(false);
  });

  it('treats undefined as unrestricted and [] as deny-all', () => {
    expect(isModelAllowed('a/b')).toBe(true);
    expect(isModelAllowed('a/b', [])).toBe(false);
  });

  it('requires both group and user lists to allow the model', () => {
    expect(isModelAllowed('mistral/x', ['mistral/*'], ['mistral/*', 'groq/*'])).toBe(true);
    expect(isModelAllowed('groq/x', ['groq/*'], ['mistral/*'])).toBe(false);
    expect(isModelAllowed('mistral/x', undefined, ['groq/*'])).toBe(false);
  });

  it('validates payloads', () => {
    expect(parseAllowedModels(undefined)).toEqual({ value: undefined });
    expect(parseAllowedModels([' a/* ', 'a/*', ''])).toEqual({ value: ['a/*'] });
    expect(parseAllowedModels('nope').error).toBeTruthy();
    expect(parseEmail('Bob@Example.com')).toEqual({ value: 'bob@example.com' });
    expect(parseEmail('')).toEqual({ value: '' });
    expect(parseEmail('not-an-email').error).toBeTruthy();
  });
});

describe('computeAffinityKey', () => {
  const base = { model: 'mistral/x', messages: [{ role: 'system' as const, content: 'You translate.' }, { role: 'user' as const, content: 'one' }] };

  it('is stable across user messages when a system prompt exists', async () => {
    const a = await computeAffinityKey(base);
    const b = await computeAffinityKey({ ...base, messages: [base.messages[0], { role: 'user', content: 'two' }] });
    expect(a).toBe(b);
  });

  it('differs per model and per system prompt', async () => {
    const a = await computeAffinityKey(base);
    expect(await computeAffinityKey({ ...base, model: 'mistral/y' })).not.toBe(a);
    expect(await computeAffinityKey({ ...base, messages: [{ role: 'system', content: 'Other.' }, base.messages[1]] })).not.toBe(a);
  });

  it('falls back to the first user message without a system prompt', async () => {
    const a = await computeAffinityKey({ model: 'm/x', messages: [{ role: 'user', content: 'hello' }] });
    const b = await computeAffinityKey({ model: 'm/x', messages: [{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'hi' }] });
    const c = await computeAffinityKey({ model: 'm/x', messages: [{ role: 'user', content: 'other' }] });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });
});

describe('per-user usage statistics', () => {
  it('aggregates tokens and computes weighted tokens/s excluding TTFT', async () => {
    const id = 'group:stats-test';
    // 100 tokens over 2000ms total with 1000ms TTFT → 1000ms decode → 100 tok/s
    await recordUserUsage(env.USAGE_DO, id, {
      username: 'alice', provider: 'mistral', modelId: 'm1',
      promptTokens: 10, completionTokens: 100, durationMs: 2000, ttftMs: 1000,
    });
    // 300 tokens over 1000ms, no TTFT → 300 tok/s; weighted: 400 tok / 2s = 200 tok/s
    await recordUserUsage(env.USAGE_DO, id, {
      username: 'alice', provider: 'mistral', modelId: 'm1',
      promptTokens: 5, completionTokens: 300, cacheReadTokens: 4, durationMs: 1000,
    });
    // An untimed request must not dilute tokens/s
    await recordUserUsage(env.USAGE_DO, id, {
      username: 'alice', provider: 'mistral', modelId: 'm1', promptTokens: 1, completionTokens: 999,
    });
    await recordUserUsage(env.USAGE_DO, id, {
      username: 'bob', provider: 'groq', modelId: 'm2', promptTokens: 7, completionTokens: 8,
    });

    const all = await getUserUsageStats(env.USAGE_DO, id, 'day');
    const alice = all.find((r) => r.username === 'alice')!;
    expect(alice.requestCount).toBe(3);
    expect(alice.promptTokens).toBe(16);
    expect(alice.completionTokens).toBe(1399);
    expect(alice.cacheReadTokens).toBe(4);
    expect(alice.tokensPerSecond).toBe(200);
    expect(alice.avgTtftMs).toBe(1000);

    const bob = all.find((r) => r.username === 'bob')!;
    expect(bob.tokensPerSecond).toBeNull();

    const onlyBob = await getUserUsageStats(env.USAGE_DO, id, 'day', undefined, 'bob');
    expect(onlyBob.map((r) => r.username)).toEqual(['bob']);
  });
});

describe('users API: email, allowedModels, stats endpoint', () => {
  let adminKey = '';
  let bobKey = '';

  beforeAll(async () => {
    await env.KV_AI_PROXY.put('migration:ran', 'true');
    await env.KV_AI_PROXY.put('migration:groups', 'true');
    await env.KV_AI_PROXY.put(
      'users',
      JSON.stringify({ boss: { key: SUPERADMIN_KEY, owner: 'boss', role: 'superadmin' } }),
    );
    await SELF.fetch(`${BASE}/v1/groups`, authed(SUPERADMIN_KEY, { method: 'POST', body: JSON.stringify({ id: 'ma', name: 'MA' }) }));
    const a = await SELF.fetch(`${BASE}/v1/groups/ma/users`, authed(SUPERADMIN_KEY, {
      method: 'POST', body: JSON.stringify({ username: 'alice', role: 'admin', email: 'Alice@Example.com' }),
    }));
    adminKey = ((await a.json()) as { key: string }).key;
    const b = await SELF.fetch(`${BASE}/v1/groups/ma/users`, authed(adminKey, {
      method: 'POST', body: JSON.stringify({ username: 'bob', allowedModels: ['mistral/*'] }),
    }));
    bobKey = ((await b.json()) as { key: string }).key;
  });

  it('stores a normalised email and the allow-list, and lists them', async () => {
    const res = await SELF.fetch(`${BASE}/v1/groups/ma/users`, authed(adminKey));
    const { data } = (await res.json()) as { data: Array<{ username: string; email: string | null; allowedModels: string[] | null }> };
    expect(data.find((u) => u.username === 'alice')!.email).toBe('alice@example.com');
    expect(data.find((u) => u.username === 'bob')!.allowedModels).toEqual(['mistral/*']);
  });

  it('rejects invalid emails and updates/clears them', async () => {
    const bad = await SELF.fetch(`${BASE}/v1/groups/ma/users/bob`, authed(adminKey, { method: 'PUT', body: JSON.stringify({ email: 'nope' }) }));
    expect(bad.status).toBe(400);
    const set = await SELF.fetch(`${BASE}/v1/groups/ma/users/bob`, authed(adminKey, { method: 'PUT', body: JSON.stringify({ email: 'bob@example.com' }) }));
    expect(((await set.json()) as { email: string }).email).toBe('bob@example.com');
    const clear = await SELF.fetch(`${BASE}/v1/groups/ma/users/bob`, authed(adminKey, { method: 'PUT', body: JSON.stringify({ email: '' }) }));
    expect(((await clear.json()) as { email: null }).email).toBeNull();
  });

  it('blocks a model outside the user allow-list on /universal', async () => {
    const res = await SELF.fetch(`${BASE}/v1/keypool/universal/chat/completions`, authed(bobKey, {
      method: 'POST',
      body: JSON.stringify({ model: 'groq/llama', messages: [{ role: 'user', content: 'hi' }] }),
    }));
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: { type: string } };
    expect(body.error.type).toBe('model_not_allowed');
  });

  it('applies the group allow-list set by a superadmin only', async () => {
    const forbidden = await SELF.fetch(`${BASE}/v1/groups/ma`, authed(adminKey, { method: 'PATCH', body: JSON.stringify({ allowedModels: ['*'] }) }));
    expect(forbidden.status).toBe(403);
    const ok = await SELF.fetch(`${BASE}/v1/groups/ma`, authed(SUPERADMIN_KEY, { method: 'PATCH', body: JSON.stringify({ allowedModels: ['groq/*'] }) }));
    expect(ok.status).toBe(200);
    // bob is allowed mistral/* by his own list but the group caps to groq/*
    const res = await SELF.fetch(`${BASE}/v1/keypool/universal/chat/completions`, authed(bobKey, {
      method: 'POST',
      body: JSON.stringify({ model: 'mistral/x', messages: [{ role: 'user', content: 'hi' }] }),
    }));
    expect(res.status).toBe(403);
  });

  it('scopes /v1/keypool/stats/users: users see themselves, admins see the group', async () => {
    await recordUserUsage(env.USAGE_DO, 'group:ma', { username: 'alice', provider: 'p', modelId: 'm', promptTokens: 1, completionTokens: 2 });
    await recordUserUsage(env.USAGE_DO, 'group:ma', { username: 'bob', provider: 'p', modelId: 'm', promptTokens: 3, completionTokens: 4 });

    const asBob = await SELF.fetch(`${BASE}/v1/keypool/stats/users?period=day&username=alice`, authed(bobKey));
    const bobRows = ((await asBob.json()) as { data: Array<{ username: string }> }).data;
    expect(new Set(bobRows.map((r) => r.username))).toEqual(new Set(['bob']));

    const asAdmin = await SELF.fetch(`${BASE}/v1/keypool/stats/users?period=day`, authed(adminKey));
    const adminRows = ((await asAdmin.json()) as { data: Array<{ username: string }> }).data;
    expect(new Set(adminRows.map((r) => r.username))).toEqual(new Set(['alice', 'bob']));

    const badPeriod = await SELF.fetch(`${BASE}/v1/keypool/stats/users?period=year`, authed(adminKey));
    expect(badPeriod.status).toBe(400);
  });
});

describe('key rotation limit (protects the Worker CPU budget)', () => {
  it('tolerates failures below the limit and gives up at the limit', async () => {
    const { createRotationLimiter, KeyRotationLimitError } = await import('../src/lib/rotation-limit');
    const onRotated = createRotationLimiter(3);
    onRotated('first');
    onRotated('second');
    expect(() => onRotated('Rate limit exceeded (429)')).toThrow(KeyRotationLimitError);
  });

  it('carries the last provider error and the number of attempts', async () => {
    const { createRotationLimiter, KeyRotationLimitError } = await import('../src/lib/rotation-limit');
    const onRotated = createRotationLimiter(2);
    onRotated('a');
    try {
      onRotated('429 Too Many Requests');
      throw new Error('expected a throw');
    } catch (err) {
      expect(err).toBeInstanceOf(KeyRotationLimitError);
      expect((err as InstanceType<typeof KeyRotationLimitError>).attempts).toBe(2);
      expect((err as Error).message).toContain('429 Too Many Requests');
    }
  });

  it('counts per request: a fresh limiter starts from zero', async () => {
    const { createRotationLimiter } = await import('../src/lib/rotation-limit');
    createRotationLimiter(2)('x');
    expect(() => createRotationLimiter(2)('y')).not.toThrow();
  });

  it('recognises rate-limit style provider errors', async () => {
    const { looksRateLimited } = await import('../src/lib/rotation-limit');
    expect(looksRateLimited('Error 429: Rate limit exceeded')).toBe(true);
    expect(looksRateLimited('Too many requests')).toBe(true);
    expect(looksRateLimited('quota exhausted')).toBe(true);
    expect(looksRateLimited('Model is not accessible with the current access profile')).toBe(false);
  });
});
