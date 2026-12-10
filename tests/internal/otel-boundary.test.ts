/**
 * Guard: builtins outside the OpenTelemetry modules never use the OTel API.
 *
 * Core subsystems describe what they do on `fino:context/topic` topics; only
 * the instrumentation layer (`js/internal/opentelemetry/instrumentations`)
 * turns those topics into spans, metrics, and logs. A direct import or tracer
 * call elsewhere would bypass that layer, so it fails this test. The short
 * allowlist names the few modules whose job is wiring telemetry itself.
 */
import { describe, it } from 'fino:test/test';
import { DiskFileSystem } from 'fino:file';

const fs = new DiskFileSystem();
const root = new URL('../../js/', import.meta.url).pathname;

/** Modules that are part of the OpenTelemetry implementation itself. */
const OTEL_MODULES = ['opentelemetry.ts', 'opentelemetry/', 'internal/opentelemetry/'];

/** OTel specifiers a module outside the OTel tree may import, and why. */
const ALLOWED_IMPORTS: Record<string, readonly string[]> = {
  // CLI `--otel` wiring starts the SDK for the process.
  'internal/bootstrap/child.ts': ['internal:opentelemetry/bootstrap', 'fino:opentelemetry'],
  // OpenTelemetryReporter owns a dedicated SDK for evaluation results.
  'ai/eval.ts': ['fino:opentelemetry/sdk'],
};

/** OTel API entry points that start or record telemetry directly. */
const FORBIDDEN_CALLS =
  /\b(getTracerProvider|getMeterProvider|startSpan|startActiveSpan|runWithActiveSpan|getTracer|getMeter)\s*\(/;
// Static (`from '…'`), side-effect (`import '…'`), and dynamic (`import('…')`,
// including template literals) imports whose specifier names opentelemetry.
const IMPORT_SPECIFIER =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(['"`])([^'"`]*opentelemetry[^'"`]*)\1/g;

async function sources(dir: string, prefix = ''): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await (await fs.dir(dir)).entries()) {
    const name = entry.path.basename();
    const rel = prefix + name;
    if (entry.isDirectory()) out.push(...(await sources(entry.path.toString(), rel + '/')));
    else if (name.endsWith('.ts')) out.push(rel);
  }
  return out;
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

describe('OpenTelemetry API boundary', () => {
  it('only the OTel modules and an explicit allowlist touch the OTel API', async (t) => {
    const files = (await sources(root)).filter(
      (rel) => !OTEL_MODULES.some((prefix) => rel === prefix || rel.startsWith(prefix)),
    );
    t.ok(files.length > 100, `scanned ${files.length} builtin sources`);
    const violations: string[] = [];
    for (const rel of files) {
      const code = stripComments(new TextDecoder().decode(await fs.readFile(root + rel)));
      const allowed = ALLOWED_IMPORTS[rel] ?? [];
      for (const match of code.matchAll(IMPORT_SPECIFIER)) {
        if (!allowed.includes(match[2]!)) violations.push(`${rel} imports ${match[2]}`);
      }
      const call = FORBIDDEN_CALLS.exec(code);
      if (call) violations.push(`${rel} calls ${call[1]}()`);
    }
    t.deepEqual(violations, [], 'publish a topic and instrument it instead');
  });

  it('flags a direct OTel import or tracer call', (t) => {
    const sample = [
      "import { getTracerProvider } from 'fino:opentelemetry';",
      "import 'fino:opentelemetry/traces';",
      "await import('internal:opentelemetry/sdk');",
      'await import(`fino:opentelemetry/${name}`);',
      "startSpan('x');",
    ].join('\n');
    t.deepEqual(
      [...sample.matchAll(IMPORT_SPECIFIER)].map((m) => m[2]),
      [
        'fino:opentelemetry',
        'fino:opentelemetry/traces',
        'internal:opentelemetry/sdk',
        'fino:opentelemetry/${name}',
      ],
      'static, side-effect, dynamic, and template-literal imports detected',
    );
    t.ok(FORBIDDEN_CALLS.test(sample), 'tracer call detected');
    t.notOk(FORBIDDEN_CALLS.test(stripComments('/** startSpan(x) */')), 'doc comments ignored');
  });
});
