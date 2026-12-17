'use strict';

const repo = require('../repositories/settings.repository');
const access = require('./access');
const { ValidationError } = require('../utils/http-errors');

/**
 * The simple one-value settings an administrator can change. To add one: add an entry here (with a `check` that returns the
 * value to store, or throws a ValidationError, and a `defaultValue`) and read it through `get`.
 * Document folders are a list, so they live in document-folder.service.
 */
const DEFINITIONS = [];
const byKey = new Map(DEFINITIONS.map((d) => [d.key, d]));

/* ---------- Cache: file reads must not wait on the database every time ---------- */

let cache = null; // { rows: Map(key -> stored row) }
let loading = null;

async function load() {
  const rows = await repo.getAll();
  cache = { rows: new Map(rows.map((r) => [r.key, r])) };
  return cache;
}

async function ensureLoaded() {
  if (cache) return cache;
  loading ||= load().finally(() => {
    loading = null;
  });
  return loading;
}

function effective(def, row) {
  return row?.value ? row.value : def.defaultValue();
}

/** The current value of a setting (its default when nobody changed it). */
async function get(key) {
  const def = byKey.get(key);
  const { rows } = await ensureLoaded();
  return effective(def, rows.get(key));
}

/* ---------- Screen ---------- */

const canEdit = (user) => access.canAnywhere(user.access, 'SETTINGS_EDIT');

async function list(user) {
  const { rows } = await load(); // always fresh for the screen
  return {
    canEdit: canEdit(user),
    settings: DEFINITIONS.map((d) => {
      const row = rows.get(d.key);
      return {
        key: d.key,
        group: d.group,
        label: d.label,
        description: d.description,
        placeholder: d.placeholder,
        value: row?.value ?? '',
        defaultValue: d.defaultValue(),
        isDefault: !row?.value,
        updatedAt: row?.updatedAt ?? null,
        updatedBy: row?.updatedBy ?? null,
      };
    }),
  };
}

/** body: { settings: { [key]: value } } — an empty value restores the default. Returns the keys that changed. */
async function update(body, user) {
  const submitted = body && typeof body.settings === 'object' && body.settings && !Array.isArray(body.settings) ? body.settings : null;
  if (!submitted || !Object.keys(submitted).length) throw new ValidationError({}, 'Nothing to save.');
  const unknown = Object.keys(submitted).filter((k) => !byKey.has(k));
  if (unknown.length) throw new ValidationError({}, `Unknown setting: ${unknown.join(', ')}.`);
  for (const [k, v] of Object.entries(submitted)) {
    if (typeof v !== 'string') throw new ValidationError({ [k]: 'Enter a value.' });
  }

  const { rows } = await load();
  const changed = [];
  for (const [key, raw] of Object.entries(submitted)) {
    const def = byKey.get(key);
    const next = raw.trim() === '' ? null : await def.check(raw);
    const before = rows.get(key)?.value ?? null;
    if (next === before) continue;
    await repo.set(key, next, user.id);
    changed.push(key);
  }
  if (changed.length) await load();
  return { changed };
}

module.exports = { DEFINITIONS, get, list, update, canEdit };
