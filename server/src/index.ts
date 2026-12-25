import express, { type NextFunction, type Request, type Response } from "express";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { getConfig, isConfigured, normalizeEndpoint, saveConfig, tokenFor, toPublic } from "./config.js";
import { cancelJob, deleteJob, getJob, jobFile, listJobs, removeOrphanedJobDirs, startJob } from "./jobs.js";
import { checkValues, deleteUnusedValues, fieldValues, projectFields, type ValueRef } from "./fieldValues/cleanup.js";
import { CleanupError, countLaunches, deleteLaunches, MAX_THREADS as MAX_CLEANUP_THREADS, PlanError as CleanupPlanError, readCleanupPlan, scanLaunches, type CleanupOptions } from "./launchCleanup.js";
import { DEFAULT_TAGS, generate, GeneratorError, generatorSetup, MAX_COUNT, MAX_THREADS as MAX_GENERATOR_THREADS, sample, workflowStatuses, type GeneratorOptions } from "./testCaseGenerator/run.js";
import { countTestCases, MAX_THREADS as MAX_TEST_KEY_THREADS, PlanError as TestKeyPlanError, readTestKeyPlan, removeTestKeys, scanTestKeys, TestKeyError, type TestKeyOptions } from "./testKeyCleanup.js";
import { deleteFields, FieldCleanupError, MAX_THREADS as MAX_FIELD_THREADS, PlanError as FieldPlanError, readFieldPlan, scanFields, type FieldCleanupOptions } from "./customFieldCleanup.js";
import { exportLaunchDocument, type LaunchDocumentOptions } from "./launchDocument/export.js";
import { STATUS_ORDER, type DocumentSections, type StatusKey } from "./launchDocument/render.js";
import { exportLaunchReport, type LaunchReportOptions } from "./launchReport/export.js";
import { applyTemplate, previewTemplate, TemplateError, type TemplateOptions, type TemplateTarget } from "./projectTemplate/run.js";
import { SECTION_KEYS, SECTIONS, type SectionKey } from "./projectTemplate/sections.js";
import { envValues, envVars, InvalidAqlError, isBadRequest, launchTags, listLaunches } from "./launches.js";
import { ATTRIBUTES, type AttributeKey } from "./testCaseRollback/plan.js";
import { applyRollback, MAX_THREADS, PlanError, readPlan, scanAql, scanRollback, type ScanOptions } from "./testCaseRollback/run.js";
import { parseHosts, REPORT_CSP, security } from "./security.js";
import { MAX_PARALLEL_REQUESTS, TestOpsClient, TestOpsError } from "./testops.js";

let client: TestOpsClient | null = null;

function currentClient(): TestOpsClient {
  const cfg = getConfig();
  if (!client || client.endpoint !== cfg.endpoint) client = new TestOpsClient(cfg.endpoint, cfg.token);
  return client;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function requireConfigured(): void {
  if (!isConfigured()) throw new HttpError(409, "Allure TestOps connection is not configured");
}

function parseConnection(body: Record<string, unknown>): { endpoint: string; token: string } {
  let endpoint: string;
  try {
    endpoint = normalizeEndpoint(String(body.endpoint ?? ""));
  } catch {
    throw new HttpError(400, "Invalid endpoint: expected a URL like https://testops.example.com");
  }
  const saved = getConfig();
  const token = tokenFor(endpoint, String(body.token ?? "").trim(), saved);
  if (!token) throw new HttpError(400, saved.token ? "Enter the API token again: the saved one is only used with the endpoint it was saved for" : "API token is required");
  return { endpoint, token };
}

async function probe(endpoint: string, token: string): Promise<number> {
  try {
    const page = await new TestOpsClient(endpoint, token).get<{ totalElements: number }>("/api/rs/project", { size: "1" });
    return page.totalElements;
  } catch (e) {
    throw new HttpError(502, `Cannot connect to Allure TestOps: ${e instanceof Error ? e.message : String(e)}`);
  }
}

function positiveInt(value: unknown, what: string): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0) throw new HttpError(400, `${what} must be a positive integer`);
  return n;
}

const app = express();
app.disable("x-powered-by");
app.use(security(parseHosts(process.env.ALLOWED_HOSTS)));
app.use(express.json());

