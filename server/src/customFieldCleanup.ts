import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { jobFile, type JobContext, type JobResult } from "./jobs.js";
import { message } from "./launchReport/read.js";
import { mapLimit } from "./pool.js";
import { TestOpsError, type Page, type TestOpsClient } from "./testops.js";

export const MAX_THREADS = 16;
const USAGE_CHUNK = 100;

export type FieldCleanupMode = "unused" | "archived";

export interface FieldCleanupOptions {
  /** `unused`: fields without values or without projects; `archived`: fields deleted on the admin page, to delete for good. */
  mode: FieldCleanupMode;
  /** Fields read or deleted at a time. */
  threads: number;
}

interface Named {
  id: number;
  name: string;
}

export type CleanupReason = "no values and no projects" | "no projects" | "no values" | "archived";

export interface FieldEntry {
  id: number;
  name: string;
  /** Values of the field, in all projects and global ones. */
  values: number;
  projects: Named[];
  reason: CleanupReason;
  /** Archived fields: who changed the field last and when, usually when it was archived. */
  archivedBy?: string | null;
  archivedAt?: number | null;
}

export interface FieldPlan {
  options: FieldCleanupOptions;
  /** Custom fields read. */
  total: number;
  /** System fields that meet a condition but cannot be deleted. */
  system: string[];
  fields: FieldEntry[];
}

export interface FieldScanSummary {
  total: number;
  read: number;
  candidates: number;
}

export class FieldCleanupError extends Error {}

/** Makes a missing right readable: the admin requests need an instance administrator. */
function explain(e: unknown): never {
  if (e instanceof TestOpsError && e.status === 403) throw new FieldCleanupError("The API token owner is not an administrator of Allure TestOps: reading and deleting custom fields of the instance needs one");
  throw e;
}

async function projectsCount(client: TestOpsClient, ids: number[]): Promise<Map<number, number>> {
  const counts = new Map<number, number>();
  for (let i = 0; i < ids.length; i += USAGE_CHUNK) {
    const url = new URLSearchParams();
    for (const id of ids.slice(i, i + USAGE_CHUNK)) url.append("id", String(id));
    const rows = await client.get<{ id: number; projectsCount: number }[]>(`/api/rs/cf/count-usage?${url}`).catch(explain);
    for (const r of rows) counts.set(r.id, r.projectsCount ?? 0);
  }
  return counts;
}

async function valuesCount(client: TestOpsClient, fieldId: number): Promise<number> {
  const page = await client.get<Page<unknown> | unknown[]>("/api/rs/cfv", { customFieldId: String(fieldId), page: "0", size: "1" });
  return Array.isArray(page) ? page.length : page.totalElements;
}

async function projectsOf(client: TestOpsClient, fieldId: number): Promise<Named[]> {
  const rows = await client.all<Named>("/api/rs/cfproject/in-projects", { customFieldId: String(fieldId) });
  return rows.map((p) => ({ id: p.id, name: p.name }));
}

function reasonOf(values: number, projects: number): CleanupReason | null {
  if (values === 0 && projects === 0) return "no values and no projects";
  if (projects === 0) return "no projects";
  if (values === 0) return "no values";
  return null;
}

