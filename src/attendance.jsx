import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";

const styles = `
.att-seg{display:inline-flex;border:1.5px solid var(--line);border-radius:10px;overflow:hidden}
.att-seg button{border:0;background:var(--card);color:var(--t);padding:.5em .9em;min-width:48px;font-weight:700;cursor:pointer}
.att-seg button+button{border-left:1.5px solid var(--line)}
.att-seg button:focus-visible{outline:2px solid var(--pri);outline-offset:-2px}
.att-seg button.p.on{background:var(--ok);color:#fff}
.att-seg button.a.on{background:var(--bad);color:#fff}
.att-seg button.n.on{background:#64748B;color:#fff}
.att-table{min-width:0!important}
.att-counts{display:flex;gap:8px;flex-wrap:wrap;margin:12px 0}
.att-counts span{padding:4px 11px;border-radius:99px;border:1px solid var(--line);font-weight:600;color:var(--h)}
.att-bar{height:10px;border-radius:6px;background:var(--line);overflow:hidden;min-width:70px}
.att-bar i{display:block;height:100%;background:var(--ok)}
.att-sticky{position:sticky;bottom:0;background:var(--card);padding:10px 0;border-top:1px solid var(--line);margin-top:12px}
@media(max-width:600px){.att-table th,.att-table td{padding:8px 4px}.att-seg button{padding:.5em .7em;min-width:42px}}
`;

const today = () => new Date().toISOString().slice(0, 10);
const pct = (v) => (v === null || v === undefined ? "N/A" : `${v}%`);
const nameOf = (s) => s.profiles?.full_name || s.full_name || s.admission_number || "Student";
const LEGACY = { late: "Late (old)", leave: "Leave (old)" };

const TABS = [
  ["take", "Take attendance"],
  ["today", "Today"],
  ["history", "History"],
  ["monthly", "Monthly"],
  ["student", "Student-wise"],
  ["class", "Class-wise"],
  ["analytics", "Analytics"],
  ["pending", "Pending"],
];

export function AttendanceModule({ token, request, batches, admin, teacher }) {
  const [tab, setTab] = useState("take");
  return (
    <div className="card">
      <style>{styles}</style>
      <h3>{teacher ? "My batch attendance" : "Attendance management"}</h3>
      <div className="tabs row" role="tablist" style={{ gap: 0, overflowX: "auto", flexWrap: "nowrap" }}>
        {TABS.map(([id, label]) => (
          <button key={id} role="tab" aria-selected={tab === id} className={tab === id ? "on" : ""} onClick={() => setTab(id)} style={{ whiteSpace: "nowrap" }}>{label}</button>
        ))}
      </div>
      {tab === "take" && <TakeAttendance token={token} request={request} batches={batches} admin={admin} />}
      {tab === "pending" && <Pending token={token} request={request} />}
      {["today", "history", "monthly", "student", "class", "analytics"].includes(tab) && (
        <Reports key={tab} mode={tab} token={token} request={request} batches={batches} />
      )}
    </div>
  );
}

/* ---------------- TAKE ATTENDANCE ---------------- */