app.get("/api/config", (_req, res) => {
  res.json(toPublic(getConfig()));
});

app.post("/api/config/test", async (req, res) => {
  const { endpoint, token } = parseConnection(req.body ?? {});
  res.json({ projects: await probe(endpoint, token) });
});

app.put("/api/config", async (req, res) => {
  const { endpoint, token } = parseConnection(req.body ?? {});
  const prev = getConfig();
  if (endpoint !== prev.endpoint || token !== prev.token) {
    await probe(endpoint, token);
    client = null;
  }
  saveConfig({ endpoint, token });
  res.json(toPublic(getConfig()));
});

app.get("/api/projects", async (_req, res) => {
  requireConfigured();
  res.json(await currentClient().projects());
});

/** Latest launches of a project, filtered by AQL and by part of the name or ID. */
app.get("/api/projects/:projectId/launches", async (req, res) => {
  requireConfigured();
  const projectId = positiveInt(req.params.projectId, "Project ID");
  const aql = String(req.query.aql ?? "");
  const q = String(req.query.q ?? "").trim();
  try {
    res.json(await listLaunches(currentClient(), projectId, aql, q));
  } catch (e) {
    if (e instanceof InvalidAqlError || isBadRequest(e)) throw new HttpError(400, e instanceof Error ? e.message : String(e));
    throw e;
  }
});

app.get("/api/projects/:projectId/launch-tags", async (req, res) => {
  requireConfigured();
  res.json(await launchTags(currentClient(), positiveInt(req.params.projectId, "Project ID"), String(req.query.q ?? "")));
});

app.get("/api/env-vars", async (req, res) => {
  requireConfigured();
  res.json(await envVars(currentClient(), String(req.query.q ?? "")));
});

app.get("/api/projects/:projectId/env-vars/:envVarId/values", async (req, res) => {
  requireConfigured();
  const projectId = positiveInt(req.params.projectId, "Project ID");
  const envVarId = positiveInt(req.params.envVarId, "Environment variable ID");
  res.json(await envValues(currentClient(), projectId, envVarId, String(req.query.q ?? "")));
});

const GROUP_BY = ["auto", "suites", "behaviors", "packages", "none"] as const;
const THEMES = ["auto", "light", "dark"] as const;

function parseLaunchReport(body: Record<string, unknown>): LaunchReportOptions {
  const groupBy = String(body.groupBy ?? "auto");
  const theme = String(body.theme ?? "auto");
  const maxAttachmentMb = Number(body.maxAttachmentMb ?? 0);
  if (!(GROUP_BY as readonly string[]).includes(groupBy)) throw new HttpError(400, `groupBy must be one of ${GROUP_BY.join(", ")}`);
  if (!(THEMES as readonly string[]).includes(theme)) throw new HttpError(400, `theme must be one of ${THEMES.join(", ")}`);
  if (!Number.isFinite(maxAttachmentMb) || maxAttachmentMb < 0) throw new HttpError(400, "maxAttachmentMb must be 0 or more");
  return {
    launchId: positiveInt(body.launchId, "Launch ID"),
    reportName: String(body.reportName ?? ""),
    includeAttachments: body.includeAttachments !== false,
    maxAttachmentMb,
    includeRetries: body.includeRetries !== false,
    groupBy: groupBy as LaunchReportOptions["groupBy"],
    theme: theme as LaunchReportOptions["theme"],
  };
}

app.post("/api/launch-report", (req, res) => {
  requireConfigured();
  const options = parseLaunchReport(req.body ?? {});
  const c = currentClient();
  res.status(202).json(startJob("launch-report", `Launch ${options.launchId}`, (ctx) => exportLaunchReport(c, options, ctx)));
});

function nonNegative(value: unknown, fallback: number, what: string): number {
  const n = value === undefined ? fallback : Number(value);
  if (!Number.isFinite(n) || n < 0) throw new HttpError(400, `${what} must be 0 or more`);
  return n;
}

/** All sections unless switched off one by one. */
function parseSections(value: unknown): DocumentSections {
  const v = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  return { scenario: v.scenario !== false, customFields: v.customFields !== false, environment: v.environment !== false, attachments: v.attachments !== false };
}

