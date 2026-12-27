import { useEffect, useState } from "react";
import { api } from "../api";
import { BRIEF_TEXT, fill } from "../brief-i18n";
import { useLang } from "../i18n/LangContext";
import { ErrorBox } from "./UI";

/** 個人設定裡的「每週專案摘要」：開關，以及先寄一份給自己看。 */
export function WeeklyBriefSettings() {
  const { lang } = useLang();
  const text = BRIEF_TEXT[lang];
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const run = async (work: () => Promise<void>) => {
    setBusy(true); setError(""); setMessage("");
    try { await work(); } catch (cause) { setError(cause instanceof Error ? cause.message : text.failed); } finally { setBusy(false); }
  };
  useEffect(() => { void run(async () => setEnabled((await api<{ enabled: boolean }>("/weekly-brief")).enabled)); }, []);
  const toggle = (value: boolean) => run(async () => {
    setEnabled(value);
    try { await api("/weekly-brief", { method: "PUT", body: JSON.stringify({ enabled: value }) }); } catch (cause) { setEnabled(!value); throw cause; }
    setMessage(value ? text.weeklyOn : text.weeklyOff);
  });
  const send = () => run(async () => { setMessage(fill(text.weeklySent, { email: (await api<{ email: string }>("/weekly-brief/send", { method: "POST" })).email })); });
  return <section className="panel mt-6" id="weekly-brief">
    <h2 className="mb-4 font-bold">{text.weeklyTitle}</h2>
    {error && <ErrorBox message={error} />}
    <label className="flex items-center gap-3 text-sm"><input type="checkbox" checked={enabled ?? false} disabled={busy || enabled === null} onChange={(event) => void toggle(event.target.checked)} />{text.weeklyEnable}</label>
    <p className="mt-1 pl-7 text-xs leading-5 text-star-dim">{text.weeklyHint}</p>
    <div className="mt-4 flex flex-wrap items-center gap-3"><button type="button" className="btn-secondary" disabled={busy} onClick={() => void send()}>{text.weeklySend}</button>{message && <span className="text-sm text-ok" role="status">{message}</span>}</div>
  </section>;
}
