#!/usr/bin/env bash
# -------------------------------------------------------------------
# shell_vault.sh — Fetch and decrypt API keys from an encrypted vault
# -------------------------------------------------------------------
# This script is designed to be SOURCED (not executed) so that its
# functions become available in your current shell (bash or zsh):
#
#     source scripts/shell_vault.sh
#
# Typical usage in ~/.zshrc (ONE download + ONE decryption, N providers):
#
#     source /path/to/shell_vault.sh
#     keypool_export_keys mistral vibe openrouter
#     # => exports MISTRAL_API_KEYS, VIBE_API_KEYS, OPENROUTER_API_KEYS
#
# Public functions:
#   keypool_fetch_vault                 print the decrypted vault JSON
#   keypool_extract_keys <provider>     read the vault JSON on stdin (or from
#                                       $KEYPOOL_VAULT_JSON) and print the
#                                       provider's keys, comma-separated
#   keypool_export_keys <p1> [p2 ...]   fetch the vault once, export
#                                       <PROVIDER>_API_KEYS for each provider
#   keypool_fetch_keys [provider]       legacy one-shot helper: fetch + extract
#                                       (provider = $1, or $PROVIDER).
#                                       Costs one download per call: prefer
#                                       keypool_export_keys for several providers.
#   get_random_api_key "$KEYS"          pick one key from a comma-separated list
#
# Required environment variables:
#   KEYPOOL_VAULT_URL   — HTTPS URL that returns the encrypted vault (ai.json.enc)
#   KEYPOOL_LIVE_SECRET — The Bearer token that is ALSO the AES-256-CBC password
#
# Required command-line utilities (must be in PATH): curl, openssl, jq
#
# Exit code: 0 on success, non-zero on any error (message on stderr).
# -------------------------------------------------------------------

# -------------------------------------------------------------------
# keypool_fetch_vault — download and decrypt the vault (the expensive part)
# -------------------------------------------------------------------
# Does the network round-trip and the PBKDF2 decryption (100 000 iterations)
# exactly once and prints the plaintext JSON on stdout. Callers are expected
# to keep the result in a variable and run keypool_extract_keys on it as many
# times as they like: extraction is just a cheap jq call.
#
# Returns: 0 and the JSON on stdout; 1 with a message on stderr on failure.
# -------------------------------------------------------------------
keypool_fetch_vault() {
  local vault_url="${KEYPOOL_VAULT_URL:-}"
  local live_secret="${KEYPOOL_LIVE_SECRET:-}"

  # SECURITY NOTE: never `echo "$live_secret"` — it is a credential.
  # Printing it would leak it into scrollback, history and logs.
  if [[ -z "$vault_url" ]]; then
    echo "ERROR: KEYPOOL_VAULT_URL not set" >&2
    return 1
  fi
  if [[ -z "$live_secret" ]]; then
    echo "ERROR: KEYPOOL_LIVE_SECRET not set" >&2
    return 1
  fi

  # `command -v` is the POSIX way to test that a command exists.
  local cmd
  for cmd in curl openssl jq; do
    if ! command -v "$cmd" >/dev/null 2>&1; then
      echo "ERROR: required utility '$cmd' not found" >&2
      return 1
    fi
  done

  # The Worker re-encrypts the vault with the caller's token ONLY when the
  # request carries `Authorization: Bearer <token>`. Without it, it serves the
  # legacy blob encrypted with the server-side key, which our secret cannot
  # decrypt ("invalid secret or corrupted data").
  # The header goes through curl's config-on-stdin (`-K -`) instead of `-H`
  # so the secret never shows up in the process list (`ps`).
  local encrypted
  encrypted=$(printf 'header = "Authorization: Bearer %s"\n' "$live_secret" \
    | curl -fsS --max-time 5 -K - "$vault_url" 2>/dev/null) || {
    echo "ERROR: failed to download vault (timeout, network error or unauthorized)" >&2
    return 1
  }
  if [[ -z "$encrypted" ]]; then
    echo "ERROR: empty response from vault" >&2
    return 1
  fi

  # The vault is Base64( "Salted__" || salt || ciphertext ), possibly wrapped
  # at 64 columns: strip newlines so openssl sees a single line (-A).
  #   -aes-256-cbc / -pbkdf2 / -iter 100000 / -md sha256 must match the Worker
  #   (see src/lib/ai-enc.ts).
  # The password is read from the environment (`-pass env:`) rather than argv
  # so it is not visible in `ps`. We set it inline for this one command so it
  # works even if the caller did not `export` KEYPOOL_LIVE_SECRET.
  local decrypted
  decrypted=$(printf '%s' "$encrypted" | tr -d '\n\r' \
    | KEYPOOL_LIVE_SECRET="$live_secret" openssl enc -d -aes-256-cbc -a -A \
        -pbkdf2 -iter 100000 -md sha256 -pass env:KEYPOOL_LIVE_SECRET 2>/dev/null) || {
    echo "ERROR: failed to decrypt vault (invalid secret or corrupted data)" >&2
    return 1
  }
  if [[ -z "$decrypted" ]]; then
    echo "ERROR: decryption produced empty output" >&2
    return 1
  fi

  printf '%s' "$decrypted"
}

