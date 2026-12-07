import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { JobContext } from "../src/jobs.js";
import { countTestCases, removeTestKeys, scanTestKeys, type RemoveSummary, type TestKeyOptions, type TestKeyPlan } from "../src/testKeyCleanup.js";
import { useMock } from "./mock.js";

const client = useMock();
let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "test-keys-"));
});

afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function context(): JobContext & { warnings: string[]; last: () => RemoveSummary } {
  const warnings: string[] = [];
  let summary: unknown = null;
  return {
    dir,
    signal: new AbortController().signal,
    warnings,
    last: () => summary as RemoveSummary,
    title: () => {},
    summary: (s) => (summary = structuredClone(s)),
    phase: () => {},
    advance: () => {},
    log: () => {},
    warn: (l) => warnings.push(l),
  };
}

// The mock project 1 has test keys on test cases 9001 (one), 9002 (two) and 9005 (one).
const options = (o: Partial<TestKeyOptions> = {}): TestKeyOptions => ({ projectId: 1, aql: "true", threads: 4, ...o });

async function scan(o?: Partial<TestKeyOptions>): Promise<{ plan: TestKeyPlan; csv: string }> {
  const [json, table] = await scanTestKeys(client(), options(o), context());
  return { plan: JSON.parse(readFileSync(json.path, "utf8")) as TestKeyPlan, csv: readFileSync(table.path, "utf8") };
}

const keys = (plan: TestKeyPlan) => Object.fromEntries(plan.testCases.map((t) => [t.id, t.keys.map((k) => k.name)]));

describe("test key cleanup", () => {
  it("counts the test cases of the filter", async () => {
    expect(await countTestCases(client(), options())).toBe(7);
    expect(await countTestCases(client(), options({ aql: "id in [9001, 9002]" }))).toBe(2);
    await expect(countTestCases(client(), options({ aql: "nonsense ==" }))).rejects.toThrow(/does not accept/);
  });

  it("lists the test cases with test keys in a dry run", async () => {
    const { plan, csv } = await scan();
    expect(plan.matched).toBe(7);
    expect(keys(plan)).toEqual({ 9001: ["SHOP-T1"], 9002: ["SHOP-T2", "web-42"], 9005: ["SHOP-T5"] });
    expect(plan.testCases.find((t) => t.id === 9002)?.keys.map((k) => k.integration)).toEqual([expect.any(String), expect.any(String)]);
    expect(plan.testCases[0].url).toMatch(/\/project\/1\/test-cases\/9001$/);
    expect(csv.trim().split("\n")).toHaveLength(1 + 4);
    expect(csv.split("\n")[0]).toBe("test case id,test case,test key,integration,test key url,test case url");
  });

  it("removes the test keys of the chosen test cases only", async () => {
    const { plan } = await scan();
    // 9002 loses its keys by other means meanwhile: it is skipped.
    await client().post("/api/rs/testcase/9002/testkey", []);
    const ctx = context();
    await removeTestKeys(client(), plan, [9002, 9005], ctx);
    // The mock clears 9005 but answers 500: the keys are read again and found gone.
    expect(ctx.last()).toMatchObject({ removed: 1, skipped: 1, failed: 0, keys: 1 });
    expect(ctx.warnings.some((w) => w.includes("9005") && w.includes("though Allure TestOps answered"))).toBe(true);
    expect(ctx.warnings.some((w) => w.includes("9002") && w.includes("no test keys any more"))).toBe(true);

    const left = await scan();
    expect(keys(left.plan)).toEqual({ 9001: ["SHOP-T1"] });
  });
});
