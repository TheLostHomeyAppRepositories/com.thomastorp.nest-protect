'use strict';

// Nest stores room names separately, in one `where` bucket per household. A
// Protect points to a room with `where_id` and also has an optional name of its
// own in `description`.
//
// Three out of seven devices have no `description` at all: it is empty when the
// room was picked from Nest's own list instead of typed by hand. Without the
// lookup here they would have been named after their serial number.
//
// The built-in rooms have English names ("Hallway", "Master Bedroom") even on a
// Norwegian account, while rooms the user created are in Norwegian. We leave them
// as they are: those are the names you meet in the Nest app, and a half-translated
// house is worse than a consistently mixed English-Norwegian one.

// Builds the lookup from the buckets app_launch gave us.
function buildWhereMap(buckets = []) {
  const map = new Map();

  for (const bucket of buckets) {
    if (!String(bucket.object_key || '').startsWith('where.')) continue;
    for (const where of (bucket.value && bucket.value.wheres) || []) {
      if (where && where.where_id && where.name) map.set(where.where_id, where.name);
    }
  }

  return map;
}

// The name the device gets. Room first, the own name in parentheses: the room is
// what the user recognises in the Nest app, and "Hallway (Utenfor Kontor)"
// separates two alarms that are both in "Hallway".
function deviceLabel(state, whereMap, whereId) {
  const room = whereMap && whereId ? whereMap.get(whereId) : null;
  const own = state && state.name ? String(state.name).trim() : null;

  if (room && own && room !== own) return `${room} (${own})`;
  if (own) return own;
  if (room) return room;
  // The serial number is ugly, but it is unique, and a device with no name at all is
  // harder to find.
  return (state && state.id) || 'Nest Protect';
}

// `where_id` is in the raw bucket, not in the normalised state: topaz.js holds
// what describes the alarm, not the household's room structure.
function whereIdOf(bucket) {
  return (bucket && bucket.value && bucket.value.where_id) || null;
}

module.exports = { buildWhereMap, deviceLabel, whereIdOf };
