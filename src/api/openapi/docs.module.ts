import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { Controller, Get, Module, Param, Redirect, Res } from '@nestjs/common';
import type { Response } from 'express';
import { notFound } from '../common/problem.js';
import { buildOpenApiDocument } from './document.js';

/** Swagger UI's static files, served from the installed package: nothing is loaded from a CDN. */
const swaggerUiDir = dirname(createRequire(import.meta.url).resolve('swagger-ui-dist/package.json'));
const assets = new Map([
  ['swagger-ui.css', 'text/css; charset=utf-8'],
  ['swagger-ui-bundle.js', 'text/javascript; charset=utf-8'],
  ['favicon-32x32.png', 'image/png'],
]);

// No inline script: the page's own configuration is served as a file, so the policy needs
// neither 'unsafe-inline' for scripts nor 'unsafe-eval'. Swagger UI sets style attributes, and
// "Try it out" calls this same origin.
const policy =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

const page = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Instantly gateway API</title>
  <link rel="stylesheet" href="/docs/swagger-ui.css">
  <link rel="icon" type="image/png" href="/docs/favicon-32x32.png">
</head>
<body>
  <div id="swagger-ui"></div>
  <script src="/docs/swagger-ui-bundle.js"></script>
  <script src="/docs/init.js"></script>
</body>
</html>`;

// Keys typed into "Authorize" stay in the tab's memory: persisting them would leave a secret
// key in the browser's local storage.
const init = `window.ui = SwaggerUIBundle({
  url: '/openapi.json',
  dom_id: '#swagger-ui',
  deepLinking: true,
  filter: true,
  displayRequestDuration: true,
  persistAuthorization: false,
});`;

function secure(res: Response): Response {
  res.setHeader('Content-Security-Policy', policy);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  return res;
}

/**
 * The OpenAPI document (`/openapi.json`) and Swagger UI to browse and call it (`/docs`). Only
 * mounted when `API_DOCS_ENABLED` is on — by default everywhere but production.
 */
@Controller()
export class DocsController {
  /** Built once: it describes the code, which doesn't change while the process runs. */
  private readonly document = JSON.stringify(buildOpenApiDocument());

  @Get()
  @Redirect('/docs', 302)
  root() {}

  @Get('openapi.json')
  openApi(@Res() res: Response) {
    res.type('application/json').setHeader('Access-Control-Allow-Origin', '*').send(this.document);
  }

  @Get('docs')
  docs(@Res() res: Response) {
    secure(res).setHeader('Cache-Control', 'no-cache').type('text/html; charset=utf-8').send(page);
  }

  @Get('docs/init.js')
  init(@Res() res: Response) {
    secure(res).setHeader('Cache-Control', 'no-cache').type('text/javascript; charset=utf-8').send(init);
  }

  /** Only the files the page uses, by exact name: a request can never name a path of its own. */
  @Get('docs/:asset')
  asset(@Param('asset') asset: string, @Res() res: Response) {
    const type = assets.get(asset);
    if (!type) throw notFound();
    secure(res).setHeader('Cache-Control', 'public, max-age=3600').type(type).sendFile(join(swaggerUiDir, asset));
  }
}

@Module({ controllers: [DocsController] })
export class DocsModule {}
