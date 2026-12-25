import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { fieldClass } from '@/components/ui/field';
import { cn } from '@/lib/utils';
import type { BrowserEntry } from '@/lib/browser-entry';
import { useDocumentTitle } from '@/lib/document-title';

const EMAIL_FORMAT = '\\s*[^\\s@]+@[^\\s@]+\\.[^\\s@]+\\s*';

/** The public identity protocol precedes a workspace; no bound product API,
 * remembered email/code or browser-selected permission enters this form. */
export function SignInRoute({ entry }: { entry: BrowserEntry }) {
  const [email, setEmail] = useState('');
  const [otp, setOtp] = useState('');
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const request = useRef<AbortController | null>(null);
  const mounted = useRef(true);
  const emailField = useRef<HTMLInputElement>(null);
  const codeField = useRef<HTMLInputElement>(null);
  const invitation = entry.enrollment?.kind === 'invitation';
  useDocumentTitle('Sign in');
  useEffect(() => {
    if (busy) return;
    if (sent) {
      codeField.current?.focus();
      if (failed) codeField.current?.select();
    } else if (request.current) {
      emailField.current?.focus();
    }
  }, [sent, busy, failed]);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; request.current?.abort(); }; }, []);
  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const abort = new AbortController();
    request.current?.abort(); request.current = abort;
    setBusy(true); setFailed(false);
    try {
      const options = { enrollment: entry.enrollment, signal: abort.signal };
      const address = email.trim();
      if (sent) {
        await entry.auth.verify(address, otp, options);
        if (!mounted.current || abort.signal.aborted) return;
        setOtp(''); setEmail('');
        await entry.signedIn();
      } else {
        await entry.auth.request(address, options);
        if (mounted.current && !abort.signal.aborted) setSent(true);
      }
    } catch {
      if (mounted.current && !abort.signal.aborted) setFailed(true);
    } finally { if (mounted.current) setBusy(false); }
  }
  return <form className="flex flex-col gap-5" onSubmit={event => void submit(event)}>
    <div className="space-y-2">
      <h1 className="text-[1.875rem] leading-tight font-semibold tracking-[-0.04em]">{sent ? 'Check your email' : invitation ? 'Join workspace' : 'Sign in'}</h1>
      {sent ? <p className="text-sm leading-relaxed text-muted-foreground">
        Enter the six-digit code for <strong className="font-medium text-foreground wrap-anywhere">{email}</strong>.
      </p> : invitation ? <p className="text-sm leading-relaxed text-muted-foreground">Use the email address that received the invitation.</p> : null}
    </div>
    {sent ? <div className="space-y-1.5">
      <label className="block text-sm font-medium" htmlFor="sign-in-code">Email code *</label>
      <input ref={codeField} className={cn(fieldClass, 'h-12 w-full px-3 text-center text-xl tracking-[0.35em] tabular-nums')}
        id="sign-in-code" inputMode="numeric" autoComplete="one-time-code" required minLength={6} maxLength={6}
        pattern="[0-9]{6}" value={otp} disabled={busy} onChange={event => { setOtp(event.target.value); setFailed(false); }} />
    </div> : <div className="space-y-1.5">
      <label className="block text-sm font-medium" htmlFor="sign-in-email">Email *</label>
      {/* Chrome turns the Mac's text replacements off in every type="email" field, so this is a
        * text field with the email keyboard. A phone's keyboard must still not correct an address. */}
      <input ref={emailField} className={cn(fieldClass, 'h-12 w-full px-4 text-base')} id="sign-in-email" type="text" inputMode="email"
        autoCapitalize="none" autoCorrect={window.matchMedia?.('(pointer: coarse)').matches ? 'off' : undefined}
        pattern={EMAIL_FORMAT} title="Enter an email address, such as name@example.com."
        autoComplete="email" required value={email} disabled={busy} onChange={event => { setEmail(event.target.value); setFailed(false); }} />
    </div>}
    {failed ? <span role="status" data-status-for="sign-in" className="text-sm text-error">{sent ? 'Code not accepted. Try again.' : 'Code could not be sent. Try again.'}</span> : null}
    <Button className="min-h-12 text-base font-semibold" type="submit" disabled={busy}>
      {busy ? sent ? 'Signing in…' : 'Sending code…' : sent ? invitation ? 'Sign in and join' : 'Sign in' : 'Send code'}
    </Button>
    {sent ? <Button type="button" className="min-h-11 text-sm" variant="ghost" disabled={busy} onClick={() => { setSent(false); setOtp(''); setFailed(false); }}>Change email</Button> : null}
  </form>;
}
