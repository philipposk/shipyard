// Loaded into the sample app before anything else: calls to Stripe and Resend go to the local stand-in, never out.
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';

const port = Number(process.env.OUTSIDE_PORT);
const real = https.request;
https.request = function request(options, ...rest) {
  const host = options?.host ?? options?.hostname;
  if (host === 'api.stripe.com') return http.request({ ...options, protocol: 'http:', host: '127.0.0.1', port, agent: undefined }, ...rest);
  return real.call(https, options, ...rest);
};
syncBuiltinESMExports();

const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = String(input?.url ?? input);
  return url.startsWith('https://api.resend.com/') ? realFetch(url.replace('https://api.resend.com', `http://127.0.0.1:${port}`), init) : realFetch(input, init);
};
