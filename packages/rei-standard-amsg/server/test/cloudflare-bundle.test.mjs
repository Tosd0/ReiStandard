import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

// Use the bundler from the existing build tool's dependency graph.
const requireFromTsup = createRequire(import.meta.resolve('tsup'));
const { build } = requireFromTsup('esbuild');

test('Cloudflare crypto helpers bundle and round-trip without Node runtime globals', async () => {
  const entry = fileURLToPath(new URL('../src/server/cloudflare.js', import.meta.url));
  const bundled = await build({
    stdin: {
      contents: `
        import { deriveUserEncryptionKey, decryptPayload, encryptPayload, acceptsGzipEnvelope } from ${JSON.stringify(entry)};
        export async function roundTrip(payload) {
          const key = await deriveUserEncryptionKey('550e8400-e29b-41d4-a716-446655440000', 'a'.repeat(64));
          return decryptPayload(await encryptPayload(payload, key), key);
        }
        export async function gzipRoundTrip(payload) {
          const key = await deriveUserEncryptionKey('550e8400-e29b-41d4-a716-446655440000', 'a'.repeat(64));
          const options = { gzip: acceptsGzipEnvelope({ 'X-Response-Encrypted': 'true, gzip' }) };
          const envelope = await encryptPayload(payload, key, options);
          return { size: envelope.encryptedData.length, output: await decryptPayload(envelope, key) };
        }
      `,
      sourcefile: 'cloudflare-crypto-smoke.js',
      resolveDir: fileURLToPath(new URL('../', import.meta.url)),
    },
    bundle: true,
    platform: 'browser',
    format: 'iife',
    globalName: 'CloudflareCryptoSmoke',
    write: false,
    metafile: true,
    logLevel: 'silent',
  });
  assert.ok(Object.values(bundled.metafile.outputs).every(output => output.imports.length === 0));
  const runtime = { crypto: globalThis.crypto, TextEncoder, TextDecoder, atob, btoa, Response, CompressionStream, DecompressionStream };
  runInNewContext(bundled.outputFiles[0].text, runtime);
  const input = { taskInput: { request: 'immutable input' } };
  const output = await runtime.CloudflareCryptoSmoke.roundTrip(input);
  assert.deepEqual(JSON.parse(JSON.stringify(output)), input);

  // 压缩信封也只用 Web 标准接口，同一个 bundle 里往返得通。
  const big = { text: '重复的内容 '.repeat(2000) };
  const zipped = await runtime.CloudflareCryptoSmoke.gzipRoundTrip(big);
  assert.deepEqual(JSON.parse(JSON.stringify(zipped.output)), big);
  assert.ok(zipped.size < JSON.stringify(big).length / 5);
});
