(function (root) {
  'use strict';

  // Every timestamp is shown in the server's timezone, so what is on screen matches what is in the database.
  let zone;
  const cache = new Map();

  const valid = (z) => {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: z });
      return true;
    } catch {
      return false;
    }
  };

  function setZone(z) {
    zone = z && valid(z) ? z : undefined;
    cache.clear();
  }

  const getZone = () => zone || Intl.DateTimeFormat().resolvedOptions().timeZone;

  function format(value, options) {
    const key = JSON.stringify(options);
    let f = cache.get(key);
    if (!f) {
      f = new Intl.DateTimeFormat(undefined, { ...options, timeZone: zone });
      cache.set(key, f);
    }
    return f.format(new Date(value));
  }

  const DATE_TIME = { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' };
  const formatDateTime = (value) => format(value, DATE_TIME);

  /** Wall-clock parts of an instant in the server zone. */
  function parts(ms) {
    const out = {};
    const f = new Intl.DateTimeFormat('en-US', {
      timeZone: getZone(), hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    for (const p of f.formatToParts(new Date(ms))) out[p.type] = Number(p.value);
    return out;
  }

  /** Milliseconds the zone is ahead of UTC at the given instant. */
  function offsetMs(ms) {
    const p = parts(ms);
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
  }

  const pad = (n) => String(n).padStart(2, '0');

  /** ISO instant -> value for <input type="datetime-local"> in the server zone. */
  function toInput(iso) {
    if (!iso) return '';
    const ms = new Date(iso).getTime();
    if (Number.isNaN(ms)) return '';
    const p = parts(ms);
    return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}`;
  }

  /** <input type="datetime-local"> value read as server-zone wall-clock time -> ISO instant. */
  function fromInput(value) {
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(value || '');
    if (!m) return null;
    const wall = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
    let ms = wall - offsetMs(wall);
    ms = wall - offsetMs(ms);
    return new Date(ms).toISOString();
  }

  const api = { setZone, getZone, format, formatDateTime, toInput, fromInput };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.HScaleTime = api;
})(typeof window !== 'undefined' ? window : globalThis);
