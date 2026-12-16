import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import QRCode from 'qrcode';
import '../styles-public.css';

/**
 * Shows the business's public review link as a QR code, with copy / download / print.
 * Owners put the printed poster on tables, the counter or the bill folder.
 */
export function ReviewQrCard({ businessId, businessName, approved, show }) {
  const [dataUrl, setDataUrl] = useState('');
  const [posterOpen, setPosterOpen] = useState(false);
  const link = businessId ? `${window.location.origin}/r/${encodeURIComponent(businessId)}` : '';

  useEffect(() => {
    if (!link) return;
    QRCode.toDataURL(link, { width: 640, margin: 1, errorCorrectionLevel: 'M' })
      .then(setDataUrl)
      .catch(() => setDataUrl(''));
  }, [link]);

  if (!businessId) return null;

  const copy = async () => {
    try { await navigator.clipboard.writeText(link); show?.('Review link copied'); }
    catch { show?.(link); }
  };

  const print = () => {
    setPosterOpen(true);
    setTimeout(() => window.print(), 150);
  };

  return (
    <div className="card glass-card">
      <h3 style={{ marginBottom: 4 }}>Table QR code</h3>
      <p className="csv-hint" style={{ marginBottom: 12 }}>
        Print it for tables, the counter or the bill folder. Customers scan, rate their visit, and go to Google;
        unhappy customers can also message you privately. No WhatsApp costs.
      </p>
      {!approved && (
        <div className="csv-hint" style={{ color: 'var(--warn)', marginBottom: 10 }}>
          The page goes live once your account is approved.
        </div>
      )}
      <div className="flex wrap" style={{ gap: 16, alignItems: 'center' }}>
        {dataUrl
          ? <img src={dataUrl} alt="Review QR code" width={140} height={140} style={{ borderRadius: 10, background: '#fff', padding: 6, border: '1px solid var(--line)' }} />
          : <div style={{ width: 140, height: 140 }} className="empty">…</div>}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0, flex: 1 }}>
          <code style={{ fontSize: 12, wordBreak: 'break-all', color: 'var(--muted)' }}>{link}</code>
          <div className="flex wrap" style={{ gap: 8 }}>
            <button type="button" className="btn secondary sm" onClick={copy}>Copy link</button>
            {dataUrl && <a className="btn secondary sm" href={dataUrl} download={`${(businessName || 'revsy').replace(/[^\w-]+/g, '-')}-review-qr.png`}>Download PNG</a>}
            <button type="button" className="btn sm" onClick={print} disabled={!dataUrl}>Print poster</button>
            <a className="btn ghost sm" href={link} target="_blank" rel="noopener noreferrer">Preview</a>
          </div>
        </div>
      </div>

      {posterOpen && createPortal(
        <div className="modal-backdrop" onMouseDown={() => setPosterOpen(false)}>
          <div className="qr-poster" style={{ maxWidth: 480, margin: '5vh auto' }} onMouseDown={(e) => e.stopPropagation()}>
            <h2>Enjoyed your visit?</h2>
            <div className="qr-poster-biz">{businessName}</div>
            <img src={dataUrl} alt="Scan to review" />
            <div className="qr-poster-hint">Scan with your phone camera — takes 10 seconds 🙏</div>
            <button type="button" className="btn secondary sm no-print" style={{ marginTop: 12 }} onClick={() => setPosterOpen(false)}>Close</button>
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}
