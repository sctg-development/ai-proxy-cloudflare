import { describe, it, expect } from "vitest";
import { env } from "cloudflare:test";

import { getUsageStats, migrateUsageNdjson } from "../src/lib/usage-db";

/**
 * Idempotency of the NDJSON usage migration.
 *
 * These tests run against the real SQLite-backed `USAGE_DO` Durable Object
 * (the storage actually used in production). They used to drive a hand-written
 * KV mock, which stopped matching the code when usage storage moved from KV to
 * Durable Objects — `usageDo.idFromName` did not exist on the mock, the error
 * was swallowed, and every migration silently returned zero inserted rows.
 *
 * Each test uses its own user id: a user id maps to its own Durable Object, so
 * tests cannot see each other's rows.
 */
describe("migrateUsageNdjson duplicate detection", () => {
  const cohereLine = `{"ts":1780690689852,"provider":"cohere","modelId":"command-a-plus-05-2026","keyOwner":"test@example.com","keyHint":"test-key","promptTokens":100,"completionTokens":50}`;
  const mistralLine = `{"ts":1780690689853,"provider":"mistral","modelId":"mistral-medium-latest","keyOwner":"test@example.com","keyHint":"test-key-2","promptTokens":200,"completionTokens":100}`;

  it("should detect duplicates when same data is migrated twice", async () => {
    const userId = "dup-test-user-1";
    const testData = `${cohereLine}\n${mistralLine}`;

    // First migration - should insert 2 records
    const firstResult = await migrateUsageNdjson(env.USAGE_DO, userId, testData);
    expect(firstResult.ok).toBe(true);
    expect(firstResult.inserted).toBe(2);
    expect(firstResult.duplicates).toBe(0);

    // Second migration with same data - should detect duplicates
    const secondResult = await migrateUsageNdjson(env.USAGE_DO, userId, testData);
    expect(secondResult.inserted).toBe(0);
    expect(secondResult.duplicates).toBe(2);
  });

  it("should handle mixed new and duplicate records", async () => {
    const userId = "dup-test-user-2";

    // First migration
    const firstResult = await migrateUsageNdjson(env.USAGE_DO, userId, cohereLine);
    expect(firstResult.inserted).toBe(1);
    expect(firstResult.duplicates).toBe(0);

    // Second migration with one duplicate and one new record
    const secondResult = await migrateUsageNdjson(env.USAGE_DO, userId, `${cohereLine}\n${mistralLine}`);
    expect(secondResult.inserted).toBe(1); // Only the new record
    expect(secondResult.duplicates).toBe(1); // The duplicate record
  });

  it("does not double-count tokens when a migration is replayed", async () => {
    const userId = "dup-test-user-3";
    // Use a timestamp inside the stats window so the rows are readable back.
    const line = JSON.stringify({
      ts: Date.now() - 60_000,
      provider: "cohere",
      modelId: "command-a-plus-05-2026",
      keyOwner: "test@example.com",
      keyHint: "test-key",
      promptTokens: 100,
      completionTokens: 50,
    });

    await migrateUsageNdjson(env.USAGE_DO, userId, line);
    await migrateUsageNdjson(env.USAGE_DO, userId, line); // replay

    const stats = await getUsageStats(env.USAGE_DO, userId, "day");
    expect(stats).toHaveLength(1);
    expect(stats[0].promptTokens).toBe(100);
    expect(stats[0].completionTokens).toBe(50);
    expect(stats[0].requestCount).toBe(1);
  });
});