function parseLaunchDocument(body: Record<string, unknown>): LaunchDocumentOptions {
  const statuses = Array.isArray(body.statuses) ? body.statuses.map(String) : [];
  const unknown = statuses.filter((s) => !(STATUS_ORDER as string[]).includes(s));
  if (unknown.length) throw new HttpError(400, `Unknown statuses: ${unknown.join(", ")}`);
  return {
    launchId: positiveInt(body.launchId, "Launch ID"),
    statuses: statuses as StatusKey[],
    includeRetries: body.includeRetries === true,
    embedAttachments: body.embedAttachments !== false,
    maxAttachmentMb: nonNegative(body.maxAttachmentMb, 2, "maxAttachmentMb"),
    maxTotalAttachmentMb: nonNegative(body.maxTotalAttachmentMb, 200, "maxTotalAttachmentMb"),
    pdf: body.pdf !== false,
    sections: parseSections(body.sections),
  };
}

app.post("/api/launch-document", (req, res) => {
  requireConfigured();
  const options = parseLaunchDocument(req.body ?? {});
  const c = currentClient();
  res.status(202).json(startJob("launch-document", `Launch ${options.launchId}`, (ctx) => exportLaunchDocument(c, options, ctx)));
});

function parseTemplate(body: Record<string, unknown>): TemplateOptions {
  const t = (body.target && typeof body.target === "object" ? body.target : {}) as Record<string, unknown>;
  let target: TemplateTarget;
  if (t.mode === "existing") {
    target = { mode: "existing", projectId: positiveInt(t.projectId, "Target project ID") };
  } else if (t.mode === "new") {
    const name = String(t.name ?? "").trim();
    const abbr = String(t.abbr ?? "").trim();
    if (!name || name.length > 255) throw new HttpError(400, "The new project needs a name of up to 255 characters");
    if (abbr.length > 2) throw new HttpError(400, "The abbreviation is 1 or 2 characters");
    target = { mode: "new", name, abbr, description: String(t.description ?? ""), isPublic: t.isPublic === true };
  } else {
    throw new HttpError(400, 'target.mode must be "new" or "existing"');
  }
  const sections = Array.isArray(body.sections) ? body.sections.map(String) : [];
  const unknown = sections.filter((k) => !(SECTION_KEYS as readonly string[]).includes(k));
  if (unknown.length) throw new HttpError(400, `Unknown sections: ${unknown.join(", ")}`);
  if (sections.length === 0) throw new HttpError(400, "Choose at least one section to copy");
  return { sourceProjectId: positiveInt(body.sourceProjectId, "Source project ID"), target, sections: sections as SectionKey[] };
}

app.get("/api/project-template/sections", (_req, res) => {
  res.json(SECTIONS.map((s) => ({ key: s.key, label: s.label, description: s.description })));
});

app.post("/api/project-template/preview", async (req, res) => {
  requireConfigured();
  try {
    res.json(await previewTemplate(currentClient(), parseTemplate(req.body ?? {})));
  } catch (e) {
    if (e instanceof TemplateError) throw new HttpError(400, e.message);
    throw e;
  }
});

app.post("/api/project-template", (req, res) => {
  requireConfigured();
  const options = parseTemplate(req.body ?? {});
  if (options.target.mode === "existing" && options.target.projectId === options.sourceProjectId) throw new HttpError(400, "The source and the target are the same project");
  const c = currentClient();
  res.status(202).json(startJob("project-template", `Project ${options.sourceProjectId} as a template`, (ctx) => applyTemplate(c, options, ctx)));
});

function parseValueRefs(body: Record<string, unknown>): { projectId: number; values: ValueRef[] } {
  const projectId = positiveInt(body.projectId, "Project ID");
  const values = (Array.isArray(body.values) ? body.values : []).map((v: Record<string, unknown>) => ({
    fieldId: Number(v?.fieldId),
    valueId: positiveInt(v?.valueId, "Value ID"),
  }));
  // Built-in fields have negative ids.
  if (values.some((v) => !Number.isSafeInteger(v.fieldId))) throw new HttpError(400, "Field ID must be an integer");
  if (values.length === 0) throw new HttpError(400, "Choose at least one value");
  return { projectId, values };
}

