import { describe, it } from 'fino:test/test';
import { topic } from 'fino:context/topic';
import {
  appendTrustedHeader,
  createCsrfToken,
  isHttpsRequest,
  readRequestHeader,
  rejectCrossOrigin,
  serializeCsrfCookie,
  verifyCsrfToken,
  verifyRequestOrigin,
} from 'internal:ui/web/security';
import {
  SSE_CONTENT_TYPE,
  createLiveSseResponse,
  createSseResponse,
  encodeSseJsonEvent,
  requestAcceptsSse,
  writeTopicSseStream,
} from 'internal:ui/web/sse';

const decoder = new TextDecoder();

function requestWithUnsafeHeaders(url: string, headers: Record<string, string>): Request {
  const req = new Request(url, { method: 'POST', headers });
  const lower = new Map<string, string>(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]),
  );
  (req as Request & { _getUnsafeHeader?: (name: string) => string | null })._getUnsafeHeader = (
    name: string,
  ) => lower.get(name.toLowerCase()) ?? null;
  return req;
}

describe('internal:ui/web/security', () => {
  it('reads guarded headers and validates Fetch Metadata and Origin', (t) => {
    const sameOrigin = requestWithUnsafeHeaders('https://app.example/action', {
      'sec-fetch-site': 'same-origin',
      origin: 'https://app.example',
    });
    t.equal(readRequestHeader(sameOrigin, 'origin'), 'https://app.example');
    t.equal(verifyRequestOrigin(sameOrigin), true);
    t.equal(rejectCrossOrigin(sameOrigin), null);

    const sameSite = requestWithUnsafeHeaders('https://app.example/action', {
      'sec-fetch-site': 'same-site',
      origin: 'https://sub.app.example',
    });
    t.equal(verifyRequestOrigin(sameSite), false, 'same-site is rejected for mutating actions');

    const noneSite = requestWithUnsafeHeaders('https://app.example/action', {
      'sec-fetch-site': 'none',
    });
    t.equal(verifyRequestOrigin(noneSite), false, 'sec-fetch-site: none is rejected for actions');

    const crossSite = requestWithUnsafeHeaders('https://app.example/action', {
      'sec-fetch-site': 'cross-site',
      origin: 'https://app.example',
    });
    t.equal(verifyRequestOrigin(crossSite), false);
    const rejected = rejectCrossOrigin(crossSite);
    t.equal(rejected?.status, 403);

    const wrongOrigin = requestWithUnsafeHeaders('https://app.example/action', {
      origin: 'https://evil.example',
    });
    t.equal(verifyRequestOrigin(wrongOrigin), false);

    const malformedOrigin = requestWithUnsafeHeaders('https://app.example/action', {
      origin: 'not a url',
    });
    t.equal(
      verifyRequestOrigin(malformedOrigin),
      false,
      'malformed Origin rejects without throwing',
    );
  });

  it('creates, serializes, and verifies double-submit CSRF tokens', (t) => {
    const secret = 'test-csrf-secret';
    const token = createCsrfToken('view_1', 'nonce_1', secret);
    const cookieHeader = serializeCsrfCookie(token);
    t.ok(cookieHeader.includes('fi_csrf='));
    t.ok(cookieHeader.includes('HttpOnly'));
    t.ok(cookieHeader.includes('SameSite=Lax'));
    t.ok(!cookieHeader.includes('Secure'), 'plain HTTP CSRF cookie omits Secure');

    const secureCookie = serializeCsrfCookie(token, 'fi_csrf', { secure: true });
    t.ok(secureCookie.includes('Secure'), 'HTTPS CSRF cookie sets Secure');
    t.equal(isHttpsRequest(new Request('https://app.example/')), true);
    t.equal(isHttpsRequest(new Request('http://app.example/')), false);
    t.equal(
      isHttpsRequest(
        requestWithUnsafeHeaders('http://app.example/', { 'x-forwarded-proto': 'https' }),
      ),
      true,
    );

    const validReq = requestWithUnsafeHeaders('https://app.example/action', {
      cookie: `fi_csrf=${token}`,
    });
    t.equal(verifyCsrfToken(validReq, { token, viewId: 'view_1', nonce: 'nonce_1' }, secret), true);
    t.equal(
      verifyCsrfToken(validReq, { token, viewId: 'view_2', nonce: 'nonce_1' }, secret),
      false,
      'viewId mismatch fails',
    );
    t.equal(
      verifyCsrfToken(validReq, { token, viewId: 'view_1', nonce: 'wrong' }, secret),
      false,
      'nonce mismatch fails',
    );
    t.equal(
      verifyCsrfToken(validReq, { token, viewId: 'view_1', nonce: 'nonce_1' }, 'other-secret'),
      false,
      'wrong secret fails',
    );
    t.equal(
      verifyCsrfToken(
        requestWithUnsafeHeaders('https://app.example/action', {}),
        { token, viewId: 'view_1', nonce: 'nonce_1' },
        secret,
      ),
      false,
      'missing cookie fails',
    );

    const headers = new Headers();
    appendTrustedHeader(headers, 'x-custom', 'ok');
    t.equal(headers.get('x-custom'), 'ok');
  });
});

