/** The IANA timezone of this machine; the app and the database both stamp times with it. */
function serverTimeZone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/** ISO-8601 text of an instant with the server zone's offset at that instant, e.g. 2026-12-18T15:30:00+05:30. */
function toServerIso(value, zone = serverTimeZone()) {
  const ms = new Date(value).getTime();
  if (Number.isNaN(ms)) return null;
  const p = {};
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(ms));
  for (const part of parts) p[part.type] = part.value;
  const wall = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  const offsetMin = Math.round((wall - Math.floor(ms / 1000) * 1000) / 60000);
  const abs = Math.abs(offsetMin);
  const pad = (n) => String(n).padStart(2, '0');
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}${offsetMin < 0 ? '-' : '+'}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

module.exports = { serverTimeZone, toServerIso };
