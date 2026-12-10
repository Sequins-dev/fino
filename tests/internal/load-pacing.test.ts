import { describe, it } from 'fino:test/test';
import { createArrivalSleeper, runArrivalPhase, runClosedLoopPhase } from 'internal:load/pacing';
import {
  bytes,
  decimal,
  distribution,
  formatLoadResultText,
  formatLoadScenarioResultText,
  latencyLine,
} from 'internal:load/format';
import type { LoadHistogramSnapshot, LoadResult, LoadScenarioResult } from 'fino:load';

describe('internal:load/pacing', () => {
  it('runs closed-loop workers until the shared request limit is met', async (t) => {
    const controller = new AbortController();
    let clock = 100;
    const seen: Array<{ sequence: number; workerId: number; scheduledAt: number }> = [];
    const claimed = await runClosedLoopPhase(
      {
        concurrency: 3,
        requestLimit: 7,
        deadline: null,
        signal: controller.signal,
        now: () => clock++,
      },
      async (_signal, scheduledAt, sequence, workerId) => {
        seen.push({ sequence, workerId, scheduledAt });
        await Promise.resolve();
      },
    );
    t.equal(claimed, 7);
    t.deepEqual(
      seen.map((s) => s.sequence).sort((a, b) => a - b),
      [0, 1, 2, 3, 4, 5, 6],
    );
  });

  it('paces open-loop arrivals with bounded FIFO drops and preserves arrival timestamps', async (t) => {
    const controller = new AbortController();
    let clock = 0;
    let offered = 0;
    let dropped = 0;
    const started: Array<{ sequence: number; scheduledAt: number }> = [];
    let releaseFirst: (() => void) | null = null;
    const total = await runArrivalPhase(
      {
        concurrency: 1,
        maxQueued: 1,
        requestLimit: 4,
        deadline: null,
        signal: controller.signal,
        now: () => clock,
        rateAt: () => 100, // 10 ms per arrival
        sleep: async (ms) => {
          clock += ms;
          // After seq 0 is in-flight, seq 1 is queued, and seq 2 was dropped,
          // release seq 0 before seq 3 arrives so seq 3 enters the queue.
          if (offered === 3 && releaseFirst !== null) {
            const release = releaseFirst;
            releaseFirst = null;
            release();
            await Promise.resolve();
            await Promise.resolve();
          }
          await Promise.resolve();
        },
        offer: () => {
          offered++;
        },
        drop: () => {
          dropped++;
        },
      },
      async (_signal, scheduledAt, sequence) => {
        started.push({ sequence, scheduledAt });
        if (sequence === 0) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
      },
    );

    t.equal(total, 4);
    t.equal(offered, 4);
    t.equal(dropped, 1, 'excess arrival beyond concurrency + maxQueued is dropped');
    t.deepEqual(
      started.map((s) => s.scheduledAt),
      [0, 10, 30],
      'queued operations retain their original intended arrival timestamp',
    );
  });

  it('settles ArrivalSleeper waiters promptly on abort and close', async (t) => {
    const sleeper = createArrivalSleeper();
    const controller = new AbortController();
    try {
      await sleeper.sleep(0, controller.signal);
      const aborted = sleeper.sleep(60_000, controller.signal);
      controller.abort();
      await aborted;

      const closing = sleeper.sleep(60_000, new AbortController().signal);
      sleeper.close();
      await closing;
      t.ok(true, 'waiters settled immediately on abort and close');
    } finally {
      sleeper.close();
    }
  });
});

describe('internal:load/format', () => {
  const emptyHist: LoadHistogramSnapshot = {
    count: 0,
    min: null,
    mean: null,
    stddev: null,
    p50: null,
    p75: null,
    p90: null,
    p95: null,
    p99: null,
    p999: null,
    max: null,
  };

  const sampleHist: LoadHistogramSnapshot = {
    count: 5,
    min: 1,
    mean: 2.5,
    stddev: 0.5,
    p50: 2,
    p75: 3,
    p90: 4,
    p95: 4.5,
    p99: 5,
    p999: 5,
    max: 5,
  };

  it('formats numbers, byte units, latency lines, and distributions', (t) => {
    t.equal(decimal(3.14159), '3.14');
    t.equal(decimal(Number.NaN), '0.00');
    t.equal(bytes(512), '512.00 B');
    t.equal(bytes(2048), '2.00 KiB');
    t.equal(bytes(3 * 1024 * 1024), '3.00 MiB');
    t.equal(distribution('Status', {}), 'Status: none');
    t.equal(distribution('Status', { '200': 10, '500': 1 }), 'Status: 200=10 500=1');
    t.equal(latencyLine('queue', emptyHist), 'queue      no observations');
    t.ok(latencyLine('total', sampleHist).includes('p99 5.00 ms'));
  });

  it('formats complete HTTP and scenario load results', (t) => {
    const result: LoadResult = {
      schemaVersion: 2,
      title: 'Smoke run',
      startedAt: '2026-01-01T00:00:00.000Z',
      durationMs: 2000,
      config: {
        url: 'http://localhost:3000/ping',
        method: 'GET',
        headerNames: [],
        requestBodyBytes: 0,
        protocol: 'http/1.1',
        connections: 2,
        streams: 1,
        concurrency: 2,
        rate: null,
        maxQueuedOperations: 2,
        reconnectAfter: null,
        durationMs: 2000,
        requests: null,
        warmupMs: 0,
        responsePolicy: 'consume',
        expectedStatus: null,
        expectedBody: false,
        decompress: true,
        maxBufferedResponseBytes: 1024,
        maxPendingRequests: 2,
        retryAttempts: 1,
        redirect: 'follow',
        tls: { rejectUnauthorized: true, customCa: false, clientCertificate: false },
        timeouts: { timeoutMs: 30_000 },
      },
      counters: {
        offered: 10,
        started: 10,
        completed: 10,
        successful: 10,
        statusFailed: 0,
        timedOut: 0,
        cancelled: 0,
        transportFailed: 0,
        schedulerDropped: 0,
        bodyFailed: 0,
        headersOnly: 0,
        responseBytes: 1024,
      },
      requestsPerSecond: 5,
      bytesPerSecond: 512,
      statusCodes: { '200': 10 },
      protocols: { 'http/1.1': 10 },
      errors: {},
      connections: { unique: 2, reusedResponses: 8, reconnects: 0, maxActiveOperations: 2 },
      latency: {
        queue: emptyHist,
        ttfb: sampleHist,
        download: emptyHist,
        total: sampleHist,
        connect: emptyHist,
        tls: emptyHist,
      },
      bailout: null,
    };

    const text = formatLoadResultText(result);
    t.ok(text.startsWith('Smoke run\nfino load GET http://localhost:3000/ping\n'));
    t.ok(text.includes('Status: 200=10'));
    t.ok(text.includes('Responses: bytes=1.00 KiB headers-only=0'));

    const scenarioResult: LoadScenarioResult = {
      schemaVersion: 1,
      protocol: 'http',
      startedAt: '2026-01-01T00:00:00.000Z',
      durationMs: 1000,
      offered: 4,
      started: 4,
      completed: 4,
      failed: 0,
      dropped: 0,
      maxActive: 2,
      bytes: { sent: 128, received: 2048 },
      messages: { sent: 4, received: 4 },
      errors: {},
      metrics: { step: { ...sampleHist, total: 12.5 } },
      logs: { accepted: 1, dropped: 0 },
    };
    const scenarioText = formatLoadScenarioResultText(scenarioResult);
    t.ok(scenarioText.includes('fino load scenario (http)'));
    t.ok(scenarioText.includes('step       min 1.00 ms'));
  });
});
