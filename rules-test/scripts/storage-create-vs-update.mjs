#!/usr/bin/env node
/**
 * Controlled create-versus-update test for Storage rules.
 *
 *   node rules-test/scripts/storage-create-vs-update.mjs [--bucket <name>] [--project <id>]
 *
 * WHY THIS IS A SEPARATE SCRIPT: the Storage emulator cannot tell the two cases
 * apart. It reports every upload as `create`, including the one that overwrites an
 * existing object, so a rule pair like
 *
 *     allow create: if (staffOfTeam() || guardianOfEntry());
 *     allow update: if staffOfTeam();
 *
 * cannot be exercised locally -- the guardian's overwrite is evaluated as a create
 * and passes. The distinction only exists against a real bucket. So this script must
 * run against the staging project, never as the reason to deploy.
 *
 * SAFETY (this used to default to the PRODUCTION bucket, which was unsafe):
 *   - The target is staging or nothing happens. The project defaults to
 *     `rocklab-athletics-staging` and the bucket to
 *     `rocklab-athletics-staging.firebasestorage.app`; both are checked BEFORE any
 *     credential is read or any request is sent.
 *   - The production project id and the production bucket name are rejected outright,
 *     as is any bucket that does not belong to the staging project. There is no
 *     fallback: a typo in an override stops the run instead of aiming it elsewhere.
 *   - The object path carries a per-execution run id, so a run can never collide with
 *     (or clean up) an object from an earlier one.
 *   - The exact object this run created is deleted in a `finally` block, with
 *     `ifGenerationMatch`, whatever happens to the assertions. Nothing else is touched.
 *
 * Credentials come from .local-test-accounts.json; nothing is printed.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  STAGING_BUCKET,
  STAGING_PROJECT,
  StorageCleanup,
  UnsafeTargetError,
  assertStagingTarget,
  claimCreated,
} from './_staging-guard.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const MANIFEST = path.resolve(ROOT, (() => {
  const i = process.argv.indexOf('--manifest');
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : '.local-test-accounts.json';
})());

const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};

const PROJECT = arg('--project', process.env.ROCKLAB_STORAGE_PROJECT || STAGING_PROJECT);
const BUCKET = arg('--bucket', process.env.ROCKLAB_STORAGE_BUCKET || STAGING_BUCKET);

/// Set once the target is validated: cleanup may only ever name what this run created.
let cleanup = null;

/// The CLI's own credential. Used only to delete the object this script created.
function operatorToken() {
  return JSON.parse(fs.readFileSync(path.join(os.homedir(), '.config/configstore/firebase-tools.json'), 'utf8')).tokens.access_token;
}

async function apiKey() {
  if (process.env.FIREBASE_API_KEY) return process.env.FIREBASE_API_KEY;
  // A staging manifest records the project's own web API key; use it before any .env,
  // so a staging run can never pick up the production key by accident.
  if (fs.existsSync(MANIFEST)) {
    const m = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
    if (m.apiKey && m.project === PROJECT) return m.apiKey;
  }
  for (const file of ['.env.local', '.env.production', '.env']) {
    const p = path.join(ROOT, 'web', file);
    if (!fs.existsSync(p)) continue;
    const line = fs.readFileSync(p, 'utf8').split('\n').find((l) => l.startsWith('NEXT_PUBLIC_FIREBASE_API_KEY='));
    if (line) return line.split('=')[1].trim().replace(/^["']|["']$/g, '');
  }
  return null;
}

async function signIn(key, email, password) {
  const res = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${key}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, returnSecureToken: true }),
  });
  const body = await res.json();
  if (!res.ok) throw new Error(`sign-in failed: ${body?.error?.message || res.status}`);
  return body.idToken;
}

/// One upload. Returns the HTTP status and, when the bucket accepted it, the generation,
/// so cleanup can delete exactly the object this execution created.
async function upload(token, objectName, contents) {
  const res = await fetch(
    `https://firebasestorage.googleapis.com/v0/b/${BUCKET}/o?name=${encodeURIComponent(objectName)}&uploadType=media`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/pdf' },
      body: contents,
    },
  );
  if (res.status !== 200) return { status: res.status, generation: '' };
  const body = await res.json().catch(() => ({}));
  return { status: 200, generation: body.generation || '' };
}

/// A path no other execution can name: timestamp, pid and random suffix.
function uniqueObjectName() {
  const runId = `${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  return `teams/qa-team/roster/qa-entry/documents/probe-create-update-${runId}.pdf`;
}

async function main() {
  // Identity is asserted before anything else: no manifest, no key, no request.
  const target = assertStagingTarget(PROJECT, BUCKET);
  console.log(`bucket: ${target.bucket}   project: ${target.projectId}`);

  if (!fs.existsSync(MANIFEST)) {
    console.log('NOT RUN: .local-test-accounts.json is missing. Nothing was tested.');
    return 2;
  }
  const key = await apiKey();
  if (!key) {
    console.log('NOT RUN: no Firebase web API key available. Nothing was tested.');
    return 2;
  }

  cleanup = new StorageCleanup({ bucket: target.bucket, token: operatorToken() });

  const manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
  const parent = manifest.accounts.parent;
  const token = await signIn(key, parent.email, parent.password);
  console.log('acting as: the QA guardian\n');

  const objectName = uniqueObjectName();
  console.log(`object under test: ${objectName}\n`);
  let exitCode = 1;

  try {
    const created = await upload(token, objectName, 'first version');
    // Only a create that returned 200 registered an object; a denial created nothing and
    // must not leave a path that cleanup could delete.
    claimCreated(cleanup, objectName, created.status, created.generation);
    const createdOk = created.status === 200;
    console.log(`${createdOk ? 'PASS' : 'FAIL'}  guardian CREATE roster document      (HTTP ${created.status}, expected 200)`);

    const overwritten = await upload(token, objectName, 'second version');
    const updateDenied = overwritten.status === 403;
    console.log(`${updateDenied ? 'PASS' : 'FAIL'}  guardian UPDATE same object          (HTTP ${overwritten.status}, expected 403)`);

    if (created.status === 200 && overwritten.status === 200) {
      console.log('\nRESULT: the bucket treats both writes the same way — the candidate rules do not');
      console.log('        distinguish create from update on this path. Do not deploy storage.rules.');
      exitCode = 1;
    } else if (!createdOk) {
      console.log('\nRESULT: the create itself was denied; check the fixture path and membership first.');
      exitCode = 1;
    } else {
      console.log('\nRESULT: create and update are distinguished as the candidate rules intend.');
      exitCode = updateDenied ? 0 : 1;
    }
  } finally {
    // Runs on every path, including a thrown sign-in/upload error: the object this run
    // created is removed, and nothing else is.
    const result = await cleanup.finish();
    if (!result.ok) {
      console.log(`CLEANUP FAILED: ${result.failed.length} object(s) could not be removed — see above.`);
      exitCode = 1;
    } else if (result.deleted.length + result.alreadyAbsent.length > 0) {
      console.log(`cleanup: removed ${result.deleted.length + result.alreadyAbsent.length} test object.`);
    }
  }

  return exitCode;
}

main()
  .then((code) => { process.exitCode = code; })
  .catch((err) => {
    console.error(`${err.name === 'UnsafeTargetError' ? 'REFUSED' : 'probe error'}: ${err.message}`);
    process.exitCode = err instanceof UnsafeTargetError ? 2 : 1;
  });