describe('internal:ui/web/sse', () => {
  it('negotiates SSE, encodes JSON events, and builds closed SSE responses', async (t) => {
    t.equal(
      requestAcceptsSse(
        new Request('https://app.example/', { headers: { accept: SSE_CONTENT_TYPE } }),
      ),
      true,
    );
    t.equal(
      requestAcceptsSse(new Request('https://app.example/', { headers: { accept: 'text/html' } })),
      false,
    );

    const encoded = decoder.decode(
      encodeSseJsonEvent({ event: 'ui', data: { ok: true }, id: '7' }),
    );
    t.equal(encoded, 'event: ui\ndata: {"ok":true}\nid: 7\n\n');

    const res = createSseResponse(
      [
        { event: 'ui', data: { kind: 'render' }, id: '1' },
        { event: 'ui', data: { kind: 'close' } },
      ],
      201,
    );
    t.equal(res.status, 201);
    t.equal(res.headers.get('content-type'), SSE_CONTENT_TYPE);
    const body = await res.text();
    t.ok(body.includes('data: {"kind":"render"}'));
    t.ok(body.includes('data: {"kind":"close"}'));
  });

  it('streams live SSE events and invokes cleanup on cancellation', async (t) => {
    let cleaned = 0;
    const res = createLiveSseResponse((send) => {
      send({ event: 'ui', data: { step: 1 }, id: '1' });
      return () => {
        cleaned++;
      };
    });
    const reader = res.body!.getReader();
    const first = await reader.read();
    t.equal(first.done, false);
    t.ok(decoder.decode(first.value!).includes('data: {"step":1}'));
    await reader.cancel();
    t.equal(cleaned, 1, 'cancellation disposes setup resources');
  });

  it('writes an initial snapshot and topic updates until closed', async (t) => {
    const channel = topic<{ rev: number; closed?: boolean }>('test:ui:web:sse');
    const written: Array<{ event: string; data: string; id?: string }> = [];
    let current: { rev: number; closed?: boolean } = { rev: 0 };
    const writer = {
      async write(event: { event: string; data: string; id?: string }) {
        written.push(event);
      },
    };
    const stream = writeTopicSseStream(writer, {
      ready: Promise.resolve(),
      initial: () => current,
      updates: channel,
      isClosed: (value) => value.closed === true,
      format: (value) => ({ event: 'patch', data: { rev: value.rev }, id: String(value.rev) }),
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    current = { rev: 1 };
    channel.publish({ rev: 1 });
    channel.publish({ rev: 2, closed: true });
    await stream;
    t.deepEqual(written, [
      { event: 'patch', data: '{"rev":0}', id: '0' },
      { event: 'patch', data: '{"rev":1}', id: '1' },
    ]);
  });
});