function TakeAttendance({ token, request, batches, admin }) {
  const [batch, setBatch] = useState("");
  const [subject, setSubject] = useState("");
  const [date, setDate] = useState(today());
  const [rows, setRows] = useState([]);      // { ...student, value: ""|present|absent|na|late|leave }
  const [saved, setSaved] = useState({});    // student_id -> value last known on server
  const [serverState, setServerState] = useState(null); // null | draft | final
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState(null); // { type, text }
  const [lastSaved, setLastSaved] = useState("");
  const [audit, setAudit] = useState(null);
  const savingRef = useRef(false);

  const key = `att-backup:${batch}|${date}|${subject.trim()}`;
  const dirty = useMemo(() => rows.some((r) => (saved[r.id] || "") !== r.value), [rows, saved]);

  // Warn before closing the tab with unsaved changes
  useEffect(() => {
    if (!dirty) return undefined;
    const handler = (e) => { e.preventDefault(); e.returnValue = ""; };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [dirty]);

  // Local backup so a failed submission can be recovered
  useEffect(() => {
    if (!rows.length) return;
    try {
      if (dirty) localStorage.setItem(key, JSON.stringify(Object.fromEntries(rows.map((r) => [r.id, r.value]))));
      else localStorage.removeItem(key);
    } catch { /* storage unavailable: recovery is best-effort */ }
  }, [rows, dirty, key]);

  const counts = useMemo(() => {
    const c = { present: 0, absent: 0, na: 0, unmarked: 0, other: 0 };
    rows.forEach((r) => {
      if (r.value === "present") c.present += 1;
      else if (r.value === "absent") c.absent += 1;
      else if (r.value === "na") c.na += 1;
      else if (r.value === "") c.unmarked += 1;
      else c.other += 1;
    });
    return c;
  }, [rows]);
  const applicable = counts.present + counts.absent;
  const percent = applicable ? Math.round((counts.present / applicable) * 1000) / 10 : null;

  const confirmDiscard = () => !dirty || window.confirm("You have unsaved attendance changes. Discard them?");

  const load = async () => {
    if (!batch) { setMessage({ type: "error", text: "Choose a batch first." }); return; }
    if (!confirmDiscard()) return;
    setLoading(true); setMessage(null); setAudit(null);
    try {
      const data = await request(`/api/attendance?batch_id=${encodeURIComponent(batch)}&date=${date}&subject=${encodeURIComponent(subject.trim())}`, token);
      const list = Array.isArray(data) ? data : [];
      setRows(list.map((s) => ({ ...s, value: s.attendance || "" })));
      setSaved(Object.fromEntries(list.map((s) => [s.id, s.attendance || ""])));
      const states = new Set(list.map((s) => s.state).filter(Boolean));
      setServerState(states.has("final") ? "final" : states.has("draft") ? "draft" : null);
      setLastSaved("");
      try {
        if (localStorage.getItem(`att-backup:${batch}|${date}|${subject.trim()}`)) {
          setMessage({ type: "notice", text: "Unsaved changes from an earlier session were found.", restore: true });
        }
      } catch { /* ignore */ }
    } catch (e) {
      setRows([]); setMessage({ type: "error", text: e.message || "Could not load attendance." });
    } finally { setLoading(false); }
  };

  const restore = () => {
    try {
      const backup = JSON.parse(localStorage.getItem(key) || "{}");
      setRows((rs) => rs.map((r) => (backup[r.id] !== undefined ? { ...r, value: backup[r.id] } : r)));
      setMessage(null);
    } catch { setMessage({ type: "error", text: "Could not restore the backup." }); }
  };

  const setValue = (id, value) => setRows((rs) => rs.map((r) => (r.id === id ? { ...r, value: r.value === value ? "" : value } : r)));
  const setAll = (value) => setRows((rs) => rs.map((r) => ({ ...r, value })));

  const submit = async (finalize) => {
    if (savingRef.current) return; // blocks double submission
    if (!rows.length) return;
    if (finalize && counts.unmarked > 0 && !window.confirm(`${counts.unmarked} student(s) are still unmarked. They will not be counted as present or absent. Submit anyway?`)) return;
    savingRef.current = true; setSaving(true); setMessage(null);
    try {
      const result = await request("/api/attendance", token, {
        method: "POST",
        body: JSON.stringify({
          batch_id: batch, attendance_date: date, subject: subject.trim(), finalize, allow_unmarked: true,
          records: rows.map((r) => ({ student_id: r.id, status: r.value || null })),
        }),
      });
      setSaved(Object.fromEntries(rows.map((r) => [r.id, r.value])));
      setServerState(finalize ? "final" : (serverState === "final" ? "final" : "draft"));
      setLastSaved(new Date().toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" }));
      try { localStorage.removeItem(key); } catch { /* ignore */ }
      const skipped = result?.skipped_final ? ` ${result.skipped_final} already-submitted entries were left unchanged (draft saves never overwrite submitted attendance).` : "";
      setMessage({ type: "success", text: (finalize ? "Attendance submitted." : "Draft saved.") + skipped });
    } catch (e) {
      setMessage({ type: "error", text: `${e.message || "Could not save."} Your selections are still here and backed up on this device. Press the button again to retry.` });
    } finally { savingRef.current = false; setSaving(false); }
  };

  const showAudit = async () => {
    try { setAudit(await request(`/api/attendance/audit?batch_id=${batch}&date=${date}`, token)); }
    catch (e) { setMessage({ type: "error", text: e.message }); }
  };

  const statusText = saving ? "Saving…" : dirty ? "Unsaved changes" : serverState === "final" ? `Submitted${lastSaved ? ` at ${lastSaved}` : ""}` : serverState === "draft" ? `Draft saved${lastSaved ? ` at ${lastSaved}` : ""}` : rows.length ? "Not saved yet" : "";

  return (
    <div>
      <div className="row" style={{ flexWrap: "wrap", alignItems: "end", gap: 12 }}>
        <label className="field" style={{ minWidth: 200, flex: 1 }}>Batch
          <select value={batch} onChange={(e) => { if (confirmDiscard()) { setBatch(e.target.value); setRows([]); setServerState(null); } }}>
            <option value="">Choose batch</option>
            {batches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
          </select>
        </label>
        <label className="field" style={{ minWidth: 160, flex: 1 }}>Subject (optional)
          <input value={subject} maxLength={80} placeholder="Whole batch" onChange={(e) => { if (confirmDiscard()) { setSubject(e.target.value); setRows([]); setServerState(null); } }} />
        </label>
        <label className="field" style={{ minWidth: 160 }}>Date
          <input type="date" value={date} onChange={(e) => { if (confirmDiscard()) { setDate(e.target.value); setRows([]); setServerState(null); } }} />
        </label>
        <button className="btn" onClick={load} disabled={loading || !batch} style={{ marginBottom: 12 }}>{loading ? "Loading…" : "Load students"}</button>
      </div>

      {message && (
        <div className={`notice ${message.type === "error" ? "error" : message.type === "success" ? "success" : ""}`} role="status">
          {message.text} {message.restore && <button className="btn sm alt" onClick={restore}>Restore</button>}
        </div>
      )}

      {rows.length > 0 && <>
        <div className="row" style={{ justifyContent: "space-between" }}>
          <strong style={{ color: "var(--h)" }}>{statusText}{serverState === "final" && !dirty ? " · you can still edit and update" : ""}</strong>
          <div className="row">
            <button className="btn sm alt" onClick={() => setAll("present")}>Mark all present</button>
            <button className="btn sm alt" onClick={() => setAll("absent")}>Mark all absent</button>
            <button className="btn sm alt" onClick={() => setAll("")}>Clear all</button>
          </div>
        </div>

        <div className="att-counts" aria-live="polite">
          <span>Present {counts.present}</span><span>Absent {counts.absent}</span><span>N/A {counts.na}</span>
          <span>Unmarked {counts.unmarked}</span><span>Attendance {pct(percent)}</span>
        </div>

        <div className="table-wrap">
          <table className="att-table">
            <thead><tr><th>Roll No.</th><th>Student name</th><th>Present / Absent / N/A</th></tr></thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id}>
                  <td>{r.admission_number || "—"}</td>
                  <td>{nameOf(r)}</td>
                  <td>
                    <div className="att-seg" role="group" aria-label={`Attendance for ${nameOf(r)}`}>
                      <button className={`p${r.value === "present" ? " on" : ""}`} aria-pressed={r.value === "present"} onClick={() => setValue(r.id, "present")}>P</button>
                      <button className={`a${r.value === "absent" ? " on" : ""}`} aria-pressed={r.value === "absent"} onClick={() => setValue(r.id, "absent")}>A</button>
                      <button className={`n${r.value === "na" ? " on" : ""}`} aria-pressed={r.value === "na"} onClick={() => setValue(r.id, "na")}>N/A</button>
                    </div>
                    {LEGACY[r.value] && <span className="tag" style={{ marginLeft: 8 }}>{LEGACY[r.value]}</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="att-sticky row" style={{ justifyContent: "flex-end" }}>
          <button className="btn alt" disabled={saving || !dirty} onClick={() => submit(false)}>Save draft</button>
          <button className="btn" disabled={saving || (!dirty && serverState === "final")} onClick={() => submit(true)}>
            {saving ? "Saving…" : serverState === "final" ? "Update attendance" : "Submit attendance"}
          </button>
          {admin && <button className="btn alt" onClick={showAudit}>Change history</button>}
        </div>

        {audit && (
          <div className="table-wrap">
            <table className="att-table">
              <thead><tr><th>When</th><th>Student</th><th>Change</th></tr></thead>
              <tbody>
                {audit.length === 0 && <tr><td colSpan={3}>No changes recorded for this date yet.</td></tr>}
                {audit.map((a, i) => (
                  <tr key={i}>
                    <td>{new Date(a.changed_at).toLocaleString("en-IN")}</td>
                    <td>{nameOf(rows.find((r) => r.id === a.student_id) || {})}</td>
                    <td>{a.action === "delete" ? `Cleared (was ${a.old_status})` : a.action === "insert" ? `Marked ${a.new_status} (${a.new_state})` : `${a.old_status} → ${a.new_status}`}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </>}

      {!loading && batch && rows.length === 0 && !message && <p className="muted">Choose a date and press Load students.</p>}
    </div>
  );
}

/* ---------------- REPORT VIEWS ---------------- */

function Reports({ mode, token, request, batches }) {
  const d = today();
  const monthStart = `${d.slice(0, 7)}-01`;
  const [from, setFrom] = useState(mode === "today" ? d : mode === "monthly" ? monthStart : new Date(Date.now() - 29 * 864e5).toISOString().slice(0, 10));
  const [to, setTo] = useState(d);
  const [month, setMonth] = useState(d.slice(0, 7));
  const [batch, setBatch] = useState("");
  const [subject, setSubject] = useState("");
  const [studentId, setStudentId] = useState("");
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const range = useMemo(() => {
    if (mode === "today") return [d, d];
    if (mode === "monthly") {
      const [y, m] = month.split("-").map(Number);
      const last = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
      return [`${month}-01`, last];
    }
    return [from, to];
  }, [mode, d, month, from, to]);

  const run = useCallback(async () => {
    setLoading(true); setError("");
    try {
      const q = new URLSearchParams({ from: range[0], to: range[1] });
      if (batch) q.set("batch_id", batch);
      if (subject.trim()) q.set("subject", subject.trim());
      if (studentId) q.set("student_id", studentId);
      setData(await request(`/api/attendance/report?${q}`, token));
    } catch (e) { setData(null); setError(e.message || "Could not load the report."); }
    finally { setLoading(false); }
  }, [range, batch, subject, studentId, request, token]);

  useEffect(() => { run(); }, [run]);

  const batchName = (id) => batches.find((b) => b.id === id)?.name || "—";
  const students = data?.by_student || [];

  return (
    <div>
      <div className="row" style={{ flexWrap: "wrap", alignItems: "end", gap: 12 }}>
        {mode !== "today" && mode !== "monthly" && <>
          <label className="field">From<input type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></label>
          <label className="field">To<input type="date" value={to} onChange={(e) => setTo(e.target.value)} /></label>
        </>}
        {mode === "monthly" && <label className="field">Month<input type="month" value={month} onChange={(e) => e.target.value && setMonth(e.target.value)} /></label>}
        <label className="field">Batch
          <select value={batch} onChange={(e) => { setBatch(e.target.value); setStudentId(""); }}>
            <option value="">All my batches</option>
            {batches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
          </select>
        </label>
        <label className="field">Subject<input value={subject} placeholder="Any" maxLength={80} onChange={(e) => setSubject(e.target.value)} /></label>
        {mode === "student" && <label className="field">Student
          <select value={studentId} onChange={(e) => setStudentId(e.target.value)}>
            <option value="">All students</option>
            {students.map((s) => <option key={s.student_id} value={s.student_id}>{s.name}</option>)}
          </select>
        </label>}
      </div>

      {error && <div className="notice error">{error}</div>}
      {loading && <p className="muted">Loading…</p>}

      {data && !loading && <>
        <div className="att-counts">
          <span>Present {data.total.present}</span><span>Absent {data.total.absent}</span><span>N/A {data.total.na}</span><span>Attendance {pct(data.total.percentage)}</span>
        </div>
        <p className="muted" style={{ marginTop: 0 }}>Attendance % = Present ÷ (Present + Absent). N/A and unmarked are not counted. Only submitted attendance is included.</p>

        {(mode === "today" || mode === "student" || mode === "monthly") && <StudentTable list={students} batchName={batchName} />}

        {mode === "history" && (
          <div className="table-wrap"><table className="att-table">
            <thead><tr><th>Date</th><th>Present</th><th>Absent</th><th>N/A</th><th>Attendance</th></tr></thead>
            <tbody>
              {data.by_date.length === 0 && <tr><td colSpan={5}>No submitted attendance in this range.</td></tr>}
              {[...data.by_date].reverse().map((x) => <tr key={x.date}><td>{new Date(x.date).toLocaleDateString("en-IN")}</td><td>{x.present}</td><td>{x.absent}</td><td>{x.na}</td><td>{pct(x.percentage)}</td></tr>)}
            </tbody></table></div>
        )}

        {mode === "class" && (
          <div className="table-wrap"><table className="att-table">
            <thead><tr><th>Batch</th><th>Present</th><th>Absent</th><th>N/A</th><th>Attendance</th></tr></thead>
            <tbody>
              {data.by_batch.length === 0 && <tr><td colSpan={5}>No submitted attendance in this range.</td></tr>}
              {data.by_batch.map((x) => <tr key={x.batch_id}><td>{batchName(x.batch_id)}</td><td>{x.present}</td><td>{x.absent}</td><td>{x.na}</td><td>{pct(x.percentage)}</td></tr>)}
            </tbody></table></div>
        )}

        {mode === "analytics" && <Analytics data={data} />}
      </>}
    </div>
  );
}

function StudentTable({ list, batchName }) {
  return (
    <div className="table-wrap"><table className="att-table">
      <thead><tr><th>Roll No.</th><th>Student</th><th>Batch</th><th>P</th><th>A</th><th>N/A</th><th>Attendance</th></tr></thead>
      <tbody>
        {list.length === 0 && <tr><td colSpan={7}>No students found.</td></tr>}
        {list.map((s) => (
          <tr key={s.student_id}>
            <td>{s.admission_number || "—"}</td><td>{s.name}</td><td>{batchName(s.batch_id)}</td>
            <td>{s.present}</td><td>{s.absent}</td><td>{s.na}</td><td>{pct(s.percentage)}</td>
          </tr>
        ))}
      </tbody></table></div>
  );
}

function Analytics({ data }) {
  const low = data.by_student.filter((s) => s.percentage !== null && s.percentage < 75).sort((a, b) => a.percentage - b.percentage);
  const series = data.by_date.filter((x) => x.percentage !== null);
  const w = Math.max(series.length * 18, 300);
  return (
    <div>
      <h4>Daily attendance %</h4>
      {series.length === 0 ? <p className="muted">No submitted attendance in this range.</p> : (
        <div className="table-wrap" style={{ marginTop: 0 }}>
          <svg viewBox={`0 0 ${w} 140`} width={w} height="140" role="img" aria-label="Daily attendance percentage">
            {series.map((x, i) => (
              <rect key={x.date} x={i * 18 + 3} y={120 - x.percentage * 1.1} width="12" height={x.percentage * 1.1} rx="3" fill="#4169E1">
                <title>{x.date}: {x.percentage}%</title>
              </rect>
            ))}
            <line x1="0" y1="120" x2={w} y2="120" stroke="currentColor" opacity=".25" />
          </svg>
        </div>
      )}
      <h4>Students below 75%</h4>
      {low.length === 0 ? <p className="muted">No student is below 75% in this range.</p> : (
        <div className="table-wrap"><table className="att-table"><thead><tr><th>Student</th><th>Attendance</th><th></th></tr></thead>
          <tbody>{low.map((s) => <tr key={s.student_id}><td>{s.name}</td><td>{pct(s.percentage)}</td><td><div className="att-bar"><i style={{ width: `${s.percentage}%`, background: "var(--bad)" }} /></div></td></tr>)}</tbody></table></div>
      )}
    </div>
  );
}

/* ---------------- PENDING ---------------- */

function Pending({ token, request }) {
  const [date, setDate] = useState(today());
  const [items, setItems] = useState(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    setItems(null); setError("");
    request(`/api/attendance/pending?date=${date}`, token)
      .then((r) => live && setItems(Array.isArray(r) ? r : []))
      .catch((e) => live && setError(e.message || "Could not load pending attendance."));
    return () => { live = false; };
  }, [date, token, request]);
  return (
    <div>
      <label className="field" style={{ maxWidth: 220 }}>Date<input type="date" value={date} onChange={(e) => setDate(e.target.value)} /></label>
      {error && <div className="notice error">{error}</div>}
      {items === null && !error && <p className="muted">Loading…</p>}
      {items && items.length === 0 && <div className="notice success">Every batch has submitted attendance for this date.</div>}
      {items && items.length > 0 && (
        <div className="table-wrap"><table className="att-table"><thead><tr><th>Batch</th><th>Submitted</th><th>Students</th></tr></thead>
          <tbody>{items.map((b) => <tr key={b.batch_id}><td>{b.name}</td><td>{b.marked} of {b.total}</td><td>{b.total - b.marked} pending</td></tr>)}</tbody></table></div>
      )}
    </div>
  );
}
