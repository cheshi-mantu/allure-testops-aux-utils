import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fieldValues, projectFields, type ProjectField } from "../fieldValues/cleanup.js";
import type { JobContext, JobResult } from "../jobs.js";
import { safeFileName } from "../launchReport/export.js";
import { message } from "../launchReport/read.js";
import { mapLimit } from "../pool.js";
import type { ApiProject, TestOpsClient } from "../testops.js";
import { content, pick, random, type GeneratedContent, type Rng } from "./content.js";

export const MAX_COUNT = 10_000;
export const MAX_THREADS = 100;
export const DEFAULT_TAGS = ["regress", "smoke", "ready", "sanity", "critical"];

interface Named {
  id: number;
  name: string;
}

export interface GeneratorField extends ProjectField {
  /** Values of the field in the project, by name. */
  values: Named[];
}

export interface GeneratorSetup {
  /** The token owner, made the owner of every generated test case. */
  owner: string;
  fields: GeneratorField[];
  workflows: Named[];
  /** The workflow of manual test cases in the project, when known. */
  defaultWorkflowId: number | null;
}

async function owner(client: TestOpsClient): Promise<string> {
  const me = await client.get<{ username?: string }>("/api/uaa/account/me");
  if (!me.username) throw new Error("Allure TestOps did not tell who owns the API token");
  return me.username;
}

/** What the generator offers for a project: its custom fields with values, the workflows and the token owner. */
export async function generatorSetup(client: TestOpsClient, projectId: number): Promise<GeneratorSetup> {
  const [me, fields, workflows, schemas] = await Promise.all([
    owner(client),
    projectFields(client, projectId),
    client.all<Named>("/api/rs/workflow", {}),
    client.all<{ type?: string; workflow?: Named | null; workflowId?: number }>("/api/rs/workflowschema", { projectId: String(projectId) }).catch(() => []),
  ]);
  const withValues = await mapLimit(fields, 4, async (f) => ({ ...f, values: (await fieldValues(client, projectId, f.id)).map((v) => ({ id: v.id, name: v.name })) }));
  const manual = schemas.find((s) => s.type === "manual");
  const manualId = manual?.workflow?.id ?? manual?.workflowId ?? null;
  return {
    owner: me,
    fields: withValues,
    workflows: workflows.map((w) => ({ id: w.id, name: w.name })),
    defaultWorkflowId: manualId !== null && workflows.some((w) => w.id === manualId) ? manualId : (workflows[0]?.id ?? null),
  };
}

export async function workflowStatuses(client: TestOpsClient, workflowId: number): Promise<Named[]> {
  const list = await client.all<Named>("/api/rs/status", { workflowId: String(workflowId) });
  return list.map((s) => ({ id: s.id, name: s.name }));
}

export interface FieldChoice {
  fieldId: number;
  /** Value names; each test case gets one of them at random. */
  values: string[];
}

export interface GeneratorOptions {
  projectId: number;
  count: number;
  fields: FieldChoice[];
  /** Each test case gets one of these at random. */
  tags: string[];
  workflowId: number;
  statusId: number;
  /** Adds the tag `generated:<run>` to every test case of the run. */
  runTag: boolean;
  threads: number;
  /** Repeats the same content; random when left out. */
  seed?: number;
}

export class GeneratorError extends Error {}

interface Plan {
  ownerName: string;
  ownerRoleId: number;
  fields: { field: ProjectField; values: { id?: number; name: string }[] }[];
  /** Default values of the fields not chosen: the request replaces all values of a test case. */
  defaults: { id: number; customField: { id: number } }[];
}

/** Checks the choices against the project and resolves names to ids. */
async function plan(client: TestOpsClient, o: GeneratorOptions): Promise<Plan> {
  const [ownerName, roles, fields] = await Promise.all([owner(client), client.all<Named>("/api/rs/role", {}).catch(() => [] as Named[]), projectFields(client, o.projectId)]);
  const byId = new Map(fields.map((f) => [f.id, f]));
  const chosen = await Promise.all(
    o.fields.map(async (c) => {
      const field = byId.get(c.fieldId);
      if (!field) throw new GeneratorError(`Custom field ${c.fieldId} is not in the project`);
      const existing = new Map((await fieldValues(client, o.projectId, field.id)).map((v) => [v.name.toLowerCase(), { id: v.id, name: v.name }]));
      const unknown = c.values.filter((v) => !existing.has(v.toLowerCase()));
      // A locked field takes only the values it has in the project.
      if (field.locked && unknown.length) throw new GeneratorError(`Custom field "${field.name}" is locked to its project values; not one of them: ${unknown.join(", ")}`);
      return { field, values: c.values.map((v) => existing.get(v.toLowerCase()) ?? { name: v }) };
    }),
  );
  const chosenIds = new Set(o.fields.map((c) => c.fieldId));
  const defaults = fields.filter((f) => !chosenIds.has(f.id) && f.defaultValueId !== null).map((f) => ({ id: f.defaultValueId!, customField: { id: f.id } }));
  // The Owner role; its id is -1 on instances where the list does not show it.
  const ownerRole = roles.find((r) => r.name.toLowerCase() === "owner");
  return { ownerName, ownerRoleId: ownerRole?.id ?? -1, fields: chosen, defaults };
}

