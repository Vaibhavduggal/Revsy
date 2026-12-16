import { useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import { api } from '../api.js';
import '../styles-public.css';

const FACES = [
  { rating: 1, emoji: '😞', label: 'Poor' },
  { rating: 2, emoji: '🙁', label: 'Meh' },
  { rating: 3, emoji: '😐', label: 'Okay' },
  { rating: 4, emoji: '🙂', label: 'Good' },
  { rating: 5, emoji: '😍', label: 'Loved it' },
];

function GoogleButton({ href, primary = true, children }) {
  if (!href) return null;
  return (
    <a className={`pr-btn ${primary ? '' : 'pr-btn-ghost'}`} href={href} target="_blank" rel="noopener noreferrer">
      <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true">
        <path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z" />
        <path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z" />
        <path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-7.9l-6.5 5C9.5 39.6 16.2 44 24 44z" />
        <path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z" />
      </svg>
      {children}
    </a>
  );
}

export default function PublicReview() {
  const { id } = useParams();
  const [biz, setBiz] = useState(null);
  const [error, setError] = useState('');
  const [rating, setRating] = useState(0);
  const [step, setStep] = useState('rate'); // rate | happy | feedback | thanks
  const [text, setText] = useState('');
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState('');

  useEffect(() => {
    api.publicBusiness(id)
      .then((b) => { setBiz(b); document.title = `Rate ${b.name}`; })
      .catch((e) => setError(e.message));
  }, [id]);

  const choose = async (r) => {
    setRating(r);
    setFormError('');
    if (r >= 4) {
      setStep('happy');
      api.publicFeedback(id, { rating: r }).catch(() => {});
    } else {
      setStep('feedback');
    }
  };

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setFormError('');
    try {
      await api.publicFeedback(id, { rating, text, name, phone });
      setStep('thanks');
    } catch (err) { setFormError(err.message); } finally { setBusy(false); }
  };

  if (error) {
    return (
      <div className="pr-shell"><div className="pr-card">
        <h1 className="pr-title">Page not available</h1>
        <p className="pr-sub">{error}</p>
      </div></div>
    );
  }
  if (!biz) return <div className="pr-shell"><div className="pr-card pr-loading">Loading…</div></div>;

  return (
    <div className="pr-shell">
      <div className="pr-card">
        <div className="pr-biz">{biz.name}</div>
        {biz.address && <div className="pr-address">{biz.address}</div>}

        {step === 'rate' && (
          <>
            <h1 className="pr-title">How was your visit?</h1>
            <p className="pr-sub">Tap a face. It takes 10 seconds.</p>
            <div className="pr-faces" role="radiogroup" aria-label="Rating">
              {FACES.map((f) => (
                <button key={f.rating} type="button" role="radio" aria-checked={rating === f.rating}
                  className="pr-face" onClick={() => choose(f.rating)}>
                  <span className="pr-emoji">{f.emoji}</span>
                  <span className="pr-face-label">{f.label}</span>
                </button>
              ))}
            </div>
          </>
        )}

        {step === 'happy' && (
          <>
            <div className="pr-big-emoji">🎉</div>
            <h1 className="pr-title">So glad you enjoyed it!</h1>
            <p className="pr-sub">Would you share a few words on Google? It really helps a local business like ours.</p>
            {biz.googleReviewLink
              ? <GoogleButton href={biz.googleReviewLink}>Write a Google review</GoogleButton>
              : <p className="pr-sub">Thank you for visiting!</p>}
            <button type="button" className="pr-link" onClick={() => setStep('feedback')}>Or send a private note to the owner</button>
          </>
        )}

        {step === 'feedback' && (
          <form onSubmit={submit} className="pr-form">
            <h1 className="pr-title">{rating >= 4 ? 'Tell the owner' : 'Sorry we missed the mark'}</h1>
            <p className="pr-sub">{rating >= 4 ? 'Your note goes straight to the owner.' : 'What went wrong? This goes privately to the owner so they can fix it.'}</p>
            <textarea className="pr-input" rows={4} value={text} onChange={(e) => setText(e.target.value)}
              placeholder={rating >= 4 ? 'Anything we could do even better?' : 'e.g. food was cold, long wait…'} maxLength={2000} required={rating < 4} autoFocus />
            <div className="pr-row">
              <input className="pr-input" value={name} onChange={(e) => setName(e.target.value)} placeholder="Your name (optional)" maxLength={80} />
              <input className="pr-input" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="Phone, if you'd like a call back" inputMode="tel" maxLength={30} />
            </div>
            {formError && <div className="pr-error">{formError}</div>}
            <button className="pr-btn" type="submit" disabled={busy}>{busy ? 'Sending…' : 'Send to owner'}</button>
            <button type="button" className="pr-link" onClick={() => setStep('rate')}>← Change rating</button>
          </form>
        )}

        {step === 'thanks' && (
          <>
            <div className="pr-big-emoji">🙏</div>
            <h1 className="pr-title">Thank you!</h1>
            <p className="pr-sub">The owner will see your message today.</p>
            {biz.googleReviewLink && (
              <GoogleButton href={biz.googleReviewLink} primary={false}>You can also review us on Google</GoogleButton>
            )}
          </>
        )}

        {step !== 'thanks' && step !== 'happy' && biz.googleReviewLink && (
          <a className="pr-footer-link" href={biz.googleReviewLink} target="_blank" rel="noopener noreferrer">Prefer to go straight to Google reviews?</a>
        )}
      </div>
      <div className="pr-powered">Powered by Revsy</div>
    </div>
  );
}
