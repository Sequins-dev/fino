/**
 * fino:storage - S3-compatible object storage and an async filesystem adapter.
 *
 * AWS Signature Version 4 reference:
 * https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-authenticating-requests.html
 *
 * The module signs S3-compatible HTTP requests, creates presigned URLs, exposes
 * a small object client, and maps object keys onto the `FileSystem` provider
 * contract. The filesystem is async and object-store-shaped; it does not claim
 * SQLite VFS compatibility because that path currently requires synchronous
 * provider methods.
 */
import { concatBytes, copyBytes, encodeHex } from 'fino:bytes';
import { httpSource, type RandomAccessSource } from 'fino:bytes/random-access';
import { hmac, digest } from './internal/openssl.ts';
import { base64urlEncode, toBytes } from './internal/security/encoding.ts';
import { FileSystem, type ByteWriter, type FileHandle } from 'internal:file/provider';
import { Stat } from 'internal:file/stat';
import type { Path } from './file/path.ts';
import { parse as parseXml, type XmlElement } from './format/xml.ts';

export interface S3Credentials {
  /** Access key id used in the SigV4 credential scope. */
  accessKeyId: string;
  /** Secret access key used to derive the SigV4 signing key. */
  secretAccessKey: string;
  /** Optional temporary-session token sent as `x-amz-security-token`. */
  sessionToken?: string;
}

/** Object metadata returned by `headObject()`. */
export interface S3ObjectHead {
  /** Object size in bytes from the `Content-Length` header. */
  size: number;
  /** Entity tag returned by the service, or `null` when omitted. */
  etag: string | null;
}

/** One object summary returned by `listObjectsV2()`. */
export interface S3ObjectSummary {
  /** Object key relative to the bucket. */
  key: string;
  /** Object size in bytes. */
  size: number;
  /** Entity tag returned by the service. */
  etag?: string;
  /** Last-modified timestamp string returned by the service. */
  lastModified?: string;
}

/** Result of an S3 multipart upload creation. */
export interface S3MultipartUpload {
  /** Object key being uploaded. */
  key: string;
  /** Provider upload id passed to subsequent multipart calls. */
  uploadId: string;
}

/** One uploaded multipart part. */
export interface S3UploadedPart {
  /** 1-based multipart part number. */
  partNumber: number;
  /** Entity tag returned by the service for this part. */
  etag: string;
}

/**
 * Options for signing an S3-compatible request with SigV4.
 */
export interface S3SignOptions {
  /** AWS region used in the credential scope. */
  region: string;
  /** SigV4 service name. Defaults to `s3`. */
  service?: string;
  /** Credentials used to derive the signature. */
  credentials: S3Credentials;
  /** Signing timestamp. Defaults to the current time. */
  now?: Date;
  /** Payload hash to sign. Defaults to `UNSIGNED-PAYLOAD`. */
  payloadHash?: string;
}

/**
 * Options for creating a presigned S3-compatible URL.
 */
export interface S3PresignOptions {
  /** AWS region used in the credential scope. */
  region: string;
  /** SigV4 service name. Defaults to `s3`. */
  service?: string;
  /** Credentials used to derive the URL signature. */
  credentials: S3Credentials;
  /** Signing timestamp. Defaults to the current time. */
  now?: Date;
  /** URL lifetime in seconds. Defaults to 900. */
  expiresIn?: number;
}

/**
 * Options for constructing an `S3Client`.
 */
export interface S3ClientOptions {
  /** S3-compatible endpoint. Defaults to `https://s3.amazonaws.com`. */
  endpoint?: string;
  /** AWS region used when signing requests. */
  region: string;
  /** Optional bucket name applied to object requests. */
  bucket?: string;
  /** Credentials used for all signed requests. */
  credentials: S3Credentials;
  /** Force path-style bucket addressing instead of virtual-host addressing. */
  forcePathStyle?: boolean;
  /** Fetch implementation used for HTTP requests. */
  fetch?: typeof fetch;
  /** Clock hook used for deterministic signing in tests. */
  clock?: () => Date;
}