app.get("/api/projects/:projectId/custom-fields", async (req, res) => {
  requireConfigured();
  res.json(await projectFields(currentClient(), positiveInt(req.params.projectId, "Project ID")));
});

app.get("/api/projects/:projectId/custom-fields/:fieldId/values", async (req, res) => {
  requireConfigured();
  const fieldId = Number(req.params.fieldId);
  if (!Number.isSafeInteger(fieldId)) throw new HttpError(400, "Field ID must be an integer");
  res.json(await fieldValues(currentClient(), positiveInt(req.params.projectId, "Project ID"), fieldId));
});

app.post("/api/field-values/check", async (req, res) => {
  requireConfigured();
  const { projectId, values } = parseValueRefs(req.body ?? {});
  res.json(await checkValues(currentClient(), projectId, values));
});

app.post("/api/field-values/delete", (req, res) => {
  requireConfigured();
  const options = parseValueRefs(req.body ?? {});
  const c = currentClient();
  res.status(202).json(startJob("field-values", `Project ${options.projectId}: unused custom field values`, (ctx) => deleteUnusedValues(c, options, ctx)));
});

function threads(value: unknown): number {
  if (value === undefined || value === null || value === "") return MAX_PARALLEL_REQUESTS;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1 || n > MAX_THREADS) throw new HttpError(400, `Threads must be a whole number from 1 to ${MAX_THREADS}`);
  return n;
}

function parseScan(body: Record<string, unknown>): ScanOptions {
  const after = Number(body.after);
  if (!Number.isSafeInteger(after) || after <= 0) throw new HttpError(400, "Choose the date and time to roll back to");
  if (after > Date.now()) throw new HttpError(400, "The date to roll back to is in the future");
  const attributes = (Array.isArray(body.attributes) ? body.attributes : ATTRIBUTES).map(String);
  const unknown = attributes.filter((a) => !(ATTRIBUTES as string[]).includes(a));
  if (unknown.length) throw new HttpError(400, `Unknown attributes: ${unknown.join(", ")}`);
  if (attributes.length === 0) throw new HttpError(400, "Choose at least one attribute to roll back");
  return {
    projectId: positiveInt(body.projectId, "Project ID"),
    aql: String(body.aql ?? "").trim() || "true",
    after,
    attributes: attributes as AttributeKey[],
    onlyModified: body.onlyModified === true,
    threads: threads(body.threads),
  };
}

app.post("/api/testcase-rollback/count", async (req, res) => {
  requireConfigured();
  const o = parseScan(req.body ?? {});
  const check = await currentClient().get<{ valid: boolean; count?: number }>("/api/rs/testcase/query/validate", { projectId: String(o.projectId), rql: scanAql(o) });
  if (!check.valid) throw new HttpError(400, "Allure TestOps does not accept this AQL filter");
  res.json({ count: check.count ?? 0 });
});

app.post("/api/testcase-rollback/scan", (req, res) => {
  requireConfigured();
  const options = parseScan(req.body ?? {});
  const c = currentClient();
  res.status(202).json(startJob("testcase-rollback-scan", `Project ${options.projectId}: changes to roll back`, (ctx) => scanRollback(c, options, ctx)));
});

app.get("/api/testcase-rollback/plan/:jobId", async (req, res) => {
  try {
    res.json(await readPlan(req.params.jobId));
  } catch (e) {
    if (e instanceof PlanError) throw new HttpError(404, e.message);
    throw e;
  }
});

app.post("/api/testcase-rollback", async (req, res) => {
  requireConfigured();
  const body = (req.body ?? {}) as Record<string, unknown>;
  const planJobId = String(body.planJobId ?? "");
  const testCaseIds = (Array.isArray(body.testCaseIds) ? body.testCaseIds : []).map((v) => positiveInt(v, "Test case ID"));
  if (testCaseIds.length === 0) throw new HttpError(400, "Choose at least one test case to roll back");
  let plan;
  try {
    plan = await readPlan(planJobId);
  } catch (e) {
    if (e instanceof PlanError) throw new HttpError(404, e.message);
    throw e;
  }
  const c = currentClient();
  res.status(202).json(startJob("testcase-rollback", `Rollback of ${testCaseIds.length} test cases`, (ctx) => applyRollback(c, plan, testCaseIds, ctx)));
});

