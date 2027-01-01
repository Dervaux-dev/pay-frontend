import { useEffect, useMemo, useState } from 'react';

type Provider = 'mtn' | 'airtel';

type OrderInfo = {
  orderId: string;
  shortId: string | null;
  status: 'creating' | 'awaiting_payment' | 'paid' | 'expired' | 'failed';
  provider: Provider;
  phoneMasked: string;
  mode: 'mock' | 'live';
  totalRwf: string;
  providerTxId: string | null;
  failureReason: string | null;
  instructions: string;
  expiresAt: string;
  settledAt: string | null;
};

type PayState =
  | { stage: 'loading' }
  | { stage: 'select'; amountRwf: string; receiptNumber: string | null; mode: 'mock' | 'live' }
  | { stage: 'submitting'; amountRwf: string; receiptNumber: string | null; mode: 'mock' | 'live'; provider: Provider }
  | { stage: 'awaiting'; order: OrderInfo; receiptNumber: string | null }
  | { stage: 'paid'; order: OrderInfo; receiptNumber: string | null }
  | { stage: 'failed'; amountRwf: string; receiptNumber: string | null; mode: 'mock' | 'live'; message: string; expired?: boolean }
  | { stage: 'error'; message: string };

function getParams() {
  const params = new URLSearchParams(window.location.search);
  return {
    ref: params.get('ref') ?? '',
    amount: params.get('amount') ?? '',
    currency: params.get('currency') ?? 'RWF',
  };
}

function detectProvider(phone: string): Provider | null {
  const digits = phone.replace(/\D/g, '');
  let local = digits;
  if (digits.startsWith('250') && digits.length >= 5) local = digits.slice(3);
  else if (digits.startsWith('0') && digits.length >= 3) local = digits.slice(1);
  if (local.startsWith('78') || local.startsWith('79')) return 'mtn';
  if (local.startsWith('72') || local.startsWith('73')) return 'airtel';
  return null;
}

function providerLabel(p: Provider): string {
  return p === 'mtn' ? 'MTN MoMo' : 'Airtel Money';
}

function providerAccent(p: Provider): { bg: string; text: string; border: string } {
  if (p === 'mtn') {
    return { bg: '#FFCC00', text: '#111827', border: '#EAB308' };
  }
  return { bg: '#E60000', text: '#FFFFFF', border: '#B91C1C' };
}

