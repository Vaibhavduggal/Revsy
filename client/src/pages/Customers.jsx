import { useState, useEffect, useCallback, useMemo } from 'react';
import { api, addCustomerConfirming } from '../api.js';
import { useAuth } from '../auth-context.jsx';
import { useShell } from '../components/ShellContext.jsx';
import { Icon } from '../components/Icons.jsx';
import { Modal } from '../components/Modal.jsx';
import { PhoneMockup } from '../components/PhoneMockup.jsx';
import { WhatsAppConversation } from '../components/WhatsAppConversation.jsx';
import { useToast } from '../components/useToast.jsx';
import { renderTemplate, TEMPLATE_VARS, presetsFor } from '../utils/presets.js';
import { STAGES, NEXT_ACTION } from '../utils/pipeline.js';
import { getCopy } from '../utils/categoryCopy.js';

function initials(name) {
  return (name || '?').trim().split(/\s+/).slice(0, 2).map((w) => w[0]).join('').toUpperCase();
}
function fmtDate(iso) {
  return new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
}

function CustomizeModal({ customer, business, onClose, onSaved, copy: copyProp }) {
  const copy = copyProp || getCopy(business?.category);
  const { show, node } = useToast();
  const [text, setText] = useState(customer.customMessage || '');
  const [preview, setPreview] = useState('');
  const [busy, setBusy] = useState(false);
  const presets = presetsFor(business?.category);

  const render = useCallback((val) => {
    const tpl = val && val.trim() ? val : business.messageTemplate;
    setPreview(renderTemplate(tpl, {
      customerName: customer.name,
      businessName: business.name,
      reviewLink: business.googleReviewLink,
    }));
  }, [customer.name, business.name, business.messageTemplate, business.googleReviewLink]);

  useEffect(() => { render(text); }, [render, text]);

  const save = async () => {
    setBusy(true);
    try {
      await api.updateCustomer(customer.id, { customMessage: text });
      show(text.trim() ? `Custom message saved for ${customer.name}` : `Reset ${customer.name} to default template`);
      onSaved();
      onClose();
    } catch (e) { show(e.message); } finally { setBusy(false); }
  };

  return (
    <Modal
      title={`Customize message — ${customer.name}`}
      sub={`Override the global template for this ${copy.person} only. Same placeholders apply.`}
      onClose={onClose}
    >
      <div className="flex wrap" style={{ gap: 8, marginBottom: 12 }}>
        {presets.map((p) => (
          <button key={p.id} type="button" className="btn secondary sm" onClick={() => setText(p.template)}>
            {p.label}
          </button>
        ))}
        <button type="button" className="btn ghost sm" onClick={() => setText('')}>Clear → default</button>
      </div>
      <div className="field">
        <label>Custom message {text.trim() ? <span className="badge reviewed">Custom</span> : <span className="badge sent">Default</span>}</label>
        <textarea className="textarea" value={text} onChange={(e) => setText(e.target.value)} rows={4} placeholder={business.messageTemplate} />
        <span className="csv-hint">Variables: {TEMPLATE_VARS}</span>
      </div>
      <div className="flex" style={{ gap: 16, alignItems: 'flex-start', marginTop: 8 }}>
        <PhoneMockup name={customer.name} message={preview} businessName={business.name} category={business.category} />
      </div>
      <div className="modal-actions">
        <button type="button" className="btn secondary" onClick={onClose}>Cancel</button>
        <button type="button" className="btn" onClick={save} disabled={busy}>{busy ? 'Saving…' : 'Save message'}</button>
      </div>
      {node}
    </Modal>
  );
}