# -------------------------------------------------------------------
# keypool_extract_keys — pull one provider's keys out of the vault JSON
# -------------------------------------------------------------------
# Parameters:
#   $1 — provider name (e.g. "mistral"); falls back to $PROVIDER.
#   stdin — the decrypted vault JSON. If stdin is a terminal (or empty), the
#           JSON is taken from $KEYPOOL_VAULT_JSON instead.
# Output: comma-separated keys on stdout, no trailing newline.
# Edge cases: unknown provider, or only expired keys => error, return 1.
#
# Vault layout (see src/types/ai-config.ts):
#   { "providers": { "mistral": { "keys": [ {"key": "...", "type": "free"} ] } } }
# -------------------------------------------------------------------
keypool_extract_keys() {
  local provider="${1:-${PROVIDER:-}}"
  if [[ -z "$provider" ]]; then
    echo "ERROR: provider not specified" >&2
    return 1
  fi

  local json
  if [[ -t 0 ]]; then
    json="${KEYPOOL_VAULT_JSON:-}"
  else
    json=$(cat)
    [[ -z "$json" ]] && json="${KEYPOOL_VAULT_JSON:-}"
  fi
  if [[ -z "$json" ]]; then
    echo "ERROR: no vault JSON provided (stdin or KEYPOOL_VAULT_JSON)" >&2
    return 1
  fi

  # jq filter:
  #   .providers[$p] // .[$p]     providers live under ".providers"; fall back
  #                               to the root for older/flat layouts
  #   select(.type != "expired")  skip expired keys, like the Worker's pickKey
  #   .key                        output only the key string (-r = no quotes)
  local keys
  keys=$(printf '%s' "$json" | jq -r --arg p "$provider" '
    (.providers[$p] // .[$p]).keys[]
    | select(.type != "expired")
    | .key' 2>/dev/null) || {
    echo "ERROR: failed to parse JSON or provider '$provider' not found" >&2
    return 1
  }
  if [[ -z "$keys" ]]; then
    echo "ERROR: no keys found for provider '$provider'" >&2
    return 1
  fi

  # `paste -sd ','` joins the lines with commas.
  printf '%s' "$keys" | paste -sd ',' -
}

# -------------------------------------------------------------------
# keypool_export_keys — fetch once, export <PROVIDER>_API_KEYS for each
# -------------------------------------------------------------------
# Parameters: one or more provider names, e.g. `mistral vibe openrouter`.
# Effect: for each provider, exports e.g. MISTRAL_API_KEYS="k1,k2,...".
#   The variable name is the provider uppercased, with any character that is
#   not A-Z/0-9 replaced by "_" (a shell variable cannot contain "-").
# Return: 0 if every provider was exported, 1 otherwise. A provider that fails
#   does not prevent the next ones from being exported; the vault itself
#   failing (network, secret) aborts immediately.
# Note: this function must run in the CURRENT shell (not in $(...)), otherwise
#   the exports would be lost with the subshell.
# -------------------------------------------------------------------
keypool_export_keys() {
  if [[ $# -eq 0 ]]; then
    echo "ERROR: usage: keypool_export_keys <provider> [provider ...]" >&2
    return 1
  fi

  # Single download + single decryption for all providers.
  local vault
  vault=$(keypool_fetch_vault) || return 1

  # NB: do not name this variable `status`: it is read-only in zsh.
  local provider var keys rc=0
  for provider in "$@"; do
    keys=$(printf '%s' "$vault" | keypool_extract_keys "$provider") || { rc=1; continue; }
    var=$(printf '%s' "$provider" | tr '[:lower:]' '[:upper:]' | tr -c 'A-Z0-9\n' '_')
    export "${var}_API_KEYS=$keys"
  done

  # Do not leave the plaintext vault around in the shell's memory.
  vault=""
  return $rc
}

# -------------------------------------------------------------------
# keypool_fetch_keys — legacy one-shot helper (one download per call)
# -------------------------------------------------------------------
# Kept for backward compatibility with `PROVIDER=mistral keypool_fetch_keys`.
# Parameters: $1 = provider (optional, defaults to $PROVIDER).
# Output: comma-separated keys on stdout.
# -------------------------------------------------------------------
keypool_fetch_keys() {
  local provider="${1:-${PROVIDER:-}}"
  if [[ -z "$provider" ]]; then
    echo "ERROR: PROVIDER not set" >&2
    return 1
  fi
  keypool_fetch_vault | keypool_extract_keys "$provider"
}

# -------------------------------------------------------------------
# get_random_api_key — select a random key from a comma-separated list
# -------------------------------------------------------------------
# Usage: get_random_api_key "$MISTRAL_API_KEYS"
# Returns: one randomly selected key on stdout; error + return 1 if empty.
# Compatible: bash and zsh.
# -------------------------------------------------------------------
get_random_api_key() {
  local keys="${1:-}"
  if [[ -z "$keys" ]]; then
    echo "ERROR: usage: get_random_api_key \"\$MISTRAL_API_KEYS\"" >&2
    return 1
  fi

  # Count commas to know how many keys there are, pick a random position and
  # cut that field. No arrays on purpose: bash arrays are 0-indexed while zsh
  # arrays are 1-indexed (and `read -A` is zsh-only), whereas `cut -f` is
  # 1-indexed everywhere.
  local commas="${keys//[^,]/}"
  local count=$(( ${#commas} + 1 ))
  local index=$(( RANDOM % count + 1 ))
  printf '%s\n' "$keys" | cut -d',' -f"$index"
}

# -------------------------------------------------------------------
# Direct execution (optional convenience)
# -------------------------------------------------------------------
# `${BASH_SOURCE[0]}` is this file's path, `$0` the running script: they are
# equal only when the file is RUN, not when SOURCED. Allows:
#     PROVIDER=mistral ./scripts/shell_vault.sh
if [[ "${BASH_SOURCE[0]}" == "${0}" ]]; then
  keypool_fetch_keys
fi
