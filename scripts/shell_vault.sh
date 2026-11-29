#!/usr/bin/env bash
# -------------------------------------------------------------------
# shell_vault.sh — Fetch and decrypt API keys from an encrypted vault
# -------------------------------------------------------------------
# This script is designed to be SOURCED (not executed) so the function
# `keypool_fetch_keys` becomes available in your current shell:
#
#     source scripts/shell_vault.sh        # or: . scripts/shell_vault.sh
#     keypool_fetch_keys                   # prints comma-separated keys
#
# Required environment variables (must be exported before sourcing):
#   KEYPOOL_VAULT_URL   — HTTPS URL that returns the encrypted vault (ai.json.enc)
#   KEYPOOL_LIVE_SECRET — The Bearer token that is ALSO the AES-256-CBC password
#   PROVIDER            — Provider name to extract keys for (e.g. "mistral")
#
# Required command-line utilities (must be in PATH):
#   curl   — downloads the vault (with a 5-second timeout)
#   openssl — decrypts using AES-256-CBC + PBKDF2 (SHA-256, 100 000 iterations)
#   jq     — parses JSON and selects the provider's keys
#
# Output: a single line of comma-separated API keys (no trailing newline)
# Exit code: 0 on success, non-zero on any error (with message on stderr)
# -------------------------------------------------------------------

