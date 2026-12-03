import { lookup as dnsLookup } from 'node:dns';
import { type LookupFunction, isIP } from 'node:net';
import { Agent, request } from 'undici';
import type { WebhookOptions } from '../application/options.js';
import type { WebhookSendResult, WebhookSender } from '../application/ports.js';
import { MaxResponseSnippetLength } from '../domain/webhooks.js';
import { isPublicAddress } from './network-guard.js';

const refusal = (host: string) => `Refusing to deliver to ${host}: it does not resolve to a public address.`;

/**
 * A DNS lookup that only ever returns addresses the guard allows. The socket connects to the
 * address this returns — never by name — so DNS cannot answer differently between the check
 * and the connect.
 */
export function guardedLookup(allowPrivateNetworks: boolean): LookupFunction {
  return (hostname, options, callback) => {
    dnsLookup(hostname, { all: true, family: options.family ?? 0, hints: options.hints ?? 0 }, (error, addresses) => {
      if (error) return callback(error, '', 0);
      const allowed = addresses.filter((a) => allowPrivateNetworks || isPublicAddress(a.address));
      if (allowed.length === 0) return callback(Object.assign(new Error(refusal(hostname)), { code: 'ENOTPUBLIC' }), '', 0);
      if (options.all) (callback as unknown as (e: null, a: typeof allowed) => void)(null, allowed);
      else callback(null, allowed[0]!.address, allowed[0]!.family);
    });
  };
}

export class HttpWebhookSender implements WebhookSender {
  private readonly agent: Agent;

  constructor(private readonly options: WebhookOptions) {
    this.agent = new Agent({
      connect: { lookup: guardedLookup(options.allowPrivateNetworks), timeout: options.timeoutSeconds * 1000 },
      keepAliveTimeout: 30_000,
    });
  }

  async send(url: string, body: string, headers: Record<string, string>): Promise<WebhookSendResult> {
    const started = performance.now();
    const elapsed = () => Math.round(performance.now() - started);

    try {
      // A literal IP never goes through DNS lookup, so it is checked here instead.
      const host = new URL(url).hostname.replace(/^\[|\]$/g, '');
      if (isIP(host) && !this.options.allowPrivateNetworks && !isPublicAddress(host))
        return { statusCode: null, error: refusal(host), responseBody: null, durationMs: elapsed() };

      // undici's request() never follows redirects: a redirect could point anywhere, including inside.
      const response = await request(url, {
        method: 'POST',
        body,
        headers: { ...headers, 'content-type': 'application/json; charset=utf-8', 'user-agent': 'Instantly-Webhooks/1.0' },
        dispatcher: this.agent,
        signal: AbortSignal.timeout(this.options.timeoutSeconds * 1000),
      });
      const snippet = await readSnippet(response.body);
      return { statusCode: response.statusCode, error: null, responseBody: snippet, durationMs: elapsed() };
    } catch (error) {
      const err = error as Error & { cause?: Error };
      const message =
        err.name === 'TimeoutError' || err.name === 'AbortError'
          ? `Timed out after ${this.options.timeoutSeconds}s`
          : (err.cause?.message ?? err.message);
      return { statusCode: null, error: message, responseBody: null, durationMs: elapsed() };
    }
  }

  async close(): Promise<void> {
    await this.agent.close();
  }
}

async function readSnippet(body: AsyncIterable<Buffer> & { destroy(): void }): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of body) {
    chunks.push(chunk);
    size += chunk.length;
    if (size >= MaxResponseSnippetLength) break;
  }
  body.destroy();
  if (size === 0) return null;
  return Buffer.concat(chunks).subarray(0, MaxResponseSnippetLength).toString('utf8');
}
