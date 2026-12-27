import { useQueryClient } from '@tanstack/react-query';
import { useId, useState, type FormEvent } from 'react';
import { TEMPO_MPP_SALE_LOOKUP_PATH, TEMPO_MPP_SOURCE, type TempoMppSetup } from '@noticeos/contract/tempo-mpp';
import { Button } from '@/components/ui/button';
import { fieldClass } from '@/components/ui/field';
import { useConfigWritable } from '@/hooks/useConfigWritable';
import { ApiError } from '@/lib/api';
import { useTowerApi } from '@/lib/browser-context';
import { TEMPO_SETUP_KEY } from './tempo-setup-key';

/** The token each product accepts when this workspace asks it for a sale. Only
 * a customer server keeps them here: `setup.saleTokens` is null elsewhere. A
 * saved token is never sent back to the browser. */
export function TempoSaleTokens({ setup }: { setup: TempoMppSetup }) {
  const saved = setup.saleTokens;
  const mapped = [...new Set(setup.settings?.mappings.map(({ asset }) => asset))];
  if (saved === null || mapped.length === 0) return null;
  const names = new Map(setup.assets.map(({ id, name }) => [id, name]));
  return (
    <section className="grid max-w-3xl gap-2" aria-label="Sale record tokens">
      <h2 className="text-base font-medium">Sale record tokens</h2>
      <p className="text-sm text-muted-foreground">
        A payment counts in Money after the product confirms the sale. Save the token each product accepts
        at <code className="wrap-anywhere">{TEMPO_MPP_SALE_LOOKUP_PATH}</code>. The server’s administrator must also approve the product’s web address.
      </p>
      <ul className="divide-y divide-border">
        {mapped.map(asset => <TokenRow key={asset} asset={asset} name={names.get(asset) ?? asset} held={saved.includes(asset)} />)}
      </ul>
    </section>
  );
}

function TokenRow({ asset, name, held }: { asset: string; name: string; held: boolean }) {
  const api = useTowerApi();
  const queries = useQueryClient();
  const { writable } = useConfigWritable();
  const id = useId();
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState('');

  async function write(action: () => Promise<unknown>) {
    if (busy || !writable) return;
    setBusy(true);
    setRefusal('');
    try {
      await action();
      await queries.invalidateQueries({ queryKey: TEMPO_SETUP_KEY });
    } catch (error) {
      // A refusal without a sentence of its own carries only the server's code.
      setRefusal(error instanceof ApiError && error.message !== error.code ? error.message : 'Not saved. Try again.');
    } finally {
      // Saved or refused, the token leaves the screen.
      setToken('');
      setBusy(false);
    }
  }
  function submit(event: FormEvent) {
    event.preventDefault();
    if (token.trim()) void write(() => api.saveSiteToken(TEMPO_MPP_SOURCE, asset, token.trim()));
  }

  return (
    <li className="py-3">
      <form onSubmit={submit} className="grid items-end gap-2 sm:grid-cols-[1fr_auto]">
        <div className="grid min-w-0 gap-1.5">
          <label htmlFor={id} className="text-sm font-medium wrap-anywhere">{name}</label>
          <p id={`${id}-state`} className="text-sm text-muted-foreground">{held ? 'Token saved' : 'No token. Payments wait for a sale record.'}</p>
          <input id={id} type="password" value={token} maxLength={1024} autoComplete="off" spellCheck={false}
            placeholder={held ? 'Replace token' : 'Paste token'} disabled={!writable || busy}
            aria-describedby={`${id}-state`} aria-invalid={refusal ? true : undefined}
            onChange={event => setToken(event.target.value)} className={`${fieldClass} h-10 min-w-0 w-full px-3 font-mono`} />
        </div>
        <div className="flex gap-2">
          <Button type="submit" variant="outline" disabled={!writable || busy || token.trim() === ''}
            aria-label={`Save the token for ${name}`}>{busy ? 'Saving…' : 'Save token'}</Button>
          {held ? <Button type="button" variant="outline" disabled={!writable || busy} aria-label={`Remove the token for ${name}`}
            onClick={() => void write(() => api.deleteSiteToken(TEMPO_MPP_SOURCE, asset))}>Remove</Button> : null}
        </div>
      </form>
      {refusal ? <p role="alert" className="mt-1.5 text-sm text-error">{refusal}</p> : null}
    </li>
  );
}
