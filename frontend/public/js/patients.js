(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  let helpers = null;
  let kit = null;
  let lookups = null;
  let searchTimer = null;
  let seq = 0;

  const fullName = (p) => [p.prefix, p.firstName, p.middleName, p.lastName].filter(Boolean).join(' ');
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const formatSize = (b) => (b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(0)} KB` : `${(b / 1048576).toFixed(1)} MB`);

  function ageOf(dob) {
    if (!dob) return null;
    const [y, m, d] = dob.split('-').map(Number);
    const t = new Date();
    let age = t.getFullYear() - y;
    if (t.getMonth() + 1 < m || (t.getMonth() + 1 === m && t.getDate() < d)) age -= 1;
    return age;
  }

  const formatDob = (dob) => {
    if (!dob) return null;
    const [y, m, d] = dob.split('-').map(Number);
    return `${new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(new Date(y, m - 1, d))} (${ageOf(dob)} y)`;
  };

  async function getJson(path) {
    const res = await helpers.api(path);
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error?.message || 'The request failed. Please try again.');
    return body;
  }

  async function loadLookups() {
    lookups ||= await getJson('/api/patients/lookups');
    return lookups;
  }

  /* ---------- List columns and sort (per browser) ---------- */

  const VIEW_KEY = 'hscale.patients.view.v1';
  const DT = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  const text = (v) => v || '—';
  const COLUMNS = [
    {
      key: 'patient',
      label: 'Patient',
      default: true,
      value: (p) => `${p.lastName}, ${p.firstName}`,
      cell: (p) =>
        kit.el(
          'button',
          { type: 'button', class: 'user-link', 'aria-label': `Open chart for ${fullName(p)}` },
          kit.el('span', { class: 'avatar patient-avatar', text: helpers.initials(`${p.firstName} ${p.lastName}`) }),
          kit.el('span', null, kit.el('span', { class: 'cell-main', text: `${p.lastName}, ${p.firstName}${p.middleName ? ` ${p.middleName[0]}.` : ''}` }), kit.el('span', { class: 'cell-sub', text: p.patientId }))
        ),
    },
    { key: 'patientId', label: 'Patient ID', value: (p) => p.patientId, cell: (p) => text(p.patientId) },
    { key: 'issuer', label: 'Issuer', value: (p) => p.issuerOfPatientId, cell: (p) => text(p.issuerOfPatientId) },
    { key: 'dob', label: 'Date of birth', default: true, value: (p) => p.dateOfBirth, cell: (p) => text(formatDob(p.dateOfBirth)) },
    { key: 'sex', label: 'Sex', default: true, value: (p) => p.sex, cell: (p) => text(p.sex) },
    { key: 'phone', label: 'Phone', default: true, value: (p) => p.mobilePhone || p.homePhone, cell: (p) => text(p.mobilePhone || p.homePhone) },
    { key: 'city', label: 'City', value: (p) => p.city, cell: (p) => text(p.city) },
    { key: 'state', label: 'State / province', value: (p) => p.stateProvince, cell: (p) => text(p.stateProvince) },
    { key: 'hospitals', label: 'Hospitals', default: true, value: (p) => p.hospitals, cell: (p) => text(p.hospitals) },
    {
      key: 'documents',
      label: 'Documents',
      default: true,
      value: (p) => p.documentCount,
      cell: (p) => kit.el('span', { class: `badge ${p.documentCount ? 'ok' : 'muted'}`, text: String(p.documentCount) }),
    },
    { key: 'updatedAt', label: 'Last updated', value: (p) => p.updatedAt, cell: (p) => (p.updatedAt ? DT.format(new Date(p.updatedAt)) : '—') },
  ];
  const COLUMN = Object.fromEntries(COLUMNS.map((c) => [c.key, c]));
  const DEFAULT_VIEW = () => ({ columns: COLUMNS.filter((c) => c.default).map((c) => c.key), sort: { key: 'patient', dir: 1 } });
  let view = DEFAULT_VIEW();
  let patientList = [];

  function loadView() {
    try {
      const saved = JSON.parse(localStorage.getItem(VIEW_KEY) || 'null');
      if (!saved) return;
      const columns = (saved.columns || []).filter((k) => COLUMN[k]);
      view = {
        columns: columns.length ? columns : DEFAULT_VIEW().columns,
        sort: COLUMN[saved.sort?.key] ? { key: saved.sort.key, dir: saved.sort.dir === -1 ? -1 : 1 } : DEFAULT_VIEW().sort,
      };
    } catch {
      view = DEFAULT_VIEW();
    }
  }

  function saveView() {
    try {
      localStorage.setItem(VIEW_KEY, JSON.stringify(view));
    } catch {
      /* Storage blocked: the view just is not remembered. */
    }
  }

  const compare = (a, b) => {
    const none = (v) => v === null || v === undefined || v === '';
    if (none(a) && none(b)) return 0;
    if (none(a)) return 1;
    if (none(b)) return -1;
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
            renderList();
          },
        },
        col.label,
        kit.el('span', { class: 'sort-arrow', 'aria-hidden': 'true', text: active ? (view.sort.dir === 1 ? '▲' : '▼') : '↕' })
      )
    );
  }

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
    const form = kit.el(
      'form',
      { class: 'entity-form', novalidate: true },
      kit.el('div', { class: 'alert form-alert', role: 'alert', hidden: true }, kit.el('span')),
      kit.el('p', { class: 'view-sub', text: 'Tick the columns to show. Use the arrows to change their order: higher in the list is further left. Saved in this browser.' }),
      list,
      kit.el(
        'div',
        { class: 'form-actions' },
        kit.el('button', {
          type: 'button',
          class: 'btn btn-ghost',
          text: 'Reset to default',
          onclick: () => {
            view = DEFAULT_VIEW();
            saveView();
            window.HScaleForms.close();
            renderList();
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
      renderList();
    });
    kit.open('Choose columns', `${plural(chosen.size, 'column')} shown`, form);
  }

  /* ---------- Patient list ---------- */

  async function showList() {
    const mySeq = ++seq;
    const term = $('patient-search').value.trim();
    const hospital = $('patient-hospital-filter').value;
    const body = $('patients-body');
    body.replaceChildren(kit.el('div', { class: 'empty', role: 'status' }, kit.el('span', { class: 'spinner dark' }), kit.el('span', { text: 'Loading patients…' })));
    const qs = new URLSearchParams();
    if (term) qs.set('q', term);
    if (hospital) qs.set('hospital', hospital);

    let list;
    try {
      list = (await getJson(`/api/patients${qs.toString() ? `?${qs}` : ''}`)).patients;
    } catch (err) {
      if (mySeq === seq && err.message !== 'unauthenticated') body.replaceChildren(empty('Could not load patients', err.message));
      return;
    }
    if (mySeq !== seq) return;
    $('patients-summary').textContent = term
      ? `${plural(list.length, 'patient')} matching "${term}".`
      : `${plural(list.length, 'patient')} at the hospitals you have access to.`;
    if (!list.length) {
      body.replaceChildren(
        empty(
          term ? 'No matching patients' : 'No patients yet',
          term ? 'Try a name, patient ID, phone number or date of birth (YYYY-MM-DD).' : 'Use Register patient to add the first one.'
        )
      );
      return;
    }

    patientList = list;
    renderList();
  }

  function renderList() {
    const body = $('patients-body');
    const cols = view.columns.map((k) => COLUMN[k]);
    const sortCol = COLUMN[view.sort.key] || COLUMN.patient;
    const sorted = [...patientList].sort((a, b) => view.sort.dir * compare(sortCol.value(a), sortCol.value(b)) || a.id - b.id);
    const rows = sorted.map((p) =>
      kit.el(
        'tr',
        {
          onclick: () => openChart(p.id),
          oncontextmenu: (e) => openRowMenu(e, p),
          onkeydown: (e) => {
            if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) openRowMenu(e, p);
          },
        },
        cols.map((c, i) => {
          const td = kit.el('td', { 'data-label': c.label, class: i === 0 && c.key === 'patient' ? 'cell-name' : null });
          const content = c.cell(p);
          if (i === 0 && c.key !== 'patient') td.append(kit.el('button', { type: 'button', class: 'user-link', 'aria-label': `Open chart for ${fullName(p)}` }, content));
          else td.append(content);
          return td;
        })
      )
    );
    body.replaceChildren(
      kit.el(
        'section',
        { class: 'user-group' },
        kit.el(
          'div',
          { class: 'table-wrap' },
          kit.el(
            'table',
            { class: 'user-table' },
            kit.el('thead', null, kit.el('tr', null, cols.map(headerCell))),
            kit.el('tbody', null, rows)
          )
        )
      )
    );
  }

  const empty = (title, text) => kit.el('div', { class: 'empty' }, kit.el('strong', { text: title }), kit.el('span', { text }));

  /* ---------- Right-click menu on a patient row ---------- */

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

  function openRowMenu(e, p) {
    e.preventDefault();
    e.stopPropagation();
    closeRowMenu();
    const items = [
      { label: 'Open chart', run: () => openChart(p.id) },
      ...(helpers.hasPrivilege('PATIENTS_AUDIT') ? [{ label: 'Patient Audit logs', run: () => openAudit(p.id) }] : []),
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
      { class: 'context-menu', role: 'menu', 'aria-label': `Actions for ${fullName(p)}` },
      kit.el('div', { class: 'context-menu-title', text: `${p.lastName}, ${p.firstName} · ${p.patientId}` }),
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

    // At the pointer for a right-click; under the row for the keyboard menu key.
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

  /* ---------- Patient audit log ---------- */

  const AUDIT_TYPES = {
    REGISTERED: { label: 'Registered', tone: 'green' },
    UPDATED: { label: 'Updated', tone: 'amber' },
    DELETED: { label: 'Deleted', tone: 'rose' },
    HOSPITAL_LINKED: { label: 'Visit recorded', tone: 'teal' },
    VIEWED: { label: 'Viewed', tone: 'blue' },
    DOCUMENT_ADDED: { label: 'Document added', tone: 'violet' },
    DOCUMENT_VIEWED: { label: 'Document opened', tone: 'blue' },
    DOCUMENT_DELETED: { label: 'Document deleted', tone: 'rose' },
    AUDIT_VIEWED: { label: 'Audit log viewed', tone: 'slate' },
    RESULT_VIEWED: { label: 'Result opened', tone: 'blue' },
  };
  const AUDIT_FILTERS = [
    ['all', 'All activity', () => true],
    ['changes', 'Changes', (e) => ['REGISTERED', 'UPDATED', 'DELETED', 'HOSPITAL_LINKED'].includes(e.type)],
    ['views', 'Views', (e) => ['VIEWED', 'AUDIT_VIEWED', 'RESULT_VIEWED'].includes(e.type)],
    ['documents', 'Documents', (e) => e.type.startsWith('DOCUMENT_')],
  ];

  function changeTable(changes, registering) {
    // { utc } values are date-times stored in UTC, shown in the browser's time zone.
    const value = (v) =>
      v === null || v === '' ? kit.el('span', { class: 'muted', text: '(empty)' }) : v && typeof v === 'object' && v.utc ? helpers.formatDateTime(v.utc) : v;
    return kit.el(
      'table',
      { class: 'audit-changes' },
      kit.el('thead', null, kit.el('tr', null, ['Field', ...(registering ? ['Value'] : ['From', 'To'])].map((h) => kit.el('th', { scope: 'col', text: h })))),
      kit.el(
        'tbody',
        null,
        changes.map((c) =>
          kit.el(
            'tr',
            null,
            kit.el('th', { scope: 'row', text: c.field }),
            registering ? null : kit.el('td', { class: 'audit-from' }, value(c.from)),
            kit.el('td', { class: 'audit-to' }, value(c.to))
          )
        )
      )
    );
  }

  const PATIENT_SUMMARIES = { VIEWED: 'Opened the patient chart', AUDIT_VIEWED: 'Opened this audit log' };

  function auditEntry(e, types = AUDIT_TYPES, summaries = PATIENT_SUMMARIES, createdType = 'REGISTERED') {
    const t = types[e.type] || { label: e.type, tone: 'slate' };
    const summary = e.detail || (e.type === 'UPDATED' ? `${plural(e.changes.length, 'field')} changed` : summaries[e.type] || null);
    return kit.el(
      'li',
      { class: `audit-entry tone-${t.tone}` },
      kit.el('span', { class: 'audit-dot', 'aria-hidden': 'true' }),
      kit.el(
        'div',
        { class: 'audit-body' },
        kit.el(
          'div',
          { class: 'audit-head' },
          kit.el('span', { class: 'audit-type', text: t.label }),
          kit.el('time', { datetime: new Date(e.at).toISOString(), text: helpers.formatDateTime(e.at) })
        ),
        kit.el(
          'div',
          { class: 'audit-who' },
          'by ',
          kit.el('strong', { text: e.userName || (e.userId ? `User #${e.userId}` : 'System') }),
          e.hospitalName ? ` · ${e.hospitalName}` : null
        ),
        summary ? kit.el('div', { class: 'audit-detail', text: summary }) : null,
        e.changes.length ? changeTable(e.changes, e.type === createdType) : null
      )
    );
  }

  async function openAudit(id) {
    kit.showLoading('Patient Audit logs');
    let audit;
    try {
      ({ audit } = await getJson(`/api/patients/${encodeURIComponent(id)}/audit`));
    } catch (err) {
      if (err.message !== 'unauthenticated') kit.showLoadError(err.message);
      return;
    }
    if ($('form-drawer').hidden) return;
    showAuditTimeline({ title: 'Patient Audit logs', subtitle: `${audit.name} · ${audit.patientId}`, entries: audit.entries });
  }

  /** The audit drawer, shared by the patient and study audit logs. */
  function showAuditTimeline({ title, subtitle, entries, types = AUDIT_TYPES, filters = AUDIT_FILTERS, summaries = PATIENT_SUMMARIES, createdType = 'REGISTERED' }) {
    let filter = 'all';
    const list = kit.el('ol', { class: 'audit-timeline' });
    const count = kit.el('p', { class: 'audit-count', role: 'status' });
    const render = () => {
      const match = filters.find(([key]) => key === filter)[2];
      const shown = entries.filter(match);
      count.textContent = `${plural(shown.length, 'event')}, oldest first.`;
      list.replaceChildren(
        ...(shown.length ? shown.map((e) => auditEntry(e, types, summaries, createdType)) : [kit.el('li', { class: 'empty' }, kit.el('span', { text: 'Nothing of this kind has been recorded.' }))])
      );
    };
    const tabs = kit.el(
      'nav',
      { class: 'segmented priv-hospital-tabs', 'aria-label': 'Show' },
      filters.map(([key, label]) =>
        kit.el('button', {
          type: 'button',
          class: 'segment',
          'aria-current': key === filter ? 'page' : null,
          text: label,
          onclick: (ev) => {
            filter = key;
            for (const b of tabs.children) b.removeAttribute('aria-current');
            ev.currentTarget.setAttribute('aria-current', 'page');
            render();
          },
        })
      )
    );
    render();
    kit.open(title, subtitle, kit.el('div', { class: 'audit-view' }, tabs, count, list));
  }

  /* ---------- Patient form (register and edit) ---------- */

  const opt = (list, placeholder) => kit.select('', list, placeholder);
  const named = (control, name) => {
    control.setAttribute('name', name);
    return control;
  };

  /* ---------- Insurance policies (register and edit) ---------- */

  const POLICY_LEVELS = ['Primary', 'Secondary', 'Tertiary', 'Other'];
  const SUBSCRIBER_RELATIONSHIPS = ['Self', 'Spouse', 'Child', 'Parent', 'Other'];
  const CONTACT_RELATIONSHIPS = ['Self', 'Spouse', 'Child', 'Parent', 'Sibling', 'Grandparent', 'Guardian', 'Friend', 'Other'];

  /** Sets a control's value and tells the form, so unsaved-change tracking and the insurance JSON see it. */
  function setAuto(control, value) {
    if (control.value === value) return;
    control.value = value;
    control.dispatchEvent(new Event('input', { bubbles: true }));
  }

  /** patient field -> guarantor / emergency contact field suffix */
  const CONTACT_FROM_PATIENT = {
    prefix: 'Prefix', firstName: 'FirstName', middleName: 'MiddleName', lastName: 'LastName', suffix: 'Suffix', mobilePhone: 'Phone',
    email: 'Email', addressLine1: 'AddressLine1', city: 'City', stateProvince: 'StateProvince', postalCode: 'PostalCode', country: 'Country',
  };
  const SUBSCRIBER_FROM_PATIENT = {
    prefix: 'Prefix', firstName: 'FirstName', middleName: 'MiddleName', lastName: 'LastName', suffix: 'Suffix', addressLine1: 'AddressLine1',
    city: 'City', stateProvince: 'StateProvince', postalCode: 'PostalCode', country: 'Country',
  };

  const patientControl = (form, key) => form.querySelector(`[name="${key}"]`);

  /**
   * While the guarantor's or emergency contact's relationship is "Self" its fields mirror the patient's own details and
   * are locked. Choosing another relationship clears the copied values. `overwrite: false` only locks (an existing record).
   */
  function wireSelfContact(form, prefix) {
    const rel = patientControl(form, `${prefix}Relationship`);
    const pairs = Object.entries(CONTACT_FROM_PATIENT).map(([from, to]) => [from, patientControl(form, `${prefix}${to}`)]);
    const apply = (overwrite) => {
      const self = rel.value === 'Self';
      for (const [from, target] of pairs) {
        target.readOnly = self;
        if (self && overwrite) setAuto(target, patientControl(form, from)?.value ?? '');
      }
    };
    let wasSelf = rel.value === 'Self';
    rel.addEventListener('change', () => {
      const self = rel.value === 'Self';
      if (wasSelf && !self) pairs.forEach(([, target]) => setAuto(target, ''));
      wasSelf = self;
      apply(true);
    });
    form.addEventListener('input', (e) => {
      if (rel.value === 'Self' && e.target.name in CONTACT_FROM_PATIENT) apply(true);
    });
    apply(false);
  }
  const ONE_ACTIVE_LEVELS = ['Primary', 'Secondary', 'Tertiary'];

  /**
   * One card per insurance policy. The cards' values are kept in the hidden "insurances" field as JSON, which is what
   * the form compares and submits. A saved policy is never deleted: untick Active instead.
   *  policies: the patient's saved policies ([] when registering)
   *  insurers: companies that may be chosen ([{id, name, hospitalId, hospitalName}])
   *  hospitalIds(): hospitals whose companies are offered right now
   */
  function insuranceSection({ policies, insurers, hospitalIds, patientValue }) {
    const { el } = kit;
    const rows = [];
    const list = el('div', { class: 'ins-list' });
    const hidden = el('input', { type: 'hidden', name: 'insurances' });
    const error = el('div', { class: 'field-error', hidden: true });
    const addBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: '+ Add insurance' });
    const empty = el('p', { class: 'ins-empty', text: 'No insurance recorded. Add the patient\'s primary, secondary or tertiary insurance.' });
    const wrapper = el('div', { class: 'form-field wide', 'data-field': 'insurances' }, hidden, empty, list, el('div', { class: 'ins-actions' }, addBtn), error);

    const text = (maxlength, attrs = {}) => el('input', { type: 'text', autocomplete: 'off', maxlength, ...attrs });
    const labelled = (label, control, { required = false, wide = false } = {}) => {
      control.setAttribute('aria-label', label);
      return el('div', { class: `form-field${wide ? ' wide' : ''}` }, el('label', null, label, required ? el('span', { class: 'req', 'aria-hidden': 'true', text: ' *' }) : null), control);
    };

    /** A text box with the shared prefix / suffix / country suggestions; it has no name, so only the policy JSON carries it. */
    const suggest = (kind, maxlength) => {
      const box = kit.suggestInput('', kind, { maxlength: String(maxlength) });
      box.removeAttribute('name');
      return box;
    };

    let boxCount = 0;
    /** Type-to-search company box: a text input backed by a datalist; `value` is the chosen company id ('' if none). */
    function companyBox() {
      boxCount += 1;
      const listId = `ins-companies-${Date.now().toString(36)}-${boxCount}`;
      const input = el('input', { type: 'text', autocomplete: 'off', list: listId, maxlength: '150', 'aria-label': 'Insurance company' });
      const datalist = el('datalist', { id: listId });
      let choices = [];
      return {
        node: el('div', null, input, datalist),
        get value() {
          const typed = input.value.trim().toLowerCase();
          const hit = typed && choices.find((c) => c.label.toLowerCase() === typed);
          return hit ? String(hit.id) : '';
        },
        fill(selectedId, fallbackName) {
          const ids = hospitalIds();
          const options = insurers.filter((c) => ids.includes(c.hospitalId));
          const suffix = (c) => (ids.length > 1 ? ` (${c.hospitalName})` : '');
          choices = options.map((c) => ({ id: c.id, label: `${c.name}${suffix(c)}` }));
          // A saved policy keeps showing its company even when that company is no longer offered.
          if (selectedId && !choices.some((c) => c.id === selectedId) && fallbackName) choices.push({ id: selectedId, label: fallbackName });
          datalist.replaceChildren(...choices.map((c) => el('option', { value: c.label })));
          input.placeholder = !ids.length ? 'Choose a hospital first' : choices.length ? 'Type to search insurance companies' : 'No active insurance companies at this hospital';
          const keep = selectedId && choices.find((c) => c.id === selectedId);
          input.value = keep ? keep.label : '';
        },
      };
    }

    function serialize() {
      const value = JSON.stringify(
        rows.map((r) => {
          const c = r.ctl;
          return {
            id: r.id ?? undefined,
            version: r.version ?? undefined,
            insuranceCompanyId: c.company.value ? Number(c.company.value) : null,
            level: c.level.value,
            policyNumber: c.policyNumber.value,
            groupNumber: c.groupNumber.value,
            planName: c.planName.value,
            subscriberRelationship: c.relationship.value,
            subscriberPrefix: c.subscriberPrefix.value,
            subscriberFirstName: c.subscriberFirstName.value,
            subscriberMiddleName: c.subscriberMiddleName.value,
            subscriberLastName: c.subscriberLastName.value,
            subscriberSuffix: c.subscriberSuffix.value,
            subscriberAddressLine1: c.subscriberAddressLine1.value,
            subscriberCity: c.subscriberCity.value,
            subscriberStateProvince: c.subscriberStateProvince.value,
            subscriberPostalCode: c.subscriberPostalCode.value,
            subscriberCountry: c.subscriberCountry.value,
            subscriberBirthDate: c.subscriberBirthDate.value,
            effectiveDate: c.effectiveDate.value,
            expirationDate: c.expirationDate.value,
            isActive: c.isActive.checked,
            notes: c.notes.value,
          };
        })
      );
      if (hidden.value !== value) hidden.value = value;
      empty.hidden = rows.length > 0;
    }

    const notify = () => hidden.dispatchEvent(new Event('input', { bubbles: true }));

    function addCard(p = {}) {
      const ctl = {
        level: el('select', null, POLICY_LEVELS.map((l) => el('option', { value: l, text: l }))),
        company: companyBox(),
        policyNumber: text(50),
        groupNumber: text(50),
        planName: text(100),
        relationship: el('select', null, SUBSCRIBER_RELATIONSHIPS.map((r) => el('option', { value: r, text: r }))),
        subscriberPrefix: suggest('prefix', 20),
        subscriberFirstName: text(100),
        subscriberMiddleName: text(100),
        subscriberLastName: text(100),
        subscriberSuffix: suggest('suffix', 20),
        subscriberAddressLine1: text(200),
        subscriberCity: text(100),
        subscriberStateProvince: text(100),
        subscriberPostalCode: text(20),
        subscriberCountry: suggest('country', 100),
        subscriberBirthDate: el('input', { type: 'date', min: '1900-01-01', max: new Date().toISOString().slice(0, 10) }),
        effectiveDate: el('input', { type: 'date', min: '1900-01-01' }),
        expirationDate: el('input', { type: 'date', min: '1900-01-01' }),
        isActive: el('input', { type: 'checkbox' }),
        notes: el('textarea', { rows: '2', maxlength: '500' }),
      };
      ctl.level.value = p.level || 'Primary';
      ctl.company.fill(p.insuranceCompanyId, p.companyName);
      ctl.policyNumber.value = p.policyNumber || '';
      ctl.groupNumber.value = p.groupNumber || '';
      ctl.planName.value = p.planName || '';
      ctl.relationship.value = p.subscriberRelationship || 'Self';
      ctl.subscriberPrefix.value = p.subscriberPrefix || '';
      ctl.subscriberFirstName.value = p.subscriberFirstName || '';
      ctl.subscriberMiddleName.value = p.subscriberMiddleName || '';
      ctl.subscriberLastName.value = p.subscriberLastName || '';
      ctl.subscriberSuffix.value = p.subscriberSuffix || '';
      ctl.subscriberAddressLine1.value = p.subscriberAddressLine1 || '';
      ctl.subscriberCity.value = p.subscriberCity || '';
      ctl.subscriberStateProvince.value = p.subscriberStateProvince || '';
      ctl.subscriberPostalCode.value = p.subscriberPostalCode || '';
      ctl.subscriberCountry.value = p.subscriberCountry || '';
      ctl.subscriberBirthDate.value = p.subscriberBirthDate || '';
      ctl.effectiveDate.value = p.effectiveDate || '';
      ctl.expirationDate.value = p.expirationDate || '';
      ctl.isActive.checked = p.isActive !== false;
      ctl.notes.value = p.notes || '';

      const row = { id: p.id ?? null, version: p.version ?? null, ctl };
      const selfPairs = [
        ...Object.entries(SUBSCRIBER_FROM_PATIENT).map(([from, to]) => [from, ctl[`subscriber${to}`]]),
        ['dateOfBirth', ctl.subscriberBirthDate],
      ];
      let wasSelf = ctl.relationship.value === 'Self';
      row.applySelf = (overwrite) => {
        const self = ctl.relationship.value === 'Self';
        for (const [from, target] of selfPairs) {
          target.readOnly = self;
          if (self && overwrite && patientValue) setAuto(target, patientValue(from) ?? '');
        }
      };
      ctl.relationship.addEventListener('change', () => {
        const self = ctl.relationship.value === 'Self';
        if (wasSelf && !self) selfPairs.forEach(([, target]) => setAuto(target, ''));
        wasSelf = self;
        row.applySelf(true);
      });
      const title = el('strong', { class: 'ins-title' });
      const retitle = () => {
        title.textContent = `${ctl.level.value} insurance${ctl.isActive.checked ? '' : ' (inactive)'}`;
        row.node.classList.toggle('inactive', !ctl.isActive.checked);
      };
      const removeBtn = row.id === null
        ? el('button', {
            type: 'button', class: 'btn btn-ghost btn-sm', text: 'Remove',
            onclick: () => {
              rows.splice(rows.indexOf(row), 1);
              row.node.remove();
              serialize();
              notify();
            },
          })
        : null;
      row.node = el(
        'div',
        { class: 'ins-card' },
        el('div', { class: 'ins-head' }, title, el('label', { class: 'check-row ins-active' }, ctl.isActive, el('span', { text: 'Active' })), removeBtn),
        el(
          'div',
          { class: 'form-grid' },
          labelled('Level', ctl.level, { required: true }),
          labelled('Insurance company', ctl.company.node, { required: true }),
          labelled('Policy number', ctl.policyNumber, { required: true }),
          labelled('Group number', ctl.groupNumber),
          labelled('Plan name', ctl.planName),
          labelled('Subscriber relationship', ctl.relationship),
          labelled('Subscriber prefix', ctl.subscriberPrefix),
          labelled('Subscriber first name', ctl.subscriberFirstName),
          labelled('Subscriber middle name', ctl.subscriberMiddleName),
          labelled('Subscriber last name', ctl.subscriberLastName),
          labelled('Subscriber suffix', ctl.subscriberSuffix),
          labelled('Subscriber date of birth', ctl.subscriberBirthDate),
          labelled('Subscriber address', ctl.subscriberAddressLine1, { wide: true }),
          labelled('Subscriber city', ctl.subscriberCity),
          labelled('Subscriber state / province', ctl.subscriberStateProvince),
          labelled('Subscriber postal code', ctl.subscriberPostalCode),
          labelled('Subscriber country', ctl.subscriberCountry),
          labelled('Effective date', ctl.effectiveDate),
          labelled('Expiration date', ctl.expirationDate),
          labelled('Notes', ctl.notes, { wide: true })
        )
      );
      rows.push(row);
      list.append(row.node);
      retitle();
      row.applySelf(p.id === undefined);
      row.node.addEventListener('input', retitle);
      row.node.addEventListener('change', retitle);
    }

    // The container sees every inner edit before the form does, so the hidden value is current when the form compares it.
    wrapper.addEventListener('input', (e) => {
      if (e.target !== hidden) serialize();
      wrapper.classList.remove('invalid');
      error.hidden = true;
    });
    wrapper.addEventListener('change', (e) => {
      if (e.target !== hidden) serialize();
    });

    addBtn.addEventListener('click', () => {
      const taken = new Set(rows.filter((r) => r.ctl.isActive.checked).map((r) => r.ctl.level.value));
      addCard({ level: ONE_ACTIVE_LEVELS.find((l) => !taken.has(l)) || 'Other' });
      serialize();
      notify();
      list.lastElementChild.querySelector('select')?.focus();
    });

    policies.forEach(addCard);
    serialize();

    const section = el('fieldset', { class: 'form-section' }, el('legend', { text: 'Insurance' }), el('div', { class: 'form-grid' }, wrapper));
    return {
      section,
      /** Policies whose subscriber is the patient follow the patient's own details. */
      syncSelf() {
        rows.forEach((r) => r.applySelf(true));
        serialize();
      },
      /** Company lists follow the hospital chosen on the register form. */
      refreshCompanies() {
        rows.forEach((r) => r.ctl.company.fill(Number(r.ctl.company.value) || null, null));
        serialize();
      },
      /** { insurances: message } for the first card that is missing something the server requires. */
      validate() {
        for (let i = 0; i < rows.length; i += 1) {
          const c = rows[i].ctl;
          if (!c.company.value) return { insurances: `Insurance ${i + 1}: choose an insurance company.` };
          if (!c.policyNumber.value.trim()) return { insurances: `Insurance ${i + 1}: policy number is required.` };
          if (c.effectiveDate.value && c.expirationDate.value && c.expirationDate.value < c.effectiveDate.value) {
            return { insurances: `Insurance ${i + 1}: expiration date cannot be before the effective date.` };
          }
        }
        const seen = new Set();
        for (const r of rows) {
          const level = r.ctl.level.value;
          if (!r.ctl.isActive.checked || !ONE_ACTIVE_LEVELS.includes(level)) continue;
          if (seen.has(level)) return { insurances: `Only one active ${level.toLowerCase()} insurance is allowed. Make the other one inactive or change its level.` };
          seen.add(level);
        }
        return {};
      },
    };
  }

  /** The form posts `insurances` as the hidden field's JSON text; the API takes the array. */
  const withInsurances = (values) => (typeof values.insurances === 'string' ? { ...values, insurances: JSON.parse(values.insurances) } : values);

  function interpreterBox() {
    return kit.el(
      'div',
      { class: 'form-field wide', 'data-field': 'interpreterRequired' },
      kit.el(
        'label',
        { class: 'check-row' },
        kit.el('input', { type: 'checkbox', name: 'interpreterRequired' }),
        kit.el('span', null, kit.el('strong', { text: 'Interpreter required' }), kit.el('span', { text: 'Book an interpreter for visits.' }))
      ),
      kit.el('div', { class: 'field-error', hidden: true })
    );
  }

  /** Sections shared by Register and Edit. Add a field here plus its column/rule on the server. */
  function patientSections(L) {
    const { field, input, suggestInput, group } = kit;
    return [
      group(
        'Demographics',
        field('Prefix', suggestInput('prefix', 'prefix', { maxlength: '20', placeholder: 'e.g. Mr.' })),
        field('First name', input('firstName', { maxlength: '100' }), { required: true }),
        field('Middle name', input('middleName', { maxlength: '100' })),
        field('Last name', input('lastName', { maxlength: '100' }), { required: true }),
        field('Suffix', suggestInput('suffix', 'suffix', { maxlength: '20', placeholder: 'e.g. Jr.' })),
        field('Date of birth', input('dateOfBirth', { type: 'date', min: '1900-01-01', max: new Date().toISOString().slice(0, 10) })),
        field('Sex', named(opt(L.sexes, 'Not specified'), 'sex')),
        field('Marital status', named(opt(L.maritalStatuses, 'Not specified'), 'maritalStatus')),
        field('Race', input('race', { maxlength: '60' })),
        field('Ethnicity', input('ethnicity', { maxlength: '60' }))
      ),
      group('Language', field('Preferred language', input('preferredLanguage', { maxlength: '40' })), interpreterBox()),
      group(
        'Contact details',
        field('Mobile phone', input('mobilePhone', { type: 'tel', maxlength: '30' })),
        field('Home phone', input('homePhone', { type: 'tel', maxlength: '30' })),
        field('Work phone', input('workPhone', { type: 'tel', maxlength: '30' })),
        field('Email', input('email', { type: 'email', maxlength: '256' }))
      ),
      group(
        'Address',
        field('Address line 1', input('addressLine1', { maxlength: '200' }), { wide: true }),
        field('Address line 2', input('addressLine2', { maxlength: '200' }), { wide: true }),
        field('City', input('city', { maxlength: '100' })),
        field('State / Province', input('stateProvince', { maxlength: '100' })),
        field('Postal code', input('postalCode', { maxlength: '20' })),
        field('Country', suggestInput('country', 'country', { maxlength: '100' }))
      ),
      group(
        'Guarantor',
        field('Prefix', suggestInput('guarantorPrefix', 'prefix', { maxlength: '20', placeholder: 'e.g. Mr.' })),
        field('First name', input('guarantorFirstName', { maxlength: '100' })),
        field('Middle name', input('guarantorMiddleName', { maxlength: '100' })),
        field('Last name', input('guarantorLastName', { maxlength: '100' })),
        field('Suffix', suggestInput('guarantorSuffix', 'suffix', { maxlength: '20', placeholder: 'e.g. Jr.' })),
        field('Relationship to patient', named(opt(CONTACT_RELATIONSHIPS, 'Select relationship'), 'guarantorRelationship')),
        field('Phone', input('guarantorPhone', { type: 'tel', maxlength: '30' })),
        field('Email', input('guarantorEmail', { type: 'email', maxlength: '256' })),
        field('Address', input('guarantorAddressLine1', { maxlength: '200' }), { wide: true }),
        field('City', input('guarantorCity', { maxlength: '100' })),
        field('State / Province', input('guarantorStateProvince', { maxlength: '100' })),
        field('Postal code', input('guarantorPostalCode', { maxlength: '20' })),
        field('Country', suggestInput('guarantorCountry', 'country', { maxlength: '100' }))
      ),
      group(
        'Emergency contact',
        field('Prefix', suggestInput('emergencyContactPrefix', 'prefix', { maxlength: '20', placeholder: 'e.g. Mr.' })),
        field('First name', input('emergencyContactFirstName', { maxlength: '100' })),
        field('Middle name', input('emergencyContactMiddleName', { maxlength: '100' })),
        field('Last name', input('emergencyContactLastName', { maxlength: '100' })),
        field('Suffix', suggestInput('emergencyContactSuffix', 'suffix', { maxlength: '20', placeholder: 'e.g. Jr.' })),
        field('Relationship', named(opt(CONTACT_RELATIONSHIPS, 'Select relationship'), 'emergencyContactRelationship')),
        field('Phone', input('emergencyContactPhone', { type: 'tel', maxlength: '30' })),
        field('Email', input('emergencyContactEmail', { type: 'email', maxlength: '256' })),
        field('Address', input('emergencyContactAddressLine1', { maxlength: '200' }), { wide: true }),
        field('City', input('emergencyContactCity', { maxlength: '100' })),
        field('State / Province', input('emergencyContactStateProvince', { maxlength: '100' })),
        field('Postal code', input('emergencyContactPostalCode', { maxlength: '20' })),
        field('Country', suggestInput('emergencyContactCountry', 'country', { maxlength: '100' }))
      ),
      group(
        'Patient notes',
        field('Notes', kit.el('textarea', { name: 'patientNotes', rows: '5', maxlength: '4000' }), {
          wide: true,
          hint: 'Allergies, alerts and anything staff should know. Visible to everyone who can open this patient.',
        })
      ),
    ];
  }

  async function openRegister() {
    let L;
    let hospitals;
    let insurers;
    try {
      [L, { hospitals }, { insurers }] = await Promise.all([loadLookups(), getJson('/api/patients/hospitals'), getJson('/api/patients/insurers')]);
    } catch (err) {
      if (err.message !== 'unauthenticated') helpers.toast(err.message);
      return;
    }
    if (!hospitals.length) {
      helpers.toast('You cannot register patients at any hospital.');
      return;
    }
    const hospitalSelect = named(kit.select('', hospitals.map((h) => ({ value: String(h.id), label: `${h.name} (issuer ${h.issuerOfPatientId})` })), 'Choose a hospital'), 'hospitalId');
    if (hospitals.length === 1) hospitalSelect.value = String(hospitals[0].id);
    const filter = $('patient-hospital-filter').value;
    if (filter && hospitals.some((h) => String(h.id) === filter)) hospitalSelect.value = filter;

    let form;
    const insurance = insuranceSection({
      policies: [],
      insurers,
      hospitalIds: () => (hospitalSelect.value ? [Number(hospitalSelect.value)] : []),
      patientValue: (key) => patientControl(form, key)?.value,
    });
    hospitalSelect.addEventListener('change', insurance.refreshCompanies);

    form = kit.formShell(
      'Register patient',
      {},
      kit.group(
        'Registration',
        kit.field('Hospital', hospitalSelect, {
          required: true,
          wide: true,
          hint: "The patient ID is created from this hospital's Issuer of Patient ID, e.g. MAIN42.",
        })
      ),
      ...patientSections(L),
      insurance.section
    );
    wireSelfContact(form, 'guarantor');
    wireSelfContact(form, 'emergencyContact');
    form.addEventListener('input', (e) => {
      if (e.target.name in SUBSCRIBER_FROM_PATIENT || e.target.name === 'dateOfBirth') insurance.syncSelf();
    });
    kit.open('Register patient', 'Fields marked * are required.', form);
    kit.wireForm(form, {
      mode: 'create',
      submitLabel: 'Register patient',
      validate: insurance.validate,
      submit: (values) => kit.sendJson('POST', '/api/patients', { ...withInsurances(values), hospitalId: Number(values.hospitalId) }),
      onSuccess: ({ patient }) => {
        helpers.toast(`${patient.name} was registered as ${patient.patientId}.`);
        showList();
        openChart(patient.id);
      },
    });
  }

  /* ---------- Patient chart ---------- */

  async function openChart(id, tab = 'details') {
    kit.showLoading('Patient chart');
    let patient;
    let L;
    try {
      [{ patient }, L] = await Promise.all([getJson(`/api/patients/${encodeURIComponent(id)}`), loadLookups()]);
    } catch (err) {
      if (err.message !== 'unauthenticated') kit.showLoadError(err.message);
      return;
    }
    if ($('form-drawer').hidden) return;

    const perms = patient.permissions;
    const f = patient.fields;
    const name = [f.prefix, f.firstName, f.middleName, f.lastName, f.suffix].filter(Boolean).join(' ');
    const subtitle = [patient.patientId, f.dateOfBirth ? formatDob(f.dateOfBirth) : null, f.sex].filter(Boolean).join(' · ');

    const tabs = kit.el(
      'nav',
      { class: 'segmented priv-hospital-tabs chart-tabs', 'aria-label': 'Chart sections' },
      [
        ['details', 'Details'],
        ...(perms.viewDocuments ? [['documents', 'Documents']] : []),
      ].map(([key, label]) =>
        kit.el('button', {
          type: 'button',
          class: 'segment',
          'aria-current': key === tab ? 'page' : null,
          text: label,
          onclick: async () => {
            if (key === tab) return;
            if (kit.isDirty()) {
              const ok = await kit.confirmDialog({ title: 'Discard unsaved changes?', message: 'Switching sections discards the changes you made.', confirmLabel: 'Discard and switch' });
              if (!ok) return;
            }
            openChart(id, key);
          },
        })
      )
    );

    const banner = kit.el(
      'div',
      { class: 'chart-banner' },
      kit.el('div', null, kit.el('span', { class: 'chart-id', text: patient.patientId }), kit.el('span', { class: 'chart-issuer', text: `Issuer ${patient.issuerOfPatientId}` })),
      kit.el(
        'div',
        { class: 'chart-hospitals' },
        patient.hospitals.map((h) => kit.el('span', { class: 'pill', text: h.hospitalName })),
        patient.hiddenHospitalCount ? kit.el('span', { class: 'pill muted-pill', text: `+${patient.hiddenHospitalCount} other` }) : null
      ),
      f.patientNotes ? kit.el('div', { class: 'chart-alert', text: f.patientNotes }) : null
    );

    if (tab === 'documents') return renderDocuments(patient, L, { tabs, banner, name, subtitle });

    const del = perms.delete
      ? {
          allowed: true,
          onClick: async () => {
            const ok = await kit.confirmDialog({
              title: `Delete ${name}?`,
              message: `Patient ${patient.patientId} and all of their documents will be removed permanently. This cannot be undone.`,
              details: ['The document files are deleted from the server.', 'An ADT^A23 (delete patient) event is written to EVENT_QUEUE.'],
              confirmLabel: 'Delete patient',
            });
            if (!ok) return;
            try {
              const res = await helpers.api(`/api/patients/${encodeURIComponent(patient.id)}?version=${encodeURIComponent(patient.version)}`, { method: 'DELETE' });
              const body = await res.json().catch(() => ({}));
              if (!res.ok) throw new Error(body.error?.message || 'Could not delete this patient.');
              kit.open('Patient deleted', '', kit.el('div'));
              $('form-drawer-close').click();
              helpers.toast(`Patient ${patient.patientId} was deleted.`);
              showList();
            } catch (err) {
              if (err.message !== 'unauthenticated') helpers.toast(err.message);
            }
          },
        }
      : null;

    let insurers = [];
    if (perms.edit) {
      try {
        ({ insurers } = await getJson('/api/patients/insurers'));
      } catch (err) {
        if (err.message !== 'unauthenticated') helpers.toast(err.message);
        return;
      }
      if ($('form-drawer').hidden) return;
    }
    const patientHospitalIds = patient.hospitals.map((h) => h.hospitalId);
    let form;
    const insurance = insuranceSection({
      policies: patient.insurances || [],
      insurers,
      hospitalIds: () => patientHospitalIds,
      patientValue: (key) => patientControl(form, key)?.value,
    });

    form = kit.formShell(
      'Update',
      { edit: true, del },
      tabs,
      banner,
      ...patientSections(L),
      insurance.section,
      visitSection(patient),
      kit.readOnlyGroup('Record', [
        ['Internal patient ID', String(patient.id)],
        ['Registered', helpers.formatDateTime(patient.meta.createdAt)],
        ['Last updated', helpers.formatDateTime(patient.meta.updatedAt)],
        ['Updated by', patient.meta.updatedBy],
      ])
    );
    kit.fillValues(form, f);
    wireSelfContact(form, 'guarantor');
    wireSelfContact(form, 'emergencyContact');
    form.addEventListener('input', (e) => {
      if (e.target.name in SUBSCRIBER_FROM_PATIENT || e.target.name === 'dateOfBirth') insurance.syncSelf();
    });
    if (!perms.edit) kit.makeReadOnly(form, 'You can view this patient but not change their details.');
    kit.open(name, subtitle, form);
    kit.wireForm(form, {
      mode: 'edit',
      submitLabel: 'Update',
      validate: insurance.validate,
      submit: (changes) => kit.sendJson('PUT', `/api/patients/${encodeURIComponent(patient.id)}`, { version: patient.version, changes: withInsurances(changes) }),
      onSuccess: (result) => {
        if (!result.unchanged) helpers.toast(`${name} was updated.`);
        showList();
      },
    });
  }

  /** "Record a visit at another hospital": makes the patient visible to that hospital's staff. */
  function visitSection(patient) {
    const options = (helpers.registrationHospitals || []).filter((h) => !patient.hospitals.some((x) => x.hospitalId === h.id));
    // Opened from the dashboard before the Patients screen has loaded the list: fetch it, then redraw.
    if (!helpers.registrationHospitals) {
      getJson('/api/patients/hospitals').then(({ hospitals }) => {
        helpers.registrationHospitals = hospitals;
      }).catch(() => {});
    }
    if (!patient.permissions.edit || !options.length) return null;
    const sel = kit.select('', options.map((h) => ({ value: String(h.id), label: h.name })), 'Choose a hospital');
    sel.setAttribute('aria-label', 'Hospital visited');
    sel.addEventListener('input', (e) => e.stopPropagation());
    sel.addEventListener('change', (e) => e.stopPropagation());
    const btn = kit.el('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: 'Record visit' });
    btn.addEventListener('click', async () => {
      if (!sel.value) return sel.focus();
      try {
        await kit.sendJson('POST', `/api/patients/${encodeURIComponent(patient.id)}/hospitals`, { hospitalId: Number(sel.value) });
        helpers.toast('The visit was recorded; staff at that hospital can now see this patient.');
        openChart(patient.id);
      } catch (err) {
        if (err.message !== 'unauthenticated') helpers.toast(err.message);
      }
    });
    return kit.el(
      'fieldset',
      { class: 'form-section' },
      kit.el('legend', { text: 'Visits' }),
      kit.el(
        'div',
        { class: 'form-grid' },
        kit.el(
          'div',
          { class: 'password-row wide' },
          kit.el('div', null, kit.el('strong', { text: 'Seen at another hospital?' }), kit.el('span', { text: 'Record the visit so that hospital\'s staff can open this patient.' })),
          kit.el('div', { class: 'input-row' }, sel, btn)
        )
      )
    );
  }

  /* ---------- Documents ---------- */

  async function renderDocuments(patient, L, { tabs, banner, name, subtitle }) {
    let docs;
    try {
      docs = (await getJson(`/api/patients/${encodeURIComponent(patient.id)}/documents`)).documents;
    } catch (err) {
      if (err.message !== 'unauthenticated') kit.showLoadError(err.message);
      return;
    }
    const perms = patient.permissions;

    const list = docs.length
      ? kit.el(
          'ul',
          { class: 'doc-list' },
          docs.map((d) => {
            const url = `/api/patients/${patient.id}/documents/${d.id}/file`;
            const view = kit.el('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: 'View' });
            view.addEventListener('click', () => kit.viewDocument({ title: d.title, url, mimeType: d.mimeType }));
            const download = kit.el('a', { class: 'btn btn-ghost btn-sm', href: `${url}?download=1`, text: 'Download' });
            const remove = perms.deleteDocuments ? kit.el('button', { type: 'button', class: 'btn btn-danger-ghost btn-sm', text: 'Delete' }) : null;
            remove?.addEventListener('click', async () => {
              const ok = await kit.confirmDialog({ title: `Delete "${d.title}"?`, message: 'The document and its file on the server are removed permanently.', confirmLabel: 'Delete document' });
              if (!ok) return;
              try {
                const res = await helpers.api(`/api/patients/${patient.id}/documents/${d.id}`, { method: 'DELETE' });
                if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error?.message || 'Could not delete the document.');
                helpers.toast(`"${d.title}" was deleted.`);
                openChart(patient.id, 'documents');
                showList();
              } catch (err) {
                if (err.message !== 'unauthenticated') helpers.toast(err.message);
              }
            });
            return kit.el(
              'li',
              { class: 'doc-item' },
              kit.el('span', { class: `doc-icon ${d.mimeType === 'application/pdf' ? 'pdf' : 'img'}`, text: d.mimeType === 'application/pdf' ? 'PDF' : 'IMG' }),
              kit.el(
                'div',
                { class: 'doc-meta' },
                kit.el('strong', { text: d.title }),
                kit.el('span', { text: [d.type, formatSize(d.sizeBytes), d.hospitalName, `${helpers.formatDateTime(d.uploadedAt)}${d.uploadedBy ? ` by ${d.uploadedBy}` : ''}`].filter(Boolean).join(' · ') })
              ),
              kit.el('div', { class: 'doc-actions' }, view, download, remove)
            );
          })
        )
      : kit.el('p', { class: 'muted', text: 'No documents in this chart yet.' });

    const shell = kit.el(
      'div',
      { class: 'entity-form chart-docs' },
      tabs,
      banner,
      perms.addDocuments ? uploadForm(patient, L) : null,
      kit.el('section', { class: 'detail-section' }, kit.el('h3', { text: `Documents (${docs.length})` }), list)
    );
    kit.open(name, subtitle, shell);
  }

  /** Upload or scan: "Scan with camera" uses the device camera on phones/tablets; scanners save a PDF or image to upload. */
  function uploadForm(patient, L) {
    const { el, field, select } = kit;
    const fileInput = el('input', { type: 'file', name: 'file', accept: 'application/pdf,image/jpeg,image/png,image/tiff' });
    const camInput = el('input', { type: 'file', accept: 'image/*', capture: 'environment', class: 'sr-only', tabindex: '-1' });
    const camBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: 'Scan with camera' });
    camBtn.addEventListener('click', () => camInput.click());
    camInput.addEventListener('change', () => {
      if (!camInput.files.length) return;
      const dt = new DataTransfer();
      dt.items.add(camInput.files[0]);
      fileInput.files = dt.files;
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const title = el('input', { name: 'title', type: 'text', maxlength: '200', autocomplete: 'off' });
    const type = select('type', L.documentTypes, 'Choose a type');
    const hospitals = patient.hospitals.filter((h) => helpers.hasPrivilegeAt('DOCUMENTS_ADD', h.hospitalId));
    const hospital = select('hospitalId', hospitals.map((h) => ({ value: String(h.hospitalId), label: h.hospitalName })), 'Choose a hospital');
    if (hospitals.length === 1) hospital.value = String(hospitals[0].hospitalId);
    fileInput.addEventListener('change', () => {
      const file = fileInput.files[0];
      if (file && !title.value.trim()) title.value = file.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').slice(0, 200);
    });

    const status = el('span', { class: 'form-status' });
    const submit = el('button', { type: 'submit', class: 'btn btn-primary btn-sm', text: 'Add to chart' });
    const alert = el('div', { class: 'alert form-alert', role: 'alert', hidden: true }, el('span'));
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
          field('File', fileInput, { required: true, wide: true, wrapper: el('div', { class: 'input-row' }, fileInput, camBtn, camInput), hint: `PDF, JPEG, PNG or TIFF, up to ${L.maxFileMb} MB. Scanners: save the scan as PDF and choose it here.` }),
          field('Title', title, { required: true, wide: true }),
          field('Type', type, { required: true }),
          field('Hospital', hospital, { required: true })
        )
      ),
      el('div', { class: 'upload-actions' }, status, submit)
    );
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      alert.hidden = true;
      form.querySelectorAll('.form-field.invalid').forEach((x) => x.classList.remove('invalid'));
      form.querySelectorAll('.field-error').forEach((x) => (x.hidden = true));
      const showErrors = (fields, message) => {
        alert.querySelector('span').textContent = message;
        alert.hidden = false;
        for (const [k, msg] of Object.entries(fields || {})) {
          const wrap = form.querySelector(`.form-field[data-field="${k}"]`);
          if (!wrap) continue;
          wrap.classList.add('invalid');
          const err = wrap.querySelector('.field-error');
          err.textContent = msg;
          err.hidden = false;
        }
      };
      const missing = {};
      if (!fileInput.files.length) missing.file = 'Choose a file or scan a document.';
      if (!title.value.trim()) missing.title = 'Give the document a title.';
      if (!type.value) missing.type = 'Choose a document type.';
      if (!hospital.value) missing.hospitalId = 'Choose the hospital.';
      if (Object.keys(missing).length) return showErrors(missing, 'Please fill in the required fields.');
      if (fileInput.files[0].size > L.maxFileMb * 1048576) return showErrors({ file: `The file is larger than ${L.maxFileMb} MB.` }, 'Please choose a smaller file.');

      const data = new FormData();
      data.append('title', title.value.trim());
      data.append('type', type.value);
      data.append('hospitalId', hospital.value);
      data.append('file', fileInput.files[0]);
      submit.disabled = true;
      status.textContent = 'Uploading…';
      try {
        const res = await helpers.api(`/api/patients/${encodeURIComponent(patient.id)}/documents`, { method: 'POST', body: data });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) {
          submit.disabled = false;
          status.textContent = '';
          return showErrors(body.error?.fields, body.error?.message || 'The upload failed.');
        }
        helpers.toast(`"${body.document.title}" was added to the chart.`);
        openChart(patient.id, 'documents');
        showList();
      } catch (err) {
        submit.disabled = false;
        status.textContent = '';
        if (err.message !== 'unauthenticated') showErrors({}, 'The upload failed. Check the connection and try again.');
      }
    });
    return form;
  }

  /* ---------- Public API ---------- */

  async function show() {
    try {
      const { hospitals } = await getJson('/api/patients/hospitals');
      helpers.registrationHospitals = hospitals;
      $('register-patient').hidden = !hospitals.length;
    } catch {
      $('register-patient').hidden = true;
    }
    await loadFilter();
    await showList();
    if (pendingChart) {
      const id = pendingChart;
      pendingChart = null;
      openChart(id);
    }
  }

  async function loadFilter() {
    const sel = $('patient-hospital-filter');
    if (sel.dataset.loaded) return;
    try {
      const { hospitals } = await getJson('/api/patients/hospitals?for=view');
      sel.replaceChildren(kit.el('option', { value: '', text: 'All my hospitals' }), ...hospitals.map((h) => kit.el('option', { value: String(h.id), text: h.name })));
      sel.hidden = hospitals.length < 2;
      sel.dataset.loaded = '1';
    } catch {
      sel.hidden = true;
    }
  }

  function init(deps) {
    helpers = deps;
    kit = window.HScaleForms.kit;
    loadView();
    $('patient-search').addEventListener('input', () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(showList, 300);
    });
    $('patient-hospital-filter').addEventListener('change', showList);
    $('patient-columns').addEventListener('click', openColumns);
    $('register-patient').addEventListener('click', openRegister);
  }

  /** Opens the Patients screen with a search already filled in (used by the dashboard). */
  function searchFor(term) {
    $('patient-search').value = term;
    if (window.location.hash === '#/patients') showList();
    else window.location.hash = '#/patients';
  }

  /**
   * Goes to the Patients screen and then opens a chart. Navigation closes open panels, so the chart is opened
   * by show() once the screen has loaded rather than straight away.
   */
  let pendingChart = null;
  function openAfterNavigate(id) {
    if (window.location.hash === '#/patients') return openChart(id);
    pendingChart = id;
    window.location.hash = '#/patients';
  }

  window.HScalePatients = { init, show, openChart, openAudit, showAuditTimeline, openAfterNavigate, register: openRegister, searchFor };
})();
