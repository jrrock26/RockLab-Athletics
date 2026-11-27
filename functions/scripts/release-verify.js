#!/usr/bin/env node
/**
 * Deployment verification for a Cloud Functions release — READ ONLY.
 *
 *   node functions/scripts/release-verify.js --project rocklab-athletics-staging \
 *     --functions assignTeamRole,acceptAdTransfer --since 2026-11-27T00:00:00Z
 *
 *   node functions/scripts/release-verify.js --project rocklab-athletics \
 *     --allow-production --probe-unauth uploadPaperwork
 *
 * Why this exists
 * ---------------
 * `firebase deploy --only functions` is not a health check. The CLI polls each
 * create/update operation to completion and *then* grants the invoker policy
 * (fabricator.createV1Function -> pollOperation -> setInvokerCreate(["public"])),
 * and it never calls the endpoint. Between "operation done" and "policy in force"
 * a freshly deployed callable answers 401 at the Cloud Run front door with no
 * callable error body. That window is what produced the intermittent 401s during
 * the staging rollouts; retrying hid them.
 *
 * This script separates the two cases instead of averaging them:
 *
 *   front-door 401/403  the request never reached the function. Retried with
 *                       bounded backoff, and every attempt is printed.
 *   handler response    the function ran and answered (200, or a callable error
 *                       such as UNAUTHENTICATED / INVALID_ARGUMENT). Not retried.
 *
 * Accounting, deliberately split so a retry cannot launder a failure:
 *
 *   raw attempt failures   EVERY attempt that never reached the handler,
 *                          including ones that a later attempt papered over.
 *   blocking failures      checks that still fail at the end of the run (missing
 *                          function, wrong state/runtime/build, handler never
 *                          reached). Only these set a non-zero exit code.
 *
 * The invoker policy is READ but never asserted: this account's token cannot
 * always read it (403/404 from getIamPolicy), and that is reported as UNVERIFIED
 * rather than assumed to be correct. Unverified items get their own section at
 * the end and never count as a pass.
 *
 * WRITES: none. Every call is a GET except the explicit probe flags below, and
 * authenticated probes are refused against a non-staging project because an
 * authenticated call can reach handler code that writes.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const STAGING_PROJECT = 'rocklab-athletics-staging';

const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};
const flag = (name) => process.argv.includes(name);
const list = (name) =>
  (arg(name, '') || '').split(',').map((s) => s.trim()).filter(Boolean);

const PROJECT = arg('--project', STAGING_PROJECT);
const ALLOW_PROD = flag('--allow-production');
const PROBE_ALLOW_PROD = flag('--probe-allow-production');
const SINCE = arg('--since', null);
const REGION = arg('--region', 'us-central1');
const MANIFEST = arg(
  '--manifest',
  path.join(__dirname, '..', '..', '.local-test-accounts.staging.json')
);
const AS = arg('--as', 'ad');
const MAX_ATTEMPTS = Number(arg('--attempts', '4'));
const EXPECTED_RUNTIME = arg('--runtime', 'nodejs22');

// Fail closed: anything that is not the known staging project is treated as
// production, so a typo cannot quietly point this at a live project.
const IS_STAGING = PROJECT === STAGING_PROJECT;
if (!IS_STAGING && !ALLOW_PROD) {
  console.log(`REFUSING: --project ${PROJECT} is not ${STAGING_PROJECT};`);
  console.log('          a non-staging project also needs --allow-production.');
  console.log('          Nothing was read and nothing was verified.');
  process.exit(2);
}

const GENERATIONS = ['GEN_1', 'GEN_2'];
let rawAttemptFailures = 0;
let blockingFailures = 0;
const rows = [];
const unverified = [];

const now = () => new Date().toISOString();
const oneLine = (s, n = 400) => String(s == null ? '' : s).replace(/\s+/g, ' ').slice(0, n);

function token() {
  const c = JSON.parse(
    fs.readFileSync(path.join(os.homedir(), '.config/configstore/firebase-tools.json'), 'utf8')
  );
  return c.tokens.access_token;
}

async function get(url, tok) {
  const r = await fetch(url, { headers: { Authorization: 'Bearer ' + tok } });
  const text = await r.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch (e) { body = null; }
  return { status: r.status, ok: r.ok, body, text };
}

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

/**
 * Resolve the project before trusting anything else. If this cannot be read the
 * run continues (listing will fail loudly anyway) but the identity is recorded as
 * unverified instead of assumed.
 */
