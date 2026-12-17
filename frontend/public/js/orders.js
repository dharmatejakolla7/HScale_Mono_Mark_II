(function () {
  'use strict';

  /**
   * Orders screen: a hospital dropdown, a date range and search, then a table whose visible columns, column order,
   * sorting and grouping (by status or priority) the user picks. Those view settings are kept per browser.
   * Orders open in the side drawer for viewing, editing and deleting.
   */

  const $ = (id) => document.getElementById(id);
  let helpers = null;
  let kit = null;
  let seq = 0;
  let searchTimer = null;
  let data = { orders: [], truncated: false, canAddAt: [] };
  const listsCache = new Map();

  const VIEW_KEY = 'hscale.orders.view.v1';
  const DT = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  const D = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
  // People on an order (PlayerType 0..3 on the server): API field -> label.
  const PLAYER_FIELDS = [
    ['orderingPhysician', 'Ordering physician'],
    ['readingPhysician', 'Reading physician'],
    ['labTechnician', 'Lab technician'],
    ['imagingTechnologist', 'Imaging technologist'],
  ];
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const pill = (text, color) => (text ? kit.el('span', { class: `status-pill tone-${color || 'slate'}`, text }) : '—');
  const ageOf = (dob) => {
    if (!dob) return null;
    const [y, m, d] = dob.split('-').map(Number);
    const t = new Date();
    return t.getFullYear() - y - (t.getMonth() + 1 < m || (t.getMonth() + 1 === m && t.getDate() < d) ? 1 : 0);
  };

  // HL7 patient class (PV1-2).
  const PATIENT_CLASSES = { I: 'Inpatient', O: 'Outpatient', E: 'Emergency', P: 'Preadmit', R: 'Recurring patient', B: 'Obstetrics', C: 'Commercial account', N: 'Not applicable', U: 'Unknown' };

  // HL7 result status (OBR-25).
  const RESULT_STATUS = {
    F: { name: 'Final', color: 'green' },
    C: { name: 'Corrected', color: 'violet' },
    P: { name: 'Preliminary', color: 'amber' },
    A: { name: 'Partial', color: 'amber' },
    R: { name: 'Not verified', color: 'amber' },
    X: { name: 'Cancelled', color: 'rose' },
  };
  const resultStatus = (code) => RESULT_STATUS[code] || { name: code, color: 'slate' };

  function resultCell(o) {
    if (!o.result) return kit.el('span', { class: 'muted', text: '—' });
    const s = resultStatus(o.result.status);
    return kit.el(
      'button',
      {
        type: 'button',
        class: 'result-link',
        title: `Open the ${s.name.toLowerCase()} result${o.result.count > 1 ? ` (${o.result.count} versions)` : ''}`,
        'aria-label': `Open ${s.name.toLowerCase()} result for order ${o.accessionNumber}`,
        onclick: (e) => {
          e.stopPropagation();
          openResults(o.id);
        },
      },
      kit.el('span', { class: `status-pill tone-${s.color}`, text: s.name }),
      kit.el('span', { class: 'result-format', text: o.result.format === 'PDF' ? 'PDF' : 'Text' }),
      o.result.count > 1 ? kit.el('span', { class: 'cell-sub', text: `×${o.result.count}` }) : null
    );
  }

  /**
   * Every column the table can show. `value` is what sorting uses; `cell` what is shown. `default` columns are
   * shown until the user changes the view.
   */
  const COLUMNS = [
    { key: 'accessionNumber', label: 'Accession #', default: true, value: (o) => o.accessionNumber, cell: (o) => kit.el('span', { class: 'catalog-code', text: o.accessionNumber }) },
    { key: 'visit', label: 'Visit #', default: true, value: (o) => o.visit?.number ?? null, cell: (o) => (o.visit?.number ? kit.el('span', { class: 'catalog-code', text: o.visit.number }) : '—') },
    { key: 'visitDescription', label: 'Visit description', value: (o) => o.visit?.description ?? null, cell: (o) => o.visit?.description || '—' },
    { key: 'visitPatientClass', label: 'Patient class', value: (o) => o.visit?.patientClass ?? null, cell: (o) => (o.visit?.patientClass ? PATIENT_CLASSES[o.visit.patientClass] || o.visit.patientClass : '—') },
    { key: 'patient', label: 'Patient', default: true, value: (o) => o.patientName, cell: (o) => kit.el('span', null, kit.el('span', { class: 'cell-main', text: o.patientName }), kit.el('span', { class: 'cell-sub', text: o.patientId })) },
    { key: 'patientId', label: 'Patient ID', value: (o) => o.patientId, cell: (o) => o.patientId },
    { key: 'issuerOfPatientId', label: 'Issuer', value: (o) => o.issuerOfPatientId, cell: (o) => o.issuerOfPatientId },
    { key: 'dob', label: 'Date of birth', value: (o) => o.patientDateOfBirth, cell: (o) => (o.patientDateOfBirth ? `${D.format(new Date(`${o.patientDateOfBirth}T00:00:00`))} (${ageOf(o.patientDateOfBirth)} y)` : '—') },
    { key: 'sex', label: 'Sex', value: (o) => o.patientSex, cell: (o) => o.patientSex || '—' },
    { key: 'status', label: 'Status', default: true, value: (o) => o.statusSort, cell: (o) => pill(o.statusName, o.statusColor) },
    { key: 'result', label: 'Result', default: true, interactive: true, value: (o) => o.result?.dateTime ?? null, cell: resultCell },
    { key: 'priority', label: 'Priority', default: true, value: (o) => o.prioritySort, cell: (o) => pill(o.priorityName, o.priorityColor) },
    { key: 'procedure', label: 'Procedure', default: true, value: (o) => o.procedureCode, cell: (o) => (o.procedureCode ? kit.el('span', null, kit.el('span', { class: 'cell-main catalog-code', text: o.procedureCode }), kit.el('span', { class: 'cell-sub', text: o.procedureDescription })) : '—') },
    { key: 'modality', label: 'Modality', default: true, value: (o) => o.modality, cell: (o) => o.modality || '—' },
    { key: 'diagnosis', label: 'Diagnosis', value: (o) => o.diagnosisCode, cell: (o) => (o.diagnosisCode ? kit.el('span', null, kit.el('span', { class: 'cell-main catalog-code', text: (o.diagnoses || []).map((d) => d.code).join(', ') || o.diagnosisCode }), kit.el('span', { class: 'cell-sub', text: (o.diagnoses || []).length > 1 ? `${o.diagnoses.length} diagnoses` : o.diagnosisDescription })) : '—') },
    { key: 'orderDescription', label: 'Description', value: (o) => o.orderDescription, cell: (o) => o.orderDescription || '—' },
    ...PLAYER_FIELDS.map(([key, label]) => ({
      key,
      label,
      default: key === 'orderingPhysician',
      value: (o) => o[key]?.label ?? null,
      cell: (o) =>
        o[key]
          ? kit.el('span', null, kit.el('span', { class: 'cell-main', text: o[key].label }), o[key].npi ? kit.el('span', { class: 'cell-sub', text: `NPI ${o[key].npi}` }) : null)
          : '—',
    })),
    { key: 'imagingCenterName', label: 'Imaging center', default: true, value: (o) => o.imagingCenterName, cell: (o) => o.imagingCenterName || '—' },
    { key: 'orderDateTime', label: 'Ordered', default: true, value: (o) => o.orderDateTime, cell: (o) => (o.orderDateTime ? DT.format(new Date(o.orderDateTime)) : '—') },
    { key: 'studyDateTime', label: 'Study date', default: true, value: (o) => o.studyDateTime, cell: (o) => (o.studyDateTime ? DT.format(new Date(o.studyDateTime)) : '—') },
    { key: 'chargePosted', label: 'Charge posted', value: (o) => (o.chargePosted ? 1 : 0), cell: (o) => (o.chargePosted ? kit.el('span', { class: 'badge ok', text: 'Posted' }) : kit.el('span', { class: 'badge muted', text: 'No' })) },
    { key: 'hospital', label: 'Hospital', value: (o) => o.hospitalName, cell: (o) => o.hospitalName },
    { key: 'createdBy', label: 'Ordered by', value: (o) => o.createdBy, cell: (o) => o.createdBy || '—' },
    { key: 'updatedAt', label: 'Last updated', value: (o) => o.updatedAt, cell: (o) => DT.format(new Date(o.updatedAt)) },
    { key: 'updatedBy', label: 'Updated by', value: (o) => o.updatedBy, cell: (o) => o.updatedBy || '—' },
    ...[1, 2, 3, 4, 5, 6, 7].map((n) => ({ key: `customField${n}`, label: `Custom field ${n}`, value: (o) => o[`customField${n}`], cell: (o) => o[`customField${n}`] || '—' })),
  ];
  const COLUMN = Object.fromEntries(COLUMNS.map((c) => [c.key, c]));
  const GROUPS = {
    none: null,
    status: { label: 'Status', key: (o) => o.statusName, sort: (o) => o.statusSort, color: (o) => o.statusColor },
    priority: { label: 'Priority', key: (o) => o.priorityName, sort: (o) => o.prioritySort, color: (o) => o.priorityColor },
  };

  /* ---------- View settings (per browser) ---------- */

  const DEFAULT_VIEW = () => ({ columns: COLUMNS.filter((c) => c.default).map((c) => c.key), sort: { key: 'orderDateTime', dir: -1 }, group: 'status', collapsed: [] });
  let view = DEFAULT_VIEW();

  function loadView() {
    try {
      const saved = JSON.parse(localStorage.getItem(VIEW_KEY) || 'null');
      if (!saved) return;
      const columns = (saved.columns || []).filter((k) => COLUMN[k]);
      view = {
        columns: columns.length ? columns : DEFAULT_VIEW().columns,
        sort: COLUMN[saved.sort?.key] ? { key: saved.sort.key, dir: saved.sort.dir === 1 ? 1 : -1 } : DEFAULT_VIEW().sort,
        group: saved.group in GROUPS ? saved.group : 'status',
        collapsed: Array.isArray(saved.collapsed) ? saved.collapsed.filter((x) => typeof x === 'string') : [],
      };
    } catch {
      view = DEFAULT_VIEW();
    }
  }

  function saveView() {
    try {
      localStorage.setItem(VIEW_KEY, JSON.stringify(view));
    } catch {
      /* Private window or storage blocked: the view just is not remembered. */
    }
  }

  /* ---------- Data ---------- */

  async function getJson(path) {
    const res = await helpers.api(path);
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error?.message || 'The request failed. Please try again.');
    return body;
  }

  async function listsFor(hospitalId) {
    if (!listsCache.has(hospitalId)) listsCache.set(hospitalId, getJson(`/api/orders/lists/${encodeURIComponent(hospitalId)}`));
    try {
      return await listsCache.get(hospitalId);
    } catch (err) {
      listsCache.delete(hospitalId);
      throw err;
    }
  }

  /** Local-day boundaries of the chosen range, as UTC ISO strings. */
  function range() {
    const r = $('order-range').value;
    if (r === 'all') return {};
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    const end = new Date(start);
    end.setDate(end.getDate() + 1);
    const days = { today: 0, '7d': 6, '30d': 29, '90d': 89 }[r] ?? 29;
    start.setDate(start.getDate() - days);
    return { from: start.toISOString(), to: r === 'today' ? end.toISOString() : null };
  }

  async function load() {
    const mySeq = ++seq;
    const body = $('orders-body');
    body.replaceChildren(kit.el('div', { class: 'empty', role: 'status' }, kit.el('span', { class: 'spinner dark' }), kit.el('span', { text: 'Loading orders…' })));
    const qs = new URLSearchParams();
    const hospital = $('order-hospital-filter').value;
    if (hospital) qs.set('hospital', hospital);
    const { from, to } = range();
    if (from) qs.set('from', from);
    if (to) qs.set('to', to);
    const term = $('order-search').value.trim();
    if (term) qs.set('q', term);
    try {
      const result = await getJson(`/api/orders?${qs}`);
      if (mySeq !== seq) return;
      data = result;
    } catch (err) {
      if (mySeq === seq && err.message !== 'unauthenticated') body.replaceChildren(kit.el('div', { class: 'empty error' }, kit.el('strong', { text: 'Could not load orders' }), kit.el('span', { text: err.message })));
      return;
    }
    $('new-order').hidden = !(data.canAddAt === null || data.canAddAt.length);
    render();
  }

  /* ---------- Table ---------- */

  const compare = (a, b) => {
    if (a === b) return 0;
    if (a === null || a === undefined || a === '') return 1;
    if (b === null || b === undefined || b === '') return -1;
    if (typeof a === 'number' && typeof b === 'number') return a - b;
    return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
  };

  function headerCell(col) {
    const active = view.sort.key === col.key;
    return kit.el(
      'th',
      { scope: 'col', 'aria-sort': active ? (view.sort.dir === 1 ? 'ascending' : 'descending') : 'none' },
      kit.el(
        'button',
        {
          type: 'button',
          class: 'sort-btn',
          onclick: () => {
            view.sort = { key: col.key, dir: active ? -view.sort.dir : 1 };
            saveView();
            render();
          },
        },
        col.label,
        kit.el('span', { class: 'sort-arrow', 'aria-hidden': 'true', text: active ? (view.sort.dir === 1 ? '▲' : '▼') : '↕' })
      )
    );
  }

  let rowMenu = null;

  function closeRowMenu({ restoreFocus = false } = {}) {
    if (!rowMenu) return;
    const { node, returnTo } = rowMenu;
    rowMenu = null;
    node.remove();
    document.removeEventListener('pointerdown', onOutsidePointer, true);
    window.removeEventListener('blur', onWindowChange);
    window.removeEventListener('resize', onWindowChange);
    document.removeEventListener('scroll', onWindowChange, true);
    if (restoreFocus && returnTo && document.contains(returnTo)) returnTo.focus();
  }

  const onOutsidePointer = (e) => {
    if (rowMenu && !rowMenu.node.contains(e.target)) closeRowMenu();
  };
  const onWindowChange = () => closeRowMenu();

  function openRowMenu(e, o) {
    e.preventDefault();
    e.stopPropagation();
    closeRowMenu();
    const items = [
      { label: 'Open order', run: () => openOrder(o.id) },
      ...(o.permissions && o.permissions.viewAudit ? [{ label: 'Order Audit Logs', run: () => openAudit(o.id) }] : []),
    ];
    const buttons = items.map((item) =>
      kit.el('button', {
        type: 'button',
        role: 'menuitem',
        class: 'context-menu-item',
        tabindex: '-1',
        text: item.label,
        onclick: () => {
          closeRowMenu();
          item.run();
        },
      })
    );
    const node = kit.el(
      'div',
      { class: 'context-menu', role: 'menu', 'aria-label': `Actions for order ${o.accessionNumber}` },
      kit.el('div', { class: 'context-menu-title', text: [o.accessionNumber, o.patientName].filter(Boolean).join(' · ') }),
      buttons
    );
    node.addEventListener('keydown', (ev) => {
      const i = buttons.indexOf(document.activeElement);
      if (ev.key === 'Escape' || ev.key === 'Tab') {
        ev.preventDefault();
        closeRowMenu({ restoreFocus: true });
      } else if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
        ev.preventDefault();
        buttons[(i + (ev.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length].focus();
      } else if (ev.key === 'Home' || ev.key === 'End') {
        ev.preventDefault();
        buttons[ev.key === 'Home' ? 0 : buttons.length - 1].focus();
      }
    });
    node.addEventListener('contextmenu', (ev) => ev.preventDefault());
    document.body.append(node);

    const row = e.currentTarget;
    const box = row.getBoundingClientRect();
    const fromKeyboard = e.type === 'keydown' || (e.clientX === 0 && e.clientY === 0);
    const x = fromKeyboard ? box.left + 24 : e.clientX;
    const y = fromKeyboard ? box.bottom : e.clientY;
    const { width, height } = node.getBoundingClientRect();
    node.style.left = `${Math.max(8, Math.min(x, window.innerWidth - width - 8))}px`;
    node.style.top = `${Math.max(8, Math.min(y, window.innerHeight - height - 8))}px`;

    rowMenu = { node, returnTo: row.querySelector('button') || row };
    document.addEventListener('pointerdown', onOutsidePointer, true);
    window.addEventListener('blur', onWindowChange);
    window.addEventListener('resize', onWindowChange);
    document.addEventListener('scroll', onWindowChange, true);
    buttons[items.length > 1 ? 1 : 0].focus();
  }

  function table(rows, cols) {
    const trs = rows.map((o) =>
      kit.el(
        'tr',
        {
          onclick: () => openOrder(o.id),
          oncontextmenu: (e) => openRowMenu(e, o),
          onkeydown: (e) => {
            if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) openRowMenu(e, o);
          },
          class: o.statusIsFinal ? 'row-final' : null,
        },
        cols.map((c, i) => {
          const td = kit.el('td', { 'data-label': c.label });
          const content = c.cell(o);
          if (i === 0 && !c.interactive) td.append(kit.el('button', { type: 'button', class: 'user-link catalog-open', 'aria-label': `Open order ${o.accessionNumber} for ${o.patientName}` }, content));
          else td.append(content);
          return td;
        })
      )
    );
    return kit.el('div', { class: 'table-wrap' }, kit.el('table', { class: 'user-table catalog-table orders-table' }, kit.el('thead', null, kit.el('tr', null, cols.map(headerCell))), kit.el('tbody', null, trs)));
  }

  function render() {
    const cols = view.columns.map((k) => COLUMN[k]).filter(Boolean);
    const sortCol = COLUMN[view.sort.key] || COLUMN.orderDateTime;
    const rows = [...data.orders].sort((a, b) => view.sort.dir * compare(sortCol.value(a), sortCol.value(b)) || b.id - a.id);

    const hospitalName = $('order-hospital-filter').selectedOptions[0]?.text || 'your hospitals';
    $('orders-summary').textContent = `${plural(rows.length, 'order')} at ${hospitalName}${data.truncated ? ' (showing the newest; narrow the date range to see older orders)' : ''}.`;
    $('order-group').value = view.group;

    const body = $('orders-body');
    if (!rows.length) {
      body.replaceChildren(kit.el('div', { class: 'empty' }, kit.el('strong', { text: 'No orders' }), kit.el('span', { text: $('order-search').value.trim() ? 'Nothing matches this search. Try another, or widen the date range.' : 'No orders in this date range. Try a wider range.' })));
      return;
    }

    const group = GROUPS[view.group];
    if (!group) {
      body.replaceChildren(kit.el('section', { class: 'user-group' }, table(rows, cols)));
      return;
    }
    const buckets = new Map();
    for (const o of rows) {
      const k = group.key(o) || '—';
      if (!buckets.has(k)) buckets.set(k, { name: k, sort: group.sort(o), color: group.color(o), rows: [] });
      buckets.get(k).rows.push(o);
    }
    const sections = [...buckets.values()]
      .sort((a, b) => compare(a.sort, b.sort))
      .map((b) => {
        const id = `${view.group}:${b.name}`;
        const details = kit.el(
          'details',
          { class: 'hospital-group order-group', open: !view.collapsed.includes(id) },
          kit.el('summary', { class: 'hospital-group-head' }, kit.el('span', { class: 'hospital-chevron', 'aria-hidden': 'true' }), pill(b.name, b.color), kit.el('span', { class: 'pill', text: plural(b.rows.length, 'order') })),
          kit.el('div', { class: 'user-group' }, table(b.rows, cols))
        );
        details.addEventListener('toggle', () => {
          view.collapsed = details.open ? view.collapsed.filter((x) => x !== id) : [...new Set([...view.collapsed, id])];
          saveView();
        });
        return details;
      });
    body.replaceChildren(...sections);
  }

  /* ---------- Column chooser ---------- */

  function openColumns() {
    const order = [...view.columns, ...COLUMNS.map((c) => c.key).filter((k) => !view.columns.includes(k))];
    const chosen = new Set(view.columns);
    const list = kit.el('ol', { class: 'column-list' });
    const draw = () => {
      list.replaceChildren(
        ...order.map((key, i) => {
          const c = COLUMN[key];
          const box = kit.el('input', { type: 'checkbox', checked: chosen.has(key), 'aria-label': `Show ${c.label}` });
          box.addEventListener('change', (e) => {
            e.stopPropagation();
            if (box.checked) chosen.add(key);
            else chosen.delete(key);
          });
          const move = (delta) => {
            const j = i + delta;
            if (j < 0 || j >= order.length) return;
            [order[i], order[j]] = [order[j], order[i]];
            draw();
            list.children[j]?.querySelector(`button[data-dir="${delta}"]`)?.focus();
          };
          return kit.el(
            'li',
            { class: 'column-item' },
            kit.el('label', { class: 'column-name' }, box, kit.el('span', { text: c.label })),
            kit.el('button', { type: 'button', class: 'btn btn-ghost btn-sm', 'data-dir': '-1', 'aria-label': `Move ${c.label} left`, disabled: i === 0, text: '↑', onclick: () => move(-1) }),
            kit.el('button', { type: 'button', class: 'btn btn-ghost btn-sm', 'data-dir': '1', 'aria-label': `Move ${c.label} right`, disabled: i === order.length - 1, text: '↓', onclick: () => move(1) })
          );
        })
      );
    };
    draw();
    const note = kit.el('p', { class: 'view-sub', text: 'Tick the columns to show. Use the arrows to change their order: higher in the list is further left. Saved in this browser.' });
    const form = kit.el(
      'form',
      { class: 'entity-form', novalidate: true },
      kit.el('div', { class: 'alert form-alert', role: 'alert', hidden: true }, kit.el('span')),
      note,
      list,
      kit.el(
        'div',
        { class: 'form-actions' },
        kit.el('button', {
          type: 'button',
          class: 'btn btn-ghost',
          text: 'Reset to default',
          onclick: () => {
            view.columns = DEFAULT_VIEW().columns;
            saveView();
            window.HScaleForms.close();
            render();
          },
        }),
        kit.el('button', { type: 'button', class: 'btn btn-ghost', text: 'Cancel', onclick: () => window.HScaleForms.close() }),
        kit.el('button', { type: 'submit', class: 'btn btn-primary' }, kit.el('span', { text: 'Apply' }))
      )
    );
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const columns = order.filter((k) => chosen.has(k));
      if (!columns.length) {
        kit.showFormAlert(form, 'Choose at least one column.');
        return;
      }
      view.columns = columns;
      if (!columns.includes(view.sort.key)) view.sort = { key: columns[0], dir: 1 };
      saveView();
      window.HScaleForms.close();
      render();
    });
    kit.open('Choose columns', `${plural(chosen.size, 'column')} shown`, form);
  }

  /* ---------- Order form ---------- */

  /** <input type="datetime-local"> works in local time; the API takes UTC ISO strings. */
  const toLocalInput = (iso) => {
    if (!iso) return '';
    const d = new Date(iso);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };
  const fromLocalInput = (v) => (v ? new Date(v).toISOString() : null);
  const DATE_FIELDS = ['orderDateTime', 'studyDateTime', 'visitDateTime'];
  const ID_FIELDS = ['orderStatusId', 'orderPriorityId', 'procedureCodeId', 'visitId'];
  const MAX_DIAGNOSES = 10;
  const VISIT_DETAIL_FIELDS = ['visitDescription', 'visitDateTime', 'visitHeight', 'visitWeight', 'visitBp', 'visitPatientClass'];

  /** The visit's details under the form's flat field names. */
  const visitValues = (v) => ({
    visitId: v ? String(v.id) : '',
    visitDescription: v?.description ?? '',
    visitDateTime: v?.dateTime ?? null,
    visitHeight: v?.height ?? '',
    visitWeight: v?.weight ?? '',
    visitBp: v?.bp ?? '',
    visitPatientClass: v?.patientClass ?? '',
  });

  /**
   * Fills the visit picker with the patient's visits (the order's own visit is always present) and, on a new order,
   * copies a chosen visit's details into the visit fields and locks them. getPatient() gives the internal patient id.
   */
  function wireVisitPicker(root, hospitalId, getPatient, { current = null, isNew = false } = {}) {
    const select = root.querySelector('[name="visitId"]');
    if (!select) return () => {};
    const detail = (k) => root.querySelector(`[name="${k}"]`);
    let visits = current ? [current] : [];
    const label = (v) => [v.number, v.dateTime ? DT.format(new Date(v.dateTime)) : null, v.description, v.orderCount !== undefined ? plural(v.orderCount, 'order') : null].filter(Boolean).join(' · ');
    const draw = () => {
      const keep = select.value;
      const first = select.options[0];
      select.replaceChildren(first, ...visits.map((v) => kit.el('option', { value: String(v.id), text: label(v) })));
      select.value = visits.some((v) => String(v.id) === keep) ? keep : '';
    };
    const applyChoice = () => {
      const v = visits.find((x) => String(x.id) === select.value);
      for (const k of VISIT_DETAIL_FIELDS) {
        const c = detail(k);
        if (!c) continue;
        c.disabled = Boolean(v);
      }
      if (!v) return;
      const vals = visitValues(v);
      for (const k of VISIT_DETAIL_FIELDS) {
        const c = detail(k);
        if (c) c.value = k === 'visitDateTime' ? toLocalInput(vals[k]) : vals[k];
      }
    };
    if (isNew) select.addEventListener('change', applyChoice);
    draw();
    return async function refresh() {
      const patient = getPatient();
      if (!patient) {
        visits = current ? [current] : [];
        draw();
        if (isNew) applyChoice();
        return;
      }
      try {
        const body = await getJson(`/api/orders/visits/${encodeURIComponent(hospitalId())}?patientId=${encodeURIComponent(patient)}`);
        if (String(getPatient()) !== String(patient)) return;
        visits = body.visits.some((v) => current && v.id === current.id) || !current ? body.visits : [current, ...body.visits];
        draw();
        if (isNew) applyChoice();
      } catch (err) {
        if (err.message !== 'unauthenticated') helpers.toast(err.message);
      }
    };
  }

  function toPayload(values) {
    const out = { ...values };
    for (const k of DATE_FIELDS) if (k in out) out[k] = fromLocalInput(out[k]);
    for (const k of ID_FIELDS) if (k in out) out[k] = out[k] ? Number(out[k]) : null;
    if ('diagnosisCodeIds' in out) out.diagnosisCodeIds = JSON.parse(out.diagnosisCodeIds || '[]');
    for (const [key] of PLAYER_FIELDS) if (key in out) out[key] = out[key] ? JSON.parse(out[key]) : null;
    return out;
  }

  function named(control, name) {
    control.setAttribute('name', name);
    return control;
  }

  /** Options for a list, keeping an inactive entry only when it is the order's current value. */
  const optionsOf = (rows, label, currentId) => rows.filter((r) => r.isActive || r.id === currentId).map((r) => ({ value: String(r.id), label: label(r) + (r.isActive ? '' : ' (inactive)') }));

  /** hospitalId: the hospital whose users the ordering physician picker searches. */
  function orderSections(lists, order, hospitalId) {
    const centers = lists.imagingCenters.filter((c) => c.isActive || c.name === order?.imagingCenterName).map((c) => c.name);
    // An order written straight to the database may name a center that is not in the list: keep it selectable.
    if (order?.imagingCenterName && !centers.includes(order.imagingCenterName)) centers.unshift(order.imagingCenterName);
    const procedurePicker = codePicker({ name: 'procedureCodeId', label: 'Procedure', rows: lists.procedures, selected: order?.procedureCodeId ? [order.procedureCodeId] : [], multiple: false, placeholder: 'Type a procedure code or any part of its description' });
    const procedure = procedurePicker.hidden;
    const description = kit.input('orderDescription', { maxlength: '300' });
    // Picking a procedure fills an empty description with it.
    procedure.addEventListener('input', () => {
      const p = lists.procedures.find((x) => String(x.id) === procedure.value);
      if (p && !description.value.trim()) {
        description.value = p.description;
        description.dispatchEvent(new Event('input', { bubbles: true }));
      }
    });
    const area = (name, rows, maxlength) => kit.el('textarea', { name, rows: String(rows), maxlength: String(maxlength) });
    return [
      kit.group(
        'Order',
        kit.field('Status', named(kit.select('', optionsOf(lists.statuses, (s) => s.name, order?.orderStatusId), 'Choose a status'), 'orderStatusId'), { required: true }),
        kit.field('Priority', named(kit.select('', optionsOf(lists.priorities, (p) => p.name, order?.orderPriorityId), 'Choose a priority'), 'orderPriorityId'), { required: true }),
        procedurePicker.wrap,
        kit.field('Order description', description, { wide: true }),
        codePicker({
          name: 'diagnosisCodeIds',
          label: 'Diagnoses',
          rows: lists.diagnoses,
          selected: (order?.diagnoses || []).map((d) => d.id),
          multiple: true,
          placeholder: 'Type a diagnosis code or any part of its description',
          hint: `Up to ${MAX_DIAGNOSES}. The first one is the primary diagnosis.`,
        }).wrap,
        ...PLAYER_FIELDS.map(([key, label]) => personPicker(key, label, () => hospitalId, order?.[key] ?? null).wrap),
        kit.field('Imaging center', named(kit.select('', centers, centers.length ? 'None' : 'This hospital has no imaging centers'), 'imagingCenterName'), { wide: true }),
        kit.field('Accession number', kit.input('accessionNumber', { maxlength: '16', spellcheck: 'false', class: 'mono', placeholder: order ? '' : 'Generated when left blank' }), {
          required: Boolean(order),
          hint: 'DICOM Accession Number: up to 16 characters, unique in this hospital.',
        }),
        kit.field('Order date and time', kit.input('orderDateTime', { type: 'datetime-local' }), { required: true }),
        kit.field('Study date and time', kit.input('studyDateTime', { type: 'datetime-local' })),
        kit.el(
          'div',
          { class: 'form-field wide', 'data-field': 'chargePosted' },
          kit.el('label', { class: 'check-row' }, kit.el('input', { type: 'checkbox', name: 'chargePosted' }), kit.el('span', null, kit.el('strong', { text: 'Charge posted' }), kit.el('span', { text: 'The charge for this order has been sent to billing.' }))),
          kit.el('div', { class: 'field-error', hidden: true })
        )
      ),
      kit.group(
        'Visit',
        ...(order ? [kit.field('Visit number', kit.el('input', { type: 'text', disabled: true, class: 'mono', value: order.visit?.number || 'Not in a visit (legacy order)' }))] : []),
        kit.field(
          order ? 'Move to another visit' : 'Visit',
          named(kit.select('', order?.visit ? [{ value: String(order.visit.id), label: order.visit.number }] : [], order ? (order.visit ? 'Choose a visit' : 'Not in a visit') : 'New visit (number assigned automatically)'), 'visitId'),
          { wide: true, hint: order ? 'Other visits of this patient at this hospital. Save the move before editing that visit\'s details.' : 'Several orders can share one visit. Leave as a new visit unless this patient is already in one.' }
        ),
        kit.field('Visit description', kit.input('visitDescription', { maxlength: '400' }), { wide: true }),
        kit.field('Visit date and time', kit.input('visitDateTime', { type: 'datetime-local' })),
        kit.field('Patient class', named(kit.select('', Object.entries(PATIENT_CLASSES).map(([value, label]) => ({ value, label: `${label} (${value})` })), 'Not recorded'), 'visitPatientClass')),
        kit.field('Height (cm)', kit.input('visitHeight', { type: 'number', min: '1', max: '300', step: '0.1', inputmode: 'decimal' })),
        kit.field('Weight (kg)', kit.input('visitWeight', { type: 'number', min: '1', max: '700', step: '0.1', inputmode: 'decimal' })),
        kit.field('Blood pressure (mmHg)', kit.input('visitBp', { maxlength: '7', placeholder: '120/80', inputmode: 'numeric' }))
      ),
      kit.group(
        'Clinical',
        kit.field('History', area('history', 3, 4000), { wide: true }),
        kit.field('Clinical notes', area('clinicalNotes', 5, 100000), { wide: true }),
        kit.field('Comments', area('comments', 3, 4000), { wide: true })
      ),
      kit.el(
        'details',
        { class: 'custom-fields', open: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].some((n) => order?.[`customField${n}`]) },
        kit.el('summary', { text: 'Custom fields' }),
        kit.group(
          'Custom fields',
          ...[1, 2, 3, 4, 5, 6, 7].map((n) => kit.field(`Custom field ${n}`, kit.input(`customField${n}`, { maxlength: '400' }))),
          ...[8, 9, 10].map((n) => kit.field(`Custom field ${n} (long text)`, area(`customField${n}`, 3, 1000000), { wide: true }))
        )
      ),
    ];
  }

  function fill(form, order) {
    const values = {};
    const source = { ...order, ...visitValues(order.visit) };
    for (const el of form.querySelectorAll('[name]')) {
      const k = el.name;
      // The person pickers fill their own fields.
      if (!(k in source) || PLAYER_FIELDS.some(([key]) => key === k)) continue;
      const v = source[k];
      values[k] = DATE_FIELDS.includes(k) ? toLocalInput(v) : ID_FIELDS.includes(k) ? (v ? String(v) : '') : v;
    }
    kit.fillValues(form, values);
  }

  /**
   * Search-as-you-type picker over a hospital's code list (procedures or diagnoses): type any part of a code or its
   * description, pick from the matches. The choice lives in a hidden input named `name` (a JSON array of ids when
   * `multiple`, otherwise one id), so the form's change tracking sees it like any other field. With `multiple`
   * the first pick is the primary one.
   */
  function codePicker({ name, label, rows, selected, multiple, placeholder, hint }) {
    const byId = new Map(rows.map((r) => [r.id, r]));
    let ids = selected.filter((id) => byId.has(id));
    const hidden = kit.el('input', { type: 'hidden', name });
    const box = kit.input('', { type: 'text', role: 'combobox', placeholder, 'aria-label': label, 'aria-expanded': 'false', autocomplete: 'off', spellcheck: 'false', maxlength: '100' });
    const results = kit.el('ul', { class: 'patient-results code-results', role: 'listbox', hidden: true });
    const chips = kit.el('div', { class: 'code-chips' });
    let matches = [];
    let active = -1;

    const text = (r) => `${r.code} · ${r.description}${r.isActive ? '' : ' (inactive)'}`;
    const store = () => {
      hidden.value = multiple ? JSON.stringify(ids) : ids[0] ? String(ids[0]) : '';
      hidden.dispatchEvent(new Event('input', { bubbles: true }));
    };
    const closeList = () => {
      results.hidden = true;
      box.setAttribute('aria-expanded', 'false');
      active = -1;
    };
    const full = () => (multiple ? ids.length >= MAX_DIAGNOSES : ids.length >= 1);
    const drawChips = () => {
      chips.replaceChildren(
        ...ids.map((id, i) => {
          const r = byId.get(id);
          return kit.el(
            'span',
            { class: 'code-chip' },
            kit.el('span', { class: 'cell-main catalog-code', text: r.code }),
            kit.el('span', { class: 'code-chip-desc', text: r.description + (r.isActive ? '' : ' (inactive)') }),
            multiple && i === 0 && ids.length > 1 ? kit.el('span', { class: 'code-chip-primary', text: 'Primary' }) : null,
            multiple && i > 0
              ? kit.el('button', { type: 'button', class: 'code-chip-btn', text: 'Make primary', onclick: () => { ids = [id, ...ids.filter((x) => x !== id)]; store(); drawChips(); } })
              : null,
            kit.el('button', { type: 'button', class: 'code-chip-btn', 'aria-label': `Remove ${r.code}`, text: '×', onclick: () => { ids = ids.filter((x) => x !== id); store(); drawChips(); box.focus(); } })
          );
        })
      );
      box.hidden = !multiple && ids.length > 0;
      box.disabled = full() && multiple;
      if (multiple) box.placeholder = full() ? `Maximum of ${MAX_DIAGNOSES} reached` : placeholder;
    };
    const pick = (r) => {
      ids = multiple ? [...ids, r.id] : [r.id];
      box.value = '';
      closeList();
      store();
      drawChips();
      if (multiple) box.focus();
    };
    /** Every typed word must appear in the code or description; codes that start with the text come first. */
    const find = (term) => {
      const words = term.toLowerCase().split(/\s+/).filter(Boolean);
      const q = term.trim().toLowerCase();
      return rows
        .filter((r) => r.isActive && !ids.includes(r.id) && words.every((w) => `${r.code} ${r.description}`.toLowerCase().includes(w)))
        .sort((a, b) => Number(b.code.toLowerCase().startsWith(q)) - Number(a.code.toLowerCase().startsWith(q)))
        .slice(0, 30);
    };
    const mark = () => {
      [...results.children].forEach((li, i) => li.firstChild?.classList?.toggle('active', i === active));
      results.children[active]?.scrollIntoView?.({ block: 'nearest' });
    };
    const draw = () => {
      const term = box.value.trim();
      if (!term) return closeList();
      matches = find(term);
      active = matches.length ? 0 : -1;
      results.replaceChildren(
        ...(matches.length
          ? matches.map((r) => kit.el('li', null, kit.el('button', { type: 'button', role: 'option', tabindex: '-1', onmousedown: (e) => e.preventDefault(), onclick: () => pick(r) }, kit.el('strong', { class: 'catalog-code', text: r.code }), kit.el('span', { class: 'cell-sub', text: r.description }))))
          : [kit.el('li', { class: 'muted', text: `No active code matches "${term}".` })])
      );
      results.hidden = false;
      box.setAttribute('aria-expanded', 'true');
      mark();
    };
    box.addEventListener('input', (e) => {
      e.stopPropagation();
      draw();
    });
    box.addEventListener('focus', draw);
    box.addEventListener('blur', closeList);
    box.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        if (!results.hidden && matches[active]) pick(matches[active]);
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        if (results.hidden) draw();
        else if (matches.length) {
          active = (active + (e.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length;
          mark();
        }
      } else if (e.key === 'Escape' && !results.hidden) {
        e.preventDefault();
        e.stopPropagation();
        closeList();
      } else if (e.key === 'Backspace' && multiple && !box.value && ids.length) {
        ids = ids.slice(0, -1);
        store();
        drawChips();
      }
    });

    hidden.value = multiple ? JSON.stringify(ids) : ids[0] ? String(ids[0]) : '';
    drawChips();
    const wrap = kit.el(
      'div',
      { class: 'form-field wide', 'data-field': name },
      kit.el('label', null, label),
      hidden,
      chips,
      box,
      results,
      hint ? kit.el('div', { class: 'field-hint', text: hint }) : null,
      kit.el('div', { class: 'field-error', hidden: true })
    );
    return { wrap, hidden };
  }

  /**
   * A person on the order (`field`: ordering/reading physician, lab technician, imaging technologist): type any part
   * of a name, user name or NPI to pick an HScale user, or keep what you typed as free text (with an optional NPI).
   * The choice is kept as JSON in a hidden input named `field`, so the form's change tracking sees it like any other
   * field. hospitalOf() gives the hospital to search.
   */
  function personPicker(field, label, hospitalOf, current) {
    const hidden = kit.el('input', { type: 'hidden', name: field });
    const box = kit.input('', { type: 'search', placeholder: 'Type any part of a name or an NPI', 'aria-label': label, autocomplete: 'off', maxlength: '200' });
    const npiBox = kit.input('', { placeholder: 'NPI (optional)', 'aria-label': `NPI of the ${label.toLowerCase()} if not an HScale user`, inputmode: 'numeric', maxlength: '10', class: 'mono npi-box' });
    const results = kit.el('ul', { class: 'patient-results', role: 'listbox', hidden: true });
    const chosen = kit.el('div', { class: 'patient-chosen', hidden: true });
    const freeRow = kit.el('div', { class: 'physician-free', hidden: true }, npiBox, kit.el('span', { class: 'cell-sub', text: 'Not an HScale user: saved as typed.' }));
    let timer = null;
    let seqNo = 0;

    const nameOf = (p) => [p.lastName, [p.firstName, p.middleName].filter(Boolean).join(' ')].filter(Boolean).join(', ');
    const store = (value) => {
      hidden.value = value ? JSON.stringify(value) : '';
      hidden.dispatchEvent(new Event('input', { bubbles: true }));
    };
    /** "Smith, John A" / "John A Smith" -> names (first word first name, last word last name otherwise). */
    const parseFree = (text) => {
      const t = text.trim().replace(/\s+/g, ' ');
      if (!t) return null;
      if (t.includes(',')) {
        const [last, rest = ''] = t.split(',', 2).map((x) => x.trim());
        const [first, ...middle] = rest.split(' ').filter(Boolean);
        return { lastName: last || null, firstName: first || null, middleName: middle.join(' ') || null };
      }
      const words = t.split(' ');
      if (words.length === 1) return { lastName: words[0], firstName: null, middleName: null };
      return { firstName: words[0], middleName: words.slice(1, -1).join(' ') || null, lastName: words[words.length - 1] };
    };
    const syncFree = () => {
      const names = parseFree(box.value);
      store(names ? { ...names, npi: npiBox.value.trim() || null } : null);
    };
    const showChosen = (p, isUser) => {
      chosen.hidden = false;
      box.hidden = true;
      freeRow.hidden = true;
      results.hidden = true;
      chosen.replaceChildren(
        kit.el(
          'span',
          null,
          kit.el('strong', { text: nameOf(p) || p.npi }),
          kit.el('span', { class: 'cell-sub', text: [isUser ? 'HScale user' : 'Typed name', p.npi && `NPI ${p.npi}`, p.specialty].filter(Boolean).join(' · ') })
        ),
        kit.el('button', {
          type: 'button',
          class: 'btn btn-ghost btn-sm',
          text: 'Change',
          onclick: () => {
            chosen.hidden = true;
            box.hidden = false;
            box.value = '';
            npiBox.value = '';
            store(null);
            box.focus();
          },
        })
      );
    };
    const pick = (p) => {
      store({ userId: p.userId });
      showChosen(p, true);
    };

    const search = async () => {
      const id = ++seqNo;
      const term = box.value.trim();
      freeRow.hidden = !term;
      syncFree();
      if (term.length < 2 || !hospitalOf()) {
        results.hidden = true;
        return;
      }
      try {
        const { physicians } = await getJson(`/api/orders/physicians/${encodeURIComponent(hospitalOf())}?q=${encodeURIComponent(term)}`);
        if (id !== seqNo) return;
        results.replaceChildren(
          ...physicians.map((p) =>
            kit.el(
              'li',
              null,
              kit.el(
                'button',
                { type: 'button', role: 'option', onclick: () => pick(p) },
                kit.el('strong', { text: nameOf(p) || p.username }),
                kit.el('span', { class: 'cell-sub', text: [p.npi ? `NPI ${p.npi}` : 'No NPI', p.specialty, p.username].filter(Boolean).join(' · ') })
              )
            )
          ),
          kit.el('li', { class: 'muted physician-hint', text: physicians.length ? `Not listed? Keep "${term}" as typed.` : `No HScale user matches. "${term}" will be saved as typed.` })
        );
        results.hidden = false;
      } catch (err) {
        if (err.message !== 'unauthenticated') helpers.toast(err.message);
      }
    };
    box.addEventListener('input', (e) => {
      e.stopPropagation();
      clearTimeout(timer);
      timer = setTimeout(search, 250);
    });
    npiBox.addEventListener('input', (e) => {
      e.stopPropagation();
      npiBox.value = npiBox.value.replace(/\D/g, '');
      syncFree();
    });
    for (const el of [box, npiBox]) el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') e.preventDefault();
    });

    if (current) {
      hidden.value = JSON.stringify(current.userId ? { userId: current.userId } : { lastName: current.lastName, firstName: current.firstName, middleName: current.middleName, npi: current.npi });
      showChosen(current, Boolean(current.userId));
    }
    const wrap = kit.el(
      'div',
      { class: 'form-field wide', 'data-field': field },
      kit.el('label', null, label),
      hidden,
      chosen,
      box,
      results,
      freeRow,
      kit.el('div', { class: 'field-hint', text: 'Pick an HScale user, or type the name of someone who is not one.' }),
      kit.el('div', { class: 'field-error', hidden: true })
    );
    return { wrap, reset: () => (chosen.hidden ? null : chosen.querySelector('button').click()) };
  }

  /** Patient picker for a new order: search the chosen hospital's patients and keep the pick in a hidden input. */
  function patientPicker(hospitalSelect, preset) {
    const hidden = kit.el('input', { type: 'hidden', name: 'internalPatientId', value: preset ? String(preset.id) : '' });
    const searchBox = kit.input('', { type: 'search', placeholder: 'Name, patient ID, phone or DOB', 'aria-label': 'Find patient', autocomplete: 'off' });
    const results = kit.el('ul', { class: 'patient-results', role: 'listbox', hidden: true });
    const chosen = kit.el('div', { class: 'patient-chosen', hidden: !preset });
    let timer = null;
    let mySeq = 0;
    const choose = (p) => {
      hidden.value = p ? String(p.id) : '';
      hidden.dispatchEvent(new Event('input', { bubbles: true }));
      chosen.hidden = !p;
      searchBox.hidden = Boolean(p);
      results.hidden = true;
      if (p) {
        chosen.replaceChildren(
          kit.el('span', null, kit.el('strong', { text: p.name }), kit.el('span', { class: 'cell-sub', text: [p.patientId, p.dateOfBirth, p.sex].filter(Boolean).join(' · ') })),
          kit.el('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: 'Change', onclick: () => { choose(null); searchBox.focus(); } })
        );
      }
    };
    const search = async () => {
      const id = ++mySeq;
      const term = searchBox.value.trim();
      if (term.length < 2 || !hospitalSelect.value) {
        results.hidden = true;
        return;
      }
      try {
        const { patients } = await getJson(`/api/orders/patients/${encodeURIComponent(hospitalSelect.value)}?q=${encodeURIComponent(term)}`);
        if (id !== mySeq) return;
        results.replaceChildren(
          ...(patients.length
            ? patients.map((p) =>
                kit.el(
                  'li',
                  null,
                  kit.el('button', { type: 'button', role: 'option', onclick: () => choose(p) }, kit.el('strong', { text: p.name }), kit.el('span', { class: 'cell-sub', text: [p.patientId, p.dateOfBirth, p.sex].filter(Boolean).join(' · ') }))
                )
              )
            : [kit.el('li', { class: 'muted', text: 'No patients at this hospital match.' })])
        );
        results.hidden = false;
      } catch (err) {
        if (err.message !== 'unauthenticated') helpers.toast(err.message);
      }
    };
    searchBox.addEventListener('input', (e) => {
      e.stopPropagation();
      clearTimeout(timer);
      timer = setTimeout(search, 250);
    });
    searchBox.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') e.preventDefault();
    });
    hospitalSelect.addEventListener('change', () => choose(null));
    if (preset) choose(preset);
    const wrap = kit.el('div', { class: 'form-field wide', 'data-field': 'internalPatientId' }, kit.el('label', null, 'Patient', kit.el('span', { class: 'req', 'aria-hidden': 'true', text: ' *' })), hidden, chosen, searchBox, results, kit.el('div', { class: 'field-error', hidden: true }));
    return { wrap, validate: () => (hidden.value ? {} : { internalPatientId: 'Choose a patient.' }) };
  }

  /** opts.patient: { id, name, patientId } to start an order for that patient; opts.hospitalId to preselect. */
  async function openNew(opts = {}) {
    kit.showLoading('New order');
    let hospitals;
    try {
      ({ hospitals } = await getJson('/api/orders/hospitals?for=add'));
    } catch (err) {
      if (err.message !== 'unauthenticated') kit.showLoadError(err.message);
      return;
    }
    if ($('form-drawer').hidden) return;
    if (!hospitals.length) {
      kit.showLoadError('You do not have the "Can add orders" privilege at any active hospital.');
      return;
    }
    const current = Number($('order-hospital-filter').value) || null;
    const startId = [opts.hospitalId, current].find((id) => id && hospitals.some((h) => h.id === id)) || hospitals[0].id;
    const hospitalSelect = named(kit.select('', hospitals.map((h) => ({ value: String(h.id), label: h.name })), 'Choose a hospital'), 'hospitalId');
    hospitalSelect.value = String(startId);

    const picker = patientPicker(hospitalSelect, opts.patient || null);
    let refreshVisits = () => {};
    // A different patient has different visits.
    picker.wrap.querySelector('input[name="internalPatientId"]').addEventListener('input', () => refreshVisits());
    const body = kit.el('div');
    const build = async () => {
      body.replaceChildren(kit.el('div', { class: 'empty', role: 'status' }, kit.el('span', { class: 'spinner dark' }), kit.el('span', { text: 'Loading this hospital\'s lists…' })));
      let lists;
      try {
        lists = await listsFor(Number(hospitalSelect.value));
      } catch (err) {
        body.replaceChildren(kit.el('div', { class: 'empty error' }, kit.el('span', { text: err.message })));
        return null;
      }
      const sections = orderSections(lists, null, Number(hospitalSelect.value));
      body.replaceChildren(...sections);
      const firstStatus = lists.statuses.find((s) => s.isActive);
      const routine = lists.priorities.find((p) => p.isActive && p.code === 'ROUTINE') || lists.priorities.find((p) => p.isActive);
      const set = (name, v) => {
        const c = body.querySelector(`[name="${name}"]`);
        if (c && v !== undefined && v !== null) c.value = v;
      };
      set('orderStatusId', firstStatus ? String(firstStatus.id) : '');
      set('orderPriorityId', routine ? String(routine.id) : '');
      set('orderDateTime', toLocalInput(new Date().toISOString()));
      set('visitDateTime', toLocalInput(new Date().toISOString()));
      refreshVisits = wireVisitPicker(body, () => Number(hospitalSelect.value), () => Number(picker.wrap.querySelector('input[name="internalPatientId"]').value) || null, { isNew: true });
      refreshVisits();
      return lists;
    };

    const form = kit.formShell('Place order', {}, kit.group('Patient', kit.field('Hospital', hospitalSelect, { required: true, wide: true }), picker.wrap), body);
    hospitalSelect.addEventListener('change', build);
    kit.open('New order', 'Fields marked * are required.', form);
    await build();
    kit.wireForm(form, {
      mode: 'create',
      submitLabel: 'Place order',
      validate: picker.validate,
      submit: (values) => {
        const payload = toPayload(values);
        payload.hospitalId = Number(payload.hospitalId);
        payload.internalPatientId = Number(payload.internalPatientId);
        return kit.sendJson('POST', '/api/orders', payload);
      },
      onSuccess: ({ order }) => {
        helpers.toast(`Order ${order.accessionNumber} was placed for ${order.patientName}${order.visitNumber ? ` (visit ${order.visitNumber})` : ''}.`);
        if (window.location.hash.startsWith('#/orders')) load();
      },
    });
  }

  async function openOrder(id) {
    kit.showLoading('Order');
    let order;
    let lists;
    try {
      ({ order } = await getJson(`/api/orders/${encodeURIComponent(id)}`));
      lists = await listsFor(order.hospitalId);
    } catch (err) {
      if (err.message !== 'unauthenticated') kit.showLoadError(err.message);
      return;
    }
    if ($('form-drawer').hidden) return;

    const perms = order.permissions;
    const del = perms.delete
      ? {
          allowed: true,
          onClick: async () => {
            const ok = await kit.confirmDialog({
              title: `Delete order ${order.accessionNumber}?`,
              message: `The order for ${order.patientName} will be removed permanently. This cannot be undone.`,
              details: ['To keep it on record, set its status to Cancelled instead.'],
              confirmLabel: 'Delete order',
            });
            if (!ok) return;
            try {
              const res = await helpers.api(`/api/orders/${encodeURIComponent(order.id)}?version=${encodeURIComponent(order.version)}`, { method: 'DELETE' });
              const body = await res.json().catch(() => ({}));
              if (!res.ok) throw new Error(body.error?.message || 'Could not delete this order.');
              window.HScaleForms.close();
              helpers.toast(`Order ${order.accessionNumber} was deleted.`);
              load();
            } catch (err) {
              if (err.message !== 'unauthenticated') helpers.toast(err.message);
            }
          },
        }
      : null;

    const banner = kit.el(
      'div',
      { class: 'chart-banner' },
      kit.el('div', null, kit.el('span', { class: 'chart-id', text: order.patientName }), kit.el('span', { class: 'chart-issuer', text: [order.patientId, order.issuerOfPatientId && `Issuer ${order.issuerOfPatientId}`].filter(Boolean).join(' · ') })),
      kit.el('div', { class: 'chart-hospitals' }, kit.el('span', { class: 'pill', text: order.hospitalName }), pill(order.statusName, order.statusColor), pill(order.priorityName, order.priorityColor)),
      window.HScalePatients && helpers.hasPrivilege('PATIENTS_ACCESS')
        ? kit.el('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: 'Open patient chart', onclick: () => window.HScalePatients.openAfterNavigate(order.internalPatientId) })
        : null,
      order.result
        ? kit.el('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: `View result (${resultStatus(order.result.status).name})`, onclick: () => openResults(order.id) })
        : null,
      perms.viewDocuments || perms.addDocuments
        ? kit.el('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: 'Documents', onclick: () => openDocuments(order.id) })
        : null,
      perms.viewAudit ? kit.el('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: 'Study Audit logs', onclick: () => openAudit(order.id) }) : null
    );
    const form = kit.formShell(
      'Update',
      { edit: true, del },
      banner,
      ...orderSections(lists, order, order.hospitalId),
      kit.readOnlyGroup('Record', [
        ['Internal order ID', String(order.id)],
        ['Ordered by', order.createdBy],
        ['Created', helpers.formatDateTime(order.createdAt)],
        ['Last updated', helpers.formatDateTime(order.updatedAt)],
        ['Updated by', order.updatedBy],
      ])
    );
    fill(form, order);
    if (perms.edit) wireVisitPicker(form, () => order.hospitalId, () => order.internalPatientId, { current: order.visit })();
    if (!perms.edit) kit.makeReadOnly(form, 'You can view this order but not change it. Changing it needs "Can edit orders" at this hospital.');
    kit.open(`Order ${order.accessionNumber}`, [order.procedureCode, order.orderDescription].filter(Boolean).join(' · ') || order.patientName, form);
    kit.wireForm(form, {
      mode: 'edit',
      submitLabel: 'Update',
      submit: (changes) => {
        const payload = toPayload(changes);
        // Editing the visit's details is checked against the visit's own version.
        if (order.visit && VISIT_DETAIL_FIELDS.some((k) => k in payload)) payload.visitVersion = order.visit.version;
        return kit.sendJson('PUT', `/api/orders/${encodeURIComponent(order.id)}`, { version: order.version, changes: payload });
      },
      onSuccess: (result) => {
        if (!result.unchanged) helpers.toast(`Order ${order.accessionNumber} was updated.`);
        load();
      },
    });
  }

  /* ---------- Order documents ---------- */

  const formatSize = (b) => (b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(0)} KB` : `${(b / 1048576).toFixed(1)} MB`);
  let docLookups = null;

  /** Documents attached to the order, an upload form, and an inline viewer. A Report upload becomes the order's result. */
  async function openDocuments(orderId) {
    kit.showLoading('Order documents');
    let order;
    let docs = [];
    try {
      ({ order } = await getJson(`/api/orders/${encodeURIComponent(orderId)}`));
      docLookups ||= await getJson('/api/orders/documents/lookups');
      if (order.permissions.viewDocuments) ({ documents: docs } = await getJson(`/api/orders/${encodeURIComponent(orderId)}/documents`));
    } catch (err) {
      if (err.message !== 'unauthenticated') kit.showLoadError(err.message);
      return;
    }
    if ($('form-drawer').hidden) return;
    const perms = order.permissions;
    const base = `/api/orders/${encodeURIComponent(order.id)}/documents`;
    const viewer = kit.el('div', { class: 'doc-viewer', hidden: true });

    const list = !perms.viewDocuments
      ? kit.el('p', { class: 'muted', text: 'You can add documents to this order but not open them. Viewing needs "Can view order documents" at this hospital.' })
      : docs.length
        ? kit.el(
            'ul',
            { class: 'doc-list' },
            docs.map((d) => {
              const url = `${base}/${d.id}/file`;
              const isPdf = d.mimeType === 'application/pdf';
              const view = kit.el('button', {
                type: 'button',
                class: 'btn btn-ghost btn-sm',
                text: 'View',
                onclick: () => {
                  viewer.hidden = false;
                  viewer.replaceChildren(
                    kit.el('div', { class: 'doc-viewer-head' }, kit.el('strong', { text: d.title }), kit.el('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: 'Close', onclick: () => (viewer.hidden = true) })),
                    isPdf
                      ? kit.el('iframe', { src: url, title: d.title, class: 'doc-frame' })
                      : d.mimeType === 'image/tiff'
                        ? kit.el('p', { class: 'muted', text: 'TIFF scans cannot be shown in the browser. Use Download to open it.' })
                        : kit.el('img', { src: url, alt: d.title, class: 'doc-image' })
                  );
                  viewer.scrollIntoView({ block: 'nearest' });
                },
              });
              const remove = perms.deleteDocuments
                ? kit.el('button', {
                    type: 'button',
                    class: 'btn btn-danger-ghost btn-sm',
                    text: 'Delete',
                    onclick: async () => {
                      const ok = await kit.confirmDialog({
                        title: `Delete "${d.title}"?`,
                        message: 'The document and its file on the server are removed permanently.',
                        details: d.type === 'Report' ? ['This report is also removed from the order\'s results.'] : [],
                        confirmLabel: 'Delete document',
                      });
                      if (!ok) return;
                      try {
                        const res = await helpers.api(`${base}/${d.id}`, { method: 'DELETE' });
                        if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error?.message || 'Could not delete the document.');
                        helpers.toast(`"${d.title}" was deleted.`);
                        openDocuments(order.id);
                        load();
                      } catch (err) {
                        if (err.message !== 'unauthenticated') helpers.toast(err.message);
                      }
                    },
                  })
                : null;
              return kit.el(
                'li',
                { class: 'doc-item' },
                kit.el('span', { class: `doc-icon ${isPdf ? 'pdf' : 'img'}`, text: isPdf ? 'PDF' : 'IMG' }),
                kit.el(
                  'div',
                  { class: 'doc-meta' },
                  kit.el('strong', null, d.title, d.type === 'Report' ? kit.el('span', { class: 'status-pill tone-green doc-report-pill', text: 'Report · in results' }) : null),
                  kit.el('span', { text: [d.type, formatSize(d.sizeBytes), `${helpers.formatDateTime(d.uploadedAt)}${d.uploadedBy ? ` by ${d.uploadedBy}` : ''}`].join(' · ') })
                ),
                kit.el('div', { class: 'doc-actions' }, view, kit.el('a', { class: 'btn btn-ghost btn-sm', href: `${url}?download=1`, text: 'Download' }), remove)
              );
            })
          )
        : kit.el('p', { class: 'muted', text: 'No documents on this order yet.' });

    const panel = kit.el(
      'div',
      { class: 'entity-form chart-docs' },
      kit.el(
        'div',
        { class: 'chart-banner' },
        kit.el('div', null, kit.el('span', { class: 'chart-id', text: order.patientName }), kit.el('span', { class: 'chart-issuer', text: [order.patientId, order.hospitalName].join(' · ') })),
        kit.el('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: 'Open order', onclick: () => openOrder(order.id) })
      ),
      perms.addDocuments ? documentUploadForm(order) : null,
      kit.el('section', { class: 'detail-section' }, kit.el('h3', { text: perms.viewDocuments ? `Documents (${docs.length})` : 'Documents' }), list),
      viewer
    );
    kit.open(`Documents · ${order.accessionNumber}`, [order.procedureCode, order.orderDescription].filter(Boolean).join(' · ') || order.patientName, panel);
  }

  function documentUploadForm(order) {
    const { el, field, select } = kit;
    const L = docLookups;
    const fileInput = el('input', { type: 'file', name: 'file', accept: 'application/pdf,image/jpeg,image/png,image/tiff' });
    const camInput = el('input', { type: 'file', accept: 'image/*', capture: 'environment', class: 'sr-only', tabindex: '-1' });
    const camBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: 'Scan with camera', onclick: () => camInput.click() });
    camInput.addEventListener('change', () => {
      if (!camInput.files.length) return;
      const dt = new DataTransfer();
      dt.items.add(camInput.files[0]);
      fileInput.files = dt.files;
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const title = el('input', { name: 'title', type: 'text', maxlength: '200', autocomplete: 'off' });
    const type = select('type', L.documentTypes, 'Choose a type');
    const reportNote = el('div', { class: 'form-alert info', role: 'note', hidden: true }, el('span', { text: 'A Report must be a PDF. It is added to the order\'s results as a final report, as if it had arrived over HL7.' }));
    type.addEventListener('change', () => {
      reportNote.hidden = type.value !== 'Report';
      camBtn.hidden = type.value === 'Report';
    });
    fileInput.addEventListener('change', () => {
      const file = fileInput.files[0];
      if (file && !title.value.trim()) title.value = file.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').slice(0, 200);
    });

    const status = el('span', { class: 'form-status' });
    const submit = el('button', { type: 'submit', class: 'btn btn-primary btn-sm', text: 'Add to order' });
    const alert = el('div', { class: 'form-alert', role: 'alert', hidden: true }, el('span'));
    const form = el(
      'form',
      { class: 'upload-form', novalidate: true },
      alert,
      el(
        'fieldset',
        { class: 'form-section' },
        el('legend', { text: 'Add a document' }),
        el(
          'div',
          { class: 'form-grid' },
          field('Type', type, { required: true }),
          field('Title', title, { required: true }),
          field('File', fileInput, { required: true, wide: true, wrapper: el('div', { class: 'input-row' }, fileInput, camBtn, camInput), hint: `PDF, JPEG, PNG or TIFF, up to ${L.maxFileMb} MB.` }),
          el('div', { class: 'form-field wide' }, reportNote)
        )
      ),
      el('div', { class: 'upload-actions' }, status, submit)
    );
    const showErrors = (fields, message) => {
      alert.querySelector('span').textContent = message;
      alert.hidden = false;
      for (const [k, msg] of Object.entries(fields || {})) {
        const wrap = form.querySelector(`.form-field[data-field="${CSS.escape(k)}"]`);
        if (!wrap) continue;
        wrap.classList.add('invalid');
        const err = wrap.querySelector('.field-error');
        if (err) {
          err.textContent = msg;
          err.hidden = false;
        }
      }
    };
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      alert.hidden = true;
      form.querySelectorAll('.form-field.invalid').forEach((x) => x.classList.remove('invalid'));
      form.querySelectorAll('.field-error').forEach((x) => (x.hidden = true));
      const file = fileInput.files[0];
      const missing = {};
      if (!file) missing.file = 'Choose a file or scan a document.';
      if (!title.value.trim()) missing.title = 'Give the document a title.';
      if (!type.value) missing.type = 'Choose a document type.';
      if (Object.keys(missing).length) return showErrors(missing, 'Please fill in the required fields.');
      if (file.size > L.maxFileMb * 1048576) return showErrors({ file: `The file is larger than ${L.maxFileMb} MB.` }, 'Please choose a smaller file.');
      if (type.value === 'Report' && file.type !== 'application/pdf') return showErrors({ file: 'A report must be a PDF file.' }, 'Please choose a PDF.');

      const data = new FormData();
      data.append('title', title.value.trim());
      data.append('type', type.value);
      data.append('file', file);
      submit.disabled = true;
      status.textContent = 'Uploading…';
      try {
        const res = await helpers.api(`/api/orders/${encodeURIComponent(order.id)}/documents`, { method: 'POST', body: data });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) {
          submit.disabled = false;
          status.textContent = '';
          return showErrors(body.error?.fields, body.error?.message || 'The upload failed.');
        }
        helpers.toast(body.document.isReport ? `Report "${body.document.title}" was added to order ${order.accessionNumber} and its results.` : `"${body.document.title}" was added to order ${order.accessionNumber}.`);
        openDocuments(order.id);
        load();
      } catch (err) {
        submit.disabled = false;
        status.textContent = '';
        if (err.message !== 'unauthenticated') showErrors({}, 'The upload failed. Check the connection and try again.');
      }
    });
    return form;
  }

  /* ---------- Study audit log ---------- */

  const STUDY_AUDIT_TYPES = {
    CREATED: { label: 'Order placed', tone: 'green' },
    UPDATED: { label: 'Updated', tone: 'amber' },
    DELETED: { label: 'Deleted', tone: 'rose' },
    VIEWED: { label: 'Viewed', tone: 'blue' },
    RESULT_RECEIVED: { label: 'Result received', tone: 'violet' },
    DOCUMENT_ADDED: { label: 'Document added', tone: 'violet' },
    DOCUMENT_VIEWED: { label: 'Document opened', tone: 'blue' },
    DOCUMENT_DELETED: { label: 'Document deleted', tone: 'rose' },
    RESULT_VIEWED: { label: 'Result opened', tone: 'blue' },
    AUDIT_VIEWED: { label: 'Audit log viewed', tone: 'slate' },
  };
  const STUDY_AUDIT_FILTERS = [
    ['all', 'All activity', () => true],
    ['changes', 'Changes', (e) => ['CREATED', 'UPDATED', 'DELETED'].includes(e.type)],
    ['results', 'Results', (e) => e.type.startsWith('RESULT_')],
    ['documents', 'Documents', (e) => e.type.startsWith('DOCUMENT_')],
    ['views', 'Views', (e) => ['VIEWED', 'AUDIT_VIEWED'].includes(e.type)],
  ];

  async function openAudit(orderId) {
    kit.showLoading('Study Audit logs');
    let audit;
    try {
      ({ audit } = await getJson(`/api/orders/${encodeURIComponent(orderId)}/audit`));
    } catch (err) {
      if (err.message !== 'unauthenticated') kit.showLoadError(err.message);
      return;
    }
    if ($('form-drawer').hidden) return;
    window.HScalePatients.showAuditTimeline({
      title: 'Study Audit logs',
      subtitle: `${audit.accessionNumber} · ${audit.patientName} · ${audit.patientId}`,
      entries: audit.entries,
      types: STUDY_AUDIT_TYPES,
      filters: STUDY_AUDIT_FILTERS,
      summaries: { VIEWED: 'Opened the order', AUDIT_VIEWED: 'Opened this audit log' },
      createdType: 'CREATED',
    });
  }

  /* ---------- Results viewer ---------- */

  /** Shows the order's current result, with older versions (preliminary, earlier finals) one click away. */
  async function openResults(orderId) {
    kit.showLoading('Result');
    let data;
    try {
      data = await getJson(`/api/orders/${encodeURIComponent(orderId)}/results`);
    } catch (err) {
      if (err.message !== 'unauthenticated') kit.showLoadError(err.message);
      return;
    }
    if ($('form-drawer').hidden) return;
    const { order, results } = data;
    const pdfUrl = (r) => `/api/orders/${encodeURIComponent(order.id)}/results/${encodeURIComponent(r.id)}/pdf`;

    const content = kit.el('div', { class: 'result-content' });
    const meta = kit.el('div', { class: 'result-meta' });
    const show = (r) => {
      const s = resultStatus(r.status);
      // Native replaceChildren would print a null as the text "null".
      meta.replaceChildren(
        ...[
          pill(s.name, s.color),
          kit.el('span', { text: r.dateTime ? `${r.source === 'MANUAL' ? 'Uploaded' : 'Reported'} ${DT.format(new Date(r.dateTime))}` : '' }),
          r.physician ? kit.el('span', { text: `by ${r.physician}` }) : null,
          r.source === 'MANUAL'
            ? kit.el('span', { class: 'muted', text: `Uploaded by hand${r.uploadedBy ? ` by ${r.uploadedBy}` : ''} (did not arrive over HL7)` })
            : r.sendingApplication || r.sendingFacility
              ? kit.el('span', { class: 'muted', text: `From ${[r.sendingApplication, r.sendingFacility].filter(Boolean).join(' / ')}` })
              : null,
          r.format === 'PDF' ? kit.el('a', { class: 'btn btn-ghost btn-sm', href: `${pdfUrl(r)}?download=1`, text: 'Download PDF' }) : null,
        ].filter(Boolean)
      );
      const parts = [];
      if (r.status === 'P' || r.status === 'A' || r.status === 'R') {
        parts.push(kit.el('div', { class: 'form-alert info', role: 'note' }, kit.el('span', { text: `This is a ${s.name.toLowerCase()} result and may change when the final report arrives.` })));
      }
      if (r.title) parts.push(kit.el('h3', { class: 'result-title', text: r.title }));
      if (r.text) parts.push(kit.el('div', { class: 'result-text', text: r.text }));
      if (r.format === 'PDF') parts.push(kit.el('iframe', { src: pdfUrl(r), title: r.title || `Result for ${order.accessionNumber}`, class: 'doc-frame result-frame' }));
      content.replaceChildren(...parts);
    };

    let picker = null;
    if (results.length > 1) {
      picker = kit.select(
        '',
        results.map((r, i) => ({
          value: String(r.id),
          label: `${i === 0 ? 'Current · ' : ''}${resultStatus(r.status).name} · ${r.format === 'PDF' ? 'PDF' : 'Text'} · ${r.dateTime ? DT.format(new Date(r.dateTime)) : ''}`,
        }))
      );
      picker.querySelector('option[value=""]')?.remove();
      picker.classList.add('filter-select');
      picker.setAttribute('aria-label', 'Result version');
      picker.addEventListener('change', () => show(results.find((r) => String(r.id) === picker.value)));
    }

    const body = results.length
      ? kit.el(
          'div',
          { class: 'result-view' },
          picker ? kit.el('label', { class: 'result-version' }, kit.el('span', { text: `${plural(results.length, 'version')}:` }), picker) : null,
          meta,
          content
        )
      : kit.el('div', { class: 'empty' }, kit.el('strong', { text: 'No result yet' }), kit.el('span', { text: 'The report for this order has not been received.' }));

    const panel = kit.el(
      'div',
      { class: 'entity-form' },
      kit.el(
        'div',
        { class: 'chart-banner' },
        kit.el('div', null, kit.el('span', { class: 'chart-id', text: order.patientName }), kit.el('span', { class: 'chart-issuer', text: [order.patientId, order.hospitalName].filter(Boolean).join(' · ') })),
        kit.el('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: 'Open order', onclick: () => openOrder(order.id) })
      ),
      body
    );
    kit.open(`Result · ${order.accessionNumber}`, [order.procedureCode, order.orderDescription].filter(Boolean).join(' · ') || order.patientName, panel);
    $('form-drawer').classList.add('drawer-results');
    if (results.length) show(results[0]);
  }

  /* ---------- Screen ---------- */

  async function loadHospitals() {
    const sel = $('order-hospital-filter');
    if (sel.dataset.loaded) return;
    try {
      const { hospitals } = await getJson('/api/orders/hospitals');
      sel.replaceChildren(...(hospitals.length > 1 ? [kit.el('option', { value: '', text: 'All my hospitals' })] : []), ...hospitals.map((h) => kit.el('option', { value: String(h.id), text: h.name })));
      let saved = null;
      try {
        saved = localStorage.getItem('hscale.orders.hospital');
      } catch {
        /* storage blocked */
      }
      if (saved && hospitals.some((h) => String(h.id) === saved)) sel.value = saved;
      sel.dataset.loaded = '1';
    } catch (err) {
      if (err.message !== 'unauthenticated') helpers.toast(err.message);
    }
  }

  async function show() {
    loadView();
    listsCache.clear();
    await loadHospitals();
    await load();
  }

  function init(deps) {
    helpers = deps;
    kit = window.HScaleForms.kit;
    $('order-hospital-filter').addEventListener('change', () => {
      try {
        localStorage.setItem('hscale.orders.hospital', $('order-hospital-filter').value);
      } catch {
        /* storage blocked */
      }
      load();
    });
    $('order-range').addEventListener('change', load);
    $('order-search').addEventListener('input', () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(load, 300);
    });
    $('order-group').addEventListener('change', () => {
      view.group = $('order-group').value;
      saveView();
      render();
    });
    $('order-columns').addEventListener('click', openColumns);
    $('new-order').addEventListener('click', () => openNew());
  }

  window.HScaleOrders = { init, show, openNew, openOrder, openResults, openAudit, openDocuments };
})();
