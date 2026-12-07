import { useEffect, useMemo, useState } from "react";
import { ExportOutlined } from "@ant-design/icons";
import { Alert, Button, Card, Input, InputNumber, Modal, Select, Space, Table, Tag, Typography } from "antd";
import { api, errorText, type Job, type Project, type TestCaseKeys, type TestKeyInput, type TestKeyPlan, type TestKeyRemoveSummary, type TestKeyScanSummary } from "./api";
import { JobList } from "./JobPanel";

const MAX_THREADS = 32;

function ScanJobSummary({ job, onShow }: { job: Job; onShow: (job: Job) => void }) {
  const s = job.summary as TestKeyScanSummary | null;
  if (!s) return null;
  return (
    <Space wrap>
      <Typography.Text>
        {s.project.name}: {s.read} of {s.matched} test cases read, {s.withKeys} with {s.keys} test keys
      </Typography.Text>
      {job.state === "done" && (
        <Button size="small" onClick={() => onShow(job)}>
          Show
        </Button>
      )}
    </Space>
  );
}

function RemoveJobSummary({ job }: { job: Job }) {
  const s = job.summary as TestKeyRemoveSummary | null;
  if (!s) return null;
  return (
    <Space wrap>
      <Typography.Text>{s.project.name}:</Typography.Text>
      <Tag color="green">
        cleared {s.removed} test cases, {s.keys} test keys
      </Tag>
      {s.skipped > 0 && <Tag color="orange">skipped {s.skipped}</Tag>}
      {s.failed > 0 && <Tag color="red">failed {s.failed}</Tag>}
    </Space>
  );
}

/** Asks to type the number of test cases, so that a removal is never a stray click. */
function ConfirmRemove({ count, keys, project, onCancel, onConfirm }: { count: number; keys: number; project: string; onCancel: () => void; onConfirm: () => void }) {
  const [typed, setTyped] = useState("");
  const ok = typed.trim() === String(count);
  return (
    <Modal open title="Remove the test keys?" okText={`Remove from ${count}`} okButtonProps={{ danger: true, disabled: !ok }} onOk={onConfirm} onCancel={onCancel}>
      <Space orientation="vertical" style={{ width: "100%" }}>
        <Typography.Paragraph>
          All test keys of {count} test cases of "{project}" are removed, {keys} keys as the dry run found them. Keys added since are removed too. This cannot be
          undone by the tool: the dry run files list what was there. This is done on behalf of the API token owner.
        </Typography.Paragraph>
        <Typography.Text>Type {count} to confirm:</Typography.Text>
        <Input autoFocus value={typed} onChange={(e) => setTyped(e.target.value)} onPressEnter={() => ok && onConfirm()} style={{ width: 160 }} />
      </Space>
    </Modal>
  );
}

