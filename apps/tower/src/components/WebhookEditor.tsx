import { useState, type FormEvent } from 'react';
import { Plus, Send } from 'lucide-react';
import type { ConnectVerdict } from '@noticeos/contract';
import {
  MAX_WEBHOOKS, NOTIFICATION_ROUTES, webhookLabelValid, type WebhookRouting, type NotificationRoute,
} from '@noticeos/contract/notifications';
import { Button } from '@/components/ui/button';
import { fieldClass } from '@/components/ui/field';
import { cn } from '@/lib/utils';

type Draft = WebhookRouting['destinations'][number] & { url?: string };
const field = cn(fieldClass, 'h-10 min-w-0 w-full px-3 text-sm');
const blank = (id: string): Draft => ({ id, label: '', format: 'discord', url: '' });

// The private HTTP installation has getRandomValues even without randomUUID.
function newDestination() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 15) | 64;
  bytes[8] = (bytes[8]! & 63) | 128;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  return blank([hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-'));
}

export function WebhookEditor({ saved, revision, canConnect, onSave, onClose }: {
  saved?: WebhookRouting;
  revision?: string | null;
  canConnect: boolean;
  onSave: (fields: Record<string, string>) => Promise<ConnectVerdict>;
  onClose: () => void;
}) {
  // Keep the revision and its destinations together, even during a refetch.
  const [original] = useState({ saved, revision });
  const [destinations, setDestinations] = useState<Draft[]>(() => saved?.destinations ?? [blank('default')]);
  const [routes, setRoutes] = useState<WebhookRouting['routes']>(() => saved?.routes ?? { default: 'default' });
  const [checking, setChecking] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState('');
  const change = (id: string, patch: Partial<Draft>) => {
    setDestinations(rows => rows.map(row => row.id === id ? { ...row, ...patch } : row));
    setError('');
  };
  const routeRows = Object.entries(NOTIFICATION_ROUTES) as [NotificationRoute, string][];
  const label = (id: string) => destinations.find(d => d.id === id)?.label.trim() || 'Unnamed webhook';
  const labels = destinations.map(d => d.label.trim().toLowerCase());
  const duplicate = new Set(labels.filter(Boolean)).size !== labels.filter(Boolean).length;
  const invalid = destinations.some(d => d.label.trim() && !webhookLabelValid(d.label));
  const complete = !duplicate && !invalid && destinations.every(d => d.label.trim() && (d.url === undefined || d.url.trim()));
  async function save(event: FormEvent) {
    event.preventDefault();
    if (!complete || checking || !canConnect) return;
    setChecking(true);
    setError('');
    try {
      const answer = await onSave({
        WEBHOOK_REVISION: original.revision ?? '',
        NOTIFICATION_WEBHOOKS: JSON.stringify({ destinations, routes }),
      });
      if (answer.verdict === 'accepted') {
        setDestinations([]);
        setDone(true);
      } else {
        setError('A webhook did not accept the test. Check the addresses and formats. Nothing was saved.');
      }
    } catch {
      setError('Check for duplicate addresses or reopen the panel to load the latest settings. Nothing was saved.');
    } finally { setChecking(false); }
  }

  if (done) return <>
    <p role="status" data-connect-state="accepted" className="text-sm">Webhooks tested and routing saved.</p>
    <Button type="button" className="mt-auto w-full" onClick={onClose} autoFocus>Done</Button>
  </>;
  if (original.revision && !original.saved) return <p role="alert">Reopen the panel to load saved destinations before editing.</p>;
  return <form onSubmit={save} className="flex flex-1 flex-col gap-4">
    <fieldset disabled={checking || !canConnect} className="flex min-w-0 flex-col gap-3">
      <legend className="sr-only">Webhooks</legend>
      <p className="text-sm text-muted-foreground">Name each channel once, then choose which notifications go there.</p>
      {destinations.map((row, index) => {
        const assigned = Object.values(routes).includes(row.id);
        const existing = original.saved?.destinations.some(d => d.id === row.id);
        return <fieldset key={row.id} className="grid min-w-0 gap-3 rounded-lg border p-3">
          <legend className="px-1 text-xs text-muted-foreground">Webhook {index + 1}</legend>
          <label className="grid gap-1 text-sm">Channel name *
            <input required maxLength={48} className={field} placeholder="Operations" value={row.label}
              onChange={event => change(row.id, { label: event.target.value })} />
          </label>
          {row.url === undefined ?
            <Button variant="outline" type="button" onClick={() => change(row.id, { url: '' })}>Replace webhook URL</Button> :
            <label className="grid gap-1 text-sm">Webhook URL *
              <input type="url" required pattern="https://.+" autoComplete="off" spellCheck={false} className={field}
                placeholder="https://…" value={row.url} onChange={event => {
                  const url = event.target.value;
                  const host = URL.parse(url)?.hostname;
                  change(row.id, { url, ...((host === 'hooks.slack.com' || host === 'hooks.slack-gov.com') && { format: 'slack' }) });
                }} />
            </label>}
          <label className="grid gap-1 text-sm">Message format
            <select className={field} value={row.format} onChange={event => change(row.id, { format: event.target.value === 'slack' ? 'slack' : 'discord' })}>
              <option value="discord">Discord, Fluxer or compatible</option>
              <option value="slack">Slack or compatible</option>
            </select>
          </label>
          {existing && row.url !== undefined ?
            <Button variant="ghost" type="button" onClick={() => change(row.id, { url: undefined })}>Keep saved URL</Button> : null}
          {destinations.length > 1 && (assigned ?
            <p className="text-xs text-muted-foreground">Reassign this channel below before removing it.</p> :
            <Button variant="ghost" type="button" onClick={() => setDestinations(rows => rows.filter(d => d.id !== row.id))}>Remove webhook</Button>)}
        </fieldset>;
      })}
      {duplicate || invalid ? <p role="alert" className="text-sm text-error">{duplicate ? 'Give each channel a different name.' : 'Use a short channel name without links or special characters.'}</p> : null}
      {destinations.length < MAX_WEBHOOKS ?
        <Button variant="outline" type="button" onClick={() => {
          const destination = newDestination();
          setDestinations(rows => [...rows, destination]);
        }}>
          <Plus className="size-4" />Add webhook
        </Button> : null}
    </fieldset>
    <fieldset disabled={checking || !canConnect} className="grid min-w-0 gap-3">
      <legend className="mb-2 text-sm font-semibold">Delivery by notification type</legend>
      <label className="grid gap-1 text-sm">Default channel
        <select className={field} value={routes.default} onChange={event => setRoutes({ ...routes, default: event.target.value })}>
          {destinations.map(d => <option key={d.id} value={d.id}>{label(d.id)}</option>)}
        </select>
      </label>
      {routeRows.map(([key, name]) => <label key={key} className="grid gap-1 text-sm">{name}
        <select className={field} value={routes[key] ?? ''} onChange={event => setRoutes({ ...routes, [key]: event.target.value || undefined })}>
          <option value="">Default · {label(routes.default)}</option>
          {destinations.map(d => <option key={d.id} value={d.id}>{label(d.id)}</option>)}
        </select>
      </label>)}
      <p className="text-xs text-muted-foreground">Daily revenue is sent only when enabled in Settings.</p>
    </fieldset>
    {error ? <p role="alert" className="text-sm text-error">{error}</p> : null}
    <p data-connect-cost="side-effect" className="mt-auto flex gap-2 text-sm text-muted-foreground"><Send className="size-4 shrink-0" />
      Saving posts a test message to each listed webhook.
    </p>
    <Button disabled={checking || !canConnect || !complete} type="submit">{checking ? 'Testing…' : 'Test and save'}</Button>
  </form>;
}
