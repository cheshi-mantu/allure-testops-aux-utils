import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { jobFile, type JobContext, type JobResult } from "./jobs.js";
import { safeFileName } from "./launchReport/export.js";
import { message } from "./launchReport/read.js";
import { mapLimit } from "./pool.js";
import type { ApiProject, TestOpsClient } from "./testops.js";

export const MAX_THREADS = 32;

export interface TestKeyOptions {
  projectId: number;
  /** AQL over test cases, `true` for all. */
  aql: string;
  /** Test cases read or written at a time. */
  threads: number;
}

interface ApiTestKey {
  id?: number;
  name: string;
  integrationId?: number | null;
  url?: string | null;
}

export interface TestKey {
  name: string;
  integration: string | null;
  url: string | null;
}

export interface TestCaseKeys {
  id: number;
  name: string;
  url: string;
  keys: TestKey[];
}

export interface TestKeyPlan {
  project: ApiProject;
  options: TestKeyOptions;
  /** Test cases matching the filter. */
  matched: number;
  /** Test cases with test keys. */
  testCases: TestCaseKeys[];
}

export interface TestKeyScanSummary {
  project: ApiProject;
  matched: number;
  read: number;
  withKeys: number;
  keys: number;
}

export class TestKeyError extends Error {}

/** How many test cases the filter selects; their test keys are only known once read. */
export async function countTestCases(client: TestOpsClient, o: TestKeyOptions): Promise<number> {
  const check = await client.get<{ valid: boolean; count?: number }>("/api/rs/testcase/query/validate", { projectId: String(o.projectId), rql: o.aql });
  if (!check.valid) throw new TestKeyError("Allure TestOps does not accept this AQL filter");
  return check.count ?? 0;
}

const keysOf = (client: TestOpsClient, id: number) => client.get<ApiTestKey[]>(`/api/rs/testcase/${id}/testkey`);

async function integrationNames(client: TestOpsClient, projectId: number): Promise<Map<number, string>> {
  const list = await client.all<{ id: number; name: string }>(`/api/rs/integration/project/${projectId}`, {}).catch(() => []);
  return new Map(list.map((i) => [i.id, i.name]));
}