function formatCountdown(expiresAtIso: string, nowMs: number): string {
  const remaining = Math.max(0, Math.floor((new Date(expiresAtIso).getTime() - nowMs) / 1000));
  const mins = Math.floor(remaining / 60);
  const secs = remaining % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

export default function App() {
  const { ref, amount, currency } = useMemo(() => getParams(), []);
  const [state, setState] = useState<PayState>({ stage: 'loading' });
  const [provider, setProvider] = useState<Provider>('mtn');
  const [phone, setPhone] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [mockBusy, setMockBusy] = useState(false);

  // Step 1: Load authoritative amount/status for this receipt
  useEffect(() => {
    if (!ref) {
      setState({ stage: 'error', message: 'Invalid payment link — missing payment reference.' });
      return;
    }

    const qs = new URLSearchParams({ ref });
    if (amount) qs.set('amount', amount);
    if (currency) qs.set('currency', currency);

    fetch(`/api/pay/quote?${qs.toString()}`)
      .then(async (r) => {
        const data = await r.json();
        if (!r.ok || data.error) throw new Error(data.error || 'Could not load receipt.');
        return data;
      })
      .then((data) => {
        const mode: 'mock' | 'live' = data.mode === 'live' ? 'live' : 'mock';
        const receiptNumber: string | null = data.receiptNumber ?? null;
        const order: OrderInfo | null = data.order ?? null;

        if (data.receiptStatus === 'paid' || order?.status === 'paid') {
          setState({
            stage: 'paid',
            receiptNumber,
            order: order ?? {
              orderId: ref,
              shortId: null,
              status: 'paid',
              provider: 'mtn',
              phoneMasked: '',
              mode,
              totalRwf: data.amountRwf,
              providerTxId: null,
              failureReason: null,
              instructions: '',
              expiresAt: new Date().toISOString(),
              settledAt: new Date().toISOString(),
            },
          });
          return;
        }

        if (order && (order.status === 'awaiting_payment' || order.status === 'creating')) {
          setProvider(order.provider);
          setState({ stage: 'awaiting', order, receiptNumber });
          return;
        }

        setState({ stage: 'select', amountRwf: data.amountRwf, receiptNumber, mode });
      })
      .catch((e) => setState({ stage: 'error', message: e.message }));
  }, [ref, amount, currency]);

  // Step 2: Poll payment status every 3s while awaiting customer PIN approval
  useEffect(() => {
    if (state.stage !== 'awaiting') return;

    const tick = setInterval(() => setNowMs(Date.now()), 1000);
    const poll = setInterval(() => {
      fetch(`/api/pay/${encodeURIComponent(ref)}`)
        .then((r) => r.json())
        .then((data: OrderInfo & { error?: string }) => {
          if (data.error) return;
          if (data.status === 'paid') {
            setState({ stage: 'paid', order: data, receiptNumber: state.receiptNumber });
          } else if (data.status === 'failed' || data.status === 'expired') {
            setState({
              stage: 'failed',
              amountRwf: data.totalRwf,
              receiptNumber: state.receiptNumber,
              mode: data.mode,
              expired: data.status === 'expired',
              message:
                data.failureReason ||
                (data.status === 'expired'
                  ? 'The PIN prompt timed out before it was approved.'
                  : 'The payment was declined or cancelled.'),
            });
          } else {
            setState({ stage: 'awaiting', order: data, receiptNumber: state.receiptNumber });
          }
        })
        .catch(() => {/* transient network error, retry on next poll */});
    }, 3000);

    return () => {
      clearInterval(tick);
      clearInterval(poll);
    };
  }, [state.stage, state.stage === 'awaiting' ? state.receiptNumber : null, ref]);

  const handlePhoneChange = (value: string) => {
    setPhone(value);
    setFormError(null);
    const guessed = detectProvider(value);
    if (guessed) setProvider(guessed);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (state.stage !== 'select' && state.stage !== 'failed') return;

    const trimmed = phone.trim();
    if (!trimmed) {
      setFormError(`Enter your ${providerLabel(provider)} phone number.`);
      return;
    }

    setFormError(null);
    const { amountRwf, receiptNumber, mode } = state;
    setState({ stage: 'submitting', amountRwf, receiptNumber, mode, provider });

    try {
      const res = await fetch('/api/pay', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ref,
          provider,
          phone: trimmed,
          amount: parseFloat(amountRwf),
          currency: 'RWF',
        }),
      });
      const data = await res.json();
      if (!res.ok || data.error) {
        setState({ stage: 'select', amountRwf, receiptNumber, mode });
        setFormError(data.error || 'Could not start payment.');
        return;
      }

      if (data.status === 'paid') {
        setState({ stage: 'paid', order: data, receiptNumber });
        return;
      }
      setNowMs(Date.now());
      setState({ stage: 'awaiting', order: data, receiptNumber });
    } catch {
      setState({ stage: 'select', amountRwf, receiptNumber, mode });
      setFormError('Network error. Please check your connection and try again.');
    }
  };

  const handleMockOutcome = async (outcome: 'confirm' | 'fail') => {
    if (state.stage !== 'awaiting' || mockBusy) return;
    setMockBusy(true);
    try {
      const endpoint = outcome === 'confirm' ? 'mock-confirm' : 'mock-fail';
      const res = await fetch(`/api/pay/${encodeURIComponent(ref)}/${endpoint}`, {
        method: 'POST',
      });
      const data = await res.json();
      if (data.status === 'paid') {
        setState({ stage: 'paid', order: data, receiptNumber: state.receiptNumber });
      } else if (data.status === 'failed') {
        setState({
          stage: 'failed',
          amountRwf: data.totalRwf,
          receiptNumber: state.receiptNumber,
          mode: data.mode,
          message: data.failureReason || 'Simulated payment failure.',
        });
      }
    } finally {
      setMockBusy(false);
    }
  };

  const handleRetry = () => {
    if (state.stage !== 'failed') return;
    setFormError(null);
    setState({
      stage: 'select',
      amountRwf: state.amountRwf,
      receiptNumber: state.receiptNumber,
      mode: state.mode,
    });
  };

  const pageStyle: React.CSSProperties = {
    minHeight: '100vh',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    fontFamily: 'system-ui, -apple-system, sans-serif',
    backgroundColor: '#111827',
    color: '#F9FAFB',
    padding: '20px',
    boxSizing: 'border-box',
  };

  const cardStyle: React.CSSProperties = {
    backgroundColor: '#1F2937',
    borderRadius: '18px',
    padding: '28px 24px',
    maxWidth: '400px',
    width: '100%',
    boxShadow: '0 12px 32px rgba(0,0,0,0.45)',
    border: '1px solid #374151',
    boxSizing: 'border-box',
  };

  const mockBannerStyle: React.CSSProperties = {
    display: 'inline-block',
    backgroundColor: '#374151',
    color: '#FDE68A',
    fontSize: '11px',
    fontWeight: 700,
    letterSpacing: '0.06em',
    textTransform: 'uppercase',
    padding: '4px 10px',
    borderRadius: '999px',
    marginBottom: '12px',
    border: '1px solid #F59E0B',
  };

  if (state.stage === 'loading') {
    return (
      <div style={pageStyle}>
        <div style={{ ...cardStyle, textAlign: 'center' }}>
          <p style={{ color: '#D1D5DB', margin: 0 }}>Loading payment details…</p>
        </div>
      </div>
    );
  }

  if (state.stage === 'error') {
    return (
      <div style={pageStyle}>
        <div style={{ ...cardStyle, textAlign: 'center' }}>
          <h2 style={{ color: '#F87171', marginTop: 0 }}>Unable to Load Payment</h2>
          <p style={{ color: '#D1D5DB', marginBottom: 0 }}>{state.message}</p>
        </div>
      </div>
    );
  }

  if (state.stage === 'paid') {
    return (
      <div style={pageStyle}>
        <div style={{ ...cardStyle, textAlign: 'center' }}>
          {state.order.mode === 'mock' && <div style={mockBannerStyle}>Test Mode (Mock)</div>}
          <div style={{ fontSize: '56px', lineHeight: 1 }}>✅</div>
          <h2 style={{ color: '#34D399', margin: '14px 0 6px' }}>Payment Received</h2>
          <div style={{ fontSize: '28px', fontWeight: 700, marginBottom: '8px' }}>
            {Number(state.order.totalRwf).toLocaleString()} RWF
          </div>
          <p style={{ color: '#9CA3AF', fontSize: '14px', margin: '0 0 16px' }}>
            Paid via {providerLabel(state.order.provider)}
            {state.order.phoneMasked ? ` (${state.order.phoneMasked})` : ''}
          </p>
          <div
            style={{
              backgroundColor: '#111827',
              borderRadius: '10px',
              padding: '12px',
              fontSize: '12px',
              color: '#9CA3AF',
              textAlign: 'left',
              display: 'grid',
              gap: '6px',
            }}
          >
            {state.receiptNumber && (
              <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                <span>Receipt</span>
                <strong style={{ color: '#F3F4F6' }}>{state.receiptNumber}</strong>
              </div>
            )}
            {state.order.providerTxId && (
              <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                <span>Ref</span>
                <strong style={{ color: '#F3F4F6' }}>{state.order.providerTxId}</strong>
              </div>
            )}
            {state.order.settledAt && (
              <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                <span>Time</span>
                <span style={{ color: '#D1D5DB' }}>
                  {new Date(state.order.settledAt).toLocaleString()}
                </span>
              </div>
            )}
          </div>
        </div>
      </div>
    );
  }

  if (state.stage === 'awaiting') {
    const accent = providerAccent(state.order.provider);
    return (
      <div style={pageStyle}>
        <div style={{ ...cardStyle, textAlign: 'center' }}>
          {state.order.mode === 'mock' && <div style={mockBannerStyle}>Test Mode (Mock)</div>}
          <div
            style={{
              display: 'inline-block',
              backgroundColor: accent.bg,
              color: accent.text,
              fontWeight: 700,
              fontSize: '13px',
              padding: '5px 14px',
              borderRadius: '999px',
              marginBottom: '12px',
            }}
          >
            {providerLabel(state.order.provider)}
          </div>
          <h2 style={{ margin: '4px 0', fontSize: '22px' }}>Approve on Your Phone</h2>
          <div style={{ fontSize: '30px', fontWeight: 700, color: '#34D399', margin: '10px 0 4px' }}>
            {Number(state.order.totalRwf).toLocaleString()} RWF
          </div>
          <p style={{ color: '#9CA3AF', fontSize: '13px', margin: '0 0 18px' }}>
            Sent to <strong style={{ color: '#F3F4F6' }}>{state.order.phoneMasked}</strong>
          </p>

          <div
            style={{
              backgroundColor: '#111827',
              borderRadius: '12px',
              padding: '14px',
              fontSize: '14px',
              color: '#E5E7EB',
              lineHeight: 1.5,
              border: `1px solid ${accent.border}`,
              marginBottom: '16px',
            }}
          >
            {state.order.instructions}
          </div>

          <p style={{ color: '#9CA3AF', fontSize: '13px', margin: '0 0 6px' }}>
            Waiting for PIN confirmation…
          </p>
          <p style={{ color: '#6B7280', fontSize: '12px', margin: 0 }}>
            Time remaining: {formatCountdown(state.order.expiresAt, nowMs)}
          </p>

          {state.order.mode === 'mock' && (
            <div style={{ display: 'flex', gap: '10px', marginTop: '20px' }}>
              <button
                type="button"
                disabled={mockBusy}
                onClick={() => handleMockOutcome('confirm')}
                style={{
                  flex: 1,
                  padding: '11px',
                  borderRadius: '10px',
                  border: 'none',
                  backgroundColor: '#10B981',
                  color: '#FFFFFF',
                  fontWeight: 700,
                  cursor: 'pointer',
                }}
              >
                Simulate Approve
              </button>
              <button
                type="button"
                disabled={mockBusy}
                onClick={() => handleMockOutcome('fail')}
                style={{
                  flex: 1,
                  padding: '11px',
                  borderRadius: '10px',
                  border: 'none',
                  backgroundColor: '#EF4444',
                  color: '#FFFFFF',
                  fontWeight: 700,
                  cursor: 'pointer',
                }}
              >
                Simulate Fail
              </button>
            </div>
          )}
        </div>
      </div>
    );
  }

  if (state.stage === 'failed') {
    return (
      <div style={pageStyle}>
        <div style={{ ...cardStyle, textAlign: 'center' }}>
          {state.mode === 'mock' && <div style={mockBannerStyle}>Test Mode (Mock)</div>}
          <div style={{ fontSize: '52px', lineHeight: 1 }}>{state.expired ? '⏰' : '❌'}</div>
          <h2 style={{ color: '#F87171', margin: '12px 0 8px' }}>
            {state.expired ? 'Payment Timed Out' : 'Payment Failed'}
          </h2>
          <p style={{ color: '#D1D5DB', fontSize: '14px', margin: '0 0 20px' }}>{state.message}</p>
          <button
            type="button"
            onClick={handleRetry}
            style={{
              width: '100%',
              padding: '14px',
              borderRadius: '12px',
              border: 'none',
              backgroundColor: '#3B82F6',
              color: '#FFFFFF',
              fontSize: '16px',
              fontWeight: 700,
              cursor: 'pointer',
            }}
          >
            Try Again
          </button>
        </div>
      </div>
    );
  }

  // stage === 'select' | 'submitting'
  const isSubmitting = state.stage === 'submitting';
  const activeAccent = providerAccent(provider);

  return (
    <div style={pageStyle}>
      <div style={cardStyle}>
        <div style={{ textAlign: 'center' }}>
          {state.mode === 'mock' && <div style={mockBannerStyle}>Test Mode (Mock)</div>}
          <h2 style={{ margin: '0 0 4px', fontSize: '21px' }}>Pay with Mobile Money</h2>
          {state.receiptNumber && (
            <p style={{ margin: '0 0 6px', color: '#9CA3AF', fontSize: '13px' }}>
              Receipt {state.receiptNumber}
            </p>
          )}
          <div style={{ fontSize: '32px', fontWeight: 800, color: '#34D399', margin: '10px 0 20px' }}>
            {Number(state.amountRwf).toLocaleString()} RWF
          </div>
        </div>

        <form onSubmit={handleSubmit}>
          <div style={{ fontSize: '13px', color: '#9CA3AF', marginBottom: '8px', fontWeight: 600 }}>
            Choose network
          </div>
          <div style={{ display: 'flex', gap: '10px', marginBottom: '18px' }}>
            {(['mtn', 'airtel'] as const).map((p) => {
              const selected = provider === p;
              const accent = providerAccent(p);
              return (
                <button
                  key={p}
                  type="button"
                  disabled={isSubmitting}
                  onClick={() => {
                    setProvider(p);
                    setFormError(null);
                  }}
                  style={{
                    flex: 1,
                    padding: '12px 10px',
                    borderRadius: '12px',
                    cursor: 'pointer',
                    fontWeight: 700,
                    fontSize: '14px',
                    border: selected ? `2px solid ${accent.border}` : '2px solid #374151',
                    backgroundColor: selected ? accent.bg : '#111827',
                    color: selected ? accent.text : '#D1D5DB',
                  }}
                >
                  {providerLabel(p)}
                </button>
              );
            })}
          </div>

          <label
            htmlFor="momo-phone"
            style={{ display: 'block', fontSize: '13px', color: '#9CA3AF', marginBottom: '6px', fontWeight: 600 }}
          >
            {providerLabel(provider)} Phone Number
          </label>
          <input
            id="momo-phone"
            type="tel"
            inputMode="tel"
            autoComplete="tel"
            disabled={isSubmitting}
            placeholder={provider === 'mtn' ? '0788 123 456' : '0731 123 456'}
            value={phone}
            onChange={(e) => handlePhoneChange(e.target.value)}
            style={{
              width: '100%',
              padding: '14px',
              borderRadius: '10px',
              border: '1px solid #4B5563',
              backgroundColor: '#111827',
              color: '#F9FAFB',
              fontSize: '17px',
              letterSpacing: '0.03em',
              boxSizing: 'border-box',
              outline: 'none',
            }}
          />
          <p style={{ fontSize: '12px', color: '#6B7280', margin: '6px 0 0' }}>
            {provider === 'mtn'
              ? 'MTN Rwanda numbers start with 078 or 079'
              : 'Airtel Rwanda numbers start with 072 or 073'}
          </p>

          {formError && (
            <div
              style={{
                marginTop: '12px',
                padding: '10px 12px',
                borderRadius: '8px',
                backgroundColor: '#3F1D1D',
                color: '#FCA5A5',
                fontSize: '13px',
              }}
            >
              {formError}
            </div>
          )}

          <button
            type="submit"
            disabled={isSubmitting}
            style={{
              width: '100%',
              marginTop: '20px',
              padding: '15px',
              borderRadius: '12px',
              border: 'none',
              backgroundColor: isSubmitting ? '#4B5563' : activeAccent.bg,
              color: isSubmitting ? '#E5E7EB' : activeAccent.text,
              fontSize: '16px',
              fontWeight: 800,
              cursor: isSubmitting ? 'not-allowed' : 'pointer',
            }}
          >
            {isSubmitting
              ? `Sending ${providerLabel(provider)} Prompt…`
              : `Pay ${Number(state.amountRwf).toLocaleString()} RWF`}
          </button>
        </form>
      </div>
    </div>
  );
}