/**
 * Options for `S3Client.getObject()`.
 */
export interface S3GetObjectOptions {
  /**
   * Inclusive byte range sent as a signed `Range: bytes=start-end` header.
   *
   * Omit `end` to read through the end of the object. Servers may answer with
   * `206 Partial Content` holding just the range or ignore the header and
   * return the full object with `200`; callers must check the status.
   */
  range?: { start: number | bigint; end?: number | bigint };
}

/**
 * Options for `S3Client.listObjectsV2()`.
 */
export interface S3ListObjectsOptions {
  /** Prefix used to filter returned keys. */
  prefix?: string;
  /** Continuation token returned by a previous truncated response. */
  continuationToken?: string;
  /** Maximum number of keys requested from the service. */
  maxKeys?: number;
}

/**
 * Result returned by `S3Client.listObjectsV2()`.
 */
export interface S3ListObjectsResult {
  /** Object summaries in the current page. */
  objects: S3ObjectSummary[];
  /** Whether another page is available. */
  isTruncated: boolean;
  /** Token to pass as `continuationToken` for the next page. */
  nextContinuationToken?: string;
}

function xmlChild(parent: XmlElement, name: string): XmlElement | undefined {
  for (const node of parent.children)
    if (node.type === 'element' && node.name === name) return node;
  return undefined;
}

function xmlChildren(parent: XmlElement, name: string): XmlElement[] {
  return parent.children.filter(
    (node): node is XmlElement => node.type === 'element' && node.name === name,
  );
}

