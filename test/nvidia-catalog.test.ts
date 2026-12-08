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
// NVIDIA catalogue: free-endpoint matching and "Refresh (free) from API" flow.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  buildNgcFreeEndpointsUrl,
  capabilitiesFromLabels,
  matchFreeModels,
  normalizeModelName,
  parseNgcFreeEndpoints,
} from '../ui/src/lib/nvidia-catalog';
import { canDiscoverFreeProviderModels, discoverProviderModels } from '../ui/src/lib/provider-models';
import type { AiModel, AiProvider } from '../ui/src/types/ai-config';

/** Shape of the real NGC search response: a `_scored` group duplicating the `ENDPOINT` group. */
function ngcPayload(resources: Array<{ name: string; displayName?: string; labels?: string[] }>) {
  const mapped = resources.map((r) => ({
    resourceId: `orgid/${r.name}`,
    name: r.name,
    displayName: r.displayName ?? r.name,
    labels: [{ key: 'general', values: r.labels ?? [] }, { key: 'publisher', values: ['nvidia'] }],
  }));
  return {
    resultPageTotal: 1,
    resultTotal: mapped.length,
    results: [
      { groupValue: '_scored', resources: mapped.slice(0, 2) },
      { groupValue: 'ENDPOINT', resources: mapped },
    ],
  };
}

describe('nvidia-catalog helpers', () => {
  it('normalises separators so catalogue names match API ids', () => {
    expect(normalizeModelName('nemotron-3_5-embed-1b')).toBe(normalizeModelName('nemotron-3.5-embed-1b'));
    expect(normalizeModelName('glm-5-3-flash')).toBe(normalizeModelName('glm-5.3-flash'));
  });

  it('reads the ENDPOINT group only and de-duplicates by resource id', () => {
    const parsed = parseNgcFreeEndpoints(ngcPayload([{ name: 'a' }, { name: 'b' }, { name: 'c' }]));
    expect(parsed.map((p) => p.name)).toEqual(['a', 'b', 'c']);
    expect(parseNgcFreeEndpoints({})).toEqual([]);
    expect(parseNgcFreeEndpoints({ results: [{ groupValue: '_scored', resources: [{ name: 'x' }] }] })).toEqual([]);
  });

  it('matches API ids to free endpoints ignoring the vendor prefix', () => {
    const free = parseNgcFreeEndpoints(
      ngcPayload([{ name: 'glm-5-3-flash' }, { name: 'nemotron-3_5-embed-1b' }, { name: 'bevformer' }]),
    );
    const matched = matchFreeModels(['z-ai/glm-5.3-flash', 'nvidia/nemotron-3.5-embed-1b', 'google/gemma-3-4b-it'], free);
    expect([...matched.keys()]).toEqual(['z-ai/glm-5.3-flash', 'nvidia/nemotron-3.5-embed-1b']);
  });

  it('reads capabilities from catalogue labels', () => {
    expect(capabilitiesFromLabels(['Text-to-Embedding'])).toEqual({ embedding: true, multimodal: false, reasoning: false });
    expect(capabilitiesFromLabels(['Multimodal', 'Reasoning', 'chat'])).toEqual({ embedding: false, multimodal: true, reasoning: true });
  });

  it('builds a decodable NGC query on the preview (free) nim type', () => {
    const url = new URL(buildNgcFreeEndpointsUrl(2));
    const q = JSON.parse(url.searchParams.get('q')!);
    expect(q.page).toBe(2);
    expect(q.filters).toEqual([{ field: 'nimType', value: 'nim_type_preview' }]);
  });
});