/** The request body of one test case. */
export function testCaseBody(o: GeneratorOptions, p: Plan, rng: Rng, text: GeneratedContent, runTag: string | null) {
  const tags = [...(o.tags.length ? [pick(rng, o.tags)] : []), ...(runTag ? [runTag] : [])];
  const customFields = [
    ...p.fields.filter((f) => f.values.length).map(({ field, values }) => ({ ...pick(rng, values), customField: { id: field.id } })),
    ...p.defaults,
  ];
  return {
    projectId: o.projectId,
    name: text.name,
    automated: false,
    description: text.description,
    precondition: text.precondition,
    expectedResult: text.expectedResult,
    workflowId: o.workflowId,
    statusId: o.statusId,
    scenario: { steps: text.steps },
    tags: tags.map((name) => ({ name })),
    customFields,
    members: [{ name: p.ownerName, role: { id: p.ownerRoleId } }],
  };
}

export type SampleBody = ReturnType<typeof testCaseBody>;

/** A few test cases as they would be sent, without creating anything. */
export async function sample(client: TestOpsClient, o: GeneratorOptions, count = 3): Promise<SampleBody[]> {
  const p = await plan(client, o);
  const rng = random(o.seed);
  return Array.from({ length: count }, (_, i) => testCaseBody(o, p, rng, numbered(content(rng), i + 1, count), o.runTag ? "generated:<run>" : null));
}

/** Numbers the names so the test cases of a run are told apart. */
function numbered(text: GeneratedContent, n: number, total: number): GeneratedContent {
  return { ...text, name: `${text.name} #${String(n).padStart(String(total).length, "0")}` };
}

export interface GeneratorSummary {
  project: ApiProject;
  runTag: string | null;
  requested: number;
  created: number;
  failed: number;
}

/** Creates the test cases, one request each. A failed request is not repeated: it is looked up by the run tag first. */
export async function generate(shared: TestOpsClient, o: GeneratorOptions, ctx: JobContext): Promise<JobResult> {
  const client = shared.withParallel(o.threads);
  ctx.phase("Checking the project");
  const project = await client.get<ApiProject>(`/api/rs/project/${o.projectId}`);
  ctx.title(`${project.name}: ${o.count} manual test cases`);
  const p = await plan(client, o);
  const run = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  const runTag = o.runTag ? `generated:${run}` : null;
  if (runTag) ctx.log(`Every test case is tagged ${runTag}`);
  const rng = random(o.seed);
  const texts = Array.from({ length: o.count }, (_, i) => numbered(content(rng), i + 1, o.count));
  const bodies = texts.map((t) => testCaseBody(o, p, rng, t, runTag));
  const summary: GeneratorSummary = { project, runTag, requested: o.count, created: 0, failed: 0 };
  const report: { name: string; id: number | null; url: string | null; error: string | null }[] = [];
  ctx.summary(summary);

  // Created test cases of the run by name, read once after the first failure.
  let found: Map<string, number> | null = null;
  const lookUp = async (name: string): Promise<number | null> => {
    if (!runTag) return null;
    found ??= new Map((await client.all<Named>("/api/rs/testcase/__search", { projectId: String(o.projectId), rql: `tag = "${runTag}"` })).map((t) => [t.name, t.id]));
    return found.get(name) ?? null;
  };

  ctx.phase("Creating test cases", o.count);
  await mapLimit(bodies, o.threads, async (body) => {
    if (ctx.signal.aborted) throw new Error("Cancelled");
    let id: number | null = null;
    let error: string | null = null;
    try {
      id = (await client.post<{ id: number }>("/api/rs/testcase?v2=true", body))?.id ?? null;
      if (id === null) throw new Error("Allure TestOps did not return the created test case");
    } catch (e) {
      error = message(e);
      // The server may have created it anyway; looking it up avoids a duplicate on a rerun.
      found = null;
      id = await lookUp(body.name).catch(() => null);
      if (id !== null) {
        ctx.warn(`${body.name}: created, though Allure TestOps answered: ${error}`);
        error = null;
      } else {
        ctx.warn(`${body.name}: not created: ${error}`);
      }
    }
    summary[id !== null ? "created" : "failed"]++;
    report.push({ name: body.name, id, url: id !== null ? `${client.endpoint}/project/${o.projectId}/test-cases/${id}` : null, error });
    ctx.advance();
    ctx.summary(summary);
  });

  const name = `${safeFileName(`generated-test-cases-${project.name}`)}.json`;
  const path = join(ctx.dir, name);
  await writeFile(path, JSON.stringify({ project, runTag, options: o, testCases: report }, null, 2));
  ctx.log(`${summary.created} created, ${summary.failed} failed`);
  return { path, name, contentType: "application/json" };
}