# -------------------------------------------------------------------
# keypool_fetch_keys — main function
# -------------------------------------------------------------------
# Reads the three required environment variables, downloads the encrypted
# vault, decrypts it, extracts the requested provider's active keys,
# and prints them comma-separated.
# -------------------------------------------------------------------
keypool_fetch_keys() {
  # ---------------------------------------------------------------
  # 1. READ AND VALIDATE INPUTS
  # ---------------------------------------------------------------
  # `${VAR:-}` expands to the value of VAR if set, otherwise empty string.
  # This avoids "unbound variable" errors under `set -u`.
  local vault_url="${KEYPOOL_VAULT_URL:-}"
  local live_secret="${KEYPOOL_LIVE_SECRET:-}"
  local provider="${PROVIDER:-}"

  # SECURITY NOTE: never `echo "$live_secret"` — it is a credential.
  # Printing it would leak the secret into terminal scrollback, shell
  # history, logs, and potentially `ps` output if passed as an argument.

  # Check each required variable; write errors to stderr (>&2) so they
  # don't pollute the stdout key list that callers may capture.
  if [[ -z "$vault_url" ]]; then
    echo "ERROR: KEYPOOL_VAULT_URL not set" >&2
    return 1
  fi

  if [[ -z "$live_secret" ]]; then
    echo "ERROR: KEYPOOL_LIVE_SECRET not set" >&2
    return 1
  fi

  if [[ -z "$provider" ]]; then
    echo "ERROR: PROVIDER not set" >&2
    return 1
  fi

  # ---------------------------------------------------------------
  # 2. VERIFY REQUIRED TOOLS EXIST
  # ---------------------------------------------------------------
  # `command -v` is the POSIX-standard way to check if a command exists.
  # We redirect both stdout and stderr to /dev/null to silence output.
  for cmd in curl openssl jq; do
    if ! command -v "$cmd" >/dev/null 2>&1; then
      echo "ERROR: required utility '$cmd' not found" >&2
      return 1
    fi
  done

  # ---------------------------------------------------------------
  # 3. DOWNLOAD THE ENCRYPTED VAULT
  # ---------------------------------------------------------------
  # The Worker serves the vault at KEYPOOL_VAULT_URL. It decrypts the
  # stored blob with the server-side master key (AI_JSON_CRYPTOKEN) and
  # RE-ENCRYPTS it with the caller's Bearer token — but ONLY if the
  # request includes an `Authorization: Bearer <token>` header.
  #
  # Without that header, the Worker returns the legacy blob encrypted
  # with the server-side key, which our live_secret cannot decrypt
  # (resulting in "invalid secret or corrupted data").
  #
  # We pass the header via curl's config-on-stdin (`-K -`) so the
  # secret never appears in the process table (`ps aux`), which would
  # happen if we used `-H "Authorization: Bearer $live_secret"`.
  local encrypted_json
  encrypted_json=$(printf 'header = "Authorization: Bearer %s"\n' "$live_secret" \
    | curl -fsS --max-time 5 -K - "$vault_url" 2>/dev/null) || {
    echo "ERROR: failed to download vault (timeout, network error or unauthorized)" >&2
    return 1
  }

  # Empty response = something went wrong (404, 401, empty body, etc.)
  if [[ -z "$encrypted_json" ]]; then
    echo "ERROR: empty response from vault" >&2
    return 1
  fi

  # ---------------------------------------------------------------
  # 4. DECRYPT THE VAULT
  # ---------------------------------------------------------------
  # The vault is a Base64 string. The Worker's `encryptVault` (and
  # this project's `src/lib/ai-enc.ts`) produces OpenSSL-compatible
  # output: Base64( "Salted__" || salt(8 bytes) || ciphertext ).
  #
  # The Base64 may contain newlines (OpenSSL wraps at 64 chars).
  # `tr -d '\n\r'` removes them so openssl sees one continuous line.
  local decrypted_json
  local b64_clean
  b64_clean=$(printf '%s' "$encrypted_json" | tr -d '\n\r')

  # openssl enc -d  = decrypt
  # -aes-256-cbc    = cipher algorithm (AES, 256-bit key, CBC mode)
  # -a -A          = input is Base64 (-a), treat as single line (-A)
  # -pbkdf2        = use PBKDF2 key derivation (not legacy EVP_BytesToKey)
  # -iter 100000   = PBKDF2 iteration count (matches Worker code)
  # -md sha256     = PBKDF2 hash function (SHA-256, matches Worker)
  # -pass env:VAR  = read password from environment variable (avoids
  #                  putting the secret on the command line / in `ps`)
  decrypted_json=$(printf '%s' "$b64_clean" \
    | openssl enc -d -aes-256-cbc -a -A -pbkdf2 -iter 100000 -md sha256 \
      -pass env:KEYPOOL_LIVE_SECRET 2>/dev/null) || {
    echo "ERROR: failed to decrypt vault (invalid secret or corrupted data)" >&2
    return 1
  }

  # Sanity check: decryption produced something
  if [[ -z "$decrypted_json" ]]; then
    echo "ERROR: decryption produced empty output" >&2
    return 1
  fi

  # ---------------------------------------------------------------
  # 5. EXTRACT PROVIDER KEYS WITH jq
  # ---------------------------------------------------------------
  # The decrypted JSON structure (see src/types/ai-config.ts):
  # {
  #   "providers": {
  #     "mistral": {
  #       "keys": [
  #         { "key": "sk-...", "type": "active", "owner": "alice" },
  #         { "key": "sk-...", "type": "expired", "owner": "bob" }
  #       ],
  #       "models": [...],
  #       "endpoint": "..."
  #     }
  #   }
  # }
  #
  # jq filter breakdown:
  #   --arg p "$provider"       → pass shell variable as jq variable $p
  #   .providers[$p] // .[$p]   → try .providers.mistral, fall back to .mistral
  #   .keys[]                   → iterate over each key object
  #   select(.type != "expired") → skip keys with type "expired"
  #   .key                      → output just the key string
  #   -r                        → raw output (no JSON quotes)
  local keys
  keys=$(printf '%s' "$decrypted_json" | jq -r --arg p "$provider" '
    # Providers live under ".providers" in the vault; fall back to the root
    # for older/flat layouts. Keys flagged "expired" are skipped, as the
    # worker itself does (see pickKey in src/lib/ai-enc.ts).
    (.providers[$p] // .[$p]).keys[]
    | select(.type != "expired")
    | .key' 2>/dev/null) || {
    echo "ERROR: failed to parse JSON or provider '$provider' not found" >&2
    return 1
  }

  # No matching keys (provider missing, all expired, etc.)
  if [[ -z "$keys" ]]; then
    echo "ERROR: no keys found for provider '$provider'" >&2
    return 1
  fi

  # ---------------------------------------------------------------
  # 6. OUTPUT: COMMA-SEPARATED KEYS
  # ---------------------------------------------------------------
  # `paste -sd ',' -` joins lines from stdin with commas.
  # `printf '%s'` avoids adding a trailing newline.
  printf '%s' "$keys" | paste -sd ',' -
}

# -------------------------------------------------------------------
# Allow the script to be executed directly (optional convenience)
# -------------------------------------------------------------------
# `${BASH_SOURCE[0]}` is the path to this script file.
# `$0` is the name of the currently executing script.
# They are equal only when the file is RUN, not when SOURCED.
# This lets you do:  PROVIDER=mistral ./scripts/shell_vault.sh
if [[ "${BASH_SOURCE[0]}" == "${0}" ]]; then
  keypool_fetch_keys
fi