/**
 * Verifies the X-Twilio-Signature header.
 *
 * Base64 HMAC-SHA1, keyed with the account's auth token, over the exact public
 * URL followed by every POST parameter as name+value, sorted by name.
 *
 * Twilio recommends its SDK for this; we would pull in the whole SDK for these
 * few lines, so the tests pin our result to signatures produced by the SDK.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';

export const TWILIO_SIGNATURE_HEADER = 'x-twilio-signature';

export function twilioSignature(authToken: string, url: string, params: URLSearchParams): string {
  const names = [...new Set(params.keys())].sort();
  const payload = names
    .map((name) =>
      [...new Set(params.getAll(name))]
        .sort()
        .map((value) => name + value)
        .join(''),
    )
    .join('');

  return createHmac('sha1', authToken).update(url + payload, 'utf8').digest('base64');
}

/** Twilio signs the URL sometimes with and sometimes without the default port. */
function urlVariants(url: string): string[] {
  const match = /^https:\/\/([^/?#:]+)(:\d+)?(.*)$/.exec(url);
  if (!match) return [url];
  const [, host, port, rest] = match;
  if (port && port !== ':443') return [url, `https://${host}${rest}`];
  return [`https://${host}${rest}`, `https://${host}:443${rest}`];
}

export function verifyTwilioSignature(input: {
  authToken: string;
  /** The URL as Twilio called it — the public one, not what a proxy forwarded. */
  url: string;
  params: URLSearchParams;
  signature: string | undefined;
}): boolean {
  if (!input.signature) return false;
  const provided = Buffer.from(input.signature);

  return urlVariants(input.url).some((url) => {
    const expected = Buffer.from(twilioSignature(input.authToken, url, input.params));
    return expected.length === provided.length && timingSafeEqual(expected, provided);
  });
}

/**
 * Checks a request that came in on a Twilio route.
 *
 * Behind ngrok or a reverse proxy the request URL shows the internal host, so
 * the signed URL is rebuilt from configuration plus the raw query string.
 */
export function verifyTwilioRequest(
  request: { url: string; header: (name: string) => string | undefined },
  input: { authToken: string; publicUrl: string; params: URLSearchParams },
): boolean {
  const queryStart = request.url.indexOf('?');
  const query = queryStart === -1 ? '' : request.url.slice(queryStart);

  return verifyTwilioSignature({
    authToken: input.authToken,
    url: input.publicUrl + query,
    params: input.params,
    signature: request.header(TWILIO_SIGNATURE_HEADER),
  });
}
