import { ConflictError, HOUR, type Mode, NotFoundError, newId } from '../domain/common.js';
import { WebhookDelivery, WebhookEndpoint, type WebhookEvent } from '../domain/webhooks.js';
import { newSecureToken } from './crypto.js';
import { webhookDeliveryDto, webhookEndpointDto, webhookEventDto } from './dtos.js';
import type { WebhookOptions } from './options.js';
import { type PageRequest, normalizePage, paged } from './paging.js';
import type { Clock, MerchantContext, UnitOfWork, WebhookRepository } from './ports.js';

/**
 * The transactional outbox. Publishing only adds rows inside the current transaction: the
 * event and its delivery are committed with the state change that raised them, or not at all.
 * Nothing is sent from here — `DeliverWebhooksJob` does that.
 */
export class EventPublisher {
  constructor(
    private readonly webhooks: WebhookRepository,
    private readonly clock: Clock,
  ) {}

  async publish(merchantId: string, mode: Mode, type: string, data: unknown): Promise<WebhookEvent> {
    const now = this.clock.now();
    const id = newId(now);
    const payload = JSON.stringify({ id, type, createdAt: now, livemode: mode === 'Live', data });

    const event: WebhookEvent = { id, merchantId, mode, type, payload, createdAt: now };
    await this.webhooks.addEvent(event);

    // The event is recorded even with no endpoint configured, so it can be listed and resent
    // once the merchant adds one.
    const endpoint = await this.webhooks.getEndpoint(merchantId, mode);
    if (endpoint) await this.webhooks.addDelivery(WebhookDelivery.create(id, merchantId, endpoint.id, now));

    return event;
  }
}

export class WebhookService {
  constructor(
    private readonly webhooks: WebhookRepository,
    private readonly uow: UnitOfWork,
    private readonly options: WebhookOptions,
    private readonly clock: Clock,
  ) {}

  async getEndpoint(ctx: MerchantContext) {
    const endpoint = await this.webhooks.getEndpoint(ctx.merchantId, ctx.mode);
    return endpoint ? webhookEndpointDto(endpoint) : null;
  }

  /** Creates the endpoint (returning its new secret) or changes its URL (keeping the secret). */
  async setEndpoint(ctx: MerchantContext, url: string) {
    const now = this.clock.now();
    const existing = await this.webhooks.getEndpoint(ctx.merchantId, ctx.mode);

    if (existing) {
      existing.changeUrl(url, this.options.allowPrivateNetworks, now);
      await this.webhooks.updateEndpoint(existing);
      return { endpoint: webhookEndpointDto(existing), secret: null };
    }

    const secret = newSecret();
    const endpoint = WebhookEndpoint.create(ctx.merchantId, ctx.mode, url, secret, this.options.allowPrivateNetworks, now);
    await this.webhooks.addEndpoint(endpoint);
    return { endpoint: webhookEndpointDto(endpoint), secret };
  }

  async rotateSecret(ctx: MerchantContext, graceHours: number) {
    const endpoint = await this.requireEndpoint(ctx);
    const secret = newSecret();
    endpoint.rotateSecret(secret, graceHours * HOUR, this.clock.now());
    await this.webhooks.updateEndpoint(endpoint);
    return { endpoint: webhookEndpointDto(endpoint), secret };
  }

  async deleteEndpoint(ctx: MerchantContext): Promise<void> {
    const endpoint = await this.requireEndpoint(ctx);
    await this.uow.inTransaction(async () => {
      await this.webhooks.abandonPending(endpoint.id, 'Endpoint removed', this.clock.now());
      await this.webhooks.removeEndpoint(endpoint.id);
    });
  }

  async listEvents(ctx: MerchantContext, type: string | undefined, page: Partial<PageRequest>) {
    const p = normalizePage(page);
    const { items, total } = await this.webhooks.listEvents(ctx.merchantId, ctx.mode, type, p);
    return paged(items.map(webhookEventDto), p, total);
  }

  /** An event with every delivery of it and every attempt of each delivery. */
  async getEvent(ctx: MerchantContext, eventId: string) {
    const event = await this.requireEvent(ctx, eventId);
    const deliveries = await this.webhooks.getDeliveries(eventId);
    return { event: webhookEventDto(event), deliveries: deliveries.map((d) => webhookDeliveryDto(d.delivery, d.attempts)) };
  }

  /** Queues a fresh delivery of an event to the current endpoint, attempted immediately. */
  async resend(ctx: MerchantContext, eventId: string) {
    await this.requireEvent(ctx, eventId);
    const endpoint = await this.webhooks.getEndpoint(ctx.merchantId, ctx.mode);
    if (!endpoint) throw new ConflictError('no_webhook_endpoint', 'Configure a webhook endpoint before resending events.');

    const delivery = WebhookDelivery.create(eventId, ctx.merchantId, endpoint.id, this.clock.now());
    await this.webhooks.addDelivery(delivery);
    return webhookDeliveryDto(delivery, []);
  }

  private async requireEndpoint(ctx: MerchantContext): Promise<WebhookEndpoint> {
    const endpoint = await this.webhooks.getEndpoint(ctx.merchantId, ctx.mode);
    if (!endpoint) throw new NotFoundError('No webhook endpoint is configured.');
    return endpoint;
  }

  private async requireEvent(ctx: MerchantContext, eventId: string): Promise<WebhookEvent> {
    const event = await this.webhooks.getEvent(ctx.merchantId, ctx.mode, eventId);
    if (!event) throw new NotFoundError(`Event '${eventId}' was not found.`);
    return event;
  }
}

const newSecret = () => `whsec_${newSecureToken()}`;