function csvCell(v: unknown): string {
  const s = v === null || v === undefined ? "" : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function csv(fields: FieldEntry[]): string {
  const rows = fields.map((f) => [f.id, f.name, f.reason, f.values, f.projects.length, f.projects.map((p) => p.name).join("; ")].map(csvCell).join(","));
  return ["id,name,reason,values,projects,project names", ...rows].join("\n") + "\n";
}

interface AdminField extends Named {
  projectsCount?: number | null;
  lastModifiedBy?: string | null;
  lastModifiedDate?: number | null;
}

/**
 * Archived fields, as the admin page lists them. The request is not in the
 * API documentation: it is what the admin page itself calls, so it may change
 * with a new version of Allure TestOps.
 */
async function archivedFields(client: TestOpsClient): Promise<AdminField[]> {
  return client.all<AdminField>("/api/rs/cf", { v2: "true", archived: "true", sort: "name,asc" }).catch(explain);
}

/** Dry run: finds the custom fields to delete and changes nothing. */
export async function scanFields(shared: TestOpsClient, o: FieldCleanupOptions, ctx: JobContext): Promise<JobResult[]> {
  const client = shared.withParallel(o.threads);
  ctx.phase("Reading custom fields");
  const archived = o.mode === "archived";
  ctx.title(archived ? "Archived custom fields" : "Unused custom fields");
  // The public list leaves archived fields out; they have a mode of their own.
  const all: AdminField[] = archived ? await archivedFields(client) : await client.all<Named>("/api/rs/cf/suggest", { sort: "name,asc" });
  const counts = archived ? new Map(all.map((f) => [f.id, f.projectsCount ?? 0])) : await projectsCount(client, all.map((f) => f.id));
  const summary: FieldScanSummary = { total: all.length, read: 0, candidates: 0 };
  ctx.summary(summary);
  ctx.log(`${all.length} custom fields`);

  ctx.phase("Counting values", all.length);
  const system: string[] = [];
  const found = await mapLimit(all, o.threads, async (f): Promise<FieldEntry | null> => {
    if (ctx.signal.aborted) throw new Error("Cancelled");
    let entry: FieldEntry | null = null;
    try {
      const values = await valuesCount(client, f.id);
      const projectCount = counts.get(f.id) ?? 0;
      const reason = archived ? "archived" : reasonOf(values, projectCount);
      if (reason && f.id < 0) system.push(f.name);
      else if (reason) {
        entry = { id: f.id, name: f.name, values, projects: projectCount ? await projectsOf(client, f.id) : [], reason };
        if (archived) Object.assign(entry, { archivedBy: f.lastModifiedBy ?? null, archivedAt: f.lastModifiedDate ?? null });
      }
    } catch (e) {
      ctx.warn(`Custom field ${f.name}: not read: ${message(e)}`);
    }
    summary.read++;
    if (entry) summary.candidates++;
    ctx.advance();
    ctx.summary(summary);
    return entry;
  });

  const fields = found.filter((f): f is FieldEntry => f !== null);
  if (system.length) ctx.log(`System fields cannot be deleted and are left out: ${system.join(", ")}`);
  const plan: FieldPlan = { options: o, total: all.length, system, fields };
  const base = archived ? "archived-custom-fields" : "unused-custom-fields";
  const json = join(ctx.dir, `${base}.json`);
  const table = join(ctx.dir, `${base}.csv`);
  await writeFile(json, JSON.stringify(plan, null, 2));
  await writeFile(table, csv(fields));
  ctx.log(archived ? `${fields.length} archived custom fields` : `${fields.length} custom fields have no values or are used in no project`);
  return [
    { path: json, name: `${base}.json`, contentType: "application/json" },
    { path: table, name: `${base}.csv`, contentType: "text/csv" },
  ];
}

export class PlanError extends Error {}

export async function readFieldPlan(jobId: string): Promise<FieldPlan> {
  const file = jobFile(jobId, 0);
  if (!file) throw new PlanError("The dry run is gone; run it again");
  return JSON.parse(await readFile(file.path, "utf8")) as FieldPlan;
}

export type DeleteOutcome = "deleted" | "skipped" | "failed";

export interface FieldDeleteSummary {
  deleted: number;
  skipped: number;
  failed: number;
  /** Project links removed before deleting fields without values. */
  unlinked: number;
}

/** The field as it is now, or null when it is gone. */
async function current(client: TestOpsClient, id: number): Promise<{ archived?: boolean } | null> {
  try {
    return await client.get<{ archived?: boolean }>(`/api/rs/cf/${id}`);
  } catch (e) {
    if (e instanceof TestOpsError && e.status === 404) return null;
    throw e;
  }
}

const exists = async (client: TestOpsClient, id: number) => (await current(client, id)) !== null;

/**
 * Deletes the chosen fields of a dry run. Each field is checked again first.
 * A field without values, or an archived one, is removed from its projects
 * before it is deleted; the server refuses that while test cases or trees of
 * a project use it. Another field with values is deleted only when no project
 * uses it.
 */
export async function deleteFields(shared: TestOpsClient, plan: FieldPlan, fieldIds: number[], ctx: JobContext): Promise<JobResult> {
  const client = shared.withParallel(plan.options.threads);
  const wanted = new Set(fieldIds);
  const chosen = plan.fields.filter((f) => wanted.has(f.id));
  ctx.title(`Deleting ${chosen.length} custom fields`);
  const summary: FieldDeleteSummary = { deleted: 0, skipped: 0, failed: 0, unlinked: 0 };
  const report: (FieldEntry & { outcome: DeleteOutcome; problem: string | null; unlinkedFrom: string[] })[] = [];
  ctx.summary(summary);

  ctx.phase("Deleting custom fields", chosen.length);
  await mapLimit(chosen, plan.options.threads, async (f) => {
    if (ctx.signal.aborted) throw new Error("Cancelled");
    let outcome: DeleteOutcome;
    let reason: string | null = null;
    const unlinkedFrom: string[] = [];
    try {
      const now = await current(client, f.id);
      const archived = f.reason === "archived";
      if (!now) {
        outcome = "skipped";
        reason = "is gone already";
      } else if (archived && !now.archived) {
        outcome = "skipped";
        reason = "is not archived any more";
      } else {
        const values = await valuesCount(client, f.id);
        let projects = (await projectsCount(client, [f.id])).get(f.id) ? await projectsOf(client, f.id) : [];
        if (!archived && values > 0 && projects.length > 0) {
          outcome = "skipped";
          reason = `has ${values} values and is used in ${projects.length} projects now`;
        } else {
          // The server refuses to take a field out of a project while test cases or trees there use it.
          const refused: string[] = [];
          for (const p of projects) {
            try {
              await client.delete(`/api/rs/cfproject/remove?customFieldId=${f.id}&projectId=${p.id}`);
              unlinkedFrom.push(p.name);
              summary.unlinked++;
            } catch (e) {
              refused.push(`${p.name}: ${message(e)}`);
            }
          }
          // What is left decides; a link that failed may be gone anyway.
          if (projects.length) projects = await projectsOf(client, f.id);
          if (projects.length) {
            outcome = "failed";
            reason = `still used in ${projects.map((p) => p.name).join(", ")}${refused.length ? ` (${refused.join("; ")})` : ""}`;
          } else {
            try {
              await client.delete(`/api/rs/cf/${f.id}`);
              outcome = "deleted";
            } catch (e) {
              // Not repeated: the field may be gone anyway.
              const gone = await exists(client, f.id).then((x) => !x, () => false);
              outcome = gone ? "deleted" : "failed";
              reason = gone ? `though Allure TestOps answered: ${message(e)}` : message(e);
            }
          }
        }
      }
    } catch (e) {
      outcome = "failed";
      reason = e instanceof TestOpsError && e.status === 403 ? "the API token owner is not an administrator" : message(e);
    }
    if (outcome === "deleted") ctx.log(`Deleted ${f.name}${unlinkedFrom.length ? ` after removing it from ${unlinkedFrom.join(", ")}` : ""}`);
    if (reason) ctx.warn(`Custom field ${f.name}: ${outcome}, ${reason}`);
    summary[outcome]++;
    report.push({ ...f, outcome, problem: reason, unlinkedFrom });
    ctx.advance();
    ctx.summary(summary);
  });

  report.sort((a, b) => a.name.localeCompare(b.name));
  const name = "deleted-custom-fields.json";
  const path = join(ctx.dir, name);
  await writeFile(path, JSON.stringify({ options: plan.options, fields: report }, null, 2));
  ctx.log(`${summary.deleted} deleted, ${summary.skipped} skipped, ${summary.failed} failed; removed from ${summary.unlinked} projects`);
  return { path, name, contentType: "application/json" };
}
