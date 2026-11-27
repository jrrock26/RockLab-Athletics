/**
 * The two client-immutable fields on `teams/{teamId}`: `schoolId` and `managerUserIds`.
 *
 * Stage C deployed this guard to production:
 *
 *   allow update: if canManageTeam(teamId)
 *     && !request.resource.data.diff(resource.data)
 *       .affectedKeys().hasAny(['managerUserIds', 'schoolId']);
 *
 * Stage C verification could not exercise it against production (no production
 * account, and a positive check would have had to modify a live team), and the
 * suite had no test for either the `schoolId` half or the ordinary-edit half. This
 * file closes those gaps here, offline, against the same `firestore.rules` the
 * deploy uploads.
 *
 * Three rules of construction, because a bare denial proves very little:
 *
 *   - Each denial is checked to be `permission-denied`, not merely "some error".
 *   - Every negative test about a protected field is paired with a control using the
 *     SAME principal and the SAME document. Without the control, a denial could just
 *     as well mean "this account was never allowed to write here".
 *   - The positive test asserts a real update lands AND that the two protected fields
 *     still hold exactly what they held. The guard is a diff, so the risk it carries is
 *     over-denial: a presence test once refused every ordinary edit to any indexed
 *     team, which is why the ordinary-edit case is tested directly rather than assumed.
 *
 * `TEAM_A` is seeded with an index (`['adA', 'coachA', 'staffA']`) precisely so these
 * tests run against a team that already carries `managerUserIds` — the situation every
 * production team is now in.
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { assertSucceeds } from '@firebase/rules-unit-testing';
import { doc, getDoc, setDoc, updateDoc } from 'firebase/firestore';
import { freshEnv } from './_env.mjs';
import { SCHOOL_A, SCHOOL_B, TEAM_A, seedFixtures } from './fixtures.mjs';

const SEEDED_INDEX = ['adA', 'coachA', 'staffA'];

/// Asserts the write is refused, and specifically refused with `permission-denied`
/// rather than some unrelated failure (a malformed document, for example).
async function assertDenied(promise, label) {
  let error;
  try {
    await promise;
  } catch (e) {
    error = e;
  }
  assert.ok(error, `${label}: expected a denial, but the write succeeded`);
  const code = error.code || (error.cause && error.cause.code);
  assert.match(String(code), /permission-denied/, `${label}: refused for the wrong reason (${code})`);
}

describe('firestore.rules — schoolId and managerUserIds are client-immutable', () => {
  let env;
  before(async () => { env = await freshEnv(seedFixtures); });
  after(async () => { await env.cleanup(); });

  const db = (uid) => env.authenticatedContext(uid).firestore();
  const teamRef = (uid) => doc(db(uid), `teams/${TEAM_A}`);

  // --- A. schoolId is ownership, and ownership is not a client-writable field ---

  test('an AD cannot move a team to another school', async () => {
    // adA is the AD of the school that owns TEAM_A, so this account is fully
    // authorized on this document; only the field is refused.
    await assertDenied(updateDoc(teamRef('adA'), { schoolId: SCHOOL_B }), 'AD move');
  });

  test('a coach cannot move a team to another school', async () => {
    // coachA manages the team through a membership row (isCoachOf), not as an AD.
    await assertDenied(updateDoc(teamRef('coachA'), { schoolId: SCHOOL_B }), 'coach move');
  });

  test('a non-manager cannot move a team to another school', async () => {
    await assertDenied(updateDoc(teamRef('guardianA'), { schoolId: SCHOOL_B }), 'non-manager move');
  });

  test('the same non-manager is denied an ordinary edit too, so that denial is authorization', async () => {
    // Control for the test above: guardianA's denial is not evidence about the field
    // guard, because guardianA cannot write this document at all.
    await assertDenied(updateDoc(teamRef('guardianA'), { season: 'Winter 2026' }), 'non-manager edit');
  });

  test('the AD cannot change schoolId even while making an otherwise permitted edit', async () => {
    // The positive control for this principal is the next test. Here the only
    // difference from a permitted edit is the presence of `schoolId`, which is what
    // makes the denial attributable to the protected field rather than to the writer.
    await assertDenied(
      updateDoc(teamRef('adA'), { season: 'Winter 2026', schoolId: SCHOOL_B }),
      'AD move plus permitted edit',
    );
  });

  // --- B. ordinary edits on an indexed team still work ---

  test('the AD can update ordinary permitted fields on a team that already has an index', async () => {
    await assertSucceeds(updateDoc(teamRef('adA'), { season: 'Winter 2026', level: 'Varsity' }));
  });

  test('the ordinary edit landed and left schoolId and managerUserIds untouched', async () => {
    const snap = await getDoc(teamRef('adA'));
    assert.equal(snap.exists(), true);
    assert.equal(snap.get('season'), 'Winter 2026');
    assert.equal(snap.get('level'), 'Varsity');
    assert.equal(snap.get('schoolId'), SCHOOL_A);
    assert.deepEqual(snap.get('managerUserIds'), SEEDED_INDEX);
  });

  test('a coach can also update ordinary fields on an indexed team', async () => {
    // The guard must not accidentally narrow coach standing either.
    await assertSucceeds(updateDoc(teamRef('coachA'), { sportName: 'Basketball' }));
  });

  // --- C. the manager index is server-maintained ---

  test('the AD cannot replace the index', async () => {
    await assertDenied(updateDoc(teamRef('adA'), { managerUserIds: ['adB'] }), 'AD replace');
  });

  test('the AD cannot add anyone to the index', async () => {
    await assertDenied(
      updateDoc(teamRef('adA'), { managerUserIds: [...SEEDED_INDEX, 'guardianA'] }),
      'AD add',
    );
  });

  test('the AD cannot remove an entry from the index', async () => {
    await assertDenied(updateDoc(teamRef('adA'), { managerUserIds: ['adA'] }), 'AD remove');
  });

  test('a coach cannot grant itself management standing through the index', async () => {
    await assertDenied(updateDoc(teamRef('coachA'), { managerUserIds: ['coachA'] }), 'coach self-grant');
  });

  test('rewriting the index with an identical value is not a change', async () => {
    // The guard is a diff, not a presence test: an untouched field is not an affected
    // key. This is exactly the behaviour the previous presence-based test broke.
    await assertSucceeds(updateDoc(teamRef('adA'), { managerUserIds: SEEDED_INDEX }));
  });

  // --- C (create). A team may not be born with an index ---

  test('an AD cannot create a team that arrives with the index, but can create one without it', async () => {
    // Same principal, same data, one field different: the index is the only reason
    // the first write is refused.
    await assertDenied(setDoc(doc(db('adA'), 'teams/teamBornIndexed'), {
      name: 'Born Indexed', schoolId: SCHOOL_A, managerUserIds: ['adA'],
    }), 'create with index');
    await assertSucceeds(setDoc(doc(db('adA'), 'teams/teamBornClean'), {
      name: 'Born Clean', schoolId: SCHOOL_A,
    }));
  });
});
