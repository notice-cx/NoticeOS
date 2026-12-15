import type { ProbeResult, WebhookDestination } from '@noticeos/contract';
import { DISCORD_TEST_MESSAGE } from '@noticeos/contract/provider-requests';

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
  destination: WebhookDestination, message: WebhookMessage | 'test', timeoutMs: number, fetchImpl: typeof fetch,
): Promise<Response> {
  const body = message === 'test'
    ? destination.format === 'slack' ? { text: DISCORD_TEST_MESSAGE } : { content: DISCORD_TEST_MESSAGE }
    : destination.format === 'slack' ? slackPayload(message) : { ...message, allowed_mentions: { parse: [] } };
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