function parseCleanup(body: Record<string, unknown>): CleanupOptions {
  const keepDays = Number(body.keepDays);
  if (!Number.isSafeInteger(keepDays) || keepDays < 0 || keepDays > 36500) throw new HttpError(400, "Days to keep must be a whole number from 0");
  const threads = body.threads === undefined || body.threads === null || body.threads === "" ? MAX_PARALLEL_REQUESTS : Number(body.threads);
  if (!Number.isSafeInteger(threads) || threads < 1 || threads > MAX_CLEANUP_THREADS) throw new HttpError(400, `Threads must be a whole number from 1 to ${MAX_CLEANUP_THREADS}`);
  return {
    projectId: positiveInt(body.projectId, "Project ID"),
    keepDays,
    aql: String(body.aql ?? "").trim() || "true",
    onlyClosed: body.onlyClosed !== false,
    threads,
  };
}

async function cleanupPlan(jobId: string) {
  try {
    return await readCleanupPlan(jobId);
  } catch (e) {
    if (e instanceof CleanupPlanError) throw new HttpError(404, e.message);
    throw e;
  }
}

app.post("/api/launch-cleanup/count", async (req, res) => {
  requireConfigured();
  try {
    res.json({ count: await countLaunches(currentClient(), parseCleanup(req.body ?? {})) });
  } catch (e) {
    if (e instanceof CleanupError) throw new HttpError(400, e.message);
    throw e;
  }
});

app.post("/api/launch-cleanup/scan", (req, res) => {
  requireConfigured();
  const options = parseCleanup(req.body ?? {});
  const c = currentClient();
  res.status(202).json(startJob("launch-cleanup-scan", `Project ${options.projectId}: launches older than ${options.keepDays} days`, (ctx) => scanLaunches(c, options, ctx)));
});

app.get("/api/launch-cleanup/plan/:jobId", async (req, res) => {
  res.json(await cleanupPlan(req.params.jobId));
});

app.post("/api/launch-cleanup", async (req, res) => {
  requireConfigured();
  const body = (req.body ?? {}) as Record<string, unknown>;
  const launchIds = (Array.isArray(body.launchIds) ? body.launchIds : []).map((v) => positiveInt(v, "Launch ID"));
  if (launchIds.length === 0) throw new HttpError(400, "Choose at least one launch to delete");
  const plan = await cleanupPlan(String(body.planJobId ?? ""));
  const c = currentClient();
  res.status(202).json(startJob("launch-cleanup", `Deleting ${launchIds.length} launches`, (ctx) => deleteLaunches(c, plan, launchIds, ctx)));
});

/** System workflows, statuses and similar entities of Allure TestOps have negative ids. */
function entityId(value: unknown, what: string): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n === 0) throw new HttpError(400, `${what} must be a non-zero integer`);
  return n;
}

function parseGenerator(body: Record<string, unknown>): GeneratorOptions {
  const count = Number(body.count);
  if (!Number.isSafeInteger(count) || count < 1 || count > MAX_COUNT) throw new HttpError(400, `The number of test cases must be a whole number from 1 to ${MAX_COUNT}`);
  const threads = body.threads === undefined || body.threads === null || body.threads === "" ? 4 : Number(body.threads);
  if (!Number.isSafeInteger(threads) || threads < 1 || threads > MAX_GENERATOR_THREADS) throw new HttpError(400, `Threads must be a whole number from 1 to ${MAX_GENERATOR_THREADS}`);
  const list = (v: unknown) => (Array.isArray(v) ? v : []).map((x) => String(x).trim()).filter(Boolean);
  const fields = (Array.isArray(body.fields) ? body.fields : []).map((f: Record<string, unknown>) => {
    const fieldId = Number(f?.fieldId);
    // Built-in fields have negative ids.
    if (!Number.isSafeInteger(fieldId)) throw new HttpError(400, "Choose the custom field of every row");
    return { fieldId, values: [...new Set(list(f?.values))] };
  });
  const empty = fields.filter((f) => f.values.length === 0);
  if (empty.length) throw new HttpError(400, "Every chosen custom field needs at least one value");
  if (new Set(fields.map((f) => f.fieldId)).size !== fields.length) throw new HttpError(400, "A custom field is chosen twice");
  const seed = body.seed === undefined || body.seed === null ? undefined : Number(body.seed);
  return {
    projectId: positiveInt(body.projectId, "Project ID"),
    count,
    fields,
    tags: body.tags === undefined ? DEFAULT_TAGS : list(body.tags),
    workflowId: entityId(body.workflowId, "Workflow ID"),
    statusId: entityId(body.statusId, "Status ID"),
    runTag: body.runTag !== false,
    threads,
    seed: Number.isSafeInteger(seed) ? seed : undefined,
  };
}

