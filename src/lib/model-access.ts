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
// Model access control: per-user and per-group model allow-lists.
//
// Allow-lists are arrays of glob patterns matched against the *composite*
// model id `<provider>/<modelId>` (the same format the universal endpoint
// uses). Supported syntax: `*` matches any run of characters (including `/`),
// everything else is literal. Examples: `mistral/*`, `groq/llama-3.3-70b`,
// `*/gpt-4o-mini`.
//
// Semantics (deny by default once a list exists):
//   - list undefined      → no restriction at that level
//   - list = []           → nothing is allowed at that level
//   - group list + user list → BOTH must allow the model (user can only narrow)

/** Compile one glob pattern into an anchored, case-sensitive RegExp. */
function globToRegExp(pattern: string): RegExp {
  // Escape every regex metacharacter, then turn the escaped `*` back into `.*`.
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`);
}

/** True if `modelId` matches at least one pattern of the list. */
export function matchesAnyPattern(patterns: readonly string[], modelId: string): boolean {
  return patterns.some((p) => globToRegExp(p).test(modelId));
}

/**
 * Decide whether a model may be used under the given allow-lists.
 *
 * @param modelId   Composite id `<provider>/<modelId>`.
 * @param userList  User-level allow-list (undefined = unrestricted).
 * @param groupList Group-level allow-list (undefined = unrestricted).
 */
export function isModelAllowed(
  modelId: string,
  userList?: readonly string[],
  groupList?: readonly string[],
): boolean {
  if (groupList && !matchesAnyPattern(groupList, modelId)) return false;
  if (userList && !matchesAnyPattern(userList, modelId)) return false;
  return true;
}

/**
 * Validate an allow-list coming from an API payload.
 *
 * @returns The cleaned list (trimmed, de-duplicated), or an error message.
 *          `undefined` input is returned as `undefined` (= "no restriction").
 */
export function parseAllowedModels(input: unknown): { value?: string[]; error?: string } {
  if (input === undefined || input === null) return { value: undefined };
  if (!Array.isArray(input) || input.some((p) => typeof p !== 'string')) {
    return { error: "'allowedModels' must be an array of strings" };
  }
  const cleaned = [...new Set(input.map((p: string) => p.trim()).filter(Boolean))];
  if (cleaned.some((p) => p.length > 200)) {
    return { error: "'allowedModels' patterns are limited to 200 characters" };
  }
  return { value: cleaned };
}

/** Minimal email shape check — this is a contact field, not an identity proof. */
export function parseEmail(input: unknown): { value?: string; error?: string } {
  if (input === undefined) return {};
  if (input === null || input === '') return { value: '' }; // explicit clear
  if (typeof input !== 'string' || input.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input)) {
    return { error: "'email' is not a valid email address" };
  }
  return { value: input.trim().toLowerCase() };
}
