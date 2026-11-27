#!/usr/bin/env node
/**
 * Restore a Firebase Rules release to an earlier ruleset — the rollback path for
 * Stage C (Firestore) and Stage D (Storage).
 *
 *   node functions/scripts/rollback-rules.js --project rocklab-athletics \
 *     --release cloud.firestore --ruleset b25acf9d-24bd-4130-b3e8-85c35c1eb679
 *       # dry run: prints what would change, writes nothing
 *
 *   ... --confirm --allow-production
 *       # creates a NEW ruleset from the old source and points the release at it
 *
 * Why a new ruleset instead of re-releasing the old id: a release may point at any
 * ruleset that still exists, but creating one from the old source keeps the change
 * visible in the rules history with a timestamp next to the incident. Both are
 * reversible; this one leaves a trail.
 *
 * Safety properties, each deliberate:
 *   - dry run is the default; only --confirm creates anything.
 *   - --project is REQUIRED (no default), so production is always named out loud.
 *   - anything that is not the known staging project also needs
 *     --allow-production, so a typo cannot quietly hit a live project.
 *   - the target ruleset id is REQUIRED; this never guesses "the latest" or
 *     "the previous" ruleset.
 *   - the target's exact source is read back and re-created verbatim, and a
 *     source kind mismatch (firestore vs storage) is refused.
 *   - only the release's rulesetName is patched (updateMask=rulesetName);
 *     nothing else in the project is touched and nothing is deleted.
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

const PROJECT = arg('--project', null);
const RELEASE = arg('--release', null);
const RULESET = arg('--ruleset', null);
const CONFIRM = flag('--confirm');
const ALLOW_PROD = flag('--allow-production');

// Storage release names are project-scoped, so the expected name is derived from
// the project being rolled back rather than hardcoded to one environment.
const knownReleases = () => ['cloud.firestore', `${PROJECT}.firebasestorage.app`];

const USAGE =
  'usage: rollback-rules.js --project <id> ' +
  '--release <cloud.firestore|<project>.firebasestorage.app> ' +
  '--ruleset <id> [--confirm] [--allow-production]';

if (!PROJECT || !RELEASE || !RULESET) {
  console.log(USAGE);
  if (!PROJECT) console.log('  (--project is required: production is never assumed)');
  process.exit(2);
}
if (PROJECT !== STAGING_PROJECT && !ALLOW_PROD) {
  console.log(`REFUSING: --project ${PROJECT} is not ${STAGING_PROJECT};`);
  console.log('          a non-staging project also needs --allow-production. Nothing was changed.');
  process.exit(2);
}

function token() {
  const c = JSON.parse(
    fs.readFileSync(path.join(os.homedir(), '.config/configstore/firebase-tools.json'), 'utf8')
  );
  return c.tokens.access_token;
}

async function call(method, url, tok, body) {
  const r = await fetch(url, {
    method,
    headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch (e) { parsed = null; }
  return { status: r.status, ok: r.ok, body: parsed, text };
}

const fingerprint = (content) => ({
  bytes: Buffer.byteLength(content, 'utf8'),
  isAd: /function\s+isAd\s*\(/.test(content),
  managerIndex: /managerUserIds/.test(content),
  service: /service\s+firebase\.storage/.test(content) ? 'storage' : 'firestore',
});

async function describe(tok, rulesetId) {
  const r = await call(
    'GET',
    `https://firebaserules.googleapis.com/v1/projects/${PROJECT}/rulesets/${rulesetId}`,
    tok
  );
  if (!r.ok) return { error: `HTTP ${r.status} ${r.text.slice(0, 120)}` };
  const content = ((r.body.source && r.body.source.files) || []).map((f) => f.content || '').join('\n');
  return { id: rulesetId, createTime: r.body.createTime, content, ...fingerprint(content) };
}

const line = (label, d) =>
  `${label} ${d.id}  createTime=${d.createTime || '?'}  bytes=${d.bytes}  ` +
  `isAd=${d.isAd}  managerUserIds=${d.managerIndex}  service=${d.service}`;

async function main() {
  const allowed = knownReleases();
  if (!allowed.includes(RELEASE)) {
    console.log(`REFUSING: unknown release "${RELEASE}".`);
    console.log(`          expected one of: ${allowed.join(', ')}`);
    process.exit(2);
  }
  const tok = token();

  const releases = await call('GET', `https://firebaserules.googleapis.com/v1/projects/${PROJECT}/releases`, tok);
  if (!releases.ok) throw new Error(`cannot list releases: HTTP ${releases.status}`);
  const release = (releases.body.releases || []).find((r) => r.name.endsWith('/' + RELEASE));
  if (!release) throw new Error(`release ${RELEASE} not found in ${PROJECT}`);
  const currentId = release.rulesetName.split('/').pop();

  const current = await describe(tok, currentId);
  const target = await describe(tok, RULESET);
  if (target.error) {
    console.log(`REFUSING: target ruleset ${RULESET} unreadable: ${target.error}`);
    process.exit(2);
  }

  console.log(`project: ${PROJECT}${PROJECT === STAGING_PROJECT ? ' (staging)' : ' (NON-STAGING: --allow-production given)'}`);
  console.log(`release: ${RELEASE}`);
  console.log(line('current ruleset:', current));
  console.log(line('target  ruleset:', target));

  if (target.service !== current.service) {
    console.log(
      `REFUSING: target is a ${target.service} ruleset and the release serves ${current.service}. ` +
      'Nothing was changed.'
    );
    process.exit(2);
  }
  if (currentId === target.id) {
    console.log('already pointing at the target ruleset: nothing to do.');
    process.exit(0);
  }

  const changes = [];
  if (current.isAd !== target.isAd) changes.push(`isAd(): ${current.isAd} -> ${target.isAd}`);
  if (current.managerIndex !== target.managerIndex) {
    changes.push(`managerUserIds index: ${current.managerIndex} -> ${target.managerIndex}`);
  }
  if (current.bytes !== target.bytes) changes.push(`source size: ${current.bytes} -> ${target.bytes} bytes`);
  console.log(`\nwould change: ${changes.length ? changes.join('; ') : 'source content only'}`);

  if (!CONFIRM) {
    console.log('\ndry run: no ruleset was created and the release was not changed.');
    console.log(`re-run with --confirm to point ${RELEASE} at a new ruleset built from ${target.id}.`);
    return;
  }

  const created = await call(
    'POST',
    `https://firebaserules.googleapis.com/v1/projects/${PROJECT}/rulesets`,
    tok,
    {
      source: {
        files: [
          {
            name: target.service === 'storage' ? 'storage.rules' : 'firestore.rules',
            content: target.content,
          },
        ],
      },
    }
  );
  if (!created.ok) throw new Error(`ruleset create failed: HTTP ${created.status} ${created.text.slice(0, 200)}`);
  const newId = created.body.name.split('/').pop();
  console.log(`\ncreated ruleset ${newId} from ${target.id}`);

  const patched = await call(
    'PATCH',
    `https://firebaserules.googleapis.com/v1/projects/${PROJECT}/releases/${RELEASE}?updateMask=rulesetName`,
    tok,
    {
      name: `projects/${PROJECT}/releases/${RELEASE}`,
      rulesetName: created.body.name,
    }
  );
  if (!patched.ok) {
    throw new Error(
      `release update failed: HTTP ${patched.status} ${patched.text.slice(0, 200)} ` +
      `(ruleset ${newId} exists but is not released; release still points at ${currentId})`
    );
  }
  console.log(`release ${RELEASE} -> ${newId} (rollback ruleset id: ${newId})`);
  console.log(`previous ruleset ${currentId} still exists and can be restored the same way.`);
}

main().catch((e) => {
  console.error('rollback error:', e.message);
  process.exit(1);
});