app.get("/api/projects/:projectId/generator-setup", async (req, res) => {
  requireConfigured();
  res.json(await generatorSetup(currentClient(), positiveInt(req.params.projectId, "Project ID")));
});

app.get("/api/workflows/:workflowId/statuses", async (req, res) => {
  requireConfigured();
  res.json(await workflowStatuses(currentClient(), entityId(req.params.workflowId, "Workflow ID")));
});

app.post("/api/testcase-generator/sample", async (req, res) => {
  requireConfigured();
  try {
    res.json(await sample(currentClient(), parseGenerator(req.body ?? {})));
  } catch (e) {
    if (e instanceof GeneratorError) throw new HttpError(400, e.message);
    throw e;
  }
});

app.post("/api/testcase-generator", (req, res) => {
  requireConfigured();
  const options = parseGenerator(req.body ?? {});
  const c = currentClient();
  res.status(202).json(startJob("testcase-generator", `Project ${options.projectId}: ${options.count} manual test cases`, (ctx) => generate(c, options, ctx)));
});

function parseTestKeys(body: Record<string, unknown>): TestKeyOptions {
  const threads = body.threads === undefined || body.threads === null || body.threads === "" ? MAX_PARALLEL_REQUESTS : Number(body.threads);
  if (!Number.isSafeInteger(threads) || threads < 1 || threads > MAX_TEST_KEY_THREADS) throw new HttpError(400, `Threads must be a whole number from 1 to ${MAX_TEST_KEY_THREADS}`);
  return { projectId: positiveInt(body.projectId, "Project ID"), aql: String(body.aql ?? "").trim() || "true", threads };
}

async function testKeyPlan(jobId: string) {
  try {
    return await readTestKeyPlan(jobId);
  } catch (e) {
    if (e instanceof TestKeyPlanError) throw new HttpError(404, e.message);
    throw e;
  }
}

app.post("/api/test-keys/count", async (req, res) => {
  requireConfigured();
  try {
    res.json({ count: await countTestCases(currentClient(), parseTestKeys(req.body ?? {})) });
  } catch (e) {
    if (e instanceof TestKeyError) throw new HttpError(400, e.message);
    throw e;
  }
});

app.post("/api/test-keys/scan", (req, res) => {
  requireConfigured();
  const options = parseTestKeys(req.body ?? {});
  const c = currentClient();
  res.status(202).json(startJob("test-keys-scan", `Project ${options.projectId}: test keys`, (ctx) => scanTestKeys(c, options, ctx)));
});

app.get("/api/test-keys/plan/:jobId", async (req, res) => {
  res.json(await testKeyPlan(req.params.jobId));
});

app.post("/api/test-keys/remove", async (req, res) => {
  requireConfigured();
  const body = (req.body ?? {}) as Record<string, unknown>;
  const testCaseIds = (Array.isArray(body.testCaseIds) ? body.testCaseIds : []).map((v) => positiveInt(v, "Test case ID"));
  if (testCaseIds.length === 0) throw new HttpError(400, "Choose at least one test case");
  const plan = await testKeyPlan(String(body.planJobId ?? ""));
  const c = currentClient();
  res.status(202).json(startJob("test-keys-remove", `Removing test keys of ${testCaseIds.length} test cases`, (ctx) => removeTestKeys(c, plan, testCaseIds, ctx)));
});