function CustomerDrawer({ customer, business, onClose, onChanged, copy: copyProp }) {
  const copy = copyProp || getCopy(business?.category);
  const { show, node } = useToast();
  const [detail, setDetail] = useState(null);
  const [busy, setBusy] = useState(false);
  const [feedbackText, setFeedbackText] = useState('');
  const [customizing, setCustomizing] = useState(false);

  const load = useCallback(async () => {
    const r = await api.customer(customer.id);
    setDetail(r);
    setFeedbackText(r.customer.complaint || '');
  }, [customer.id]);

  useEffect(() => { load(); }, [load]);

  const stage = detail?.customer.stage || customer.stage;
  const waStep = detail?.customer.waStep || customer.waStep;

  const run = async (apiCall, msg) => {
    setBusy(true);
    try {
      await apiCall();
      show(msg);
      await load();
      onChanged();
    } catch (e) { show(e.message); } finally { setBusy(false); }
  };

  const simulated = !!(business?.isDemo || business?.demoMode);
  const optedOut = waStep === 'opted_out';
  const next = optedOut ? null : NEXT_ACTION[stage];
  const canSentiment = simulated && !optedOut && (waStep === 'awaiting_sentiment' || stage === 'opened' || stage === 'sent');
  const awaitingHappy = waStep === 'awaiting_happy_detail';
  const awaitingComplaint = waStep === 'awaiting_complaint';

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div className="drawer" onMouseDown={(e) => e.stopPropagation()}>
        <button className="x-btn" onClick={onClose} aria-label="Close">×</button>
        {!detail ? <div className="empty">Loading…</div> : (
          <>
            <div className="drawer-head">
              <div className="avatar lg">{initials(detail.customer.name)}</div>
              <div>
                <h2 style={{ margin: 0 }}>{detail.customer.name}</h2>
                <div className="muted" style={{ fontSize: 13 }}>{detail.customer.phone}</div>
                <WaTicks status={detail.customer.waDeliveryStatus} />
              </div>
              <span className={`badge ${stage}`} style={{ marginLeft: 'auto' }}>{stageLabel(stage)}</span>
            </div>

            <div className="drawer-section">
              <div className="flex between" style={{ marginBottom: 8 }}>
                <h3 style={{ margin: 0 }}>{simulated ? 'Simulated conversation' : 'WhatsApp conversation'}</h3>
                {simulated && <span className="pill demo"><Icon.play width={12} height={12} /> demo mode</span>}
              </div>
              <WhatsAppConversation
                conversation={detail.conversation}
                businessName={business?.name}
                category={business?.category}
                interactive={canSentiment && !awaitingHappy && !awaitingComplaint && stage !== 'to_send'}
                onReaction={(reaction) => run(() => api.replyCustomer(customer.id, reaction),
                  reaction === 'positive' ? `${detail.customer.name} replied 😊` : `${detail.customer.name} replied 😞`)}
              />
            </div>

            <div className="drawer-actions">
              {next?.api === 'send' && (
                <button className="btn" disabled={busy} onClick={() => run(() => api.sendNow(customer.id), 'Review request sent')}>Send request</button>
              )}
              {canSentiment && stage !== 'to_send' && !awaitingHappy && !awaitingComplaint && (stage === 'sent' || stage === 'opened' || waStep === 'awaiting_sentiment') && (
                <div className="flex wrap" style={{ gap: 8 }}>
                  <button className="btn green" disabled={busy} onClick={() => run(() => api.replyCustomer(customer.id, 'positive'), '😊 Happy — asked for a suggestion')}>Simulate 😊</button>
                  <button className="btn warn" disabled={busy} onClick={() => run(() => api.replyCustomer(customer.id, 'negative'), '😞 Not great — asked what went wrong')}>Simulate 😞</button>
                </div>
              )}
              {optedOut && <div className="csv-hint" style={{ color: 'var(--warn)' }}>Replied STOP — Revsy will never message this number again.</div>}
              {simulated && awaitingHappy && (
                <div className="flex wrap" style={{ gap: 8, width: '100%' }}>
                  <textarea className="textarea" rows={2} placeholder="Suggestion, or “nothing, you're awesome”" value={feedbackText} onChange={(e) => setFeedbackText(e.target.value)} />
                  <button className="btn" disabled={busy} onClick={() => run(() => api.inboundCustomer(customer.id, feedbackText || "nothing, you're awesome"), 'Happy follow-up sent')}>Send reply</button>
                </div>
              )}
              {simulated && awaitingComplaint && (
                <div className="flex wrap" style={{ gap: 8, width: '100%' }}>
                  <textarea className="textarea" rows={2} placeholder={`What went wrong — private to the owner`} value={feedbackText} onChange={(e) => setFeedbackText(e.target.value)} />
                  <button className="btn warn" disabled={busy} onClick={() => run(() => api.inboundCustomer(customer.id, feedbackText || 'The session was poorly run.'), 'Private complaint saved')}>Send complaint</button>
                </div>
              )}
              {next?.api === 'review' && waStep === 'done' && stage === 'positive' && (
                <button className="btn green" disabled={busy} onClick={() => run(() => api.reviewCustomer(customer.id), 'Marked as reviewed on Google')}>Mark reviewed on Google</button>
              )}
              {stage === 'reviewed' && <div className="ok-note"><Icon.check width={15} height={15} /> Completed — review is public on Google.</div>}
            </div>

            <div className="drawer-section flex wrap" style={{ gap: 8 }}>
              <button className="btn ghost sm" onClick={() => setCustomizing(true)}><Icon.settings width={14} height={14} /> Customize message</button>
              {!optedOut && <button className="btn ghost sm" onClick={() => run(() => api.resetCustomer(customer.id), 'Reset to To Send')}>Reset pipeline</button>}
            </div>
          </>
        )}
      </div>
      {customizing && detail && (
        <CustomizeModal customer={detail.customer} business={business} copy={copy} onClose={() => setCustomizing(false)} onSaved={() => { load(); onChanged(); }} />
      )}
      {node}
    </div>
  );
}

