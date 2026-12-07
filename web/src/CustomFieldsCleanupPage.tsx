import { useEffect, useMemo, useState } from "react";
import { ExportOutlined } from "@ant-design/icons";
import { Alert, Button, Card, Input, InputNumber, Modal, Segmented, Space, Table, Tag, Typography } from "antd";
import dayjs from "dayjs";
import { api, errorText, type CleanupField, type FieldCleanupMode, type FieldCleanupPlan, type FieldDeleteSummary, type FieldScanSummary, type Job } from "./api";
import { JobList } from "./JobPanel";

const MAX_THREADS = 16;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const REASON_COLOR: Record<CleanupField["reason"], string> = {
  "no values and no projects": "default",
  "no projects": "orange",
  "no values": "blue",
  archived: "purple",
};

function ScanJobSummary({ job, onShow }: { job: Job; onShow: (job: Job) => void }) {
  const s = job.summary as FieldScanSummary | null;
  if (!s) return null;
  return (
    <Space wrap>
      <Typography.Text>
        {s.read} of {s.total} custom fields read, {s.candidates} to delete
      </Typography.Text>
      {job.state === "done" && (
        <Button size="small" onClick={() => onShow(job)}>
          Show
        </Button>
      )}
    </Space>
  );
}

function DeleteJobSummary({ job }: { job: Job }) {
  const s = job.summary as FieldDeleteSummary | null;
  if (!s) return null;
  return (
    <Space wrap>
      <Tag color="green">deleted {s.deleted}</Tag>
      {s.unlinked > 0 && <Tag color="blue">removed from {s.unlinked} projects</Tag>}
      {s.skipped > 0 && <Tag color="orange">skipped {s.skipped}</Tag>}
      {s.failed > 0 && <Tag color="red">failed {s.failed}</Tag>}
    </Space>
  );
}

/** Asks to type the number of fields, so that a deletion is never a stray click. */
function ConfirmDelete({ fields, onCancel, onConfirm }: { fields: CleanupField[]; onCancel: () => void; onConfirm: () => void }) {
  const [typed, setTyped] = useState("");
  const count = fields.length;
  const ok = typed.trim() === String(count);
  const unlink = fields.filter((f) => f.projects.length);
  const withValues = fields.filter((f) => f.values > 0);
  return (
    <Modal open title="Delete the custom fields?" okText={`Delete ${count}`} okButtonProps={{ danger: true, disabled: !ok }} onOk={onConfirm} onCancel={onCancel}>
      <Space orientation="vertical" style={{ width: "100%" }}>
        <Typography.Paragraph>
          {count} custom fields are deleted from Allure TestOps for good. This cannot be undone. This is done on behalf of the API token owner, who must be an
          administrator.
        </Typography.Paragraph>
        {unlink.length > 0 && (
          <Alert
            type="warning"
            showIcon
            title={`${plural(unlink.length, "field is", "fields are")} first removed from ${plural(unlink.reduce((n, f) => n + f.projects.length, 0), "project")}; a project where test cases or a tree use the field keeps it, and that field is not deleted.`}
          />
        )}
        {withValues.length > 0 && <Alert type="warning" showIcon title={`${plural(withValues.length, "field has", "fields have")} values; the values go with the field.`} />}
        <Typography.Text>Type {count} to confirm:</Typography.Text>
        <Input autoFocus value={typed} onChange={(e) => setTyped(e.target.value)} onPressEnter={() => ok && onConfirm()} style={{ width: 160 }} />
      </Space>
    </Modal>
  );
}