async function projectIdentity(tok) {
  const r = await get(`https://cloudresourcemanager.googleapis.com/v1/projects/${PROJECT}`, tok);
  if (!r.ok) {
    unverified.push({
      what: 'project identity',
      detail: `cloudresourcemanager returned HTTP ${r.status}`,
      consequence: 'projectId/state were not confirmed for this run',
    });
    return { status: 'UNVERIFIED', detail: `HTTP ${r.status}` };
  }
  const b = r.body || {};
  const mismatch = b.projectId !== PROJECT;
  return {
    status: mismatch ? 'MISMATCH' : 'confirmed',
    projectId: b.projectId,
    projectNumber: b.projectNumber,
    lifecycleState: b.lifecycleState,
    name: b.name,
  };
}

async function inventory(tok) {
  const r = await get(
    `https://cloudfunctions.googleapis.com/v2/projects/${PROJECT}/locations/-/functions?pageSize=200`,
    tok
  );
  if (!r.ok) throw new Error(`function listing failed: HTTP ${r.status} ${r.text.slice(0, 160)}`);
  const map = new Map();
  for (const f of r.body.functions || []) {
    const id = f.name.split('/').pop();
    map.set(id, {
      id,
      environment: f.environment || '?',
      state: f.state || '?',
      runtime: f.buildConfig?.runtime || '?',
      entryPoint: f.buildConfig?.entryPoint || '?',
      memory: f.serviceConfig?.availableMemory || f.serviceConfig?.availableMemoryMb || '?',
      timeout: f.serviceConfig?.timeoutSeconds ?? '?',
      serviceAccount: f.serviceConfig?.serviceAccountEmail || '?',
      ingress: f.serviceConfig?.ingressSettings || '?',
      updateTime: f.updateTime || '?',
      uri: f.serviceConfig?.uri || null,
    });
  }
  return map;
}

/**
 * Does the invoker policy allow the call? Read-only, and explicitly allowed to be
 * unreadable. Never returns a pass on failure.
 */
async function invokerPolicy(tok, fnName) {
  const name = `projects/${PROJECT}/locations/${REGION}/functions/${fnName}`;
  const r = await get(`https://cloudfunctions.googleapis.com/v1/${name}:getIamPolicy`, tok);
  if (!r.ok) return { status: 'UNVERIFIED', detail: `getIamPolicy HTTP ${r.status}` };
  const bindings = (r.body && r.body.bindings) || [];
  const invoker = bindings.find((b) => b.role === 'roles/cloudfunctions.invoker');
  if (!invoker) return { status: 'NO INVOKER BINDING', detail: 'no roles/cloudfunctions.invoker' };
  const isPublic = (invoker.members || []).includes('allUsers');
  return {
    status: isPublic ? 'allUsers' : 'RESTRICTED',
    detail: (invoker.members || []).join(','),
  };
}

/** Sign in as a real account from the local (gitignored) manifest. Never printed. */
async function idToken() {
  if (!fs.existsSync(MANIFEST)) return { error: `manifest missing: ${path.basename(MANIFEST)}` };
  const m = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
  if (m.project && m.project !== PROJECT) return { error: `manifest is for ${m.project}, not ${PROJECT}` };
  const account = (m.accounts || {})[AS];
  if (!account || !account.password) return { error: `no password for account "${AS}" in the manifest` };
  const key = m.apiKey;
  if (!key) return { error: 'manifest has no apiKey' };
  const r = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${key}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: account.email, password: account.password, returnSecureToken: true }),
    }
  );
  const b = await r.json();
  if (!r.ok) return { error: `sign-in for ${AS} failed: ${b && b.error ? b.error.message : r.status}` };
  return { token: b.idToken };
}

const callableUrl = (fnName) => `https://${REGION}-${PROJECT}.cloudfunctions.net/${fnName}`;

/**
 * One callable invocation, classified. An empty payload is deliberate: any
 * answer that carries a callable envelope proves the handler ran.
 */
async function probe(fnName, tok) {
  const url = callableUrl(fnName);
  const payload = { data: {} };
  const attempts = [];
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const at = now();
    const started = Date.now();
    let status = 0;
    let bodyText = '';
    let parsed = null;
    try {
      const r = await fetch(url, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      status = r.status;
      bodyText = await r.text();
      try { parsed = bodyText ? JSON.parse(bodyText) : null; } catch (e) { parsed = null; }
    } catch (e) {
      bodyText = String(e && e.message);
    }
    const ms = Date.now() - started;
    const callableEnvelope = !!(parsed && parsed.error && parsed.error.status);
    const result = !!(parsed && parsed.result !== undefined);
    const reachedHandler = callableEnvelope || result;
    const frontDoor401 = status === 401 && !reachedHandler;
    const frontDoor403 = status === 403 && !reachedHandler;
    const transient = status === 502 || status === 503 || status === 504 || status === 0;

    if (!reachedHandler) rawAttemptFailures += 1;

    attempts.push({
      attempt,
      at,
      request: { method: 'POST', url, authenticated: true, payload: JSON.stringify(payload) },
      status,
      ms,
      body: bodyText,
      reachedHandler,
      frontDoor401,
      frontDoor403,
      transient,
      envelope: callableEnvelope ? parsed.error.status : result ? 'result' : 'none',
    });

    if (reachedHandler) {
      return {
        fnName,
        attempts,
        verdict: attempt === 1 ? 'PASS' : `PASS AFTER RETRY (attempt ${attempt})`,
        reached: true,
      };
    }
    if (attempt < MAX_ATTEMPTS && (frontDoor401 || frontDoor403 || transient)) {
      await sleep(1000 * 2 ** (attempt - 1)); // 1s, 2s, 4s
      continue;
    }
    break;
  }
  return { fnName, attempts, verdict: 'FRONT DOOR NEVER REACHED THE HANDLER', reached: false };
}

