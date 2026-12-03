import { randomBytes } from 'node:crypto';
import { Body, Controller, Get, HttpCode, Inject, Module, Param, Post, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { CheckoutService } from '../../application/payments.js';
import { AuditBodyAs, RateLimit } from '../common/decorators.js';
import { CheckoutTokenPipe, ZodPipe } from '../common/validation.js';
import { renderCheckoutPage } from './checkout-page.js';

export const cardSchema = z.object({
  number: z.string().nullish(),
  expiryMonth: z.number({ error: 'Must be an integer.' }).int('Must be an integer.'),
  expiryYear: z.number({ error: 'Must be an integer.' }).int('Must be an integer.'),
  cvv: z.string().nullish(),
});

/**
 * Called by the hosted checkout page in the customer's browser. The checkout token in the URL
 * is the only credential; no API key is involved.
 */
@Controller('api/checkout/:token')
export class CheckoutController {
  constructor(@Inject(CheckoutService) private readonly checkout: CheckoutService) {}

  @Get()
  get(@Param('token', CheckoutTokenPipe) token: string) {
    return this.checkout.get(token);
  }

  /** Charges the card. The card details are passed to the processor and never stored. */
  @Post('card')
  @HttpCode(200)
  @RateLimit('checkout')
  @AuditBodyAs('card')
  pay(@Param('token', CheckoutTokenPipe) token: string, @Body(new ZodPipe(cardSchema)) card: z.infer<typeof cardSchema>) {
    return this.checkout.payWithCard(token, card);
  }

  @Post('cancel')
  @HttpCode(200)
  @RateLimit('checkout')
  cancel(@Param('token', CheckoutTokenPipe) token: string) {
    return this.checkout.cancel(token);
  }
}

/** Serves the hosted checkout page that a payment's `checkoutUrl` points to. */
@Controller('checkout')
export class CheckoutPageController {
  @Get(':token')
  show(@Param('token', CheckoutTokenPipe) token: string, @Res({ passthrough: true }) res: Response) {
    const nonce = randomBytes(16).toString('base64');

    // The page handles card numbers: nothing may be framed, cached, or loaded from elsewhere.
    res.setHeader(
      'Content-Security-Policy',
      `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`,
    );
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.type('text/html; charset=utf-8');
    return renderCheckoutPage(token, nonce);
  }
}

@Module({ controllers: [CheckoutController, CheckoutPageController] })
export class CheckoutModule {}