describe('discoverProviderModels for nvidia', () => {
  const provider: AiProvider = {
    protocol: 'openai',
    endpoint: 'https://integrate.api.nvidia.com/v1',
    keys: [{ key: 'nvapi-sample' }],
    models: [],
  };
  const apiModels = {
    object: 'list',
    data: [
      { id: 'nvidia/nemotron-3-ultra-550b-a55b' },
      { id: 'nvidia/nemotron-3.5-embed-1b' },
      { id: 'nvidia/nemotron-3.5-super-vl-120b-a12b' },
      { id: 'google/gemma-3-4b-it' }, // not free
      { id: 'nvidia/nemotron-3.5-rerank-8b' }, // reranker: must be skipped
    ],
  };
  const free = ngcPayload([
    { name: 'nemotron-3-ultra-550b-a55b' },
    { name: 'nemotron-3_5-embed-1b', labels: ['Text-to-Embedding'] },
    { name: 'nemotron-3.5-super-vl-120b-a12b', labels: ['Multimodal', 'Reasoning'] },
    { name: 'nemotron-3_5-rerank-8b' },
  ]);

  const calls: string[] = [];
  beforeEach(() => {
    calls.length = 0;
    vi.stubEnv('VAULT_URL', 'https://vault.example');
    vi.stubGlobal('sessionStorage', { getItem: () => 'session-token' });
    vi.stubGlobal('fetch', vi.fn(async (input: URL | string, init?: RequestInit) => {
      const target = new URL(String(input)).searchParams.get('url') ?? '';
      calls.push(target);
      // Every call must go through the CORS proxy with the session token.
      expect((init?.headers as Record<string, string>)['X-Proxy-Authorization']).toBe('Bearer session-token');
      const body = target.includes('api.ngc.nvidia.com') ? free : apiModels;
      return new Response(JSON.stringify(body), { status: 200 });
    }));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('is recognised as a provider with a free refresh', () => {
    expect(canDiscoverFreeProviderModels('nvidia', provider)).toBe(true);
    expect(canDiscoverFreeProviderModels('groq', { ...provider, endpoint: 'https://api.groq.com/openai/v1' })).toBe(false);
  });

  it('"Refresh from API" lists every API model without querying the free catalogue', async () => {
    const result = await discoverProviderModels('nvidia', provider, 'nvapi-sample', [], false);
    // New models are ordered alphabetically, chat models before embeddings; the
    // reranker is dropped.
    expect(result.models.map((m) => m.id)).toEqual([
      'google/gemma-3-4b-it',
      'nvidia/nemotron-3-ultra-550b-a55b',
      'nvidia/nemotron-3.5-super-vl-120b-a12b',
      'nvidia/nemotron-3.5-embed-1b',
    ]);
    expect(calls.every((c) => c.includes('integrate.api.nvidia.com'))).toBe(true);
  });

  it('"Refresh free from API" keeps only free models and infers capabilities from labels', async () => {
    const result = await discoverProviderModels('nvidia', provider, 'nvapi-sample', [], true);
    const byId = new Map(result.models.map((m) => [m.id, m]));
    expect([...byId.keys()].sort()).toEqual([
      'nvidia/nemotron-3-ultra-550b-a55b',
      'nvidia/nemotron-3.5-embed-1b',
      'nvidia/nemotron-3.5-super-vl-120b-a12b',
    ]);
    expect(byId.get('nvidia/nemotron-3.5-embed-1b')!.usage).toBe('embedding');
    const vl = byId.get('nvidia/nemotron-3.5-super-vl-120b-a12b')!;
    expect(vl.inputModalities).toContain('image');
    expect(vl.supportsReasoning).toBe(true);
    expect(result.notes.join(' ')).toMatch(/context window of 0/);
  });

  it('never wipes the curated metadata of a model already in the vault', async () => {
    const curated: AiModel = {
      id: 'nvidia/nemotron-3-ultra-550b-a55b',
      usage: 'chat',
      contextWindow: 262144,
      maxOutputTokens: 32768,
      tpmLimit: 40000,
      priority: 0,
      supportsTools: true,
    };
    const result = await discoverProviderModels('nvidia', provider, 'nvapi-sample', [curated], true);
    const kept = result.models.find((m) => m.id === curated.id)!;
    expect(kept.contextWindow).toBe(262144);
    expect(kept.maxOutputTokens).toBe(32768);
    expect(kept.tpmLimit).toBe(40000);
    expect(kept.supportsTools).toBe(true);
  });
});