export function CustomFieldsCleanupPage() {
  const [endpoint, setEndpoint] = useState<string | null>(null);
  const [mode, setMode] = useState<FieldCleanupMode>("unused");
  const [threads, setThreads] = useState(4);
  const [busy, setBusy] = useState<"scan" | "plan" | "delete" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [scanAdded, setScanAdded] = useState<Job | null>(null);
  const [deleteAdded, setDeleteAdded] = useState<Job | null>(null);
  const [plan, setPlan] = useState<{ jobId: string; plan: FieldCleanupPlan } | null>(null);
  const [selected, setSelected] = useState<number[]>([]);
  const [query, setQuery] = useState("");
  const [confirming, setConfirming] = useState(false);

  useEffect(() => {
    api.getConfig().then((c) => setEndpoint(c.endpoint), (e: unknown) => setError(errorText(e)));
  }, []);

  const run = async (what: "scan" | "plan" | "delete", fn: () => Promise<void>) => {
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
      const p = await api.fieldCleanupPlan(job.id);
      setPlan({ jobId: job.id, plan: p });
      setSelected(p.fields.map((f) => f.id));
      setQuery("");
    });

  const rows = useMemo(() => {
    const all = plan?.plan.fields ?? [];
    const q = query.trim().toLowerCase();
    return q ? all.filter((f) => f.name.toLowerCase().includes(q) || String(f.id) === q) : all;
  }, [plan, query]);
  const chosen = (plan?.plan.fields ?? []).filter((f) => selected.includes(f.id));
  const archivedPlan = plan?.plan.options.mode === "archived";

  return (
    <Space orientation="vertical" size="large" style={{ width: "100%", maxWidth: 1200 }}>
      <div>
        <Typography.Title level={3} style={{ marginTop: 0 }}>
          Custom fields cleanup
        </Typography.Title>
        <Typography.Paragraph type="secondary" style={{ maxWidth: 860 }}>
          Deletes custom fields of the Allure TestOps instance, the ones on the Custom fields admin page. <b>Unused</b> finds the fields that have no values or
          are used in no project. <b>Archived</b> finds the fields deleted on the admin page, which are only archived there, to delete them for good. A dry run
          lists them first. Needs an API token of an administrator.
        </Typography.Paragraph>
        {endpoint && (
          <Typography.Link href={`${endpoint}/admin/custom-fields`} target="_blank" rel="noopener">
            <ExportOutlined /> Open the custom fields in Allure TestOps
          </Typography.Link>
        )}
      </div>

      {error && <Alert type="error" showIcon closable onClose={() => setError(null)} title={error} />}

      <Card title="1. Custom fields to delete">
        <Space orientation="vertical" size="middle" style={{ width: "100%", maxWidth: 820 }}>
          <Segmented<FieldCleanupMode>
            value={mode}
            onChange={setMode}
            options={[
              { value: "unused", label: "Unused: no values or no projects" },
              { value: "archived", label: "Archived: deleted on the admin page" },
            ]}
          />
          <Typography.Text type="secondary">
            {mode === "unused"
              ? "A field without projects is deleted with its values. A field without values is first removed from its projects; a project whose tree uses the field keeps it. Archived fields are not looked at here."
              : "Every archived field is listed. It is removed from its projects first, then deleted; a project whose test cases or tree use the field keeps it. The list comes from the request the admin page makes, which is not in the API documentation and may change with a new version of Allure TestOps."}
          </Typography.Text>
          <Space wrap>
            <Typography.Text strong>Threads</Typography.Text>
            <InputNumber min={1} max={MAX_THREADS} precision={0} value={threads} onChange={(v) => setThreads(v ?? 4)} style={{ width: 80 }} />
            <Typography.Text type="secondary">custom fields read or deleted at a time, 1 to {MAX_THREADS}</Typography.Text>
          </Space>
          <Space wrap>
            <Button type="primary" onClick={() => run("scan", async () => setScanAdded(await api.fieldCleanupScan(mode, threads)))} loading={busy === "scan"}>
              Dry run
            </Button>
            <Typography.Text type="secondary">The dry run reads the fields, it deletes nothing</Typography.Text>
          </Space>
        </Space>
      </Card>

      <JobList
        kind="custom-fields-scan"
        added={scanAdded}
        summary={(job) => <ScanJobSummary job={job} onShow={showPlan} />}
        onFinished={(job) => {
          if (job.state === "done" && job.id === scanAdded?.id) showPlan(job);
        }}
      />

      {plan && (
        <Card
          title={`2. ${archivedPlan ? "Archived custom fields" : "Unused custom fields"}`}
          extra={<Input.Search allowClear placeholder="Name or ID" value={query} onChange={(e) => setQuery(e.target.value)} style={{ width: 240 }} />}
        >
          <Space orientation="vertical" style={{ width: "100%" }}>
            {plan.plan.system.length > 0 && <Alert type="info" showIcon title={`System fields cannot be deleted and are left out: ${plan.plan.system.join(", ")}`} />}
            <Space wrap>
              <Button type="primary" danger onClick={() => setConfirming(true)} loading={busy === "delete"} disabled={selected.length === 0}>
                Delete {selected.length} custom fields…
              </Button>
              <Button size="small" onClick={() => setSelected(plan.plan.fields.map((f) => f.id))}>
                Select all
              </Button>
              <Button size="small" onClick={() => setSelected([])}>
                Select none
              </Button>
              <Typography.Text type="secondary">
                {plan.plan.total} custom fields read, {plan.plan.fields.length} found; unchecked ones stay
              </Typography.Text>
            </Space>
            <Table<CleanupField>
              size="small"
              rowKey="id"
              dataSource={rows}
              loading={busy === "plan"}
              pagination={{ pageSize: 50, showSizeChanger: true, pageSizeOptions: [50, 100, 500] }}
              locale={{ emptyText: "No custom fields to delete" }}
              rowSelection={{ selectedRowKeys: selected, onChange: (keys) => setSelected(keys as number[]), preserveSelectedRowKeys: true }}
              columns={[
                { title: "ID", dataIndex: "id", width: 90 },
                { title: "Name", dataIndex: "name", sorter: (a, b) => a.name.localeCompare(b.name) },
                ...(archivedPlan ? [] : [{ title: "Why", width: 190, render: (_: unknown, f: CleanupField) => <Tag color={REASON_COLOR[f.reason]}>{f.reason}</Tag> }]),
                { title: "Values", dataIndex: "values", width: 90, align: "right", sorter: (a, b) => a.values - b.values },
                {
                  title: "Projects",
                  render: (_, f) =>
                    f.projects.length ? (
                      <Space size={2} wrap>
                        {f.projects.map((p) => (
                          <Tag key={p.id} style={{ marginInlineEnd: 0 }}>
                            {p.name}
                          </Tag>
                        ))}
                      </Space>
                    ) : (
                      <Typography.Text type="secondary">none</Typography.Text>
                    ),
                },
                ...(archivedPlan
                  ? [
                      {
                        title: "Archived",
                        width: 200,
                        render: (_: unknown, f: CleanupField) => (
                          <Typography.Text type="secondary">
                            {f.archivedAt ? dayjs(f.archivedAt).format("YYYY-MM-DD HH:mm") : ""} {f.archivedBy ?? ""}
                          </Typography.Text>
                        ),
                      },
                    ]
                  : []),
              ]}
            />
          </Space>
        </Card>
      )}

      {confirming && plan && (
        <ConfirmDelete
          fields={chosen}
          onCancel={() => setConfirming(false)}
          onConfirm={() => {
            setConfirming(false);
            void run("delete", async () => setDeleteAdded(await api.fieldCleanupDelete(plan.jobId, selected)));
          }}
        />
      )}

      <JobList kind="custom-fields-delete" added={deleteAdded} summary={(job) => <DeleteJobSummary job={job} />} />
    </Space>
  );
}
