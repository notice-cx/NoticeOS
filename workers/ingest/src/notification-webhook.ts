import { webhookPlan, type WebhookRouting, type WebhookFormat, type NotificationRoute, type ProbeResult } from '@noticeos/contract';

type Destination = WebhookRouting['destinations'][number] & { url: string };
type Routing = { destinations: Destination[]; routes: WebhookRouting['routes'] };

export function webhookUrl(value: string | undefined): URL | null {
  const url = URL.parse(value ?? '');
  return url?.protocol === 'https:' && !url.username && !url.password && !url.hash ? url : null;
}

export function webhookFormat(url: URL): WebhookFormat {
  return ['hooks.slack.com', 'hooks.slack-gov.com'].includes(url.hostname) ? 'slack' : 'discord';
}

/** Only the current workspace's saved IDs can supply an omitted secret. */
export function readRouting(value: string, saved?: Routing): Routing | null {
  if (value.length > 64 * 1024) return null;
  let raw: unknown;
  try { raw = JSON.parse(value); } catch { return null; }
  const parsed = webhookPlan.safeParse(raw);
  if (!parsed.success) return null;
  const { routes } = parsed.data;
  const destinations: Destination[] = [];
  for (const item of parsed.data.destinations) {
    const url = webhookUrl(item.url ?? saved?.destinations.find(d => d.id === item.id)?.url);
    if (!url || destinations.some(d => d.id === item.id || d.label.toLowerCase() === item.label.toLowerCase() || d.url === url.href)) return null;
    destinations.push({ ...item, url: url.href });
  }
  if (!Object.values(routes).every(key => destinations.some(d => d.id === key))) return null;
  return { destinations, routes };
}

export function webhookRouting(fields: Record<string, string>): Routing | null {
  const url = webhookUrl(fields.DISCORD_WEBHOOK_URL);
  if (!url) return null;
  if (fields.NOTIFICATION_WEBHOOKS !== undefined) {
    const saved = readRouting(fields.NOTIFICATION_WEBHOOKS);
    return saved && destinationFor(saved).url === url.href ? saved : null;
  }
  return { destinations: [{ id: 'default', label: 'Default channel', format: webhookFormat(url), url: url.href }], routes: { default: 'default' } };
}

export function publicRouting(fields: Record<string, string>): WebhookRouting | undefined {
  const saved = webhookRouting(fields);
  if (!saved) return undefined;
  return { destinations: saved.destinations.map(({ id, label, format }) => ({ id, label, format })), routes: saved.routes };
}

export function destinationFor(saved: Routing, type?: NotificationRoute): Destination {
  const key = (type && saved.routes[type]) ?? saved.routes.default;
  return saved.destinations.find(d => d.id === key)!;
}

export interface WebhookMessage {
  content: string;
  embeds?: { title: string; description: string }[];
}

function slackPayload(message: WebhookMessage) {
  const lines = [message.content.replaceAll('**', '')];
  for (const { title, description } of message.embeds ?? []) {
    // Discord renders timestamps locally. Keep the instant legible on Slack.
    const details = description.replaceAll('**', '').replace(/<t:(\d+):f>/gu,
      (_, seconds: string) => new Date(Number(seconds) * 1000).toISOString().slice(0, 16).replace('T', ' ') + ' UTC');
    lines.push(title + '\n' + details);
  }
  const text = lines.join('\n\n').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return { text, mrkdwn: false, unfurl_links: false, unfurl_media: false };
}

export async function postWebhook(
  destination: Destination, message: WebhookMessage, timeoutMs: number, fetchImpl: typeof fetch,
): Promise<Response> {
  const body = destination.format === 'slack' ? slackPayload(message) : { ...message, allowed_mentions: { parse: [] } };
  return fetchImpl(destination.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    redirect: 'manual',
    signal: AbortSignal.timeout(timeoutMs),
  });
}

/** Connection tests and deliveries use the same verdict without echoing the URL or response body. */
export function webhookAnswer(status: number | null): { ok: boolean; result: ProbeResult } {
  if (status === null) return { ok: false, result: { outcome: 'invalid', failing: ['HTTPS webhook URL'], fix: { kind: 'replace' } } };
  if (status >= 200 && status < 300) return { ok: true, result: { outcome: 'answered' } };
  if (status === 401 || status === 403 || status === 404) {
    return { ok: false, result: { outcome: 'refused', status, fix: { kind: 'replace' } } };
  }
  if (status === 429) return { ok: false, result: { outcome: 'rate-limited', status, fix: { kind: 'wait' } } };
  return { ok: false, result: { outcome: 'unreachable', status } };
}