export function TestKeysPage() {
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [endpoint, setEndpoint] = useState<string | null>(null);
  const [projectId, setProjectId] = useState<number | null>(null);
  const [aql, setAql] = useState("true");
  const [threads, setThreads] = useState(8);
  const [count, setCount] = useState<number | null>(null);
  const [busy, setBusy] = useState<"count" | "scan" | "plan" | "remove" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [scanAdded, setScanAdded] = useState<Job | null>(null);
  const [removeAdded, setRemoveAdded] = useState<Job | null>(null);
  const [plan, setPlan] = useState<{ jobId: string; plan: TestKeyPlan } | null>(null);
  const [selected, setSelected] = useState<number[]>([]);
  const [query, setQuery] = useState("");
  const [confirming, setConfirming] = useState(false);

  useEffect(() => {
    api.projects().then(setProjects, (e: unknown) => setError(errorText(e)));
    api.getConfig().then((c) => setEndpoint(c.endpoint), (e: unknown) => setError(errorText(e)));
  }, []);

  const input = useMemo((): TestKeyInput | null => (projectId ? { projectId, aql, threads } : null), [projectId, aql, threads]);
  useEffect(() => setCount(null), [input]);

  const run = async (what: "count" | "scan" | "plan" | "remove", fn: () => Promise<void>) => {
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

  const showPlan = (job: Job) =>
    run("plan", async () => {
      const p = await api.testKeyPlan(job.id);
      setPlan({ jobId: job.id, plan: p });
      setSelected(p.testCases.map((t) => t.id));
      setQuery("");
    });

  const rows = useMemo(() => {
    const all = plan?.plan.testCases ?? [];
    const q = query.trim().toLowerCase();
    return q ? all.filter((t) => t.name.toLowerCase().includes(q) || String(t.id) === q || t.keys.some((k) => k.name.toLowerCase().includes(q))) : all;
  }, [plan, query]);
  const chosenKeys = (plan?.plan.testCases ?? []).filter((t) => selected.includes(t.id)).reduce((n, t) => n + t.keys.length, 0);

  return (
    <Space orientation="vertical" size="large" style={{ width: "100%", maxWidth: 1200 }}>
      <div>
        <Typography.Title level={3} style={{ marginTop: 0 }}>
          Test keys cleanup
        </Typography.Title>
        <Typography.Paragraph type="secondary" style={{ maxWidth: 860 }}>
          Removes the test keys of the test cases of a project, all of them or those matching a filter. A dry run comes first: it reads the test keys of every
          test case and lists the test cases that have any, with their keys; the list can be downloaded. Then all test keys of the chosen test cases are
          removed.
        </Typography.Paragraph>
      </div>

      {error && <Alert type="error" showIcon closable onClose={() => setError(null)} title={error} />}

      <Card title="1. Test cases">
        <Space orientation="vertical" size="middle" style={{ width: "100%", maxWidth: 820 }}>
          <div>
            <Typography.Text strong>Project</Typography.Text>
            <Select<number>
              showSearch={{ optionFilterProp: "label" }}
              placeholder="Project"
              loading={!projects}
              value={projectId ?? undefined}
              onChange={setProjectId}
              options={(projects ?? []).map((p) => ({ value: p.id, label: `${p.name} (${p.id})` }))}
              style={{ width: "100%", marginTop: 4 }}
            />
            {projectId && endpoint && (
              <Typography.Link href={`${endpoint}/project/${projectId}/test-cases`} target="_blank" rel="noopener">
                <ExportOutlined /> Open the test cases of {projects?.find((p) => p.id === projectId)?.name ?? `project ${projectId}`} in Allure TestOps
              </Typography.Link>
            )}
          </div>
          <div>
            <Typography.Text strong>Test cases (AQL)</Typography.Text>
            <Input.TextArea value={aql} onChange={(e) => setAql(e.target.value)} autoSize={{ minRows: 1, maxRows: 4 }} placeholder="true" style={{ marginTop: 4, fontFamily: "monospace" }} />
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              <code>true</code> takes all test cases of the project; for example <code>automation = true</code> or <code>tag = "legacy"</code> narrows them.
            </Typography.Text>
          </div>
          <Space wrap>
            <Typography.Text strong>Threads</Typography.Text>
            <InputNumber min={1} max={MAX_THREADS} precision={0} value={threads} onChange={(v) => setThreads(v ?? 8)} style={{ width: 80 }} />
            <Typography.Text type="secondary">test cases read or changed at a time, 1 to {MAX_THREADS}; more is faster and loads Allure TestOps more</Typography.Text>
          </Space>
          <Space wrap>
            <Button onClick={() => input && run("count", async () => setCount((await api.testKeyCount(input)).count))} loading={busy === "count"} disabled={!input}>
              Count test cases
            </Button>
            <Button type="primary" onClick={() => input && run("scan", async () => setScanAdded(await api.testKeyScan(input)))} loading={busy === "scan"} disabled={!input}>
              Dry run
            </Button>
            <Typography.Text type="secondary">
              {!input ? "Choose the project" : count !== null ? `${count} test cases to read` : "The dry run reads the test keys, it removes nothing"}
            </Typography.Text>
          </Space>
        </Space>
      </Card>

      <JobList
        kind="test-keys-scan"
        added={scanAdded}
        summary={(job) => <ScanJobSummary job={job} onShow={showPlan} />}
        onFinished={(job) => {
          if (job.state === "done" && job.id === scanAdded?.id) showPlan(job);
        }}
      />

      {plan && (
        <Card
          title={`2. ${plan.plan.project.name}: test cases with test keys`}
          extra={<Input.Search allowClear placeholder="Name, ID or key" value={query} onChange={(e) => setQuery(e.target.value)} style={{ width: 240 }} />}
        >
          <Space orientation="vertical" style={{ width: "100%" }}>
            <Space wrap>
              <Button type="primary" danger onClick={() => setConfirming(true)} loading={busy === "remove"} disabled={selected.length === 0}>
                Remove test keys from {selected.length} test cases…
              </Button>
              <Button size="small" onClick={() => setSelected(plan.plan.testCases.map((t) => t.id))}>
                Select all
              </Button>
              <Button size="small" onClick={() => setSelected([])}>
                Select none
              </Button>
              <Typography.Text type="secondary">
                {plan.plan.matched} test cases read, {plan.plan.testCases.length} with test keys, {chosenKeys} keys chosen; unchecked ones keep theirs
              </Typography.Text>
            </Space>
            <Table<TestCaseKeys>
              size="small"
              rowKey="id"
              dataSource={rows}
              loading={busy === "plan"}
              pagination={{ pageSize: 50, showSizeChanger: true, pageSizeOptions: [50, 100, 500] }}
              locale={{ emptyText: "No test case has test keys" }}
              rowSelection={{ selectedRowKeys: selected, onChange: (keys) => setSelected(keys as number[]), preserveSelectedRowKeys: true }}
              columns={[
                {
                  title: "ID",
                  dataIndex: "id",
                  width: 90,
                  render: (id: number, t) => (
                    <a href={t.url} target="_blank" rel="noopener">
                      {id}
                    </a>
                  ),
                },
                { title: "Name", dataIndex: "name" },
                {
                  title: "Test keys",
                  render: (_, t) => (
                    <Space size={2} wrap>
                      {t.keys.map((k, i) => (
                        <Tag key={i} style={{ marginInlineEnd: 0 }} title={k.integration ?? undefined}>
                          {k.url ? (
                            <a href={k.url} target="_blank" rel="noopener">
                              {k.name}
                            </a>
                          ) : (
                            k.name
                          )}
                          {k.integration && <Typography.Text type="secondary"> · {k.integration}</Typography.Text>}
                        </Tag>
                      ))}
                    </Space>
                  ),
                },
              ]}
            />
          </Space>
        </Card>
      )}

      {confirming && plan && (
        <ConfirmRemove
          count={selected.length}
          keys={chosenKeys}
          project={plan.plan.project.name}
          onCancel={() => setConfirming(false)}
          onConfirm={() => {
            setConfirming(false);
            void run("remove", async () => setRemoveAdded(await api.testKeyRemove(plan.jobId, selected)));
          }}
        />
      )}

      <JobList kind="test-keys-remove" added={removeAdded} summary={(job) => <RemoveJobSummary job={job} />} />
    </Space>
  );
}
