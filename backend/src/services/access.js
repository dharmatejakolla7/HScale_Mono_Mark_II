'use strict';

/**
 * Hospital-scoped access checks. `access` is what middleware/auth.js attaches as req.user.access:
 *   { systemAdmin: boolean, byHospital: { [hospitalId]: [privilege codes] } }
 * Every check is "privilege P at hospital H"; nothing held at one hospital counts at another. A system
 * administrator holds everything everywhere. New privileges need no code here: they are just codes.
 */

const held = (access, hospitalId) => access?.byHospital?.[hospitalId] ?? [];

/** True when the privilege is held at that hospital. */
function can(access, code, hospitalId) {
  if (access?.systemAdmin) return true;
  return held(access, hospitalId).includes(code);
}

/** Hospital ids where the privilege is held. */
function hospitalsWith(access, code) {
  return Object.keys(access?.byHospital ?? {})
    .map(Number)
    .filter((id) => can(access, code, id));
}

/** True when the privilege is held at at least one hospital (used to show a screen at all). */
const canAnywhere = (access, code) => Boolean(access?.systemAdmin) || hospitalsWith(access, code).length > 0;

/** True when the privilege is held at every one of the given hospitals (an empty list needs a system admin). */
function canAtAll(access, code, hospitalIds) {
  if (access?.systemAdmin) return true;
  return hospitalIds.length > 0 && hospitalIds.every((id) => can(access, code, id));
}

/** Privilege codes held at a hospital. */
const privilegesAt = (access, hospitalId) => (access?.systemAdmin ? null : held(access, hospitalId));

/** Flattened view for the browser: every code held somewhere (for showing menus). */
function anywhereList(access) {
  const all = new Set();
  for (const list of Object.values(access?.byHospital ?? {})) for (const c of list) all.add(c);
  return [...all].sort();
}

module.exports = { can, canAnywhere, canAtAll, hospitalsWith, privilegesAt, anywhereList };
