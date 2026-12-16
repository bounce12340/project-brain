import { lazy, Suspense, useEffect, useRef, useState, type FormEvent } from "react";
import { useLocation } from "react-router-dom";
import { api, patchBody } from "../api";
import { AGENT_TEXT } from "../agents-i18n";
import { AGENT_GUIDE } from "../agents-guide";
import { Empty, ErrorBox, Loading, Markdown, PageHeader } from "../components/UI";
import { useLang } from "../i18n/LangContext";

const RichMarkdown = lazy(() => import("../components/RichMarkdown"));

export interface AgentConnection {
  id: string; name: string; kind: string; delivery: "webhook" | "mailbox"; project_id: string | null; project_name: string | null; enabled: boolean;
  personal: boolean; is_mine: boolean; can_dispatch: boolean;
  endpoint: string | null; auth_header_name: string | null; has_auth_header: boolean; created_by_name: string | null; can_manage: boolean;
}
interface AgentList { connections: AgentConnection[]; can_create_company_wide: boolean; manageable_projects: Array<{ id: string; name: string }>; configured: boolean }

/** Agent 平台管理頁：建立、啟用／停用、重設簽章金鑰、刪除 agent 連結，並附對接說明。 */
export function AgentsPage() {
  const { lang } = useLang();
  const text = AGENT_TEXT[lang];
  const [data, setData] = useState<AgentList | null>(null);
  // 從任務上的「對接教學」連結（/agents#guide）進來時，直接展開教學並捲過去。
  const guideRef = useRef<HTMLDetailsElement>(null);
  const location = useLocation();
  useEffect(() => {
    if (location.hash !== "#guide" || !guideRef.current) return;
    guideRef.current.open = true;
    guideRef.current.scrollIntoView({ block: "start" });
  }, [location.hash, data]);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState<AgentConnection | "new" | null>(null);
  const [secret, setSecret] = useState("");
  const [copied, setCopied] = useState(false);
  const load = () => api<AgentList>("/agents").then(setData).catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)));
  useEffect(() => { void load(); }, []);

  const run = async (action: () => Promise<unknown>) => {
    setError("");
    try { await action(); await load(); } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  };
  const toggle = (item: AgentConnection) => run(() => api(`/agents/${item.id}`, patchBody({ enabled: !item.enabled })));
  const rotate = (item: AgentConnection) => window.confirm(text.rotateConfirm) && run(async () => { const result = await api<{ signing_secret: string }>(`/agents/${item.id}`, patchBody({ rotate_signing_secret: true })); setSecret(result.signing_secret); });
  const remove = (item: AgentConnection) => window.confirm(text.removeConfirm.replace("{name}", item.name)) && run(() => api(`/agents/${item.id}`, { method: "DELETE" }));
  const canCreate = Boolean(data && data.configured && (data.can_create_company_wide || data.manageable_projects.length));

  if (!data && !error) return <Loading />;
  return <div className="space-y-5">
    <PageHeader title={text.title} description={text.description} actions={canCreate ? <button className="btn" onClick={() => setEditing("new")}>{text.newAgent}</button> : undefined} />
    {error && <ErrorBox message={error} />}
    {data && !data.configured && <div className="rounded-card border border-warn bg-void p-4 text-sm text-warn">{text.notConfigured}</div>}
    {secret && <section className="panel border-gold-dim">
      <h2 className="font-bold">{text.secretTitle}</h2>
      <p className="mt-1 text-sm text-star-dim">{text.secretHint}</p>
      <div className="mt-3 flex flex-wrap items-center gap-2"><code className="min-w-0 flex-1 break-all rounded-control bg-void p-2 text-xs">{secret}</code>
        <button className="btn-secondary" onClick={() => { void navigator.clipboard?.writeText(secret); setCopied(true); }}>{copied ? text.copied : text.copy}</button>
        <button className="btn" onClick={() => { setSecret(""); setCopied(false); }}>{text.close}</button></div>
    </section>}
    {data && <section className="space-y-3">{data.connections.map((item) => <article className="panel" key={item.id}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="font-bold">{item.name}</h2>
          <p className="mt-1 break-all text-xs text-star-dim">{item.delivery === "mailbox" ? text.deliveryMailbox : item.endpoint}</p>
          <div className="mt-2 flex flex-wrap gap-2 text-xs">
            <span className={`badge ${item.enabled ? "border-ok text-ok" : ""}`}>{item.enabled ? text.enabled : text.disabled}</span>
            <span className="badge">{item.project_id ? `${text.projectOnly}：${item.project_name ?? ""}` : text.companyWide}</span>
            {item.delivery === "mailbox" && <span className="badge">{text.mailboxBadge}</span>}
            {item.personal && <span className="badge border-gold-dim">{text.personalBadge}{item.is_mine ? "" : `：${item.created_by_name ?? ""}`}</span>}
            {item.has_auth_header && <span className="badge">{text.hasAuth}{item.auth_header_name ? `（${item.auth_header_name}）` : ""}</span>}
            {item.created_by_name && <span className="badge">{text.createdBy}：{item.created_by_name}</span>}
          </div>
        </div>
        {item.can_manage && <div className="flex flex-wrap gap-2">
          <button className="btn-secondary" onClick={() => setEditing(item)}>{text.edit}</button>
          <button className="btn-secondary" onClick={() => void toggle(item)}>{item.enabled ? text.disable : text.enable}</button>
          {item.delivery !== "mailbox" && <button className="btn-secondary" onClick={() => void rotate(item)}>{text.rotate}</button>}
          <button className="btn-danger" onClick={() => void remove(item)}>{text.remove}</button>
        </div>}
      </div>
    </article>)}{data.connections.length === 0 && <Empty>{text.empty}</Empty>}</section>}
    <section className="panel">
      <h2 className="font-bold">{text.protocolTitle}</h2>
      <div className="mt-3 text-star-dim"><Suspense fallback={<Markdown content={text.protocol.join("\n\n")} className="space-y-2 text-sm leading-6" />}><RichMarkdown content={text.protocol.map((line) => `- ${line}`).join("\n")} className="space-y-2 text-sm leading-6" /></Suspense></div>
    </section>
    <details className="panel" id="guide" ref={guideRef}>
      <summary className="cursor-pointer font-bold">{AGENT_GUIDE[lang].title}</summary>
      <p className="mt-2 text-sm text-star-dim">{AGENT_GUIDE[lang].summary}</p>
      <div className="mt-4 min-w-0 overflow-x-auto"><Suspense fallback={<Markdown content={AGENT_GUIDE[lang].body} className="space-y-2 text-sm leading-6" />}><RichMarkdown content={AGENT_GUIDE[lang].body} className="space-y-3 text-sm leading-6" /></Suspense></div>
    </details>
    {editing && data && <AgentForm item={editing === "new" ? null : editing} data={data} onClose={() => setEditing(null)} onSaved={async (signingSecret) => { setEditing(null); if (signingSecret) { setSecret(signingSecret); setCopied(false); } await load(); }} />}
  </div>;
}

