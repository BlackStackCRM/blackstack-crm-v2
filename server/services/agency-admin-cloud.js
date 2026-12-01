/**
 * AGENCY ADMINISTRATOR — CLOUD ID MAPPING + SAFE ERROR TRANSLATION
 *
 * The provisioning service verifies the agency in the CLOUD, whose PK is a UUID.
 * A LOCAL-only agency id (agy_*) is not a UUID, so Postgres rejected the lookup
 * (22P02 invalid input syntax for type uuid) and the desktop showed a generic
 * 500. Map to the SAME deterministic cloud UUID that sync uses
 * (localIdToCloudUuid) so the lookup is always a valid UUID.
 *
 * Also translates the two transport/lookup faults into safe, actionable
 * messages instead of the generic 500 mask. No secret is ever included.
 */

const { localIdToCloudUuid } = require('./supabase.service');
const { AppError } = require('../utils/errors');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuid(value) {
  return UUID_RE.test(String(value || ''));
}

/**
 * Resolve the id the CLOUD must use for this agency.
 * - cloud agency (UUID id) -> its own id
 * - local-only agency      -> deterministic cloud UUID (same value sync writes)
 */
function resolveCloudAgencyId(agency, localAgencyId) {
  if (agency && isUuid(agency.id)) return agency.id;
  return localIdToCloudUuid(localAgencyId);
}

/** Translate a provisioning error into a safe AppError (or pass it through). */
function translateProvisionError(err) {
  if (err && err.code === 'NOT_FOUND') {
    return new AppError(
      'This agency has not been synced to the cloud yet. Sync it before assigning an administrator.',
      'AGENCY_NOT_IN_CLOUD',
      409,
    );
  }
  if (err && err.code === 'AGENCY_LOOKUP_FAILED') {
    return new AppError(
      'Could not verify the agency in the cloud.',
      'SUPABASE_AGENCY_LOOKUP_FAILED',
      502,
    );
  }
  return err;
}

module.exports = { isUuid, resolveCloudAgencyId, translateProvisionError };