function stageLabel(id) {
  return STAGES.find((s) => s.id === id)?.label || id;
}

function WaTicks({ status }) {
  if (!status) return null;
  const label = status === 'queued' ? 'Queued'
    : status === 'sent' ? 'Sent'
    : status === 'delivered' ? 'Delivered'
    : status === 'read' ? 'Read'
    : status === 'failed' ? 'Failed'
    : null;
  if (!label) return null;
  const ticks = status === 'delivered' || status === 'read' ? 2 : status === 'sent' ? 1 : 0;
  return (
    <span className={`wa-ticks ${status}`} title={`WhatsApp: ${label}`}>
      {status === 'failed' ? (
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4"><path d="M18 6L6 18M6 6l12 12" /></svg>
      ) : ticks > 0 ? (
        <svg width="16" height="12" viewBox="0 0 24 16" fill="none" stroke="currentColor" strokeWidth="2.2">
          <path d="M2 9l4 4 8-9" />
          {ticks === 2 && <path d="M8 9l4 4 8-9" />}
        </svg>
      ) : null}
      <span className="wa-ticks-label">{label}</span>
    </span>
  );
}

function CustomerCard({ c, onOpen }) {
  const stage = c.stage || 'to_send';
  return (
    <button className={`kanban-card ${stage}`} onClick={() => onOpen(c)}>
      <div className="card-row">
        <div className="avatar">{initials(c.name)}</div>
        <div className="card-id">
          <div className="card-name">{c.name}</div>
          <div className="card-phone">{c.phone}</div>
        </div>
        {c.sentiment && <span className={`sentiment-dot ${c.sentiment}`}>{c.sentiment === 'positive' ? '👍' : '👎'}</span>}
      </div>
      <div className="card-foot">
        <span className={`badge ${stage}`}>{stageLabel(stage)}</span>
        {c.hasCustomMessage && <span className="badge reviewed sm">Custom msg</span>}
        {c.waStep === 'opted_out' && <span className="badge negative sm">Opted out</span>}
        <WaTicks status={c.waDeliveryStatus} />
      </div>
    </button>
  );
}

