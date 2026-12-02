import { useEffect, useMemo, useState } from "react";
import { DeleteOutlined, ExportOutlined, PlusOutlined } from "@ant-design/icons";
import { Alert, Button, Card, Checkbox, Collapse, InputNumber, Modal, Select, Space, Tag, Typography } from "antd";
import { api, errorText, type GeneratedSample, type GeneratorInput, type GeneratorSetup, type GeneratorSummary, type IdName, type Job, type Project } from "./api";
import { JobList } from "./JobPanel";

const MAX_COUNT = 10_000;
const MAX_THREADS = 100;
const DEFAULT_TAGS = ["regress", "smoke", "ready", "sanity", "critical"];

interface FieldRow {
  key: number;
  fieldId: number | null;
  values: string[];
}

function GeneratorJobSummary({ job }: { job: Job }) {
  const s = job.summary as GeneratorSummary | null;
  if (!s) return null;
  return (
    <Space wrap>
      <Typography.Text>{s.project.name}:</Typography.Text>
      <Tag color="green">
        created {s.created} of {s.requested}
      </Tag>
      {s.failed > 0 && <Tag color="red">failed {s.failed}</Tag>}
      {s.runTag && (
        <Typography.Text type="secondary">
          tag <Typography.Text code>{s.runTag}</Typography.Text>
        </Typography.Text>
      )}
    </Space>
  );
}

function Sample({ s, fieldName, valueName }: { s: GeneratedSample; fieldName: (id: number) => string; valueName: (fieldId: number, id?: number) => string | undefined }) {
  return (
    <Space orientation="vertical" size={4} style={{ width: "100%" }}>
      <Typography.Text strong>{s.name}</Typography.Text>
      <Typography.Paragraph style={{ marginBottom: 0, whiteSpace: "pre-wrap" }}>{s.description}</Typography.Paragraph>
      <Typography.Text type="secondary">Precondition</Typography.Text>
      <Typography.Paragraph style={{ marginBottom: 0, whiteSpace: "pre-wrap" }}>{s.precondition}</Typography.Paragraph>
      <Typography.Text type="secondary">Scenario</Typography.Text>
      <ol style={{ margin: 0, paddingInlineStart: 20 }}>
        {s.scenario.steps.map((step, i) => (
          <li key={i}>
            {step.body}
            {step.expectedResultSteps?.map((e, j) => (
              <Typography.Text key={j} type="secondary">
                {" "}
                → {e.body}
              </Typography.Text>
            ))}
          </li>
        ))}
      </ol>
      <Typography.Text type="secondary">Expected result</Typography.Text>
      <Typography.Text>{s.expectedResult}</Typography.Text>
      <Space size={4} wrap>
        {s.tags.map((t) => (
          <Tag key={t.name}>{t.name}</Tag>
        ))}
        {s.customFields.map((v, i) => (
          <Tag key={i} color="blue">
            {fieldName(v.customField.id)}: {v.name ?? valueName(v.customField.id, v.id) ?? "default value"}
          </Tag>
        ))}
        {s.members.map((m) => (
          <Tag key={m.name} color="purple">
            Owner: {m.name}
          </Tag>
        ))}
      </Space>
    </Space>
  );
}

