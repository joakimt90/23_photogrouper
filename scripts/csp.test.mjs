import assert from 'node:assert/strict';
import * as configModule from '../next.config.ts';

let config = configModule.default?.default ?? configModule.default;
if (typeof config === 'function') config = await config('phase-production-build', { defaultConfig: {} });

const routes = await config.headers();
assert.equal(routes.length, 1);
assert.equal(routes[0].source, '/(.*)', 'headers apply to every route');
const csp = routes[0].headers.find((header) => header.key === 'Content-Security-Policy').value;

// Exact match: adding media playback must not loosen anything else, and any
// future directive change has to be made here deliberately.
assert.deepEqual(csp.split('; '), [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' blob: data:",
  "media-src 'self' blob:",
  "worker-src 'self' blob:",
  "connect-src 'self' blob: http://127.0.0.1:* http://localhost:*",
  "font-src 'self' data:",
  "manifest-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  'upgrade-insecure-requests',
]);
console.log('CSP allows local blob media and keeps every other directive unchanged.');
