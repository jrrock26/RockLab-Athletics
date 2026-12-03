/**
 * Tests for the staging guard and cleanup tracker. No network, no credentials, no emulators.
 *
 *   node --test rules-test/scripts/_staging-guard.test.mjs
 *
 * Every request the module makes goes through an injected `fetchImpl`, so these tests can
 * prove the guards and the delete semantics without a bucket — and without any chance of
 * contacting production.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  PRODUCTION_BUCKET,
  PRODUCTION_PROJECT,
  STAGING_BUCKET,
  STAGING_PROJECT,
  StorageCleanup,
  UnsafeTargetError,
  assertStagingManifest,
  assertStagingTarget,
  claimCreated,
  runWithCleanup,
  targetFromWebConfig,
} from './_staging-guard.mjs';

/// Records every request and answers from a table keyed by method.
function mockFetch(handler) {
  const calls = [];
  const impl = async (url, init = {}) => {
    const call = { url, method: init.method || 'GET', headers: init.headers || {} };
    calls.push(call);
    const r = handler(call);
    return { status: r.status, json: async () => r.body || {} };
  };
  impl.calls = calls;
  return impl;
}

const quiet = () => {};

test('the staging pair is accepted', () => {
  assert.deepEqual(assertStagingTarget(STAGING_PROJECT, STAGING_BUCKET), {
    projectId: STAGING_PROJECT, bucket: STAGING_BUCKET,
  });
});

test('the legacy appspot bucket of the staging project is accepted', () => {
  assert.equal(assertStagingTarget(STAGING_PROJECT, `${STAGING_PROJECT}.appspot.com`).bucket,
    `${STAGING_PROJECT}.appspot.com`);
});

test('the production project is rejected', () => {
  assert.throws(() => assertStagingTarget(PRODUCTION_PROJECT, STAGING_BUCKET), UnsafeTargetError);
});

test('the production bucket is rejected even when the project id is staging', () => {
  assert.throws(() => assertStagingTarget(STAGING_PROJECT, PRODUCTION_BUCKET), UnsafeTargetError);
});

test('a missing project id fails closed', () => {
  for (const missing of ['', null, undefined, 0]) {
    assert.throws(() => assertStagingTarget(missing, STAGING_BUCKET), UnsafeTargetError);
  }
});

test('a missing bucket fails closed', () => {
  for (const missing of ['', null, undefined, 0]) {
    assert.throws(() => assertStagingTarget(STAGING_PROJECT, missing), UnsafeTargetError);
  }
});

test('a bucket belonging to another project is rejected', () => {
  for (const bucket of [
    'demo-rocklab-athletics.firebasestorage.app',
    `${PRODUCTION_PROJECT}-staging2.firebasestorage.app`,
    'rocklab-athletics-staging2.firebasestorage.app',
    'someone-elses-bucket',
  ]) {
    assert.throws(() => assertStagingTarget(STAGING_PROJECT, bucket), UnsafeTargetError);
  }
});

test('the production project is rejected whatever bucket is named', () => {
  assert.throws(() => assertStagingTarget(PRODUCTION_PROJECT, `${PRODUCTION_PROJECT}.appspot.com`), UnsafeTargetError);
  assert.throws(() => assertStagingTarget(PRODUCTION_PROJECT, PRODUCTION_BUCKET), UnsafeTargetError);
});

test('a manifest is only accepted when its project and bucket are staging', () => {
  assert.equal(assertStagingManifest({ project: STAGING_PROJECT, bucket: STAGING_BUCKET }).bucket, STAGING_BUCKET);
  assert.throws(() => assertStagingManifest({ project: PRODUCTION_PROJECT, bucket: PRODUCTION_BUCKET }), UnsafeTargetError);
  assert.throws(() => assertStagingManifest({ project: STAGING_PROJECT, bucket: PRODUCTION_BUCKET }), UnsafeTargetError);
  assert.throws(() => assertStagingManifest(null), UnsafeTargetError);
});

test('cleanup refuses a non-staging bucket and a missing token', () => {
  const fetchImpl = mockFetch(() => ({ status: 204 }));
  assert.throws(() => new StorageCleanup({ bucket: PRODUCTION_BUCKET, token: 't', fetchImpl }), UnsafeTargetError);
  assert.throws(() => new StorageCleanup({ bucket: STAGING_BUCKET, token: '', fetchImpl }), UnsafeTargetError);
});

test('an object created by this run is deleted by its exact path', async () => {
  const fetchImpl = mockFetch(() => ({ status: 204 }));
  const cleanup = new StorageCleanup({ bucket: STAGING_BUCKET, token: 't', fetchImpl, log: quiet });
  cleanup.claim('teams/qa-team/media/probe-1.png', '111');
  const result = await cleanup.finish();

  assert.equal(result.ok, true);
  assert.deepEqual(result.deleted, ['teams/qa-team/media/probe-1.png']);
  assert.equal(fetchImpl.calls.length, 1);
  const [call] = fetchImpl.calls;
  assert.equal(call.method, 'DELETE');
  assert.equal(call.url,
    `https://storage.googleapis.com/storage/v1/b/${STAGING_BUCKET}/o/${encodeURIComponent('teams/qa-team/media/probe-1.png')}?ifGenerationMatch=111`);
});

test('cleanup only ever names the exact object, never a prefix', async () => {
  const fetchImpl = mockFetch(() => ({ status: 204 }));
  const cleanup = new StorageCleanup({ bucket: STAGING_BUCKET, token: 't', fetchImpl, log: quiet });
  cleanup.claim('teams/qa-team/media/a.png', '1');
  cleanup.claim('teams/qa-team/roster/qa-entry/documents/b.pdf', '2');
  await cleanup.finish();

  for (const call of fetchImpl.calls) {
    assert.match(call.url, /\/o\/[^?]+\?ifGenerationMatch=\d+$/);
    assert.doesNotMatch(call.url, /prefix=|delimiter=|matchGlob/);
    assert.doesNotMatch(call.url, /\/o\/\?/);
  }
  const objects = fetchImpl.calls.map((c) => decodeURIComponent(c.url.split('/o/')[1].split('?')[0]));
  assert.deepEqual(objects.sort(), ['teams/qa-team/media/a.png', 'teams/qa-team/roster/qa-entry/documents/b.pdf']);
});

test('repeated claims of one path collapse to a single delete', async () => {
  const fetchImpl = mockFetch(() => ({ status: 204 }));
  const cleanup = new StorageCleanup({ bucket: STAGING_BUCKET, token: 't', fetchImpl, log: quiet });
  cleanup.claim('teams/qa-team/media/a.png', '1');
  cleanup.claim('teams/qa-team/media/a.png', '1');
  await cleanup.finish();
  assert.equal(fetchImpl.calls.length, 1);
});

test('an overwrite inside the run deletes the live generation, not the first one', async () => {
  const fetchImpl = mockFetch(() => ({ status: 204 }));
  const cleanup = new StorageCleanup({ bucket: STAGING_BUCKET, token: 't', fetchImpl, log: quiet });
  cleanup.claim('teams/qa-team/media/a.png', '1');
  cleanup.claim('teams/qa-team/media/a.png', '2');
  await cleanup.finish();
  assert.match(fetchImpl.calls[0].url, /ifGenerationMatch=2$/);
});

test('a direct claim with a valid generation registers exactly that path', () => {
  const cleanup = new StorageCleanup({
    bucket: STAGING_BUCKET, token: 't', fetchImpl: mockFetch(() => ({ status: 204 })), log: quiet,
  });
  assert.equal(cleanup.claim('teams/qa-team/media/a.png', '1700000000000000'), true);
  assert.deepEqual(cleanup.paths, ['teams/qa-team/media/a.png']);
  assert.equal(cleanup.claims.get('teams/qa-team/media/a.png').generation, '1700000000000000');
});

test('a direct claim with a missing or invalid generation registers nothing and warns', async () => {
  // The invariant is enforced by claim() itself, so no caller — including the
  // callable-created uploads — can register an object cleanup could not precondition.
  for (const unusable of ['', '   ', null, undefined, '0', 0, 'abc', '12abc', -1, '0x10', {}]) {
    const fetchImpl = mockFetch(() => ({ status: 204 }));
    const warnings = [];
    const cleanup = new StorageCleanup({
      bucket: STAGING_BUCKET, token: 't', fetchImpl, log: (m) => warnings.push(m),
    });
    const objectPath = 'teams/qa-team/roster/qa-entry/documents/a.pdf';

    assert.equal(cleanup.claim(objectPath, unusable), false,
      `generation ${JSON.stringify(unusable)} must not be claimed`);
    assert.deepEqual(cleanup.paths, [], 'no path may be registered');

    const result = await cleanup.finish();
    assert.equal(result.ok, true);
    assert.equal(fetchImpl.calls.length, 0, 'no delete may be sent');

    const warningLines = warnings.filter((m) => m.startsWith('cleanup: WARNING'));
    assert.equal(warningLines.length, 1, 'the unremoved object must produce exactly one warning');
    assert.ok(warningLines[0].includes(objectPath), 'the warning must name the object');
    assert.match(warningLines[0], /not deleted automatically/);
  }
});

test('cleanup never sends an unconditional DELETE', async () => {
  const fetchImpl = mockFetch(() => ({ status: 204 }));
  const cleanup = new StorageCleanup({ bucket: STAGING_BUCKET, token: 't', fetchImpl, log: quiet });
  cleanup.claim('teams/qa-team/media/a.png', '1');
  cleanup.claim('teams/qa-team/roster/qa-entry/documents/b.pdf', '22');
  await cleanup.finish();

  assert.equal(fetchImpl.calls.length, 2);
  for (const call of fetchImpl.calls) {
    assert.equal(call.method, 'DELETE');
    assert.match(call.url, /\?ifGenerationMatch=[1-9]\d*$/, 'every DELETE carries a generation precondition');
  }
});

test('a claim that somehow lacks a generation is refused at delete time', async () => {
  // Defence in depth: even if the claims map were populated directly, no request is sent.
  const fetchImpl = mockFetch(() => ({ status: 204 }));
  const cleanup = new StorageCleanup({ bucket: STAGING_BUCKET, token: 't', fetchImpl, log: quiet });
  cleanup.claims.set('teams/qa-team/media/a.png', { generation: '' });
  const result = await cleanup.finish();

  assert.equal(result.ok, false);
  assert.equal(result.failed.length, 1);
  assert.equal(fetchImpl.calls.length, 0, 'no DELETE may be attempted without a generation');
});

test('cleanup cannot delete an object that existed before the test', async () => {
  // The bucket only permits the delete when the generation matches what this run created.
  const preExisting = new Map([['teams/qa-team/media/old.png', '500']]);
  const fetchImpl = mockFetch((call) => {
    const object = decodeURIComponent(call.url.split('/o/')[1].split('?')[0]);
    const gen = new URL(call.url).searchParams.get('ifGenerationMatch');
    if (preExisting.has(object) && preExisting.get(object) !== gen) return { status: 412 };
    return { status: 204 };
  });
  const cleanup = new StorageCleanup({ bucket: STAGING_BUCKET, token: 't', fetchImpl, log: quiet });
  cleanup.claim('teams/qa-team/media/new.png', '900');
  const result = await cleanup.finish();

  assert.equal(result.ok, true);
  assert.deepEqual(fetchImpl.calls.map((c) => decodeURIComponent(c.url.split('/o/')[1].split('?')[0])),
    ['teams/qa-team/media/new.png'], 'the pre-existing object is never even requested');
});

test('a precondition mismatch is reported as a cleanup failure, not a success', async () => {
  const fetchImpl = mockFetch(() => ({ status: 412 }));
  const cleanup = new StorageCleanup({ bucket: STAGING_BUCKET, token: 't', fetchImpl, log: quiet });
  cleanup.claim('teams/qa-team/media/a.png', '1');
  const result = await cleanup.finish();
  assert.equal(result.ok, false);
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0].http, 412);
});

test('a cleanup failure is reported', async () => {
  const fetchImpl = mockFetch(() => ({ status: 403 }));
  const cleanup = new StorageCleanup({ bucket: STAGING_BUCKET, token: 't', fetchImpl, log: quiet });
  cleanup.claim('teams/qa-team/media/a.png', '1');
  const result = await cleanup.finish();
  assert.equal(result.ok, false);
  assert.deepEqual(result.failed, [{ path: 'teams/qa-team/media/a.png', http: 403 }]);
});

test('a network error during cleanup is reported, not thrown', async () => {
  const fetchImpl = async () => { throw new Error('offline'); };
  const cleanup = new StorageCleanup({ bucket: STAGING_BUCKET, token: 't', fetchImpl, log: quiet });
  cleanup.claim('teams/qa-team/media/a.png', '1');
  const result = await cleanup.finish();
  assert.equal(result.ok, false);
  assert.equal(result.failed[0].error, 'offline');
});

test('an object already gone is a clean result', async () => {
  const fetchImpl = mockFetch(() => ({ status: 404 }));
  const cleanup = new StorageCleanup({ bucket: STAGING_BUCKET, token: 't', fetchImpl, log: quiet });
  cleanup.claim('teams/qa-team/media/a.png', '1');
  const result = await cleanup.finish();
  assert.equal(result.ok, true);
  assert.deepEqual(result.alreadyAbsent, ['teams/qa-team/media/a.png']);
});

test('a run that created nothing makes no request at all', async () => {
  const fetchImpl = mockFetch(() => ({ status: 204 }));
  const cleanup = new StorageCleanup({ bucket: STAGING_BUCKET, token: 't', fetchImpl, log: quiet });
  const result = await cleanup.finish();
  assert.equal(result.ok, true);
  assert.equal(fetchImpl.calls.length, 0);
});

test('a failed assertion still triggers cleanup', async () => {
  const fetchImpl = mockFetch(() => ({ status: 204 }));
  const cleanup = new StorageCleanup({ bucket: STAGING_BUCKET, token: 't', fetchImpl, log: quiet });
  await assert.rejects(
    runWithCleanup(cleanup, async () => {
      cleanup.claim('teams/qa-team/media/a.png', '1');
      throw new Error('assertion failed after the upload');
    }),
    /assertion failed/,
  );
  assert.equal(fetchImpl.calls.length, 1, 'the object was deleted despite the thrown assertion');
  assert.equal(cleanup.ok, true);
});

test('a setup failure before any claim performs no delete', async () => {
  const fetchImpl = mockFetch(() => ({ status: 204 }));
  const cleanup = new StorageCleanup({ bucket: STAGING_BUCKET, token: 't', fetchImpl, log: quiet });
  await assert.rejects(runWithCleanup(cleanup, async () => { throw new Error('setup failed'); }), /setup failed/);
  assert.equal(fetchImpl.calls.length, 0);
});

test('runWithCleanup surfaces a cleanup failure without masking the body result', async () => {
  const fetchImpl = mockFetch(() => ({ status: 500 }));
  const cleanup = new StorageCleanup({ bucket: STAGING_BUCKET, token: 't', fetchImpl, log: quiet });
  const { cleanup: result } = await runWithCleanup(cleanup, async () => {
    cleanup.claim('teams/qa-team/media/a.png', '1');
    return 'body ran';
  });
  assert.equal(result.ok, false);
});

test('a denied create is never claimed and cleanup sends no delete', async () => {
  // The create-versus-update probe used to claim its object path unconditionally. A 403
  // means the bucket created nothing, so a claim would let cleanup delete whatever it
  // found there. Every denial status must register no path at all.
  for (const denied of [401, 403, 409, 412, 500]) {
    const fetchImpl = mockFetch(() => ({ status: 204 }));
    const cleanup = new StorageCleanup({ bucket: STAGING_BUCKET, token: 't', fetchImpl, log: quiet });
    const objectPath = 'teams/qa-team/roster/qa-entry/documents/probe-create-update-1.pdf';

    assert.equal(claimCreated(cleanup, objectPath, denied, ''), false);
    assert.deepEqual(cleanup.paths, [], `HTTP ${denied} must not register a path`);

    const result = await cleanup.finish();
    assert.equal(result.ok, true);
    assert.equal(fetchImpl.calls.length, 0, `HTTP ${denied} must not trigger a delete`);
  }
});

test('a successful create is claimed with its generation', async () => {
  const fetchImpl = mockFetch(() => ({ status: 204 }));
  const cleanup = new StorageCleanup({ bucket: STAGING_BUCKET, token: 't', fetchImpl, log: quiet });
  const objectPath = 'teams/qa-team/roster/qa-entry/documents/probe-create-update-2.pdf';

  assert.equal(claimCreated(cleanup, objectPath, 200, '1700000000000000'), true);
  assert.deepEqual(cleanup.paths, [objectPath]);

  const result = await cleanup.finish();
  assert.deepEqual(result.deleted, [objectPath]);
  assert.match(fetchImpl.calls[0].url, /\?ifGenerationMatch=1700000000000000$/);
});

test('a successful create without a usable generation is not claimed, is not deleted, and warns', async () => {
  // Without a generation, cleanup would have to delete without `ifGenerationMatch`, which
  // is exactly what this guard forbids. The object is left for a human instead, and the
  // warning names it so it can be found.
  for (const unusable of ['', '   ', null, undefined, '0', 'abc', '12abc', -1]) {
    const fetchImpl = mockFetch(() => ({ status: 204 }));
    const warnings = [];
    const cleanup = new StorageCleanup({
      bucket: STAGING_BUCKET, token: 't', fetchImpl, log: (m) => warnings.push(m),
    });
    const objectPath = 'teams/qa-team/roster/qa-entry/documents/probe-create-update-3.pdf';

    assert.equal(claimCreated(cleanup, objectPath, 200, unusable), false,
      `generation ${JSON.stringify(unusable)} must not be claimed`);
    assert.deepEqual(cleanup.paths, []);

    const result = await cleanup.finish();
    assert.equal(result.ok, true);
    assert.equal(fetchImpl.calls.length, 0, 'no delete may be sent without a generation precondition');

    const warningLines = warnings.filter((m) => m.startsWith('cleanup: WARNING'));
    assert.equal(warningLines.length, 1, 'the unremoved object must produce exactly one warning');
    assert.ok(warningLines[0].includes(objectPath), 'the warning must name the object to investigate');
    assert.match(warningLines[0], /not deleted automatically/);
  }
});

test('a web config is accepted only when its own project and bucket are staging', () => {
  assert.equal(targetFromWebConfig({ projectId: STAGING_PROJECT, storageBucket: STAGING_BUCKET }).bucket,
    STAGING_BUCKET);
  assert.throws(() => targetFromWebConfig({ projectId: PRODUCTION_PROJECT, storageBucket: PRODUCTION_BUCKET }),
    UnsafeTargetError);
  assert.throws(() => targetFromWebConfig({ projectId: STAGING_PROJECT, storageBucket: PRODUCTION_BUCKET }),
    UnsafeTargetError, 'a staging project with the production bucket is refused');
  assert.throws(() => targetFromWebConfig({ projectId: PRODUCTION_PROJECT, storageBucket: STAGING_BUCKET }),
    UnsafeTargetError, 'a production project with the staging bucket is refused');
  assert.throws(() => targetFromWebConfig({ projectId: STAGING_PROJECT }), UnsafeTargetError);
  assert.throws(() => targetFromWebConfig({ storageBucket: STAGING_BUCKET }), UnsafeTargetError);
  assert.throws(() => targetFromWebConfig(null), UnsafeTargetError);
});

test('staging-e2e validates the web config before it reads the operator credential', () => {
  // The ordering is the safety property: a production or mismatched config must stop the
  // script before the CLI credential is read, not after.
  const src = readFileSync(new URL('./staging-e2e.mjs', import.meta.url), 'utf8');
  const validateAt = src.indexOf('const target = targetFromWebConfig(web);');
  const credentialAt = src.indexOf('const op = operatorToken();');

  assert.ok(validateAt > 0, 'the script must validate the web config');
  assert.ok(credentialAt > 0, 'the script must read the operator credential');
  assert.ok(validateAt < credentialAt, 'validation must happen before the credential is read');
  assert.doesNotMatch(src, /assertStagingTarget\(PROJECT/, 'the constant must not stand in for the config');
});
