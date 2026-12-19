import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  ReiClient,
  MESSAGE_KIND,
  MESSAGE_TYPE,
  PUSH_SOURCE,
  buildContentPush,
  buildReasoningPush,
  buildToolRequestPush,
  buildErrorPush,
  isContentPush,
  isReasoningPush,
  isToolRequestPush,
  isErrorPush,
} from '../src/index.js';

import {
  MESSAGE_KIND as SHARED_MESSAGE_KIND,
  MESSAGE_TYPE as SHARED_MESSAGE_TYPE,
  PUSH_SOURCE as SHARED_PUSH_SOURCE,
} from '@rei-standard/amsg-shared';

test('MESSAGE_KIND re-export matches shared (CONTENT/REASONING/TOOL_REQUEST/ERROR)', () => {
  assert.deepEqual(MESSAGE_KIND, SHARED_MESSAGE_KIND);
  assert.equal(MESSAGE_KIND.CONTENT, 'content');
  assert.equal(MESSAGE_KIND.REASONING, 'reasoning');
  assert.equal(MESSAGE_KIND.TOOL_REQUEST, 'tool_request');
  assert.equal(MESSAGE_KIND.ERROR, 'error');
});

test('MESSAGE_TYPE re-export matches shared (INSTANT/FIXED/PROMPTED/AUTO)', () => {
  assert.deepEqual(MESSAGE_TYPE, SHARED_MESSAGE_TYPE);
  assert.ok('INSTANT' in MESSAGE_TYPE);
  assert.ok('FIXED' in MESSAGE_TYPE);
  assert.ok('PROMPTED' in MESSAGE_TYPE);
  assert.ok('AUTO' in MESSAGE_TYPE);
});

test('PUSH_SOURCE re-export matches shared (INSTANT/SCHEDULED)', () => {
  assert.deepEqual(PUSH_SOURCE, SHARED_PUSH_SOURCE);
  assert.ok('INSTANT' in PUSH_SOURCE);
  assert.ok('SCHEDULED' in PUSH_SOURCE);
});

test('buildContentPush + isContentPush + isReasoningPush', () => {
  const result = buildContentPush({
    messageType: 'instant',
    source: 'instant',
    messageId: 'm',
    sessionId: 's',
    message: 'hi',
  });
  assert.equal(result.messageKind, 'content');
  assert.equal(isContentPush(result), true);
  assert.equal(isReasoningPush(result), false);
});

test('all four builders + matching type guards re-export correctly', () => {
  const COMMON = {
    messageType: 'instant',
    source: 'instant',
    messageId: 'm',
    sessionId: 's',
  };
  const cases = [
    { build: buildContentPush, args: { ...COMMON, message: 'hi' }, kind: 'content', guard: isContentPush },
    { build: buildReasoningPush, args: { ...COMMON, reasoningContent: 'think' }, kind: 'reasoning', guard: isReasoningPush },
    { build: buildToolRequestPush, args: { ...COMMON, toolCalls: [{ id: 'c0' }] }, kind: 'tool_request', guard: isToolRequestPush },
    { build: buildErrorPush, args: { ...COMMON, code: 'X', message: 'm' }, kind: 'error', guard: isErrorPush },
  ];
  const allGuards = [isContentPush, isReasoningPush, isToolRequestPush, isErrorPush];

  for (const c of cases) {
    const push = c.build(c.args);
    assert.equal(push.messageKind, c.kind);
    assert.equal(c.guard(push), true);
    // Each push satisfies exactly one of the four guards.
    const hits = allGuards.filter((g) => g(push)).length;
    assert.equal(hits, 1, `${c.kind} push should match exactly one guard`);
  }
});

test('ReiClient constructs without throwing', () => {
  assert.doesNotThrow(() => {
    new ReiClient({
      baseUrl: 'https://example.com',
      userId: 'u',
      instantEncryption: false,
    });
  });
});

test('ReiClient has no request payload size cap by default', () => {
  const client = new ReiClient({
    baseUrl: 'https://example.com',
    instantEncryption: false,
  });

  assert.doesNotThrow(() => {
    client._assertPayloadSize('x'.repeat(70_000), 'sendInstant');
  });
});

test('ReiClient maxPayloadBytes opt-in cap throws PAYLOAD_TOO_LARGE_LOCAL', () => {
  const client = new ReiClient({
    baseUrl: 'https://example.com',
    instantEncryption: false,
    maxPayloadBytes: 10,
  });

  assert.throws(
    () => client._assertPayloadSize('x'.repeat(11), 'sendInstant'),
    (err) => {
      assert.equal(err.code, 'PAYLOAD_TOO_LARGE_LOCAL');
      assert.deepEqual(err.details, {
        method: 'sendInstant',
        actualBytes: 11,
        limitBytes: 10,
      });
      return true;
    }
  );
});

test('ReiClient rejects invalid maxPayloadBytes config', () => {
  assert.throws(
    () => new ReiClient({
      baseUrl: 'https://example.com',
      instantEncryption: false,
      maxPayloadBytes: 0,
    }),
    /maxPayloadBytes must be a positive integer/
  );
});

test('state sync helpers and the reusable transport methods are exported', async () => {
  const sdk = await import('../src/index.js');
  for (const name of ['createLatestStateSync', 'classifyClientStateWrite', 'hashStateValue']) {
    assert.equal(typeof sdk[name], 'function', name);
  }
  for (const name of ['encryptPayload', 'decryptPayload', 'request', 'setServerFeatures', 'getKnownServerFeatures', 'syncClientState']) {
    assert.equal(typeof ReiClient.prototype[name], 'function', name);
  }
});

test('every shared push builder / guard is re-exported unchanged', async () => {
  const shared = await import('@rei-standard/amsg-shared');
  const client = await import('../src/index.js');
  const names = Object.keys(shared).filter((name) => /^(build|is)\w+Push$/.test(name));
  assert.ok(names.includes('buildResultPush'));
  for (const name of names) assert.equal(client[name], shared[name], name);
});