/**
 * Unauthenticated probe: exactly one attempt, never retried, because a rejection
 * IS the expected answer. Distinguishes "the handler rejected it" from "the front
 * door rejected it", which are not the same result.
 */
async function probeUnauth(fnName) {
  const url = callableUrl(fnName);
  const payload = { data: {} };
  const at = now();
  const started = Date.now();
  let status = 0;
  let bodyText = '';
  let parsed = null;
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    status = r.status;
    bodyText = await r.text();
    try { parsed = bodyText ? JSON.parse(bodyText) : null; } catch (e) { parsed = null; }
  } catch (e) {
    bodyText = String(e && e.message);
  }
  const ms = Date.now() - started;
  const envelope = parsed && parsed.error && parsed.error.status;
  const hasResult = !!(parsed && parsed.result !== undefined);
  const reachedHandler = !!envelope || hasResult;
  const attempt = {
    attempt: 1,
    at,
    request: { method: 'POST', url, authenticated: false, payload: JSON.stringify(payload) },
    status,
    ms,
    body: bodyText,
    reachedHandler,
    frontDoor401: status === 401 && !reachedHandler,
    frontDoor403: status === 403 && !reachedHandler,
    transient: status === 502 || status === 503 || status === 504 || status === 0,
    envelope: envelope || (hasResult ? 'result' : 'none'),
  };

  if (hasResult) return { fnName, attempt, verdict: 'FAILED: handler accepted an unauthenticated call', ok: false };
  if (envelope === 'UNAUTHENTICATED') {
    return { fnName, attempt, verdict: 'PASS: rejected by the handler (UNAUTHENTICATED)', ok: true };
  }
  if (status === 401 || status === 403) {
    return {
      fnName,
      attempt,
      verdict: `UNVERIFIED: rejected at the front door (HTTP ${status}), handler not exercised`,
      ok: false,
      unverified: true,
    };
  }
  if (envelope) return { fnName, attempt, verdict: `PASS: handler answered ${envelope}`, ok: true };
  return { fnName, attempt, verdict: `FAILED: unexpected HTTP ${status} with no callable body`, ok: false };
}

function printAttempts(attempts) {
  for (const a of attempts) {
    const kind = a.reachedHandler
      ? `handler (${a.envelope})`
      : a.frontDoor401 ? 'front door 401, no callable body'
      : a.frontDoor403 ? 'front door 403 (IAM)'
      : a.transient ? 'transient transport/5xx'
      : 'unexpected';    console.log(`  attempt ${a.attempt} at ${a.at}: HTTP ${a.status} in ${a.ms}ms — ${kind}`);
    console.log(`    request: ${a.request.method} ${a.request.url} auth=${a.request.authenticated} body=${a.request.payload}`);
    console.log(`    body: ${a.body ? oneLine(a.body) : '(empty)'}`);
  }
}

