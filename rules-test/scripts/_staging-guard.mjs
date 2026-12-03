/**
 * Staging-only target guard and exact-object cleanup for the live harnesses.
 *
 * WHY THIS EXISTS: the harnesses in this directory write to a real cloud bucket, and one of
 * them used to default to the PRODUCTION bucket. A wrong default is not a typo, it is a test
 * writing into real school data — so the identity of the target is now asserted before any
 * request is made, and every object an execution creates is deleted again by exact path.
 *
 * Two rules the rest of this file exists to keep:
 *   1. The target is staging or the run does not happen. No fallback, no "guess from the
 *      environment", no production name accepted under any spelling.
 *   2. Cleanup is per object and per generation. A run can only delete what it created:
 *      the path is tracked at creation time and the DELETE is sent with `ifGenerationMatch`,
 *      so an object that already existed, or one created by a later run at the same path,
 *      cannot be removed by an earlier run's cleanup.
 */

export const STAGING_PROJECT = 'rocklab-athletics-staging';
export const STAGING_BUCKET = 'rocklab-athletics-staging.firebasestorage.app';
export const PRODUCTION_PROJECT = 'rocklab-athletics';
export const PRODUCTION_BUCKET = 'rocklab-athletics.firebasestorage.app';

/// Buckets that belong to the staging project. `.appspot.com` is the pre-2024 form.
const STAGING_BUCKETS = [STAGING_BUCKET, `${STAGING_PROJECT}.appspot.com`];

export class UnsafeTargetError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UnsafeTargetError';
  }
}

/// Returns the validated target, or throws. Every harness calls this before its first write.
export function assertStagingTarget(projectId, bucket) {
  if (!projectId || typeof projectId !== 'string') {
    throw new UnsafeTargetError('No project id supplied: refusing to run without a known target.');
  }
  if (!bucket || typeof bucket !== 'string') {
    throw new UnsafeTargetError('No bucket supplied: refusing to run without a known target.');
  }
  if (projectId === PRODUCTION_PROJECT) {
    throw new UnsafeTargetError(`Refusing to run against the production project ${PRODUCTION_PROJECT}.`);
  }
  if (projectId !== STAGING_PROJECT) {
    throw new UnsafeTargetError(`Refusing to run against ${projectId}: only ${STAGING_PROJECT} is allowed.`);
  }
  if (bucket === PRODUCTION_BUCKET) {
    throw new UnsafeTargetError(`Refusing to run against the production bucket ${PRODUCTION_BUCKET}.`);
  }
  if (!STAGING_BUCKETS.includes(bucket)) {
    throw new UnsafeTargetError(`Refusing bucket ${bucket}: it does not belong to ${STAGING_PROJECT}.`);
  }
  return { projectId, bucket };
}

/// Convenience for the harnesses that carry a manifest: the manifest must agree with itself.
export function assertStagingManifest(manifest) {
  if (!manifest || typeof manifest !== 'object') {
    throw new UnsafeTargetError('No staging manifest: refusing to run.');
  }
  return assertStagingTarget(manifest.project, manifest.bucket);
}

/// Validates a Firebase web config as the target, using the config's OWN project id and
/// storage bucket — never a constant the caller hopes the config matches. A config that
/// names production, disagrees with itself, or omits either field fails closed.
export function targetFromWebConfig(web) {
  if (!web || typeof web !== 'object') {
    throw new UnsafeTargetError('No web config: refusing to run without a known target.');
  }
  if (!web.projectId) {
    throw new UnsafeTargetError('The web config names no projectId: refusing to guess a target.');
  }
  if (!web.storageBucket) {
    throw new UnsafeTargetError('The web config names no storageBucket: refusing to guess a target.');
  }
  return assertStagingTarget(web.projectId, web.storageBucket);
}

const STORAGE_API = 'https://storage.googleapis.com/storage/v1';

/// A usable object generation: a positive integer, as Cloud Storage returns it. Anything else
/// (missing, empty, zero, non-numeric) cannot be used as `ifGenerationMatch`, so an object
/// with such a value must never be registered for deletion.
const VALID_GENERATION = /^[1-9]\d*$/;

/**
 * Tracks the objects one execution created and deletes exactly those again.
 *
 * `claim(path, generation)` is called only after a successful create, with the generation the
 * server returned. `finish()` deletes each claimed path once, reporting every result. It never
 * takes a prefix, never enumerates the bucket, and never touches a path it did not claim.
 */
export class StorageCleanup {
  constructor({ bucket, token, fetchImpl = fetch, log = console.log } = {}) {
    if (!STAGING_BUCKETS.includes(bucket)) {
      throw new UnsafeTargetError(`Cleanup refused for bucket ${bucket}: only ${STAGING_BUCKET} is allowed.`);
    }
    if (!token) throw new UnsafeTargetError('Cleanup needs a token: refusing to run without one.');
    this.bucket = bucket;
    this.token = token;
    this.fetchImpl = fetchImpl;
    this.log = log;
    this.claims = new Map();
    this.ok = true;
  }

