import { describe, it } from 'fino:test/test';
import { presignSigV4Url, signSigV4Request } from 'internal:security/sigv4';
import { presignS3Url, signS3Request } from 'fino:storage';

const FIXED_DATE = new Date('2026-01-15T12:34:56.000Z');
const CREDENTIALS = {
  accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
  secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  sessionToken: 'session-token-123',
};

describe('internal:security/sigv4', () => {
  it('signs requests deterministically with canonical headers, session token, and custom service', async (t) => {
    const req1 = new Request('https://bucket.s3.us-east-1.amazonaws.com/dir/a%20file.txt?z=2&a=1', {
      method: 'GET',
      headers: { 'X-Custom': '  trimmed  ' },
    });
    const req2 = new Request('https://bucket.s3.us-east-1.amazonaws.com/dir/a%20file.txt?a=1&z=2', {
      method: 'GET',
      headers: { 'x-custom': 'trimmed' },
    });

    await signSigV4Request(req1, {
      region: 'us-east-1',
      service: 's3',
      credentials: CREDENTIALS,
      now: FIXED_DATE,
    });
    await signS3Request(req2, {
      region: 'us-east-1',
      credentials: CREDENTIALS,
      now: FIXED_DATE,
    });

    t.equal(req1.headers.get('x-amz-date'), '20260115T123456Z');
    t.equal(req1.headers.get('x-amz-content-sha256'), 'UNSIGNED-PAYLOAD');
    t.equal(req1.headers.get('x-amz-security-token'), 'session-token-123');
    t.equal(
      req1.headers.get('authorization'),
      req2.headers.get('authorization'),
      'canonical query sorting and header normalization produce identical signatures across SigV4 and S3 wrapper',
    );
    t.ok(
      req1.headers
        .get('authorization')!
        .startsWith(
          'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20260115/us-east-1/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date;x-amz-security-token;x-custom, Signature=',
        ),
    );
  });

  it('presigns URLs deterministically and matches presignS3Url', async (t) => {
    const url1 = await presignSigV4Url(
      'PUT',
      'https://bucket.example.com/objects/report.json?v=1',
      {
        region: 'eu-west-1',
        credentials: CREDENTIALS,
        now: FIXED_DATE,
        expiresIn: 600,
      },
    );
    const url2 = await presignS3Url('PUT', 'https://bucket.example.com/objects/report.json?v=1', {
      region: 'eu-west-1',
      credentials: CREDENTIALS,
      now: FIXED_DATE,
      expiresIn: 600,
    });

    t.equal(url1.toString(), url2.toString());
    t.equal(url1.searchParams.get('v'), '1');
    t.equal(url1.searchParams.get('X-Amz-Algorithm'), 'AWS4-HMAC-SHA256');
    t.equal(
      url1.searchParams.get('X-Amz-Credential'),
      'AKIAIOSFODNN7EXAMPLE/20260115/eu-west-1/s3/aws4_request',
    );
    t.equal(url1.searchParams.get('X-Amz-Date'), '20260115T123456Z');
    t.equal(url1.searchParams.get('X-Amz-Expires'), '600');
    t.equal(url1.searchParams.get('X-Amz-SignedHeaders'), 'host');
    t.equal(url1.searchParams.get('X-Amz-Security-Token'), 'session-token-123');
    t.ok(/^[0-9a-f]{64}$/.test(url1.searchParams.get('X-Amz-Signature') ?? ''));
  });
});
