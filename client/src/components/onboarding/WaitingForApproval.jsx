import { Logo } from '../Icons.jsx';
import '../../styles-bohemian.css';

// Shown after a new business saves its profile. Nothing else unlocks until the
// owner has had an onboarding call with Vaibhav and approved the account.
export default function WaitingForApproval({ businessName, bookingUrl, contactEmail }) {
  const mailto = contactEmail
    ? `mailto:${contactEmail}?subject=${encodeURIComponent(`Revsy onboarding call${businessName ? ` for ${businessName}` : ''}`)}`
    : null;

  return (
    <div className="boho-shell" role="status" aria-live="polite">
      <div className="boho-orbs" aria-hidden="true">
        <span className="boho-orb boho-orb--a" />
        <span className="boho-orb boho-orb--b" />
        <span className="boho-orb boho-orb--c" />
      </div>
      <div className="boho-frame">
        <div className="boho-brand">
          <Logo />
          <span>Revsy</span>
        </div>
        <p className="boho-kicker">One quick call first</p>
        <h1 className="boho-title">Let's talk before setup</h1>
        <p className="boho-lead">
          {businessName ? <>Thanks for signing up <strong>{businessName}</strong>. </> : <>Thanks for signing up. </>}
          Before you connect anything, we do a short 15-minute call to understand your business and set Revsy up the right way for you.
        </p>

        <ul className="boho-steps">
          <li className="done">Account created</li>
          <li className="current">Onboarding call with Vaibhav</li>
          <li className="pending">Connect Google</li>
          <li className="pending">Connect WhatsApp</li>
        </ul>

        {bookingUrl ? (
          <a className="boho-btn" href={bookingUrl} target="_blank" rel="noreferrer">
            Book your 15-minute call
          </a>
        ) : mailto ? (
          <a className="boho-btn" href={mailto}>
            Email Vaibhav to pick a time
          </a>
        ) : (
          <div className="boho-pill">We'll email you within a day to pick a time.</div>
        )}

        <div className="boho-pill" style={{ marginTop: 14 }}>
          <span className="boho-pulse" aria-hidden="true" />
          This page unlocks by itself right after our call.
        </div>

        {contactEmail ? <p className="boho-meta">Questions? {contactEmail}</p> : null}
      </div>
    </div>
  );
}
