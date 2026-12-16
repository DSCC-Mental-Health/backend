'use strict';

const MINIMUM_PARTICIPANTS = 10;

// A necessary privacy check for future reports, never permission to release
// one. Inputs are counts of distinct participants in the same time window.
// Withhold the whole breakdown AND its parent total if even one subgroup is
// too small or missing. Otherwise subtraction could reveal a hidden count.
function meetsReportingMinimum(participants, subunitCounts) {
  const enough = (n) => Number.isSafeInteger(n) && n >= MINIMUM_PARTICIPANTS;
  if (!enough(participants)) return false;
  if (subunitCounts === undefined) return true; // Leaf unit.
  if (!Array.isArray(subunitCounts) || subunitCounts.length === 0) return false;
  let remaining = participants;
  for (const count of subunitCounts) {
    if (!enough(count) || count > remaining) return false;
    remaining -= count;
  }
  return remaining === 0;
}

module.exports = { meetsReportingMinimum };
