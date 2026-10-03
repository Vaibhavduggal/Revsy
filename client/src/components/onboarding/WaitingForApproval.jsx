import { Logo } from '../Icons.jsx';
import '../../styles-bohemian.css';

export default function WaitingForApproval({
  businessName,
  googleConnected,
  googleAccountEmail,
  onConnectGoogle,
}) {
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
        <p className="boho-kicker">Almost there</p>
        <h1 className="boho-title">Waiting for approval</h1>
        <p className="boho-lead">
          {businessName ? (
            <>We received your request for <strong>{businessName}</strong>. Our team is reviewing your account — usually within a day.</>
          ) : (
            <>We received your request. Our team is reviewing your account — usually within a day.</>
          )}
        </p>

        <ul className="boho-steps">
          <li className="done">Account created</li>
          <li className={googleConnected ? 'done' : 'current'}>
            {googleConnected ? 'Google connected' : 'Connect Google (recommended while you wait)'}
          </li>
          <li className="pending">Admin approval</li>
          <li className="pending">WhatsApp setup</li>
        </ul>

        {googleConnected ? (
          <div className="boho-pill">
            <span className="boho-pulse" aria-hidden="true" />
            Checking for approval every few seconds…
          </div>
        ) : (
          <button type="button" className="boho-btn" onClick={onConnectGoogle}>
            Connect Google Business Profile
          </button>
        )}

        {googleConnected && googleAccountEmail ? (
          <p className="boho-meta">Signed in as {googleAccountEmail}</p>
        ) : null}

        <p className="boho-foot">
          Need help? Reply to the message from your Revsy contact — we approve businesses personally.
        </p>
      </div>
    </div>
  );
}