function xmlText(parent: XmlElement, name: string): string | undefined {
  const el = xmlChild(parent, name);
  if (el === undefined) return undefined;
  let out = '';
  for (const node of el.children)
    if (node.type === 'text' || node.type === 'cdata') out += node.data;
  return out;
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

/**
 * Sign an S3-compatible HTTP request with AWS Signature Version 4.
 *
 * The input request is updated in place with `host`, `x-amz-date`,
 * `x-amz-content-sha256`, optional session-token, and `authorization` headers,
 * then returned for convenience.
 */
export async function signS3Request(input: Request, options: S3SignOptions): Promise<Request> {
  const now = options.now ?? new Date();
  const service = options.service ?? 's3';
  const date = shortDate(now);
  const stamp = amzDate(now);
  const url = new URL(input.url);
  const headers = new Headers(input.headers);
  headers.set('host', url.host);
  headers.set('x-amz-date', stamp);
  if (options.credentials.sessionToken !== undefined)
    headers.set('x-amz-security-token', options.credentials.sessionToken);
  const payloadHash = options.payloadHash ?? 'UNSIGNED-PAYLOAD';
  headers.set('x-amz-content-sha256', payloadHash);
  const sorted = [...headers.entries()]
    .map(([k, v]) => [k.toLowerCase(), v.trim()] as [string, string])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const signedHeaders = sorted.map(([k]) => k).join(';');
  const canonicalHeaders = sorted.map(([k, v]) => `${k}:${v}\n`).join('');
  const canonical = [
    input.method.toUpperCase(),
    encodePath(url.pathname || '/'),
    canonicalQuery(url.searchParams),
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');
  const scope = `${date}/${options.region}/${service}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    stamp,
    scope,
    encodeHex(digest('sha-256', toBytes(canonical))),
  ].join('\n');
  const signature = encodeHex(
    hmac(
      'sha-256',
      signingKey(options.credentials.secretAccessKey, date, options.region, service),
      toBytes(stringToSign),
    ),
  );
  headers.set(
    'authorization',
    `AWS4-HMAC-SHA256 Credential=${options.credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  );
  for (const [name, value] of headers) input.headers.set(name, value);
  return input;
}

/**
 * Create a presigned S3 URL for browser or third-party upload/download flows.
 *
 * The returned URL contains the SigV4 query parameters needed to authorize a
 * single request with the supplied method and expiration window.
 */
export async function presignS3Url(
  method: string,
  urlInput: string | URL,
  options: S3PresignOptions,
): Promise<URL> {
  const now = options.now ?? new Date();
  const service = options.service ?? 's3';
  const date = shortDate(now);
  const stamp = amzDate(now);
  const scope = `${date}/${options.region}/${service}/aws4_request`;
  const url = new URL(urlInput);
  url.searchParams.set('X-Amz-Algorithm', 'AWS4-HMAC-SHA256');
  url.searchParams.set('X-Amz-Credential', `${options.credentials.accessKeyId}/${scope}`);
  url.searchParams.set('X-Amz-Date', stamp);
  url.searchParams.set('X-Amz-Expires', String(options.expiresIn ?? 900));
  url.searchParams.set('X-Amz-SignedHeaders', 'host');
  if (options.credentials.sessionToken !== undefined)
    url.searchParams.set('X-Amz-Security-Token', options.credentials.sessionToken);
  const canonical = [
    method.toUpperCase(),
    encodePath(url.pathname || '/'),
    canonicalQuery(url.searchParams),
    `host:${url.host}\n`,
    'host',
    'UNSIGNED-PAYLOAD',
  ].join('\n');
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    stamp,
    scope,
    encodeHex(digest('sha-256', toBytes(canonical))),
  ].join('\n');
  const signature = encodeHex(
    hmac(
      'sha-256',
      signingKey(options.credentials.secretAccessKey, date, options.region, service),
      toBytes(stringToSign),
    ),
  );
  url.searchParams.set('X-Amz-Signature', signature);
  return url;
}

/** Error raised for non-success S3 responses. */
export class S3Error extends Error {
  /** Create an error with the failing HTTP status code. */
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/**
 * Minimal S3-compatible object client.
 *
 * The client signs every request with SigV4 and supports common object,
 * listing, and multipart-upload operations. It accepts any endpoint that speaks
 * the S3 HTTP API closely enough for those operations.
 */
export class S3Client {
  #endpoint: string;
  #region: string;
  #bucket?: string;
  #credentials: S3Credentials;
  #fetch: typeof fetch;
  #clock: () => Date;
  #forcePathStyle: boolean;
  /** Create an S3-compatible client with injectable fetch and clock hooks. */
  constructor(options: S3ClientOptions) {
    this.#endpoint = options.endpoint ?? 'https://s3.amazonaws.com';
    this.#region = options.region;
    this.#bucket = options.bucket;
    this.#credentials = options.credentials;
    this.#fetch = options.fetch ?? fetch;
    this.#clock = options.clock ?? (() => new Date());
    this.#forcePathStyle = options.forcePathStyle === true;
  }
  #url(key = '', query?: Record<string, string | undefined>): string {
    const endpoint = new URL(this.#endpoint);
    const bucket = this.#bucket;
    const cleanKey = key
      .replace(/^\/+/, '')
      .split('/')
      .filter((part, index, arr) => part.length > 0 || index < arr.length - 1)
      .map(encodeURIComponent)
      .join('/');
    if (bucket !== undefined && !this.#forcePathStyle) {
      endpoint.hostname = `${bucket}.${endpoint.hostname}`;
      endpoint.pathname = cleanKey.length > 0 ? `/${cleanKey}` : '/';
    } else {
      endpoint.pathname = [bucket, cleanKey]
        .filter((part) => part !== undefined && part.length > 0)
        .join('/');
      endpoint.pathname = '/' + endpoint.pathname;
    }
    for (const [name, value] of Object.entries(query ?? {})) {
      if (value !== undefined) endpoint.searchParams.set(name, value);
    }
    return endpoint.toString();
  }
  async #request(
    method: string,
    key: string,
    body?: BodyInit,
    query?: Record<string, string | undefined>,
    headers?: HeadersInit,
  ): Promise<Response> {
    const req = await signS3Request(new Request(this.#url(key, query), { method, body, headers }), {
      region: this.#region,
      credentials: this.#credentials,
      now: this.#clock(),
      payloadHash: 'UNSIGNED-PAYLOAD',
    });
    const res = await this.#fetch(req);
    if (!res.ok)
      throw new S3Error(`S3 ${method} ${key} failed with HTTP ${res.status}`, res.status);
    return res;
  }
  /** Load object metadata with `HEAD`. */
  async headObject(key: string): Promise<S3ObjectHead> {
    const res = await this.#request('HEAD', key);
    return { size: Number(res.headers.get('content-length') ?? 0), etag: res.headers.get('etag') };
  }
  /**
   * Download an object as a standard `Response`.
   *
   * With `range`, the request carries a signed `Range` header. Check the
   * response status: `206` holds only the requested bytes, while a server that
   * ignores ranges answers `200` with the full object. A range starting past
   * the end of the object rejects with an `S3Error` whose status is `416`.
   *
   * ```ts no_run
   * import { S3Client } from 'fino:storage';
   *
   * const client = new S3Client({ region: 'us-east-1', bucket: 'logs', credentials });
   * const res = await client.getObject('app.log', { range: { start: 0, end: 1023 } });
   * const head = res.status === 206 ? await res.bytes() : (await res.bytes()).subarray(0, 1024);
   * ```
   */
  async getObject(key: string, options: S3GetObjectOptions = {}): Promise<Response> {
    const range = options.range;
    if (range === undefined) return await this.#request('GET', key);
    const end = range.end === undefined ? '' : String(range.end);
    return await this.#request('GET', key, undefined, undefined, {
      range: `bytes=${String(range.start)}-${end}`,
    });
  }
  /**
   * Open an object as a `RandomAccessSource` for lazy positional reads.
   *
   * The source is `httpSource()` over SigV4-signed requests: `size()` issues
   * one `HEAD`; each `read()` is a signed ranged `GET` for just that span (a
   * server that ignores `Range` is downloaded once and sliced locally), and
   * each request carries the caller's abort signal. The object's `ETag` is
   * pinned on the `HEAD` and sent as `If-Match`, so a replaced object
   * rejects with `SourceChangedError` instead of mixing versions. Pass the
   * source to lazy readers such as `ParquetFile.open()` so only the footer and
   * the needed chunks are downloaded. No request is made until the first call.
   *
   * ```ts no_run
   * import { S3Client } from 'fino:storage';
   * import { ParquetFile } from 'fino:data/parquet';
   *
   * const s3 = new S3Client({ region: 'us-east-1', bucket: 'lake', credentials });
   * await using file = await ParquetFile.open(await s3.openSource('events/2026-12.parquet'));
   * const fares = await file.read({ columns: ['fare'] });
   * ```
   */
  async openSource(key: string): Promise<RandomAccessSource> {
    return httpSource(this.#url(key), {
      fetch: async (input, init) => {
        const request = await signS3Request(new Request(input, init), {
          region: this.#region,
          credentials: this.#credentials,
          now: this.#clock(),
          payloadHash: 'UNSIGNED-PAYLOAD',
        });
        return await this.#fetch(request);
      },
    });
  }
  /** Upload or replace an object. */
  async putObject(key: string, body: BodyInit): Promise<void> {
    await this.#request('PUT', key, body);
  }
  /** Delete an object if it exists. */
  async deleteObject(key: string): Promise<void> {
    await this.#request('DELETE', key);
  }
  /** List objects with the S3 ListObjectsV2 API. */
  async listObjectsV2(options: S3ListObjectsOptions = {}): Promise<S3ListObjectsResult> {
    const res = await this.#request('GET', '', undefined, {
      'list-type': '2',
      prefix: options.prefix,
      'continuation-token': options.continuationToken,
      'max-keys': options.maxKeys === undefined ? undefined : String(options.maxKeys),
    });
    const root = parseXml(await res.text()).root;
    const objects = xmlChildren(root, 'Contents').map((entry) => ({
      key: xmlText(entry, 'Key') ?? '',
      size: Number(xmlText(entry, 'Size') ?? 0),
      etag: xmlText(entry, 'ETag')?.replace(/^"(.*)"$/s, '$1'),
      lastModified: xmlText(entry, 'LastModified'),
    }));
    return {
      objects,
      isTruncated: xmlText(root, 'IsTruncated')?.trim() === 'true',
      nextContinuationToken: xmlText(root, 'NextContinuationToken'),
    };
  }
  /** Start a multipart upload and return its upload id. */
  async createMultipartUpload(key: string): Promise<S3MultipartUpload> {
    const res = await this.#request('POST', key, undefined, { uploads: '' });
    const root = parseXml(await res.text()).root;
    return { key, uploadId: xmlText(root, 'UploadId') ?? '' };
  }
  /** Upload one multipart part. */
  async uploadPart(
    key: string,
    uploadId: string,
    partNumber: number,
    body: BodyInit,
  ): Promise<S3UploadedPart> {
    const res = await this.#request('PUT', key, body, { uploadId, partNumber: String(partNumber) });
    return { partNumber, etag: res.headers.get('etag') ?? '' };
  }
  /** Complete a multipart upload with uploaded part metadata. */
  async completeMultipartUpload(
    key: string,
    uploadId: string,
    parts: readonly S3UploadedPart[],
  ): Promise<void> {
    const body = `<CompleteMultipartUpload>${parts.map((part) => `<Part><PartNumber>${part.partNumber}</PartNumber><ETag>${part.etag}</ETag></Part>`).join('')}</CompleteMultipartUpload>`;
    await this.#request('POST', key, body, { uploadId });
  }
  /** Abort a multipart upload. */
  async abortMultipartUpload(key: string, uploadId: string): Promise<void> {
    await this.#request('DELETE', key, undefined, { uploadId });
  }
  /** Convenience multipart upload using fixed-size chunks. */
  async multipartUpload(key: string, chunks: readonly BodyInit[]): Promise<void> {
    const upload = await this.createMultipartUpload(key);
    const parts: S3UploadedPart[] = [];
    try {
      for (let i = 0; i < chunks.length; i++)
        parts.push(await this.uploadPart(key, upload.uploadId, i + 1, chunks[i]!));
      await this.completeMultipartUpload(key, upload.uploadId, parts);
    } catch (err) {
      await this.abortMultipartUpload(key, upload.uploadId);
      throw err;
    }
  }
}