async function main() {
  const tok = token();

  const ident = await projectIdentity(tok);
  console.log(`project: ${PROJECT}${IS_STAGING ? ' (staging)' : ' (NON-STAGING: --allow-production given)'}`);
  if (ident.status === 'confirmed') {
    console.log(
      `identity: projectId=${ident.projectId} number=${ident.projectNumber} ` +
      `state=${ident.lifecycleState} name=${ident.name}`
    );
  } else {
    console.log(`identity: UNVERIFIED (${ident.detail})`);
  }

  const inv = await inventory(tok);
  console.log(`deployed functions: ${inv.size}`);
  const gens = {};
  for (const f of inv.values()) gens[f.environment] = (gens[f.environment] || 0) + 1;
  console.log(`generations: ${Object.entries(gens).map(([k, v]) => `${k}=${v}`).join(' ') || '(none)'}`);
  if (SINCE) console.log(`expecting updateTime > ${SINCE}`);
  console.log('');

  const targets = list('--functions');
  const sinceMs = SINCE ? Date.parse(SINCE) : null;

  for (const id of targets) {
    const f = inv.get(id);
    if (!f) {
      blockingFailures += 1;
      rows.push({ id, verdict: 'FAILED: MISSING FROM PROJECT' });
      console.log(`FAIL    ${id.padEnd(34)} MISSING FROM PROJECT`);
      continue;
    }
    const problems = [];
    if (!GENERATIONS.includes(f.environment)) problems.push(`unexpected environment ${f.environment}`);
    if (f.state !== 'ACTIVE') problems.push(`state ${f.state}`);
    if (f.runtime !== EXPECTED_RUNTIME) problems.push(`runtime ${f.runtime}, expected ${EXPECTED_RUNTIME}`);
    if (sinceMs && !(Date.parse(f.updateTime) > sinceMs)) {
      problems.push(`updateTime ${f.updateTime} is NOT newer than ${SINCE} (this is the old build)`);
    }
    const pol = await invokerPolicy(tok, id);
    if (pol.status === 'UNVERIFIED') {
      unverified.push({
        what: `${id} invoker policy`,
        detail: pol.detail,
        consequence: 'invoker binding is not evidence of a correct policy',
      });
    }
    if (problems.length) blockingFailures += 1;
    rows.push({ id, verdict: problems.length ? `FAILED: ${problems.join('; ')}` : 'verified' });
    console.log(
      `${problems.length ? 'FAIL' : 'OK  '}    ${id.padEnd(34)} ${f.environment} ${f.state.padEnd(7)} ` +
      `${f.runtime} mem=${f.memory} timeout=${f.timeout}s sa=${String(f.serviceAccount).split('@')[0]}@ ` +
      `invoker=${pol.status}${pol.status === 'UNVERIFIED' ? ` (${pol.detail})` : ''} update=${f.updateTime}`
    );
  }

  if (!targets.length) console.log('no --functions given: inventory only, nothing check-verified.');

  const probes = list('--probe');
  if (probes.length) {
    console.log('\n--- authenticated callable probe (raw attempts, retries visible) ---');
    if (!IS_STAGING && !PROBE_ALLOW_PROD) {
      console.log(
        'NOT TESTED: authenticated probes are refused against a non-staging project ' +
        '(an authenticated call can reach handler code that writes).'
      );
      console.log('            Pass --probe-allow-production only if that risk is accepted.');
      blockingFailures += 1;
      rows.push({ id: 'probe', verdict: 'NOT TESTED (refused on non-staging project)' });
    } else {
      const t = await idToken();
      if (t.error) {
        console.log(`NOT TESTED: ${t.error}. No probe was performed; nothing is claimed about the endpoints.`);
        blockingFailures += 1;
        rows.push({ id: 'probe', verdict: 'NOT TESTED (no credentials)' });
      } else {
        for (const id of probes) {
          const p = await probe(id, t.token);
          printAttempts(p.attempts);
          console.log(`  => ${p.verdict}  ${id}`);
          if (!p.reached) blockingFailures += 1;
          rows.push({ id: `probe:${id}`, verdict: p.verdict });
        }
      }
    }
  }

  const unauth = list('--probe-unauth');
  if (unauth.length) {
    console.log('\n--- unauthenticated callable probe (single attempt, never retried) ---');
    for (const id of unauth) {
      const p = await probeUnauth(id);
      printAttempts([p.attempt]);
      console.log(`  => ${p.verdict}  ${id}`);
      if (!p.ok) {
        if (p.unverified) {
          unverified.push({
            what: `${id} unauthenticated rejection`,
            detail: `HTTP ${p.attempt.status} with no callable body`,
            consequence: 'handler-level auth is not proven by a front-door rejection',
          });
        } else {
          blockingFailures += 1;
        }
      }
      rows.push({ id: `probe-unauth:${id}`, verdict: p.verdict });
    }
  }

  console.log('\nsummary');
  console.log(`  checks: ${rows.length}`);
  console.log(`  blocking failures: ${blockingFailures}`);
  console.log(
    `  raw attempt failures (every attempt that never reached a handler, ` +
    `including ones later retried): ${rawAttemptFailures}`
  );
  if (rawAttemptFailures > blockingFailures) {
    console.log('  ^ some checks completed only after retry; see "PASS AFTER RETRY" above.');
  }
  if (unverified.length) {
    console.log(`  UNVERIFIED (${unverified.length}) — not counted as passes:`);
    for (const u of unverified) console.log(`    - ${u.what}: ${u.detail} (${u.consequence})`);
  } else {
    console.log('  UNVERIFIED: none recorded.');
  }
  console.log('  invoker policy is read-only here; UNVERIFIED means it could not be read, not that it is correct.');
  process.exit(blockingFailures ? 1 : 0);
}

main().catch((e) => {
  console.error('verify error:', e.message);
  process.exit(1);
});