function AgentForm({ item, data, onClose, onSaved }: { item: AgentConnection | null; data: AgentList; onClose(): void; onSaved(secret?: string): Promise<void> }) {
  const { lang } = useLang();
  const text = AGENT_TEXT[lang];
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [delivery, setDelivery] = useState<"webhook" | "mailbox">(item?.delivery ?? "webhook");
  const mailbox = delivery === "mailbox";
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = Object.fromEntries(new FormData(event.currentTarget)) as Record<string, string>;
    const body: Record<string, unknown> = mailbox ? { name: form.name } : { name: form.name, endpoint: form.endpoint, auth_header_name: form.auth_header_name.trim() || null };
    if (!item) body.delivery = delivery;
    if (!item || item.is_mine) body.personal = form.personal === "on";
    if (!mailbox && form.auth_header_value) body.auth_header_value = form.auth_header_value;
    if (!item) body.project_id = form.scope || null;
    setBusy(true); setError("");
    try {
      const result = item ? await api<{ signing_secret?: string }>(`/agents/${item.id}`, patchBody(body)) : await api<{ signing_secret: string }>("/agents", { method: "POST", body: JSON.stringify(body) });
      await onSaved(result.signing_secret);
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); } finally { setBusy(false); }
  };
  return <div className="fixed inset-0 z-50 flex justify-end bg-void/80" onMouseDown={onClose}>
    <aside className="panel h-full w-full max-w-xl overflow-y-auto rounded-r-none p-6 shadow-2xl" role="dialog" aria-modal="true" onMouseDown={(event) => event.stopPropagation()}>
      <header className="mb-5 flex items-center justify-between"><h2 className="text-xl font-bold">{item ? item.name : text.newAgent}</h2><button className="btn-secondary" onClick={onClose}>{text.cancel}</button></header>
      {error && <ErrorBox message={error} />}
      <form className="space-y-4" onSubmit={(event) => void submit(event)}>
        <div><label className="label" htmlFor="agent-name">{text.name}</label><input id="agent-name" className="w-full" name="name" maxLength={80} defaultValue={item?.name ?? ""} required /></div>
        {!item && <fieldset><legend className="label">{text.delivery}</legend><div className="space-y-2 text-sm">
          <label className="flex items-start gap-2"><input type="radio" name="delivery" value="webhook" checked={!mailbox} onChange={() => setDelivery("webhook")} /><span>{text.deliveryWebhook}</span></label>
          <label className="flex items-start gap-2"><input type="radio" name="delivery" value="mailbox" checked={mailbox} onChange={() => setDelivery("mailbox")} /><span>{text.deliveryMailbox}</span></label>
        </div></fieldset>}
        {!item && <div><label className="label" htmlFor="agent-scope">{text.scope}</label><select id="agent-scope" className="w-full" name="scope" defaultValue={data.can_create_company_wide ? "" : data.manageable_projects[0]?.id}>
          {data.can_create_company_wide && <option value="">{text.scopeCompany}</option>}
          {data.manageable_projects.map((project) => <option key={project.id} value={project.id}>{text.scopeProject}{project.name}</option>)}
        </select></div>}
        {(!item || item.is_mine) && <div><label className="flex items-start gap-2 text-sm"><input type="checkbox" name="personal" defaultChecked={item?.personal ?? false} /><span>{text.personal}</span></label><p className="mt-1 text-xs text-star-dim">{text.personalHint}</p></div>}
        {mailbox && <p className="rounded-card border border-nexus-line p-3 text-xs text-star-dim">{text.mailboxHint}</p>}
        {!mailbox && <><div><label className="label" htmlFor="agent-endpoint">{text.endpoint}</label><input id="agent-endpoint" className="w-full" name="endpoint" type="url" placeholder="https://" defaultValue={item?.endpoint ?? ""} required /><p className="mt-1 text-xs text-star-dim">{text.endpointHint}</p></div>

        <div><label className="label" htmlFor="agent-header-name">{text.authHeaderName}</label><input id="agent-header-name" className="w-full" name="auth_header_name" maxLength={64} placeholder="Authorization" defaultValue={item?.auth_header_name ?? ""} /></div>
        <div><label className="label" htmlFor="agent-header-value">{text.authHeaderValue}</label><input id="agent-header-value" className="w-full" name="auth_header_value" type="password" autoComplete="off" placeholder={item?.has_auth_header ? text.keepHeader : "Bearer …"} /><p className="mt-1 text-xs text-star-dim">{text.authHeaderHint}</p></div></>}
        <button className="btn w-full" disabled={busy}>{busy ? text.creating : item ? text.save : text.create}</button>
      </form>
    </aside>
  </div>;
}