export default function Customers() {
  const { business } = useAuth();
  const copy = getCopy(business?.category);
  const { search, sentiment, view } = useShell();
  const { show, node } = useToast();
  const [customers, setCustomers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [openId, setOpenId] = useState(null);
  const [importOpen, setImportOpen] = useState(false);
  const [csvText, setCsvText] = useState('');
  const [busyId, setBusyId] = useState(null);
  const [customizing, setCustomizing] = useState(null);
  const [addOpen, setAddOpen] = useState(false);
  const [addName, setAddName] = useState('');
  const [addPhone, setAddPhone] = useState('');
  const [adding, setAdding] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importResult, setImportResult] = useState(null);
  const load = useCallback(async () => {
    try {
      const r = await api.customers();
      setCustomers(r.customers);
    } catch (e) { show(e.message); } finally { setLoading(false); }
  }, [show]);

  useEffect(() => { load(); }, [load]);

  const filtered = useMemo(() => {
    let list = customers;
    if (sentiment !== 'all') list = list.filter((c) => c.sentiment === sentiment);
    if (search.trim()) {
      const q = search.trim().toLowerCase();
      list = list.filter((c) => c.name.toLowerCase().includes(q) || c.phone.toLowerCase().includes(q));
    }
    return list;
  }, [customers, search, sentiment]);

  const byStage = useMemo(() => {
    const map = {};
    for (const s of STAGES) map[s.id] = [];
    for (const c of filtered) map[c.stage || 'to_send'].push(c);
    return map;
  }, [filtered]);

  const doImport = async () => {
    const rows = parseCsv(csvText);
    if (rows.length === 0) { show('No valid rows found (need name, phone).'); return; }
    setImporting(true);
    try {
      const r = await api.importCustomers(rows);
      show(`Imported ${r.added} ${copy.personPlural}${r.skipped ? `, skipped ${r.skipped}` : ''}`);
      load();
      if (r.skipped) { setImportResult(r); } else { setCsvText(''); setImportOpen(false); }
    } catch (e) { show(e.message); } finally { setImporting(false); }
  };

  const onCsvFile = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 2 * 1024 * 1024) { show('File too large (max 2 MB)'); return; }
    const reader = new FileReader();
    reader.onload = () => { setCsvText(String(reader.result || '')); setImportResult(null); };
    reader.readAsText(file);
    e.target.value = '';
  };

  const doAdd = async (e) => {
    e.preventDefault();
    if (!addName.trim() || !addPhone.trim()) return;
    setAdding(true);
    try {
      const r = await addCustomerConfirming(addName.trim(), addPhone.trim());
      if (r) {
        show(`Added ${addName.trim()} — review request scheduled`);
        setAddName(''); setAddPhone(''); setAddOpen(false); load();
      }
    } catch (err) { show(err.message); } finally { setAdding(false); }
  };

  const downloadSample = () => {
    const sample = 'name,phone\nRahul Sharma,+91 98123 45678\nPriya Nair,+91 98234 56789\nAmit Verma,+91 98345 67890\n';
    const blob = new Blob([sample], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = `${copy.personPlural}-sample.csv`; a.click();
    URL.revokeObjectURL(url);
  };

  const openCustomer = openId ? (customers.find((c) => c.id === openId) || null) : null;

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>{copy.personPluralTitle}</h1>
          <div className="sub">{copy.pipelineSub}</div>
        </div>
        <div className="flex wrap" style={{ gap: 8 }}>
          {sentiment === 'all' ? (
            <button className={`btn ghost sm ${sentiment === 'all' ? 'active' : ''}`} disabled>All sentiment</button>
          ) : (
            <button className="btn ghost sm active" onClick={() => {}}>Filtered: {sentiment}</button>
          )}
          <button className="btn secondary" onClick={() => { setImportResult(null); setImportOpen(true); }}><Icon.upload width={16} height={16} /> Import CSV</button>
          <button className="btn" onClick={() => setAddOpen(true)}><Icon.plus width={16} height={16} /> {copy.addPerson}</button>
        </div>
      </div>

      {loading ? (
        <div className="empty">Loading…</div>
      ) : (
        <div className={`kanban ${view === 'compact' ? 'compact' : ''}`}>
          {STAGES.map((s) => {
            const items = byStage[s.id] || [];
            const accent = s.id === 'positive' ? 'pos' : s.id === 'negative' ? 'neg' : '';
            return (
              <div className={`kanban-col ${accent}`} key={s.id}>
                <div className="col-head">
                  <span className="col-title">{s.label}</span>
                  <span className="col-count">{items.length}</span>
                  <button className="icon-btn sq" title="More"><Icon.dots width={15} height={15} /></button>
                </div>
                <div className="col-items">
                  {items.length === 0 ? (
                    <div className="col-empty">—</div>
                  ) : (
                    items.map((c) => <CustomerCard key={c.id} c={c} onOpen={(cust) => setOpenId(cust.id)} />)
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {importOpen && (
        <Modal title={copy.importTitle} sub="Columns: name, phone. Header row optional." onClose={() => setImportOpen(false)}>
          <div className="field">
            <label>Upload a .csv file (e.g. exported from your billing software or Excel)</label>
            <input className="input" type="file" accept=".csv,text/csv,text/plain" onChange={onCsvFile} />
          </div>
          <div className="field">
            <label>…or paste CSV</label>
            <textarea className="textarea" value={csvText} onChange={(e) => setCsvText(e.target.value)} placeholder={'name,phone\nRahul Sharma,+91 98123 45678'} rows={6} />
          </div>
          <div className="csv-hint">Need a template? <button className="btn ghost sm" onClick={downloadSample}>Download sample.csv</button>
            {csvText && <> · {parseCsv(csvText).length} rows detected</>}</div>
          <div className="csv-hint">Numbers contacted in the last 30 days, or who replied STOP, are skipped automatically.</div>
          {importResult?.skippedRows?.length > 0 && (
            <div className="card" style={{ marginTop: 10, padding: 12, maxHeight: 180, overflow: 'auto' }}>
              <b style={{ fontSize: 13 }}>Added {importResult.added}, skipped {importResult.skipped}:</b>
              <ul style={{ margin: '6px 0 0', paddingLeft: 18, fontSize: 12 }}>
                {importResult.skippedRows.map((r, i) => <li key={i}>{r.name || '—'} {r.phone ? `(${r.phone})` : ''} — {r.reason}</li>)}
              </ul>
            </div>
          )}
          <div className="modal-actions">
            <button type="button" className="btn secondary" onClick={() => setImportOpen(false)}>Cancel</button>
            <button type="button" className="btn" onClick={doImport} disabled={importing}>{importing ? 'Importing…' : 'Import'}</button>
          </div>
        </Modal>
      )}

      {addOpen && (
        <Modal title={copy.quickAddTitle || `Add ${copy.person}`} sub="They'll get your WhatsApp review request after the delay set in Settings (never between 9pm and 9am)." onClose={() => setAddOpen(false)}>
          <form onSubmit={doAdd}>
            <div className="field">
              <label>Name</label>
              <input className="input" value={addName} onChange={(e) => setAddName(e.target.value)} placeholder={`${copy.personTitle} name`} autoFocus required maxLength={120} />
            </div>
            <div className="field">
              <label>WhatsApp number</label>
              <input className="input" value={addPhone} onChange={(e) => setAddPhone(e.target.value)} placeholder="98765 43210" inputMode="tel" required maxLength={30} />
            </div>
            <div className="modal-actions">
              <button type="button" className="btn secondary" onClick={() => setAddOpen(false)}>Cancel</button>
              <button type="submit" className="btn" disabled={adding}>{adding ? 'Adding…' : 'Add & schedule'}</button>
            </div>
          </form>
        </Modal>
      )}

      {openCustomer && (
        <CustomerDrawer
          customer={openCustomer}
          business={business}
          copy={copy}
          onClose={() => setOpenId(null)}
          onChanged={load}
        />
      )}

      {node}
    </div>
  );
}

function splitCsvLine(line) {
  const out = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',' || ch === ';' || ch === '\t') { out.push(cur.trim()); cur = ''; }
    else cur += ch;
  }
  out.push(cur.trim());
  return out;
}

/** Parse "name,phone" CSV. Detects header columns like Name / Customer, Phone / Mobile / WhatsApp. */
function parseCsv(text) {
  const lines = String(text || '').replace(/^\uFEFF/, '').trim().split(/\r?\n/).filter((l) => l.trim());
  if (!lines.length) return [];
  let nameIdx = 0;
  let phoneIdx = 1;
  let start = 0;
  const header = splitCsvLine(lines[0]).map((h) => h.toLowerCase());
  const looksLikeHeader = header.some((h) => /name|phone|mobile|whatsapp|number|contact/.test(h)) && !/\d{6,}/.test(lines[0]);
  if (looksLikeHeader) {
    start = 1;
    const n = header.findIndex((h) => /name|customer/.test(h));
    const p = header.findIndex((h) => /phone|mobile|whatsapp|number|contact/.test(h));
    if (n >= 0) nameIdx = n;
    if (p >= 0) phoneIdx = p;
  }
  const rows = [];
  for (let i = start; i < lines.length; i++) {
    const cols = splitCsvLine(lines[i]);
    const name = cols[nameIdx];
    const phone = cols[phoneIdx];
    if (name && phone) rows.push({ name, phone });
  }
  return rows;
}
