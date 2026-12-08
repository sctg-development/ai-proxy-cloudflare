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
 * @file NVIDIA catalogue helpers for the vault UI ("Refresh from API" and
 * "Refresh free from API" on the `nvidia` provider).
 *
 * Why two sources?
 *  - `GET https://integrate.api.nvidia.com/v1/models` is the OpenAI-compatible
 *    list of models this provider can actually call. It only returns
 *    `{ id, owned_by }`: no limits and no notion of "free".
 *  - The NVIDIA NGC catalogue search API (the one behind
 *    https://build.nvidia.com/models?filters=nimType:nim_type_preview) lists
 *    the "Free Endpoint" (preview) models. It uses its own resource names, which
 *    are close to — but not always byte-identical with — the API model ids
 *    (e.g. `glm-5-3-flash` vs `z-ai/glm-5.3-flash`), so names are compared in a
 *    normalised form.
 *
 * Neither endpoint sends CORS headers, so the browser reaches them through the
 * Worker's `/v1/keypool/corsproxy` (see provider-models.ts). This module is kept
 * free of any DOM / Vite dependency so that it can be unit-tested.
 */

/** One "free" (preview) endpoint of the NGC catalogue. */
export interface NgcFreeEndpoint {
  /** Resource name, e.g. `nemotron-3-ultra-550b-a55b`. */
  name: string;
  /** Human-readable name shown on build.nvidia.com. */
  displayName: string;
  /** Flattened catalogue labels (e.g. `Text-to-Embedding`, `Multimodal`). */
  labels: string[];
}

/** Page size requested from the NGC search API (it serves 100 at most per page). */
export const NGC_PAGE_SIZE = 100;

/** Safety cap on the number of pages fetched (the free list is ~40 entries). */
export const NGC_MAX_PAGES = 10;

/**
 * Builds the NGC search URL listing the free ("preview") endpoints.
 *
 * @param page Zero-based page index.
 * @returns The absolute URL to fetch (through the CORS proxy).
 */
export function buildNgcFreeEndpointsUrl(page: number): string {
  const query = {
    query: '',
    filters: [{ field: 'nimType', value: 'nim_type_preview' }],
    page,
    pageSize: NGC_PAGE_SIZE,
  };
  return `https://api.ngc.nvidia.com/v2/search/catalog/resources/ENDPOINT?q=${encodeURIComponent(
    JSON.stringify(query),
  )}`;
}

/**
 * Extracts the free endpoints from one page of the NGC search response.
 *
 * The response groups results: a `_scored` group (the top few hits, which
 * duplicates entries of the main group) and an `ENDPOINT` group holding the full
 * page. Only the latter is read, and entries are de-duplicated by resource id.
 *
 * @param payload Parsed JSON body of the NGC search API.
 * @returns The endpoints found on this page.
 */
export function parseNgcFreeEndpoints(payload: unknown): NgcFreeEndpoint[] {
  const results = (payload as { results?: unknown })?.results;
  if (!Array.isArray(results)) return [];

  const group = results.find(
    (r): r is { resources?: unknown } => !!r && (r as { groupValue?: unknown }).groupValue === 'ENDPOINT',
  );
  const resources = Array.isArray(group?.resources) ? group.resources : [];

  const seen = new Set<string>();
  const endpoints: NgcFreeEndpoint[] = [];
  for (const raw of resources) {
    const r = raw as Record<string, unknown>;
    const name = typeof r.name === 'string' ? r.name : '';
    const id = typeof r.resourceId === 'string' ? r.resourceId : name;
    if (!name || seen.has(id)) continue;
    seen.add(id);

    const labels = Array.isArray(r.labels)
      ? r.labels.flatMap((l) =>
          Array.isArray((l as { values?: unknown })?.values)
            ? ((l as { values: unknown[] }).values.filter((v) => typeof v === 'string') as string[])
            : [],
        )
      : [];
    endpoints.push({
      name,
      displayName: typeof r.displayName === 'string' ? r.displayName : name,
      labels,
    });
  }
  return endpoints;
}

/**
 * Normalises a model name for comparison: lower case, separators removed
 * (`nemotron-3_5-embed-1b` and `nemotron-3.5-embed-1b` compare equal).
 */
export function normalizeModelName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * Keeps only the API models that are free endpoints of the NGC catalogue.
 *
 * Matching is done on the part of the API id after the vendor prefix
 * (`nvidia/nemotron-3-ultra-550b-a55b` → `nemotron-3-ultra-550b-a55b`), because
 * the NGC catalogue identifies resources by name and its owner namespace is an
 * opaque org id, not the vendor used by the API.
 *
 * @param apiModelIds Ids returned by `/v1/models`.
 * @param free        Free endpoints from the NGC catalogue.
 * @returns Map from matching API model id to its catalogue entry. Free
 *          endpoints that are not callable through the OpenAI-compatible API
 *          (vision pipelines, bio models, rerankers…) simply have no match.
 */
export function matchFreeModels(
  apiModelIds: readonly string[],
  free: readonly NgcFreeEndpoint[],
): Map<string, NgcFreeEndpoint> {
  const byName = new Map(free.map((f) => [normalizeModelName(f.name), f]));
  const matched = new Map<string, NgcFreeEndpoint>();
  for (const id of apiModelIds) {
    const entry = byName.get(normalizeModelName(id.includes('/') ? id.slice(id.indexOf('/') + 1) : id));
    if (entry) matched.set(id, entry);
  }
  return matched;
}

/** Capabilities that can be read from NGC catalogue labels. */
export interface NgcLabelCapabilities {
  /** True when the labels describe an embedding model. */
  embedding: boolean;
  /** True when the model accepts images. */
  multimodal: boolean;
  /** True when the model is advertised as a reasoning model. */
  reasoning: boolean;
}

/** Derives capabilities from catalogue labels (case-insensitive). */
export function capabilitiesFromLabels(labels: readonly string[]): NgcLabelCapabilities {
  const lower = labels.map((l) => l.toLowerCase());
  return {
    embedding: lower.some((l) => l.includes('embedding')),
    multimodal: lower.some((l) => l === 'multimodal' || l.includes('vision')),
    reasoning: lower.some((l) => l === 'reasoning'),
  };
}