export function TestCaseGeneratorPage() {
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [endpoint, setEndpoint] = useState<string | null>(null);
  const [projectId, setProjectId] = useState<number | null>(null);
  const [setup, setSetup] = useState<GeneratorSetup | null>(null);
  const [count, setCount] = useState(10);
  const [rows, setRows] = useState<FieldRow[]>([]);
  const [nextKey, setNextKey] = useState(1);
  const [tags, setTags] = useState<string[]>(DEFAULT_TAGS);
  const [workflowId, setWorkflowId] = useState<number | null>(null);
  const [statuses, setStatuses] = useState<IdName[] | null>(null);
  const [statusId, setStatusId] = useState<number | null>(null);
  const [runTag, setRunTag] = useState(true);
  const [threads, setThreads] = useState(4);
  const [samples, setSamples] = useState<GeneratedSample[] | null>(null);
  const [busy, setBusy] = useState<"sample" | "start" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [added, setAdded] = useState<Job | null>(null);

  useEffect(() => {
    api.projects().then(setProjects, (e: unknown) => setError(errorText(e)));
    api.getConfig().then((c) => setEndpoint(c.endpoint), (e: unknown) => setError(errorText(e)));
  }, []);

  useEffect(() => {
    setSetup(null);
    setRows([]);
    setWorkflowId(null);
    if (!projectId) return;
    api.generatorSetup(projectId).then(
      (s) => {
        setSetup(s);
        setWorkflowId(s.defaultWorkflowId);
      },
      (e: unknown) => setError(errorText(e)),
    );
  }, [projectId]);

  useEffect(() => {
    setStatuses(null);
    setStatusId(null);
    if (!workflowId) return;
    api.workflowStatuses(workflowId).then(
      (list) => {
        setStatuses(list);
        setStatusId(list[0]?.id ?? null);
      },
      (e: unknown) => setError(errorText(e)),
    );
  }, [workflowId]);

  const input = useMemo((): GeneratorInput | null => {
    if (!projectId || !workflowId || !statusId) return null;
    if (rows.some((r) => !r.fieldId || r.values.length === 0)) return null;
    return { projectId, count, fields: rows.map((r) => ({ fieldId: r.fieldId!, values: r.values })), tags, workflowId, statusId, runTag, threads };
  }, [projectId, count, rows, tags, workflowId, statusId, runTag, threads]);

  useEffect(() => setSamples(null), [input]);

  const fieldById = (id: number | null) => setup?.fields.find((f) => f.id === id);
  const updateRow = (key: number, patch: Partial<FieldRow>) => setRows((list) => list.map((r) => (r.key === key ? { ...r, ...patch } : r)));

  const run = async (what: "sample" | "start", fn: () => Promise<void>) => {
    setBusy(what);
    try {
      await fn();
      setError(null);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  };

  const start = () => {
    if (!input || !setup) return;
    const project = projects?.find((p) => p.id === input.projectId);
    Modal.confirm({
      title: "Create the test cases?",
      content: `${input.count} manual test cases with random content are created in "${project?.name}", owned by ${setup.owner}. This is done on behalf of the API token owner.${
        input.runTag ? " Each of them gets a tag of this run, to find them later." : ""
      }`,
      okText: `Create ${input.count}`,
      onOk: () => run("start", async () => setAdded(await api.startGenerator(input))),
    });
  };

  const hint = !projectId
    ? "Choose the project"
    : !setup
      ? "Reading the project"
      : !workflowId || !statusId
        ? "Choose the workflow and the status"
        : rows.some((r) => !r.fieldId || r.values.length === 0)
          ? "Every custom field row needs a field and at least one value"
          : `${count} test cases`;

  return (
    <Space orientation="vertical" size="large" style={{ width: "100%", maxWidth: 1200 }}>
      <div>
        <Typography.Title level={3} style={{ marginTop: 0 }}>
          Test case generator
        </Typography.Title>
        <Typography.Paragraph type="secondary" style={{ maxWidth: 860 }}>
          Creates manual test cases with random content for testing Allure TestOps: name, description, precondition, scenario with expected results,
          expected result, one random tag, custom field values picked at random from the lists below, the chosen workflow and status. The API token owner
          becomes the owner of every test case.
        </Typography.Paragraph>
      </div>

      {error && <Alert type="error" showIcon closable onClose={() => setError(null)} title={error} />}

      <Card title="1. Project and number">
        <Space orientation="vertical" size="middle" style={{ width: "100%", maxWidth: 720 }}>
          <div>
            <Select<number>
              showSearch={{ optionFilterProp: "label" }}
              placeholder="Project"
              loading={!projects}
              value={projectId ?? undefined}
              onChange={setProjectId}
              options={(projects ?? []).map((p) => ({ value: p.id, label: `${p.name} (${p.id})` }))}
              style={{ width: "100%" }}
            />
            {projectId && endpoint && (
              <Typography.Link href={`${endpoint}/project/${projectId}/test-cases`} target="_blank" rel="noopener">
                <ExportOutlined /> Open the test cases of {projects?.find((p) => p.id === projectId)?.name ?? `project ${projectId}`} in Allure TestOps
              </Typography.Link>
            )}
          </div>
          <Space wrap>
            <Typography.Text strong>Test cases to create</Typography.Text>
            <InputNumber min={1} max={MAX_COUNT} precision={0} value={count} onChange={(v) => setCount(v ?? 1)} style={{ width: 120 }} />
            <Typography.Text type="secondary">up to {MAX_COUNT}</Typography.Text>
          </Space>
          {setup && (
            <Typography.Text>
              Owner of the test cases: <Typography.Text strong>{setup.owner}</Typography.Text> <Typography.Text type="secondary">(the API token owner)</Typography.Text>
            </Typography.Text>
          )}
        </Space>
      </Card>

      {setup && (
        <Card
          title="2. Custom fields"
          extra={
            <Button
              size="small"
              icon={<PlusOutlined />}
              onClick={() => {
                setRows((list) => [...list, { key: nextKey, fieldId: null, values: [] }]);
                setNextKey((k) => k + 1);
              }}
              disabled={rows.length >= setup.fields.length}
            >
              Add custom field
            </Button>
          }
        >
          <Space orientation="vertical" style={{ width: "100%" }}>
            {rows.length === 0 && (
              <Typography.Text type="secondary">No custom fields: the test cases get only the default values of the project. Add a field to give them values.</Typography.Text>
            )}
            {rows.map((r, i) => {
              const f = fieldById(r.fieldId);
              const used = new Set(rows.filter((x) => x.key !== r.key).map((x) => x.fieldId));
              return (
                <div key={r.key} style={{ display: "flex", gap: 8, alignItems: "flex-start" }}>
                  <Typography.Text style={{ width: 24, flex: "none", paddingTop: 5 }}>{i + 1}.</Typography.Text>
                  <Select<number>
                    showSearch={{ optionFilterProp: "label" }}
                    placeholder="Custom field"
                    value={r.fieldId ?? undefined}
                    onChange={(fieldId) => updateRow(r.key, { fieldId, values: [] })}
                    options={setup.fields.filter((x) => !used.has(x.id)).map((x) => ({ value: x.id, label: x.locked ? `${x.name} (locked)` : x.name }))}
                    style={{ width: 240, flex: "none" }}
                  />
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <Select<string[]>
                      mode={f?.locked ? "multiple" : "tags"}
                      tokenSeparators={[","]}
                      placeholder={f ? (f.locked ? "Values of the project" : "Values, separated by commas") : "Choose the field first"}
                      disabled={!f}
                      value={r.values}
                      onChange={(values) => updateRow(r.key, { values: values.map((v) => v.trim()).filter(Boolean) })}
                      options={(f?.values ?? []).map((v) => ({ value: v.name, label: v.name }))}
                      style={{ width: "100%" }}
                    />
                    {f?.locked && (
                      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                        The field is locked: only its values in the project can be used.
                      </Typography.Text>
                    )}
                  </div>
                  <Button icon={<DeleteOutlined />} title="Remove the field" onClick={() => setRows((list) => list.filter((x) => x.key !== r.key))} />
                </div>
              );
            })}
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              Each test case gets one value of each field, picked at random. New values are created in the project. Fields not listed keep their default values.
            </Typography.Text>
          </Space>
        </Card>
      )}

      {setup && (
        <Card title="3. Tags, workflow and status">
          <Space orientation="vertical" size="middle" style={{ width: "100%", maxWidth: 720 }}>
            <div>
              <Typography.Text strong>Tags</Typography.Text>
              <Typography.Text type="secondary"> each test case gets one of them at random</Typography.Text>
              <Select<string[]> mode="tags" tokenSeparators={[","]} value={tags} onChange={setTags} style={{ width: "100%", marginTop: 4 }} placeholder="No tags" />
            </div>
            <Space wrap>
              <Typography.Text strong>Workflow</Typography.Text>
              <Select<number>
                showSearch={{ optionFilterProp: "label" }}
                value={workflowId ?? undefined}
                onChange={setWorkflowId}
                options={setup.workflows.map((w) => ({ value: w.id, label: w.id === setup.defaultWorkflowId ? `${w.name} (manual test cases of the project)` : w.name }))}
                style={{ width: 320 }}
              />
              <Typography.Text strong>Status</Typography.Text>
              <Select<number>
                loading={workflowId !== null && !statuses}
                value={statusId ?? undefined}
                onChange={setStatusId}
                options={(statuses ?? []).map((s) => ({ value: s.id, label: s.name }))}
                style={{ width: 200 }}
              />
            </Space>
            <Checkbox checked={runTag} onChange={(e) => setRunTag(e.target.checked)}>
              Tag the test cases with the run <Typography.Text type="secondary">(generated:&lt;date-time&gt;; finds a test case created despite a server error, and helps to remove them later)</Typography.Text>
            </Checkbox>
            <Space wrap>
              <Typography.Text strong>Threads</Typography.Text>
              <InputNumber min={1} max={MAX_THREADS} precision={0} value={threads} onChange={(v) => setThreads(v ?? 1)} style={{ width: 90 }} />
              <Typography.Text type="secondary">test cases created at a time, 1 to {MAX_THREADS}; more is faster and loads Allure TestOps more</Typography.Text>
            </Space>
          </Space>
        </Card>
      )}

      <Card title="4. Generate">
        <Space orientation="vertical" style={{ width: "100%" }}>
          <Space wrap>
            <Button onClick={() => input && run("sample", async () => setSamples(await api.generatorSample(input)))} loading={busy === "sample"} disabled={!input}>
              Show samples
            </Button>
            <Button type="primary" onClick={start} loading={busy === "start"} disabled={!input}>
              Create test cases
            </Button>
            <Typography.Text type="secondary">{hint}</Typography.Text>
          </Space>
          {samples && (
            <Collapse
              defaultActiveKey={[0]}
              items={samples.map((s, i) => ({ key: i, label: s.name, children: (
                  <Sample s={s} fieldName={(id) => fieldById(id)?.name ?? `field ${id}`} valueName={(fid, id) => fieldById(fid)?.values.find((v) => v.id === id)?.name} />
                ),
              }))}
            />
          )}
        </Space>
      </Card>

      <JobList kind="testcase-generator" added={added} summary={(job) => <GeneratorJobSummary job={job} />} />
    </Space>
  );
}
