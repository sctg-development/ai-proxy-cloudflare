import { describe, it, expect } from "vitest";
import { env } from "cloudflare:test";

import { getUsageStats, migrateUsageNdjson } from "../src/lib/usage-db";

/**
 * Regression tests for `getUsageStats` (records must be read back, grouped and
 * summed correctly).
 *
 * They run against the real SQLite-backed `USAGE_DO` Durable Object. Two things
 * made the previous version fail:
 *   - it passed a hand-written KV mock, which no longer matches the storage
 *     (Durable Objects), so every call silently returned `[]`;
 *   - it hard-coded June 2026 timestamps, which fall outside the 30-day
 *     "month" window as soon as the calendar moves on.
 * Timestamps are therefore generated relative to "now".
 */

/** Start of the current UTC month, so generated timestamps never straddle a month boundary. */
function startOfUtcMonthMs(now: number): number {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}

/** Serialise usage events as the NDJSON accepted by `migrateUsageNdjson`. */
function ndjson(events: Array<Record<string, unknown>>): string {
  return events.map((e) => JSON.stringify(e)).join("\n");
}

describe("getUsageStats bug fix", () => {
  it("should correctly parse KV keys with format usage:userId:YYYY-MM-DDTHH:00", async () => {
    const userId = "user-anonymized-1";

    await migrateUsageNdjson(
      env.USAGE_DO,
      userId,
      ndjson([
        {
          ts: Date.now() - 60_000,
          provider: "cohere",
          modelId: "command-a-plus-05-2026",
          keyOwner: "user-anonymized@example.com",
          keyHint: "***hqCG26wf",
          promptTokens: 0,
          completionTokens: 0,
        },
      ]),
    );

    const result = await getUsageStats(env.USAGE_DO, userId, "month");

    // Should return 1 record, not an empty array
    expect(result.length).toBe(1);
    expect(result[0].provider).toBe("cohere");
    expect(result[0].modelId).toBe("command-a-plus-05-2026");
    expect(result[0].keyOwner).toBe("user-anonymized@example.com");
    expect(result[0].promptTokens).toBe(0);
    expect(result[0].completionTokens).toBe(0);
    expect(result[0].requestCount).toBe(1);
  });

  it("should handle multiple records and aggregate correctly", async () => {
    const userId = "user-anonymized-2";
    const now = Date.now();
    // A second, earlier hour (clamped to this month) so the aggregation has to
    // merge several hourly buckets into one monthly row.
    const earlier = Math.max(now - 3 * 3_600_000, startOfUtcMonthMs(now));

    await migrateUsageNdjson(
      env.USAGE_DO,
      userId,
      ndjson([
        { ts: now - 2000, provider: "cohere", modelId: "command-a-plus-05-2026", keyOwner: "user-anonymized@example.com", keyHint: "key1", promptTokens: 100, completionTokens: 50 },
        { ts: now - 1000, provider: "cohere", modelId: "command-a-plus-05-2026", keyOwner: "user-anonymized@example.com", keyHint: "key1", promptTokens: 200, completionTokens: 100 },
        { ts: earlier, provider: "mistral", modelId: "mistral-medium-latest", keyOwner: "user-anonymized@example.com", keyHint: "key2", promptTokens: 50, completionTokens: 25 },
      ]),
    );

    const result = await getUsageStats(env.USAGE_DO, userId, "month");

    // Should return aggregated results
    expect(result.length).toBe(2);

    // Find the cohere record
    const cohereRecord = result.find((r) => r.provider === "cohere");
    expect(cohereRecord).toBeDefined();
    expect(cohereRecord?.promptTokens).toBe(300); // 100 + 200
    expect(cohereRecord?.completionTokens).toBe(150); // 50 + 100
    expect(cohereRecord?.requestCount).toBe(2);

    // Find the mistral record
    const mistralRecord = result.find((r) => r.provider === "mistral");
    expect(mistralRecord).toBeDefined();
    expect(mistralRecord?.promptTokens).toBe(50);
    expect(mistralRecord?.completionTokens).toBe(25);
    expect(mistralRecord?.requestCount).toBe(1);
  });
});
