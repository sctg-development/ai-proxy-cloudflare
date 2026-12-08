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
// Key-affinity helper for provider-side prompt caching.
//
// LLM providers cache prompt prefixes *per API key / organisation*. The
// historical "least used key" rotation spreads identical prefixes over every
// key, so each key pays the full prefill and cache hit rates stay low.
// Computing a stable "affinity key" from the cacheable prefix of the request
// lets the key selector (SDK `selectionStrategy: 'affinity'`) send requests
// that share a prefix to the same API key, while still failing over to the
// next key when that one is cooling down or out of quota.

import type { OpenAiChatRequest, OpenAiChatMessage, OpenAiContentPart } from './universal';

/** Max characters of a message hashed: enough to discriminate, bounded cost. */
const MAX_HASHED_CHARS = 2000;

/** Flatten an OpenAI message content (string or parts) to plain text. */
function contentToText(content: OpenAiChatMessage['content']): string {
  if (!content) return '';
  if (typeof content === 'string') return content;
  return content
    .map((part: OpenAiContentPart) => (part.type === 'text' ? (part.text ?? '') : `[${part.type}]`))
    .join('');
}

/**
 * Compute the affinity key of a chat request.
 *
 * Providers cache the longest common *prefix* (tools → system → messages),
 * so the key is built from the part of the request that stays stable across
 * a conversation / a batch of similar calls:
 *   - the model id,
 *   - the system/developer prompt(s),
 *   - the tool names (tool schemas precede the messages in the prefix),
 *   - the first user message ONLY when there is no system prompt (otherwise
 *     hashing it would scatter requests sharing a system prompt — e.g. a
 *     translation batch — over different keys and defeat the cache).
 *
 * @returns A short hex digest (64 bits of SHA-256); stable for equal prefixes.
 */
export async function computeAffinityKey(payload: OpenAiChatRequest): Promise<string> {
  const systemText = payload.messages
    .filter((m) => m.role === 'system' || m.role === 'developer')
    .map((m) => contentToText(m.content))
    .join('\n');

  const toolNames = (payload.tools ?? []).map((t) => t.function.name).join(',');

  let prefix = systemText;
  if (!prefix) {
    const firstUser = payload.messages.find((m) => m.role === 'user');
    prefix = firstUser ? contentToText(firstUser.content) : '';
  }

  const material = `${payload.model}\u0000${toolNames}\u0000${prefix.slice(0, MAX_HASHED_CHARS)}`;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(material));
  return Array.from(new Uint8Array(digest).slice(0, 8), (b) => b.toString(16).padStart(2, '0')).join('');
}
