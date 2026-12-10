/**
 * internal:security/sigv4 — AWS Signature Version 4 request signing and URL
 * presigning helpers.
 *
 * AWS Signature Version 4 reference:
 * https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-authenticating-requests.html
 *
 * Shared canonical-request construction, string-to-sign formatting, and
 * HMAC-SHA-256 signing-key derivation back both `signSigV4Request()` (header
 * signing) and `presignSigV4Url()` (query-parameter presigning).
 *
 * @internal
 */
import { encodeHex } from 'fino:bytes';
import { digest, hmac } from 'internal:openssl';
import { toBytes } from 'internal:security/encoding';

/** AWS SigV4 credentials used to derive the signing key. */
export interface SigV4Credentials {
  /** Access key id used in the SigV4 credential scope. */
  accessKeyId: string;
  /** Secret access key used to derive the SigV4 signing key. */
  secretAccessKey: string;
  /** Optional temporary-session token sent as `x-amz-security-token`. */
  sessionToken?: string;
}

/** Options for signing an HTTP request with AWS Signature Version 4. */
export interface SigV4SignOptions {
  /** AWS region used in the credential scope. */
  region: string;
  /** SigV4 service name. Defaults to `'s3'`. */
  service?: string;
  /** Credentials used to derive the signature. */
  credentials: SigV4Credentials;
  /** Signing timestamp. Defaults to the current time. */
  now?: Date;
  /** Payload hash to sign. Defaults to `'UNSIGNED-PAYLOAD'`. */
  payloadHash?: string;
}

/** Options for creating a SigV4 presigned URL. */
export interface SigV4PresignOptions {
  /** AWS region used in the credential scope. */
  region: string;
  /** SigV4 service name. Defaults to `'s3'`. */
  service?: string;
  /** Credentials used to derive the URL signature. */
  credentials: SigV4Credentials;
  /** Signing timestamp. Defaults to the current time. */
  now?: Date;
  /** URL lifetime in seconds. Defaults to `900`. */
  expiresIn?: number;
}

interface SigV4Context {
  date: string;
  stamp: string;
  scope: string;
  region: string;
  service: string;
  credentials: SigV4Credentials;
}

function amzDate(date: Date): string {
  return date.toISOString().replace(/[:-]|\.\d{3}/g, '');
}

function shortDate(date: Date): string {
  return amzDate(date).slice(0, 8);
}

function encodePath(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/').replace(/%2F/g, '/');
}

function canonicalQuery(params: URLSearchParams): string {
  return [...params.entries()]
    .sort(([a, av], [b, bv]) => (a === b ? (av < bv ? -1 : av > bv ? 1 : 0) : a < b ? -1 : 1))
    .map(
      ([k, v]) =>
        `${encodeURIComponent(k).replace(/%20/g, '+')}=${encodeURIComponent(v).replace(/%20/g, '+')}`,
    )
    .join('&');
}

function signingKey(secret: string, date: string, region: string, service: string): Uint8Array {
  const kDate = hmac('sha-256', toBytes(`AWS4${secret}`), toBytes(date));
  const kRegion = hmac('sha-256', kDate, toBytes(region));
  const kService = hmac('sha-256', kRegion, toBytes(service));
  return hmac('sha-256', kService, toBytes('aws4_request'));
}

function createSigV4Context(options: {
  region: string;
  service?: string;
  credentials: SigV4Credentials;
  now?: Date;
}): SigV4Context {
  const now = options.now ?? new Date();
  const service = options.service ?? 's3';
  const date = shortDate(now);
  const stamp = amzDate(now);
  return {
    date,
    stamp,
    scope: `${date}/${options.region}/${service}/aws4_request`,
    region: options.region,
    service,
    credentials: options.credentials,
  };
}

function computeSigV4Signature(
  ctx: SigV4Context,
  request: {
    method: string;
    url: URL;
    canonicalHeaders: string;
    signedHeaders: string;
    payloadHash: string;
  },
): string {
  const canonical = [
    request.method.toUpperCase(),
    encodePath(request.url.pathname || '/'),
    canonicalQuery(request.url.searchParams),
    request.canonicalHeaders,
    request.signedHeaders,
    request.payloadHash,
  ].join('\n');
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    ctx.stamp,
    ctx.scope,
    encodeHex(digest('sha-256', toBytes(canonical))),
  ].join('\n');
  return encodeHex(
    hmac(
      'sha-256',
      signingKey(ctx.credentials.secretAccessKey, ctx.date, ctx.region, ctx.service),
      toBytes(stringToSign),
    ),
  );
}

/**
 * Sign an HTTP request in place with AWS Signature Version 4 headers
 * (`host`, `x-amz-date`, `x-amz-content-sha256`, optional
 * `x-amz-security-token`, and `authorization`).
 */
export async function signSigV4Request(
  input: Request,
  options: SigV4SignOptions,
): Promise<Request> {
  const ctx = createSigV4Context(options);
  const url = new URL(input.url);
  const headers = new Headers(input.headers);
  headers.set('host', url.host);
  headers.set('x-amz-date', ctx.stamp);
  if (ctx.credentials.sessionToken !== undefined)
    headers.set('x-amz-security-token', ctx.credentials.sessionToken);
  const payloadHash = options.payloadHash ?? 'UNSIGNED-PAYLOAD';
  headers.set('x-amz-content-sha256', payloadHash);
  const sorted = [...headers.entries()]
    .map(([k, v]) => [k.toLowerCase(), v.trim()] as [string, string])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const signedHeaders = sorted.map(([k]) => k).join(';');
  const canonicalHeaders = sorted.map(([k, v]) => `${k}:${v}\n`).join('');
  const signature = computeSigV4Signature(ctx, {
    method: input.method,
    url,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  });
  headers.set(
    'authorization',
    `AWS4-HMAC-SHA256 Credential=${ctx.credentials.accessKeyId}/${ctx.scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  );
  for (const [name, value] of headers) input.headers.set(name, value);
  return input;
}

/**
 * Create a presigned URL carrying AWS Signature Version 4 query parameters.
 */
export async function presignSigV4Url(
  method: string,
  urlInput: string | URL,
  options: SigV4PresignOptions,
): Promise<URL> {
  const ctx = createSigV4Context(options);
  const url = new URL(urlInput);
  url.searchParams.set('X-Amz-Algorithm', 'AWS4-HMAC-SHA256');
  url.searchParams.set('X-Amz-Credential', `${ctx.credentials.accessKeyId}/${ctx.scope}`);
  url.searchParams.set('X-Amz-Date', ctx.stamp);
  url.searchParams.set('X-Amz-Expires', String(options.expiresIn ?? 900));
  url.searchParams.set('X-Amz-SignedHeaders', 'host');
  if (ctx.credentials.sessionToken !== undefined)
    url.searchParams.set('X-Amz-Security-Token', ctx.credentials.sessionToken);
  const signature = computeSigV4Signature(ctx, {
    method,
    url,
    canonicalHeaders: `host:${url.host}\n`,
    signedHeaders: 'host',
    payloadHash: 'UNSIGNED-PAYLOAD',
  });
  url.searchParams.set('X-Amz-Signature', signature);
  return url;
}