class S3File implements FileHandle {
  readonly path: Path;
  closed = false;
  #client: S3Client;
  #key: string;
  #mode: string;
  #buffer: Uint8Array | null = null;
  constructor(client: S3Client, key: string, path: Path, mode: string) {
    this.#client = client;
    this.#key = key;
    this.path = path;
    this.#mode = mode;
  }
  async stat(): Promise<Stat> {
    const head = await this.#client.headObject(this.#key);
    return new Stat(
      0,
      0,
      0o100644,
      1,
      0,
      0,
      0,
      head.size,
      4096,
      1,
      Date.now(),
      Date.now(),
      Date.now(),
      Date.now(),
    );
  }
  async *reader(): AsyncIterable<Uint8Array> {
    yield await this.bytes();
  }
  writer(): ByteWriter {
    const chunks: Uint8Array[] = [];
    return {
      write(data) {
        chunks.push(typeof data === 'string' ? new TextEncoder().encode(data) : copyBytes(data));
      },
      flush: async () => {
        const out = concatBytes(chunks);
        this.#buffer = out;
        await this.#client.putObject(this.#key, out.buffer as ArrayBuffer);
      },
      close: async () => {},
    };
  }
  async bytes(): Promise<Uint8Array> {
    if (this.#mode.includes('w') && this.#buffer !== null) return this.#buffer;
    return await (await this.#client.getObject(this.#key)).bytes();
  }
  async text(): Promise<string> {
    return new TextDecoder().decode(await this.bytes());
  }
  async pread(pos: number | bigint, len: number): Promise<Uint8Array> {
    const start = Number(pos);
    if (len <= 0) return new Uint8Array();
    if (this.#mode.includes('w') && this.#buffer !== null)
      return this.#buffer.subarray(start, start + len);
    const end = BigInt(pos) + BigInt(len) - 1n;
    let res: Response;
    try {
      res = await this.#client.getObject(this.#key, { range: { start: pos, end } });
    } catch (err) {
      // 416 means the range starts at or past EOF: a positional read returns no bytes.
      if (err instanceof S3Error && err.status === 416) return new Uint8Array();
      throw err;
    }
    const body = await res.bytes();
    // A server that ignores Range replies 200 with the whole object.
    if (res.status !== 206) return body.subarray(start, start + len);
    return body.byteLength > len ? body.subarray(0, len) : body;
  }
  async pwrite(_pos: number | bigint, _data: Uint8Array): Promise<number> {
    throw new Error('S3FileSystem positional writes are not supported');
  }
  async sync(): Promise<void> {}
  async truncate(_len: number | bigint): Promise<void> {
    throw new Error('S3FileSystem truncate is not supported');
  }
  async size(): Promise<bigint> {
    return BigInt((await this.stat()).size);
  }
  async close(): Promise<void> {
    this.closed = true;
  }
}

/**
 * Async `FileSystem` adapter backed by an S3 key prefix.
 *
 * The adapter maps paths to object keys and supports object-shaped operations
 * such as open, read, write, stat, and unlink. Directory handles, symlinks,
 * rename, truncate, and positional writes are intentionally unsupported.
 * Positional reads fetch only the requested bytes with a ranged `GET`, falling
 * back to slicing the full body when a server ignores `Range`.
 * Writers snapshot accepted bytes, so callers can reuse their buffers before
 * `flush()` uploads the accumulated object.
 */
export class S3FileSystem extends FileSystem {
  /** Create an async filesystem view over an S3 key prefix. */
  constructor(
    readonly client: S3Client,
    readonly prefix = '',
  ) {
    super();
  }
  #key(path: Path | string): string {
    return `${this.prefix}${String(path).replace(/^\/+/, '')}`;
  }
  async stat(path: Path | string): Promise<Stat> {
    const head = await this.client.headObject(this.#key(path));
    return new Stat(
      0,
      0,
      0o100644,
      1,
      0,
      0,
      0,
      head.size,
      4096,
      1,
      Date.now(),
      Date.now(),
      Date.now(),
      Date.now(),
    );
  }
  async lstat(path: Path | string): Promise<Stat> {
    return await this.stat(path);
  }
  async open(path: Path | string, mode = 'r'): Promise<FileHandle> {
    return new S3File(this.client, this.#key(path), path as Path, mode);
  }
  async dir(_path: Path | string): Promise<unknown> {
    throw new Error('S3FileSystem directory handles are not supported in v1');
  }
  async entry(_path: Path | string): Promise<unknown> {
    throw new Error('S3FileSystem entries are not supported in v1');
  }
  async mkdir(_path: Path | string): Promise<void> {}
  async rmdir(_path: Path | string): Promise<void> {}
  async unlink(path: Path | string): Promise<void> {
    await this.client.deleteObject(this.#key(path));
  }
  async rename(_oldPath: Path | string, _newPath: Path | string): Promise<void> {
    throw new Error('S3FileSystem rename is not supported in v1');
  }
  async readlink(_path: Path | string): Promise<string> {
    throw new Error('S3FileSystem symlinks are not supported');
  }
  async symlink(_target: Path | string, _linkpath: Path | string): Promise<void> {
    throw new Error('S3FileSystem symlinks are not supported');
  }
  async realpath(path: Path | string): Promise<string> {
    return '/' + this.#key(path);
  }
}

export { base64urlEncode };