  get paths() {
    return [...this.claims.keys()];
  }

  /// Records one object this run created. Duplicate claims (create + overwrite) collapse.
  ///
  /// The generation invariant lives here, not in the callers: an object is registered only
  /// when cleanup can later delete it with `ifGenerationMatch`. A missing or unusable
  /// generation registers nothing, warns with the path, and leaves the object in place.
  claim(objectPath, generation) {
    if (!objectPath || typeof objectPath !== 'string') return false;
    if (objectPath.endsWith('/') || objectPath.includes('..')) {
      throw new UnsafeTargetError(`Refusing to track suspicious object path ${objectPath}.`);
    }
    const raw = generation === undefined || generation === null ? '' : String(generation).trim();
    if (!VALID_GENERATION.test(raw)) {
      this.log(`cleanup: WARNING ${objectPath} has no usable generation (${JSON.stringify(generation)});`
        + ' not claiming it, so it is not deleted automatically. Verify and remove it by exact path.');
      return false;
    }
    const previous = this.claims.get(objectPath);
    if (previous && previous.generation !== raw) {
      // The object was overwritten inside this run; the live generation is the one to remove.
      this.claims.set(objectPath, { generation: raw });
      return true;
    }
    if (!previous) this.claims.set(objectPath, { generation: raw });
    return true;
  }

  async delete(objectPath, generation) {
    const raw = generation === undefined || generation === null ? '' : String(generation).trim();
    if (!VALID_GENERATION.test(raw)) {
      // Defence in depth: no code path may issue a DELETE without a generation precondition.
      throw new UnsafeTargetError(`Cleanup refused ${objectPath}: no usable generation, so no conditional delete.`);
    }
    const r = await this.fetchImpl(
      `${STORAGE_API}/b/${this.bucket}/o/${encodeURIComponent(objectPath)}?ifGenerationMatch=${encodeURIComponent(raw)}`,
      { method: 'DELETE', headers: { Authorization: `Bearer ${this.token}` } },
    );
    return r.status;
  }

  async finish() {
    const created = this.paths;
    const deleted = [];
    const alreadyAbsent = [];
    const failed = [];

    if (created.length === 0) {
      this.log('cleanup: this run created no Storage objects.');
      return { ok: true, deleted, alreadyAbsent, failed };
    }

    for (const objectPath of created) {
      const { generation } = this.claims.get(objectPath);
      let http;
      try {
        http = await this.delete(objectPath, generation);
      } catch (e) {
        failed.push({ path: objectPath, error: e.message });
        this.log(`cleanup: FAILED ${objectPath} (${e.message})`);
        continue;
      }
      if (http === 204 || http === 200) {
        deleted.push(objectPath);
        this.log(`cleanup: deleted ${objectPath}`);
      } else if (http === 404) {
        alreadyAbsent.push(objectPath);
        this.log(`cleanup: already absent ${objectPath}`);
      } else {
        failed.push({ path: objectPath, http });
        this.log(`cleanup: FAILED ${objectPath} (HTTP ${http})`);
      }
    }

    this.ok = failed.length === 0;
    const noun = created.length === 1 ? 'object' : 'objects';
    this.log(`cleanup: ${deleted.length + alreadyAbsent.length}/${created.length} test ${noun} removed`
      + (failed.length ? `, ${failed.length} FAILED` : '') + '.');
    if (!this.ok) this.log('cleanup: FAILURES ABOVE — this run leaves objects in the bucket.');
    return { ok: this.ok, deleted, alreadyAbsent, failed };
  }
}

/// Registers one object for cleanup only when the create succeeded. The generation invariant
/// itself lives in `StorageCleanup.claim`, so every caller — including the callable-created
/// uploads — gets the same refusal and the same warning.
///
/// A denied create (403, 409, 412, a failed request) created nothing, so claiming its path
/// would ask cleanup to delete an object this run never made. Returns whether the path was
/// claimed.
export function claimCreated(cleanup, objectPath, status, generation) {
  if (!cleanup || status !== 200) return false;
  return cleanup.claim(objectPath, generation) === true;
}

/// Runs `body` and cleanup together: cleanup always runs, and a body that throws still cleans.
export async function runWithCleanup(cleanup, body) {
  let result;
  let thrown = null;
  try {
    result = await body();
  } catch (e) {
    thrown = e;
  }
  const cleanupResult = await cleanup.finish();
  if (thrown) {
    if (!cleanupResult.ok) console.error('cleanup also failed; see the lines above.');
    throw thrown;
  }
  return { result, cleanup: cleanupResult };
}