function parseFieldCleanup(body: Record<string, unknown>): FieldCleanupOptions {
  const threads = body.threads === undefined || body.threads === null || body.threads === "" ? 4 : Number(body.threads);
  if (!Number.isSafeInteger(threads) || threads < 1 || threads > MAX_FIELD_THREADS) throw new HttpError(400, `Threads must be a whole number from 1 to ${MAX_FIELD_THREADS}`);
  const mode = body.mode === undefined ? "unused" : body.mode;
  if (mode !== "unused" && mode !== "archived") throw new HttpError(400, 'mode must be "unused" or "archived"');
  return { mode, threads };
}

async function fieldPlan(jobId: string) {
  try {
    return await readFieldPlan(jobId);
  } catch (e) {
    if (e instanceof FieldPlanError) throw new HttpError(404, e.message);
    throw e;
  }
}

app.post("/api/custom-fields/scan", (req, res) => {
  requireConfigured();
  const options = parseFieldCleanup(req.body ?? {});
  const c = currentClient();
  res.status(202).json(
    startJob("custom-fields-scan", options.mode === "archived" ? "Archived custom fields" : "Unused custom fields", async (ctx) => {
      try {
        return await scanFields(c, options, ctx);
      } catch (e) {
        if (e instanceof FieldCleanupError) throw new Error(e.message);
        throw e;
      }
    }),
  );
});

app.get("/api/custom-fields/plan/:jobId", async (req, res) => {
  res.json(await fieldPlan(req.params.jobId));
});

app.post("/api/custom-fields/delete", async (req, res) => {
  requireConfigured();
  const body = (req.body ?? {}) as Record<string, unknown>;
  const fieldIds = (Array.isArray(body.fieldIds) ? body.fieldIds : []).map((v) => {
    const n = Number(v);
    if (!Number.isSafeInteger(n) || n <= 0) throw new HttpError(400, "Only custom fields with positive IDs can be deleted; system fields cannot");
    return n;
  });
  if (fieldIds.length === 0) throw new HttpError(400, "Choose at least one custom field");
  const plan = await fieldPlan(String(body.planJobId ?? ""));
  const c = currentClient();
  res.status(202).json(startJob("custom-fields-delete", `Deleting ${fieldIds.length} custom fields`, (ctx) => deleteFields(c, plan, fieldIds, ctx)));
});

app.get("/api/jobs", (req, res) => {
  res.json(listJobs(req.query.kind ? String(req.query.kind) : undefined));
});

app.get("/api/jobs/:id", (req, res) => {
  const job = getJob(req.params.id);
  if (!job) throw new HttpError(404, "Job not found");
  res.json(job);
});

app.get(["/api/jobs/:id/file", "/api/jobs/:id/files/:index"], (req, res) => {
  const index = req.params.index === undefined ? 0 : Number(req.params.index);
  const file = Number.isSafeInteger(index) ? jobFile(String(req.params.id), index) : null;
  if (!file) throw new HttpError(404, "The job has no file to download");
  // `inline` opens the file in the browser instead of saving it.
  if (req.query.inline === "true") res.set("Content-Security-Policy", REPORT_CSP).type(file.contentType).sendFile(file.path);
  else res.download(file.path, file.name);
});

app.post("/api/jobs/:id/cancel", (req, res) => {
  if (!cancelJob(req.params.id)) throw new HttpError(409, "The job is not running");
  res.json(getJob(req.params.id));
});

app.delete("/api/jobs/:id", (req, res) => {
  if (!deleteJob(req.params.id)) throw new HttpError(404, "Job not found");
  res.status(204).end();
});

app.get("/api/health", (_req, res) => {
  res.json({ status: "ok" });
});

app.use("/api", (_req, _res, next) => next(new HttpError(404, "Not found")));

const webRoot = process.env.WEB_DIR ?? join(process.cwd(), "web", "dist");
if (existsSync(webRoot)) {
  app.use(express.static(webRoot));
  app.get("/{*path}", (_req, res) => res.sendFile(join(webRoot, "index.html")));
}

app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof HttpError) {
    res.status(err.status).json({ error: err.message });
  } else if (err instanceof TestOpsError) {
    res.status(502).json({ error: err.message });
  } else {
    console.error(err);
    res.status(500).json({ error: err instanceof Error ? err.message : "Internal error" });
  }
});

await removeOrphanedJobDirs();

const port = Number(process.env.PORT ?? 8080);
app.listen(port, () => {
  console.log(`Allure TestOps aux utils listening on :${port}`);
});
