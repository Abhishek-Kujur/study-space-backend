import { describe, expect, it } from "vitest";
import { escapeCsvCell, toCsv } from "../src/controllers/reportsController";
import { createLibrarySchema } from "../src/controllers/librariesController";
import { MemorySlidingWindowStore } from "../src/middleware/rateLimiter";

describe("Phase 2C — Multi-Tenancy, CSV Reports & Rate Limiting Tests", () => {
  // UX4: RFC-4180 CSV escaping + formula injection neutralization
  it("UX4: neutralizes spreadsheet formula injection and escapes commas/quotes", () => {
    expect(escapeCsvCell("=SUM(A1:A2)")).toBe("'=SUM(A1:A2)");
    expect(escapeCsvCell("+1+2")).toBe("'+1+2");
    expect(escapeCsvCell("-cmd")).toBe("'-cmd");
    expect(escapeCsvCell("@evil")).toBe("'@evil");
    expect(escapeCsvCell('Hello, "World"')).toBe('"Hello, ""World"""');

    const csv = toCsv(["metric", "value"], [["total_revenue", 3500]]);
    expect(csv).toBe("metric,value\r\ntotal_revenue,3500\r\n");
  });

  // P4: Multi-tenant library slug validation
  it("P4: validates library slugs strictly", () => {
    expect(
      createLibrarySchema.safeParse({ name: "North Wing", slug: "north-wing" })
        .success,
    ).toBe(true);
    expect(
      createLibrarySchema.safeParse({ name: "Bad", slug: "Invalid Slug!" })
        .success,
    ).toBe(false);
    expect(
      createLibrarySchema.safeParse({ name: "Bad", slug: "-leading" }).success,
    ).toBe(false);
  });

  // P3: Pluggable MemorySlidingWindowStore enforces max requests per window
  it("P3: MemorySlidingWindowStore blocks requests above limit and returns retryAfterMs", () => {
    const store = new MemorySlidingWindowStore(60_000);
    const key = ["test:ip:127.0.0.1"];
    expect(store.checkAndHit(key, 10_000, 2).allowed).toBe(true);
    expect(store.checkAndHit(key, 10_000, 2).allowed).toBe(true);
    const blocked = store.checkAndHit(key, 10_000, 2);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterMs).toBeGreaterThan(0);
  });
});