function csvCell(v: unknown): string {
  const s = v === null || v === undefined ? "" : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** One row per test key. */
function csv(testCases: TestCaseKeys[]): string {
  const rows = testCases.flatMap((t) => t.keys.map((k) => [t.id, t.name, k.name, k.integration, k.url, t.url].map(csvCell).join(",")));
  return ["test case id,test case,test key,integration,test key url,test case url", ...rows].join("\n") + "\n";
}

/** Dry run: lists the test cases of the filter that have test keys, and changes nothing. */
export async function scanTestKeys(shared: TestOpsClient, o: TestKeyOptions, ctx: JobContext): Promise<JobResult[]> {
  const client = shared.withParallel(o.threads);
  ctx.phase("Finding test cases");
  const project = await client.get<ApiProject>(`/api/rs/project/${o.projectId}`);
  ctx.title(`${project.name}: test keys`);
  await countTestCases(client, o);
  const [rows, integrations] = await Promise.all([
    client.all<{ id: number; name: string }>("/api/rs/testcase/__search", { projectId: String(o.projectId), rql: o.aql, sort: "id,asc" }),
    integrationNames(client, o.projectId),
  ]);
  const summary: TestKeyScanSummary = { project, matched: rows.length, read: 0, withKeys: 0, keys: 0 };
  ctx.summary(summary);
  ctx.log(`${rows.length} test cases match the filter`);

  ctx.phase("Reading test keys", rows.length);
  const found = await mapLimit(rows, o.threads, async (row): Promise<TestCaseKeys | null> => {
    if (ctx.signal.aborted) throw new Error("Cancelled");
    let keys: ApiTestKey[] = [];
    try {
      keys = await keysOf(client, row.id);
    } catch (e) {
      ctx.warn(`Test case ${row.id} ${row.name}: test keys not read: ${message(e)}`);
    }
    summary.read++;
    if (keys.length) {
      summary.withKeys++;
      summary.keys += keys.length;
    }
    ctx.advance();
    ctx.summary(summary);
    if (!keys.length) return null;
    return {
      id: row.id,
      name: row.name,
      url: `${client.endpoint}/project/${o.projectId}/test-cases/${row.id}`,
      keys: keys.map((k) => ({ name: k.name, integration: k.integrationId != null ? (integrations.get(k.integrationId) ?? `integration ${k.integrationId}`) : null, url: k.url ?? null })),
    };
  });

  const testCases = found.filter((t): t is TestCaseKeys => t !== null);
  const plan: TestKeyPlan = { project, options: o, matched: rows.length, testCases };
  const base = safeFileName(`test-keys-${project.name}`);
  const json = join(ctx.dir, `${base}.json`);
  const table = join(ctx.dir, `${base}.csv`);
  await writeFile(json, JSON.stringify(plan, null, 2));
  await writeFile(table, csv(testCases));
  ctx.log(`${summary.withKeys} test cases have ${summary.keys} test keys`);
  return [
    { path: json, name: `${base}.json`, contentType: "application/json" },
    { path: table, name: `${base}.csv`, contentType: "text/csv" },
  ];
}

export class PlanError extends Error {}

export async function readTestKeyPlan(jobId: string): Promise<TestKeyPlan> {
  const file = jobFile(jobId, 0);
  if (!file) throw new PlanError("The dry run is gone; run it again");
  return JSON.parse(await readFile(file.path, "utf8")) as TestKeyPlan;
}

export type RemoveOutcome = "removed" | "skipped" | "failed";

export interface RemoveSummary {
  project: ApiProject;
  removed: number;
  skipped: number;
  failed: number;
  keys: number;
}

/**
 * Removes all test keys of the chosen test cases of a dry run. The keys are
 * read again first: a test case without keys by now is skipped.
 */
export async function removeTestKeys(shared: TestOpsClient, plan: TestKeyPlan, testCaseIds: number[], ctx: JobContext): Promise<JobResult> {
  const client = shared.withParallel(plan.options.threads);
  const wanted = new Set(testCaseIds);
  const chosen = plan.testCases.filter((t) => wanted.has(t.id));
  ctx.title(`${plan.project.name}: removing test keys of ${chosen.length} test cases`);
  const summary: RemoveSummary = { project: plan.project, removed: 0, skipped: 0, failed: 0, keys: 0 };
  const report: (TestCaseKeys & { removedKeys: string[]; outcome: RemoveOutcome; reason: string | null })[] = [];
  ctx.summary(summary);

  ctx.phase("Removing test keys", chosen.length);
  await mapLimit(chosen, plan.options.threads, async (t) => {
    if (ctx.signal.aborted) throw new Error("Cancelled");
    let outcome: RemoveOutcome;
    let reason: string | null = null;
    let removedKeys: string[] = [];
    try {
      const now = await keysOf(client, t.id);
      if (!now.length) {
        outcome = "skipped";
        reason = "has no test keys any more";
      } else {
        removedKeys = now.map((k) => k.name);
        try {
          // The list replaces all test keys of the test case.
          await client.post(`/api/rs/testcase/${t.id}/testkey`, []);
          outcome = "removed";
        } catch (e) {
          // Not repeated: the keys may be gone anyway. Reading them tells.
          const left = await keysOf(client, t.id).catch(() => null);
          outcome = left && left.length === 0 ? "removed" : "failed";
          reason = outcome === "removed" ? `though Allure TestOps answered: ${message(e)}` : message(e);
        }
      }
    } catch (e) {
      outcome = "failed";
      reason = `test keys not read: ${message(e)}`;
    }
    if (outcome === "removed") {
      summary.keys += removedKeys.length;
      ctx.log(`Removed ${removedKeys.join(", ")} from ${t.id} ${t.name}`);
    }
    if (reason) ctx.warn(`Test case ${t.id} ${t.name}: ${outcome}, ${reason}`);
    summary[outcome]++;
    report.push({ ...t, removedKeys, outcome, reason });
    ctx.advance();
    ctx.summary(summary);
  });

  report.sort((a, b) => a.id - b.id);
  const name = `${safeFileName(`removed-test-keys-${plan.project.name}`)}.json`;
  const path = join(ctx.dir, name);
  await writeFile(path, JSON.stringify({ project: plan.project, options: plan.options, testCases: report }, null, 2));
  ctx.log(`${summary.removed} test cases cleared (${summary.keys} test keys), ${summary.skipped} skipped, ${summary.failed} failed`);
  return { path, name, contentType: "application/json" };
}
