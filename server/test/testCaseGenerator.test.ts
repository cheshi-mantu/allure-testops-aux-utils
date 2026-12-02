import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { JobContext } from "../src/jobs.js";
import { content, random } from "../src/testCaseGenerator/content.js";
import { generate, generatorSetup, sample, workflowStatuses, type GeneratorOptions, type GeneratorSetup, type GeneratorSummary } from "../src/testCaseGenerator/run.js";
import { useMock } from "./mock.js";

const client = useMock();
let dir: string;
let setup: GeneratorSetup;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "testcase-generator-"));
  setup = await generatorSetup(client(), 1);
});

afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function context(): JobContext & { warnings: string[]; last: () => GeneratorSummary } {
  const warnings: string[] = [];
  let summary: unknown = null;
  return {
    dir,
    signal: new AbortController().signal,
    warnings,
    last: () => summary as GeneratorSummary,
    title: () => {},
    summary: (s) => (summary = structuredClone(s)),
    phase: () => {},
    advance: () => {},
    log: () => {},
    warn: (l) => warnings.push(l),
  };
}

const field = (name: string) => setup.fields.find((f) => f.name === name)!;

async function options(o: Partial<GeneratorOptions> = {}): Promise<GeneratorOptions> {
  const workflowId = setup.defaultWorkflowId!;
  const [status] = await workflowStatuses(client(), workflowId);
  return {
    projectId: 1,
    count: 10,
    fields: [
      { fieldId: field("Team").id, values: ["Checkout squad", "Search squad"] },
      { fieldId: field("Component").id, values: ["Cart-svc", "Mobile app"] },
    ],
    tags: ["regress", "smoke", "ready"],
    workflowId,
    statusId: status.id,
    runTag: true,
    threads: 3,
    seed: 42,
    ...o,
  };
}

type MockCase = {
  id: number;
  name: string;
  automated: boolean;
  description: string | null;
  precondition: string | null;
  expectedResult: string | null;
  scenario: { steps: unknown[] } | null;
  workflowId: number;
  statusId: number;
};

describe("test case generator", () => {
  it("writes readable random content, the same for the same seed", () => {
    const a = content(random(7));
    expect(content(random(7))).toEqual(a);
    expect(a.name).toMatch(/^\w+: .+/);
    expect(a.steps.length).toBeGreaterThanOrEqual(2);
    expect(a.precondition).toMatch(/^- /);
  });

  it("offers the fields with their values, the workflows and the token owner", () => {
    expect(setup.owner).toBe("mock");
    expect(field("Team")).toMatchObject({ locked: true });
    expect(field("Team").values.map((v) => v.name).sort()).toEqual(["Checkout squad", "Legacy squad", "Search squad"]);
    // The workflow of manual test cases in the project is the default.
    expect(setup.workflows.find((w) => w.id === setup.defaultWorkflowId)?.name).toBe("Strict review");
  });

  it("shows samples as they would be sent", async () => {
    const [body] = await sample(client(), await options());
    expect(body).toMatchObject({ projectId: 1, automated: false, members: [{ name: "mock" }] });
    // The Owner role of the instance.
    const roles = await client().all<{ id: number; name: string }>("/api/rs/role", {});
    expect(body.members[0].role.id).toBe(roles.find((r) => r.name === "Owner")?.id);
    expect(body.tags.map((t) => t.name)).toEqual([expect.stringMatching(/^(regress|smoke|ready)$/), "generated:<run>"]);
    const values = body.customFields.map((v) => ("name" in v ? v.name : v.id));
    expect(body.customFields.some((v) => v.customField.id === field("Team").id)).toBe(true);
    // A field not chosen keeps its default value: the request replaces all values of a test case.
    expect(body.customFields).toContainEqual({ id: field("Priority").defaultValueId, customField: { id: field("Priority").id } });
    expect(values.length).toBe(3);
    expect(body.scenario.steps.length).toBeGreaterThanOrEqual(2);
  });

  it("refuses a value a locked field does not have", async () => {
    await expect(sample(client(), await options({ fields: [{ fieldId: field("Team").id, values: ["Unknown squad"] }] }))).rejects.toThrow(/locked/);
  });

  it("creates the test cases and finds the one created despite a server error", async () => {
    const ctx = context();
    const file = await generate(client(), await options(), ctx);
    const summary = ctx.last();
    expect(summary).toMatchObject({ requested: 10, created: 10, failed: 0 });
    // The mock answers every 7th creation with 500 after creating it.
    expect(ctx.warnings).toEqual([expect.stringContaining("created, though Allure TestOps answered")]);

    const found = await client().all<{ id: number; name: string }>("/api/rs/testcase/__search", { projectId: "1", rql: `tag = "${summary.runTag}"` });
    expect(found).toHaveLength(10);
    expect(new Set(found.map((t) => t.name)).size).toBe(10);
    const report = JSON.parse(readFileSync(file.path, "utf8")) as { testCases: { id: number }[] };
    expect(report.testCases.map((t) => t.id).sort()).toEqual(found.map((t) => t.id).sort());

    const { testCases } = await client().get<{ testCases: MockCase[] }>("/mock/testcases");
    const created = testCases.filter((t) => found.some((f) => f.id === t.id));
    const o = await options();
    for (const t of created) {
      expect(t).toMatchObject({ automated: false, workflowId: o.workflowId, statusId: o.statusId });
      expect(t.description && t.precondition && t.expectedResult).toBeTruthy();
      expect(t.scenario?.steps.length).toBeGreaterThanOrEqual(2);
    }
    const overview = await client().get<{ tags: { name: string }[]; customFields: { name: string; customField: { name: string } }[]; members: { name: string }[] }>(
      `/api/rs/testcase/${found[0].id}/overview`,
    );
    expect(overview.members.map((m) => m.name)).toEqual(["mock"]);
    const tags = overview.tags.map((t) => t.name);
    expect(tags).toHaveLength(2);
    expect(tags).toContain(summary.runTag);
    expect(tags.some((t) => ["ready", "regress", "smoke"].includes(t))).toBe(true);
    const byField = Object.fromEntries(overview.customFields.map((v) => [v.customField.name, v.name]));
    expect(["Checkout squad", "Search squad"]).toContain(byField.Team);
    expect(["Cart-svc", "Mobile app"]).toContain(byField.Component);
    expect(byField.Priority).toBe("Medium");
  });

  it("takes a system workflow and status, which have negative ids", async () => {
    const system = setup.workflows.find((w) => w.id < 0)!;
    const [status] = await workflowStatuses(client(), system.id);
    expect(status.id).toBeLessThan(0);
    const [body] = await sample(client(), await options({ workflowId: system.id, statusId: status.id }));
    expect(body).toMatchObject({ workflowId: system.id, statusId: status.id });
  });

  it("counts a failure without the run tag: nothing to look the test case up by", async () => {
    // The 14th creation of the mock answers 500; 10 are done, so the 4th of these fails.
    const ctx = context();
    await generate(client(), await options({ count: 5, runTag: false, threads: 1 }), ctx);
    expect(ctx.last()).toMatchObject({ runTag: null, created: 4, failed: 1 });
  });
});
