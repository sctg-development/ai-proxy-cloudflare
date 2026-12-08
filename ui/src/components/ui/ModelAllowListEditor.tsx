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
 * @file Editor for a model allow-list: either "all models allowed" (no
 * restriction) or a list of glob patterns matched against `<provider>/<modelId>`.
 * Used for both per-user and per-group restrictions in the admin panel.
 */

import React, { useState } from 'react';
import { Button } from '@heroui/react';

/** Props of {@link ModelAllowListEditor}. */
export interface ModelAllowListEditorProps {
  /** Current allow-list: `null` = unrestricted, `[]` = nothing allowed. */
  value: string[] | null;
  /** Called with the new list (`null` = remove the restriction) when the user saves. */
  onSave: (value: string[] | null) => void;
  /** Called when the user cancels (optional: hides the Cancel button when absent). */
  onCancel?: () => void;
  /** Disables the buttons while a request is in flight. */
  isPending?: boolean;
  /** Quick-add suggestions, e.g. `mistral/*` (typically one per provider of the vault). */
  suggestions?: string[];
  /** Short explanation shown under the editor (what the list applies to). */
  hint?: string;
}

/**
 * Splits free text into clean patterns (one per line or comma-separated),
 * trimmed and de-duplicated. Mirrors the server-side validation.
 *
 * @param text - Raw textarea content.
 * @returns The list of non-empty, unique patterns.
 */
export function parsePatterns(text: string): string[] {
  return [...new Set(text.split(/[\n,]/).map((p) => p.trim()).filter(Boolean))];
}

/**
 * Editor with a "restrict" switch and a pattern list.
 *
 * - Switch off → saves `null` (no restriction).
 * - Switch on with patterns → saves the list.
 * - Switch on with an empty list → saves `[]` (the account can use NO model); a
 *   warning is displayed because this is rarely intended.
 */
export const ModelAllowListEditor: React.FC<ModelAllowListEditorProps> = ({
  value,
  onSave,
  onCancel,
  isPending,
  suggestions = [],
  hint,
}) => {
  const [restricted, setRestricted] = useState(value !== null);
  const [text, setText] = useState((value ?? []).join('\n'));

  const patterns = parsePatterns(text);

  /** Appends a suggestion to the textarea when it is not already listed. */
  const addSuggestion = (pattern: string) => {
    if (patterns.includes(pattern)) return;
    setRestricted(true);
    setText([...patterns, pattern].join('\n'));
  };

  return (
    <div className="space-y-3 rounded-lg border border-default-200 bg-default-50 p-3">
      <label className="flex items-center gap-2 text-sm font-medium">
        <input
          type="checkbox"
          checked={restricted}
          onChange={(e) => setRestricted(e.target.checked)}
          aria-label="Restrict to specific models"
        />
        Restrict to specific models
      </label>

      {restricted ? (
        <>
          <textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            rows={4}
            spellCheck={false}
            placeholder={'mistral/*\ngroq/llama-3.3-70b'}
            aria-label="Allowed model patterns"
            className="w-full rounded-md border border-default-200 bg-transparent p-2 font-mono text-sm"
          />
          {suggestions.length > 0 && (
            <div className="flex flex-wrap items-center gap-1">
              <span className="text-xs text-default-500">Add:</span>
              {suggestions.map((s) => (
                <button
                  key={s}
                  type="button"
                  onClick={() => addSuggestion(s)}
                  className="rounded border border-default-200 px-1.5 py-0.5 font-mono text-xs hover:bg-default-100"
                >
                  {s}
                </button>
              ))}
            </div>
          )}
          {patterns.length === 0 && (
            <p className="text-xs text-danger">
              Empty list: this account will not be able to use any model.
            </p>
          )}
        </>
      ) : (
        <p className="text-xs text-default-500">No restriction: every model of the vault is allowed.</p>
      )}

      <p className="text-xs text-default-500">
        {hint ?? 'One pattern per line. "*" matches any characters, matched against provider/model.'}
      </p>

      <div className="flex gap-2">
        <Button size="sm" isPending={isPending} onPress={() => onSave(restricted ? patterns : null)}>
          Save
        </Button>
        {onCancel && (
          <Button size="sm" variant="ghost" onPress={onCancel}>
            Cancel
          </Button>
        )}
      </div>
    </div>
  );
};

/**
 * One-line summary of an allow-list for lists and cards.
 *
 * @param list - `null` = unrestricted, `[]` = nothing allowed.
 * @returns Human-readable label.
 */
export function describeAllowList(list: string[] | null): string {
  if (list === null) return 'all models';
  if (list.length === 0) return 'no model';
  return list.length === 1 ? list[0] : `${list.length} patterns`;
}
