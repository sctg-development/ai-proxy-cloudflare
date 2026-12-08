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
// Bound on provider-key rotations per request.
//
// The keypoollive SDK treats a 401/403/429 (or a "quota" / "rate limit" message)
// as a problem with the KEY, marks it failed and moves on to the next key, up to
// one attempt per key of the pool (28 for a large Mistral vault). Each rotation
// also drops the cached vault, so the next attempt decrypts it again — a 100 000
// iteration PBKDF2, ~100 ms of CPU — and records an error in the Durable Object.
//
// That is fine when ONE key is bad, but when the REQUEST is what the provider
// refuses (e.g. a prompt above the per-minute token limit, which every key
// shares) the loop walks the whole pool: seconds of CPU, which Cloudflare ends
// with "Error 1102: Worker exceeded resource limits" (observed with 300–400 KB
// prompts from Tolgee). Giving up after a few rotations returns the provider's
// real error to the client instead.

/** Number of failed keys after which the request is abandoned. */
export const MAX_KEY_ROTATIONS = 3;

/** Raised once a request has failed on {@link MAX_KEY_ROTATIONS} different keys. */
export class KeyRotationLimitError extends Error {
  /** Number of keys that rejected the request. */
  readonly attempts: number;
  /** Error message reported by the provider for the last failed key. */
  readonly upstreamError: string;

  constructor(attempts: number, upstreamError: string) {
    super(
      `The provider rejected the request on ${attempts} different keys ` +
        `(giving up to protect the Worker's CPU budget). Last error: ${upstreamError || 'unknown'}`,
    );
    this.name = 'KeyRotationLimitError';
    this.attempts = attempts;
    this.upstreamError = upstreamError;
  }
}

/**
 * Creates the per-request counter to call on every `key-rotated` event.
 * It throws {@link KeyRotationLimitError} when the limit is reached; thrown from
 * the SDK's event callback, that error propagates out of the stream and ends the
 * rotation loop.
 *
 * @param max Failed keys tolerated before giving up (default {@link MAX_KEY_ROTATIONS}).
 * @returns A function taking the provider's error message for the key that just failed.
 */
export function createRotationLimiter(max: number = MAX_KEY_ROTATIONS): (upstreamError?: string) => void {
  let failedKeys = 0;
  return (upstreamError = '') => {
    failedKeys++;
    if (failedKeys >= max) throw new KeyRotationLimitError(failedKeys, upstreamError);
  };
}

/**
 * True when a provider error message describes rate limiting / quota, so the
 * client can be answered with HTTP 429 (and may retry later) rather than 502.
 */
export function looksRateLimited(message: string): boolean {
  return /\b429\b|rate.?limit|too many requests|quota|throttl|exhaust/i.test(message);
}
