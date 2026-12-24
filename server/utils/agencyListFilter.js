'use strict';

/**
 * Mother Company agency list filtering.
 *
 * Hierarchy is determined by parent_agency_id, never by the agency_code prefix.
 * With includeSubagencies=false (default) only root Distribution Agencies are
 * returned; with includeSubagencies=true every agency (roots + sub-agencies) is
 * returned, for parent selectors that need to offer sub-agencies as a
 * customer/tenant's parent.
 */
function filterAgenciesForList(allAgencies, includeSubagencies) {
  const agencies = allAgencies || [];
  const include = includeSubagencies === true || includeSubagencies === 'true';
  return include ? agencies : agencies.filter((a) => !a.parent_agency_id);
}

module.exports = { filterAgenciesForList };