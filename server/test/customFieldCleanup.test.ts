import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { JobContext } from "../src/jobs.js";
import { deleteFields, scanFields, type FieldDeleteSummary, type FieldPlan } from "../src/customFieldCleanup.js";
import { useMock } from "./mock.js";

const client = useMock();
let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "custom-fields-"));
});

afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function context(): JobContext & { warnings: string[]; last: () => FieldDeleteSummary } {
  const warnings: string[] = [];
  let summary: unknown = null;
  return {
    dir,
    signal: new AbortController().signal,
    warnings,
    last: () => summary as FieldDeleteSummary,
    title: () => {},
    summary: (s) => (summary = structuredClone(s)),
    phase: () => {},
    advance: () => {},
    log: () => {},
    warn: (l) => warnings.push(l),
  };
}

async function scan(mode: "unused" | "archived" = "unused"): Promise<{ plan: FieldPlan; csv: string }> {
  const [json, table] = await scanFields(client(), { mode, threads: 3 }, context());
  return { plan: JSON.parse(readFileSync(json.path, "utf8")) as FieldPlan, csv: readFileSync(table.path, "utf8") };
}

const reasons = (plan: FieldPlan) => Object.fromEntries(plan.fields.map((f) => [f.name, f.reason]));
const field = (plan: FieldPlan, name: string) => plan.fields.find((f) => f.name === name)!;

describe("custom field cleanup", () => {
  it("finds the fields without values or without projects", async () => {
    const { plan, csv } = await scan();
    expect(reasons(plan)).toEqual({
      Epic: "no values",
      Feature: "no values",
      Story: "no values",
      Suite: "no values",
      "Empty linked": "no values",
      "Parent Suite": "no values and no projects",
      "Sub Suite": "no values and no projects",
      "Legacy field": "no values and no projects",
      "Old browser": "no projects",
    });
    // Fields with values used in projects stay; an archived field is not listed; a system field cannot be deleted.
    expect(plan.fields.map((f) => f.name)).not.toContain("Priority");
    expect(plan.fields.map((f) => f.name)).not.toContain("Archived thing");
    expect(plan.system).toEqual(["Severity"]);
    expect(field(plan, "Old browser").values).toBe(2);
    expect(field(plan, "Empty linked").projects.map((p) => p.name)).toEqual(["Mobile App"]);
    expect(csv.split("\n")[0]).toBe("id,name,reason,values,projects,project names");
    expect(csv.trim().split("\n")).toHaveLength(1 + plan.fields.length);
  });

  it("deletes the chosen fields, removing a field without values from its projects first", async () => {
    const { plan } = await scan();
    const ids = ["Legacy field", "Old browser", "Empty linked", "Story"].map((n) => field(plan, n).id);
    const ctx = context();
    await deleteFields(client(), plan, ids, ctx);
    // Story is in the Features tree of the projects that use it: it cannot leave them.
    expect(ctx.warnings).toEqual([expect.stringMatching(/Story: failed, still used in .*custom-field\.in-use\.tree/)]);
    expect(ctx.last()).toMatchObject({ deleted: 3, skipped: 0, failed: 1, unlinked: 1 });

    const left = await scan();
    const names = left.plan.fields.map((f) => f.name);
    for (const gone of ["Legacy field", "Old browser", "Empty linked"]) expect(names).not.toContain(gone);
    expect(names).toContain("Story");
  });

  it("lists the archived fields and deletes them for good, out of their projects first", async () => {
    const { plan } = await scan("archived");
    expect(reasons(plan)).toEqual({ "Archived linked": "archived", "Archived thing": "archived" });
    expect(field(plan, "Archived thing")).toMatchObject({ values: 1, projects: [], archivedBy: "admin" });
    expect(field(plan, "Archived linked").projects.map((p) => p.name)).toEqual(["Mobile App"]);
    const ctx = context();
    await deleteFields(client(), plan, plan.fields.map((f) => f.id), ctx);
    expect(ctx.warnings).toEqual([]);
    expect(ctx.last()).toMatchObject({ deleted: 2, skipped: 0, failed: 0, unlinked: 1 });
    expect((await scan("archived")).plan.fields).toEqual([]);
  });

  it("skips a field that got values and projects since the dry run", async () => {
    const { plan } = await scan();
    const epic = field(plan, "Epic");
    // A test case of project 1 gets an Epic value meanwhile.
    await client().post("/api/rs/testcase?v2=true", {
      projectId: 1,
      name: "Has an epic",
      workflowId: 11,
      statusId: 1,
      customFields: [{ name: "Payments", customField: { id: epic.id } }],
    });
    const ctx = context();
    await deleteFields(client(), plan, [epic.id], ctx);
    expect(ctx.last()).toMatchObject({ deleted: 0, skipped: 1 });
    expect(ctx.warnings[0]).toMatch(/Epic: skipped, has 1 values and is used in \d+ projects now/);
  });
});
