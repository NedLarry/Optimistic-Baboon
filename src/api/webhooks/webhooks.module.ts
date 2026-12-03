import { Body, Controller, Delete, Get, HttpCode, Inject, Module, Param, Post, Put, Query } from '@nestjs/common';
import { z } from 'zod';
import type { MerchantContext } from '../../application/ports.js';
import { WebhookService } from '../../application/webhooks.js';
import { Auth, CurrentMerchant } from '../common/decorators.js';
import { found } from '../common/problem.js';
import { IdPipe, ZodPipe, integerQuery, pageQuery, requiredString } from '../common/validation.js';

export const setEndpointSchema = z.object({ url: requiredString(2048) });
export const rotateQuery = z.object({ graceHours: integerQuery(24) });
export const eventsQuery = z.object({ type: z.string().optional(), ...pageQuery });

/**
 * Your webhook endpoint for the mode of the key you call with. Events are POSTed to it as JSON,
 * signed in the `Instantly-Signature` header.
 */
@Controller('api/webhooks/endpoint')
@Auth('secret')
export class WebhookEndpointController {
  constructor(@Inject(WebhookService) private readonly webhooks: WebhookService) {}

  @Get()
  async get(@CurrentMerchant() merchant: MerchantContext) {
    return found(await this.webhooks.getEndpoint(merchant));
  }

  /**
   * Sets the endpoint URL. The first call creates the endpoint and returns its signing secret —
   * the only time it is shown. Later calls change the URL and keep the secret.
   */
  @Put()
  set(@CurrentMerchant() merchant: MerchantContext, @Body(new ZodPipe(setEndpointSchema)) body: z.infer<typeof setEndpointSchema>) {
    return this.webhooks.setEndpoint(merchant, body.url);
  }

  /**
   * Issues a new signing secret. For `graceHours` deliveries carry signatures from both secrets,
   * so you can deploy the new one without dropping events.
   */
  @Post('rotate-secret')
  @HttpCode(200)
  rotate(@CurrentMerchant() merchant: MerchantContext, @Query(new ZodPipe(rotateQuery)) q: z.infer<typeof rotateQuery>) {
    return this.webhooks.rotateSecret(merchant, q.graceHours);
  }

  /** Removes the endpoint. Undelivered events are abandoned; they can be resent once a new endpoint is set. */
  @Delete()
  @HttpCode(204)
  async remove(@CurrentMerchant() merchant: MerchantContext) {
    await this.webhooks.deleteEndpoint(merchant);
  }
}

@Controller('api/events')
@Auth('secret')
export class EventsController {
  constructor(@Inject(WebhookService) private readonly webhooks: WebhookService) {}

  @Get()
  list(@CurrentMerchant() merchant: MerchantContext, @Query(new ZodPipe(eventsQuery)) q: z.infer<typeof eventsQuery>) {
    return this.webhooks.listEvents(merchant, q.type, q);
  }

  /** An event with every delivery of it and every attempt of each delivery. */
  @Get(':id')
  get(@CurrentMerchant() merchant: MerchantContext, @Param('id', IdPipe) id: string) {
    return this.webhooks.getEvent(merchant, id);
  }

  /** Delivers the event again, now, to the current endpoint. */
  @Post(':id/resend')
  @HttpCode(202)
  resend(@CurrentMerchant() merchant: MerchantContext, @Param('id', IdPipe) id: string) {
    return this.webhooks.resend(merchant, id);
  }
}

@Module({ controllers: [WebhookEndpointController, EventsController] })
export class WebhooksModule {}
