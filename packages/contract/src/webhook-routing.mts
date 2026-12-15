import { z } from 'zod';
import { MAX_WEBHOOKS, webhookLabelValid, type WebhookRouting, type WebhookFormat, type NotificationRoute } from './provider-requests.mjs';

const id = z.union([z.literal('default'), z.string().uuid()]);
const webhookPlan = z.object({
  destinations: z.array(z.object({
    id, label: z.string().trim().refine(webhookLabelValid), format: z.enum(['discord', 'slack']),
    url: z.string().trim().max(4096).optional(),
  }).strict()).min(1).max(MAX_WEBHOOKS),
  routes: z.object({ default: id, backup: id.optional(), errors: id.optional(), sources: id.optional(), revenue: id.optional() }).strict(),
}).strict();

export type WebhookDestination = WebhookRouting['destinations'][number] & { url: string };
type Routing = { destinations: WebhookDestination[]; routes: WebhookRouting['routes'] };

const address = z.url({ protocol: /^https$/u, normalize: true });

export function webhookUrl(value: string | undefined): string | null {
  const parsed = address.safeParse(value);
  if (!parsed.success || parsed.data.includes('#') || /^https:\/\/[^/?]*@/u.test(parsed.data)) return null;
  return parsed.data;
}

export function webhookFormat(url: string): WebhookFormat {
  return /^https:\/\/hooks\.slack(?:-gov)?\.com\//u.test(url) ? 'slack' : 'discord';
}

/** Only the current workspace's saved IDs can supply an omitted secret. */
export function readRouting(value: string, saved?: Routing): Routing | null {
  if (value.length > 64 * 1024) return null;
  let raw: unknown;
  try { raw = JSON.parse(value); } catch { return null; }
  const parsed = webhookPlan.safeParse(raw);
  if (!parsed.success) return null;
  const { routes } = parsed.data;
  const destinations: WebhookDestination[] = [];
  for (const item of parsed.data.destinations) {
    const url = webhookUrl(item.url ?? saved?.destinations.find(d => d.id === item.id)?.url);
    if (!url || destinations.some(d => d.id === item.id || d.label.toLowerCase() === item.label.toLowerCase() || d.url === url)) return null;
    destinations.push({ ...item, url });
  }
  if (!Object.values(routes).every(key => destinations.some(d => d.id === key))) return null;
  return { destinations, routes };
}

export function webhookRouting(fields: Record<string, string>): Routing | null {
  const url = webhookUrl(fields.DISCORD_WEBHOOK_URL);
  if (!url) return null;
  if (fields.NOTIFICATION_WEBHOOKS !== undefined) {
    const saved = readRouting(fields.NOTIFICATION_WEBHOOKS);
    return saved && destinationFor(saved).url === url ? saved : null;
  }
  return { destinations: [{ id: 'default', label: 'Default channel', format: webhookFormat(url), url }], routes: { default: 'default' } };
}

export function publicRouting(fields: Record<string, string>): WebhookRouting | undefined {
  const saved = webhookRouting(fields);
  if (!saved) return undefined;
  return { destinations: saved.destinations.map(({ id, label, format }) => ({ id, label, format })), routes: saved.routes };
}

export function destinationFor(saved: Routing, type?: NotificationRoute): WebhookDestination {
  const key = (type && saved.routes[type]) ?? saved.routes.default;
  return saved.destinations.find(d => d.id === key)!;
}
