(function () {
  'use strict';

  /**
   * A hospital's procedure codes, diagnosis codes and insurance companies: one searchable table per list,
   * with add, edit and delete in the side drawer. Each list is described once in LISTS.
   */

  const $ = (id) => document.getElementById(id);
  let helpers = null;
  let kit = null;
  let lookups = null;
  let modalities = null;
  let seq = 0;
  // The list on screen: { kind, hospital, entries, canEdit, sort }.
  let shown = null;

  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const money = new Intl.NumberFormat(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const yesNo = (v) => (v ? 'Yes' : 'No');
  const badge = (text, tone) => kit.el('span', { class: `badge ${tone}`, text });
  const activeBadge = (e) => (e.isActive ? badge('Active', 'ok') : badge('Inactive', 'muted'));
  const codeCell = (e) => kit.el('span', { class: 'catalog-code', text: e.code });

  const check = (name, title, text, checked) =>
    kit.el(
      'div',
      { class: 'form-field wide', 'data-field': name },
      kit.el('label', { class: 'check-row' }, kit.el('input', { type: 'checkbox', name, checked }), kit.el('span', null, kit.el('strong', { text: title }), kit.el('span', { text }))),
      kit.el('div', { class: 'field-error', hidden: true })
    );
  const text = (name, attrs = {}) => kit.el('input', { name, type: 'text', autocomplete: 'off', ...attrs });
  const numberInput = (name, attrs = {}) => kit.el('input', { name, type: 'text', inputmode: 'decimal', autocomplete: 'off', ...attrs });
  const choices = (name, options, placeholder) => {
    const s = kit.select(name, options, placeholder);
    s.setAttribute('name', name);
    return s;
  };

  const LISTS = {
    procedures: {
      kind: 'procedure-codes',
      tab: 'procedures',
      noun: 'procedure code',
      title: 'Procedure Codes',
      editPrivilege: 'Can edit procedure codes',
      intro: 'CPT and HCPCS codes for the procedures this hospital performs and bills, with its standard fee.',
      searchFields: ['code', 'description', 'bodyPart', 'modalityCode', 'codeSystem'],
      filter: { field: 'modalityCode', label: 'All modalities', options: () => modalities.map((m) => ({ value: m.code, label: `${m.code} · ${m.name}` })) },
      columns: [
        { label: 'Code', sort: 'code', cell: codeCell },
        { label: 'System', sort: 'codeSystem', cell: (e) => e.codeSystem },
        { label: 'Description', sort: 'description', cell: (e) => e.description, wide: true },
        { label: 'Modality', sort: 'modalityCode', cell: (e) => e.modalityCode || '—' },
        { label: 'Body part', sort: 'bodyPart', cell: (e) => e.bodyPart || '—' },
        { label: 'Fee', sort: 'standardFee', numeric: true, cell: (e) => (e.standardFee === null ? '—' : money.format(e.standardFee)) },
        { label: 'Status', sort: 'isActive', cell: activeBadge },
      ],
      form: () => [
        kit.group(
          'Procedure',
          kit.field('Code', text('code', { maxlength: '10', spellcheck: 'false', class: 'mono' }), { required: true, hint: 'e.g. 71046 (CPT) or Q9967 (HCPCS)' }),
          kit.field('Code system', choices('codeSystem', lookups.procedureSystems, 'Choose'), { required: true }),
          kit.field('Description', text('description', { maxlength: '300' }), { required: true, wide: true }),
          kit.field('Modality', choices('modalityCode', modalities.map((m) => ({ value: m.code, label: `${m.code} · ${m.name}` })), 'None (not an imaging procedure)')),
          kit.field('Body part', text('bodyPart', { maxlength: '60' })),
          kit.field('Standard fee', numberInput('standardFee', { maxlength: '12' }), { hint: 'Before discounts and payer contracts.' }),
          kit.field('Duration (minutes)', numberInput('durationMinutes', { inputmode: 'numeric', maxlength: '4' }), { hint: 'Used for scheduling.' }),
          check('requiresContrast', 'Requires contrast', 'Contrast media is given as part of this procedure.', false),
          check('isActive', 'Active', 'Inactive codes stay on record but cannot be chosen for new orders.', true)
        ),
      ],
      defaults: { codeSystem: 'CPT' },
      summary: (e) => [e.code, e.codeSystem].join(' · '),
      heading: (e) => e.description,
    },
    diagnoses: {
      kind: 'diagnosis-codes',
      tab: 'diagnoses',
      noun: 'diagnosis code',
      title: 'Diagnosis Codes',
      editPrivilege: 'Can edit diagnosis codes',
      intro: 'ICD-10-CM codes this hospital uses to record the reason for a visit or procedure.',
      searchFields: ['code', 'description', 'category'],
      filter: { field: 'category', label: 'All categories', options: (entries) => [...new Set(entries.map((e) => e.category).filter(Boolean))].sort() },
      columns: [
        { label: 'Code', sort: 'code', cell: codeCell },
        { label: 'Description', sort: 'description', cell: (e) => e.description, wide: true },
        { label: 'Category', sort: 'category', cell: (e) => e.category || '—' },
        { label: 'Billable', sort: 'isBillable', cell: (e) => (e.isBillable ? badge('Billable', 'ok') : badge('Header', 'muted')) },
        { label: 'Status', sort: 'isActive', cell: activeBadge },
      ],
      form: () => [
        kit.group(
          'Diagnosis',
          kit.field('Code', text('code', { maxlength: '10', spellcheck: 'false', class: 'mono' }), { required: true, hint: 'e.g. E11.9 or S52.501A' }),
          kit.field('Code system', choices('codeSystem', lookups.diagnosisSystems, 'Choose'), { required: true }),
          kit.field('Description', text('description', { maxlength: '300' }), { required: true, wide: true }),
          kit.field('Category', text('category', { maxlength: '100', list: 'diagnosis-categories' }), { wide: true }),
          kit.el('datalist', { id: 'diagnosis-categories' }, [...new Set((shown?.entries || []).map((e) => e.category).filter(Boolean))].sort().map((c) => kit.el('option', { value: c }))),
          check('isBillable', 'Billable', 'Specific enough to put on a claim. Category headers (e.g. E11) are not billable.', true),
          check('isActive', 'Active', 'Inactive codes stay on record but cannot be chosen for new visits.', true)
        ),
      ],
      defaults: { codeSystem: 'ICD-10-CM' },
      summary: (e) => [e.code, e.codeSystem].join(' · '),
      heading: (e) => e.description,
    },
    insurance: {
      kind: 'insurance-companies',
      tab: 'insurance',
      noun: 'insurance company',
      title: 'Insurance Companies',
      editPrivilege: 'Can edit insurance companies',
      intro: 'Payers this hospital bills, with the details needed to send and follow up claims.',
      searchFields: ['name', 'payerId', 'payerType', 'city', 'phone'],
      filter: { field: 'payerType', label: 'All payer types', options: () => lookups.payerTypes },
      columns: [
        { label: 'Company', sort: 'name', cell: (e) => kit.el('span', null, kit.el('span', { class: 'cell-main', text: e.name }), e.payerId ? kit.el('span', { class: 'cell-sub', text: `Payer ID ${e.payerId}` }) : null), wide: true },
        { label: 'Type', sort: 'payerType', cell: (e) => e.payerType },
        { label: 'Phone', sort: 'phone', cell: (e) => e.phone || '—' },
        { label: 'Location', sort: 'city', cell: (e) => [e.city, e.stateProvince].filter(Boolean).join(', ') || '—' },
        { label: 'Filing limit', sort: 'claimFilingDays', numeric: true, cell: (e) => (e.claimFilingDays ? `${e.claimFilingDays} days` : '—') },
        { label: 'Pre-auth', sort: 'requiresPreauthorization', cell: (e) => (e.requiresPreauthorization ? badge('Required', 'warn') : badge('No', 'muted')) },
        { label: 'Status', sort: 'isActive', cell: activeBadge },
      ],
      form: () => [
        kit.group(
          'Company',
          kit.field('Company name', text('name', { maxlength: '200' }), { required: true, wide: true }),
          kit.field('Payer type', choices('payerType', lookups.payerTypes, 'Choose'), { required: true }),
          kit.field('Payer ID', text('payerId', { maxlength: '20', spellcheck: 'false', class: 'mono' }), { hint: 'Electronic payer ID used on claims.' }),
          kit.field('Claim filing limit (days)', numberInput('claimFilingDays', { inputmode: 'numeric', maxlength: '4' }), { hint: 'Days after the date of service.' }),
          check('requiresPreauthorization', 'Requires pre-authorization', 'Approval is needed before scheduled procedures.', false),
          check('isActive', 'Active', 'Inactive companies stay on record but cannot be chosen for new patients.', true)
        ),
        kit.group(
          'Claims office',
          kit.field('Phone', text('phone', { type: 'tel', maxlength: '30' })),
          kit.field('Fax', text('fax', { type: 'tel', maxlength: '30' })),
          kit.field('Claims email', text('email', { type: 'email', maxlength: '256' })),
          kit.field('Website', text('website', { type: 'url', maxlength: '200', placeholder: 'https://' })),
          kit.field('Address line 1', text('addressLine1', { maxlength: '200' }), { wide: true }),
          kit.field('Address line 2', text('addressLine2', { maxlength: '200' }), { wide: true }),
          kit.field('City', text('city', { maxlength: '100' })),
          kit.field('State / Province', text('stateProvince', { maxlength: '100' })),
          kit.field('Postal code', text('postalCode', { maxlength: '20' })),
          kit.field('Country', text('country', { maxlength: '100' }))
        ),
        kit.group(
          'Provider relations contact',
          kit.field('Name', text('contactName', { maxlength: '150' })),
          kit.field('Phone', text('contactPhone', { type: 'tel', maxlength: '30' })),
          kit.field('Email', text('contactEmail', { type: 'email', maxlength: '256' }), { wide: true })
        ),
        kit.group('Notes', kit.field('Notes', kit.el('textarea', { name: 'notes', rows: '3', maxlength: '1000' }), { wide: true })),
      ],
      defaults: { country: 'United States' },
      summary: (e) => [e.payerType, e.payerId && `Payer ID ${e.payerId}`].filter(Boolean).join(' · '),
      heading: (e) => e.name,
    },
  };

  const COLOR_NAMES = { teal: 'Teal', blue: 'Blue', violet: 'Violet', amber: 'Amber', rose: 'Rose', green: 'Green', slate: 'Grey' };
  const colorField = () => kit.field('Color', choices('color', lookups.colors.map((c) => ({ value: c, label: COLOR_NAMES[c] || c })), 'Grey (default)'), { hint: 'How it is shown on the Orders screen.' });
  const usedNote = (what) => `Each hospital keeps its own ${what}. Ones already used by orders cannot be deleted; untick Active to retire them.`;

  LISTS.statuses = {
    kind: 'order-statuses',
    tab: 'statuses',
    noun: 'order status',
    title: 'Order Statuses',
    editPrivilege: 'Can edit order statuses & priorities',
    intro: `The steps an order moves through, in display order. ${usedNote('statuses')}`,
    searchFields: ['code', 'name'],
    filter: { field: 'isFinal', label: 'All statuses', options: () => [{ value: 'false', label: 'Open statuses' }, { value: 'true', label: 'Final statuses' }] },
    columns: [
      { label: 'Order', sort: 'sortOrder', numeric: true, cell: (e) => String(e.sortOrder) },
      { label: 'Status', sort: 'name', cell: (e) => kit.el('span', { class: `status-pill tone-${e.color}`, text: e.name }), wide: true },
      { label: 'Code', sort: 'code', cell: codeCell },
      { label: 'Final', sort: 'isFinal', cell: (e) => (e.isFinal ? badge('Final', 'muted') : '—') },
      { label: 'Active', sort: 'isActive', cell: activeBadge },
    ],
    form: () => [
      kit.group(
        'Order status',
        kit.field('Name', text('name', { maxlength: '60' }), { required: true }),
        kit.field('Code', text('code', { maxlength: '20', spellcheck: 'false', class: 'mono' }), { required: true, hint: 'Capital letters, digits and _ (e.g. IN_PROGRESS).' }),
        kit.field('Display order', numberInput('sortOrder', { inputmode: 'numeric', maxlength: '4' }), { hint: 'Lower numbers come first.' }),
        colorField(),
        check('isFinal', 'Final status', 'The order is closed (e.g. Reported, Cancelled). Final orders are shown dimmed.', false),
        check('isActive', 'Active', 'Inactive statuses stay on existing orders but cannot be chosen.', true)
      ),
    ],
    defaults: { sortOrder: '100', color: 'blue' },
    summary: (e) => [e.code, e.isFinal ? 'Final' : null].filter(Boolean).join(' · '),
    heading: (e) => e.name,
  };

  LISTS.priorities = {
    kind: 'order-priorities',
    tab: 'priorities',
    noun: 'order priority',
    title: 'Order Priorities',
    editPrivilege: 'Can edit order statuses & priorities',
    intro: `How urgent an order is, in display order. ${usedNote('priorities')}`,
    searchFields: ['code', 'name'],
    filter: { field: 'isActive', label: 'All priorities', options: () => [{ value: 'true', label: 'Active' }, { value: 'false', label: 'Inactive' }] },
    columns: [
      { label: 'Order', sort: 'sortOrder', numeric: true, cell: (e) => String(e.sortOrder) },
      { label: 'Priority', sort: 'name', cell: (e) => kit.el('span', { class: `status-pill tone-${e.color}`, text: e.name }), wide: true },
      { label: 'Code', sort: 'code', cell: codeCell },
      { label: 'Active', sort: 'isActive', cell: activeBadge },
    ],
    form: () => [
      kit.group(
        'Order priority',
        kit.field('Name', text('name', { maxlength: '60' }), { required: true }),
        kit.field('Code', text('code', { maxlength: '20', spellcheck: 'false', class: 'mono' }), { required: true, hint: 'Capital letters, digits and _ (e.g. STAT).' }),
        kit.field('Display order', numberInput('sortOrder', { inputmode: 'numeric', maxlength: '4' }), { hint: 'Lower numbers come first.' }),
        colorField(),
        check('isActive', 'Active', 'Inactive priorities stay on existing orders but cannot be chosen.', true)
      ),
    ],
    defaults: { sortOrder: '100', color: 'teal' },
    summary: (e) => e.code,
    heading: (e) => e.name,
  };

  const byTab = (tab) => Object.values(LISTS).find((l) => l.tab === tab);

  async function getJson(path) {
    const res = await helpers.api(path);
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error?.message || 'The request failed. Please try again.');
    return body;
  }

  async function loadLookups() {
    if (!lookups || !modalities) {
      const [l, m] = await Promise.all([getJson('/api/admin/catalog-lookups'), getJson('/api/admin/modalities').catch(() => ({ modalities: [] }))]);
      lookups = l;
      modalities = m.modalities;
    }
  }

  /* ---------- List ---------- */

  const compare = (a, b) => {
    if (a === b) return 0;
    if (a === null || a === undefined || a === '') return 1;
    if (b === null || b === undefined || b === '') return -1;
    if (typeof a === 'number' && typeof b === 'number') return a - b;
    if (typeof a === 'boolean') return a ? -1 : 1;
    return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
  };

  function render() {
    const list = byTab(shown.tab);
    const term = $('catalog-search').value.trim().toLowerCase();
    const filterValue = $('catalog-filter').value;
    const rows = shown.entries
      .filter((e) => !filterValue || String(e[list.filter.field] ?? '') === filterValue)
      .filter((e) => !term || list.searchFields.some((k) => String(e[k] ?? '').toLowerCase().includes(term)))
      .sort((a, b) => shown.sort.dir * compare(a[shown.sort.key], b[shown.sort.key]) || compare(a.id, b.id));

    $('catalog-summary').textContent =
      rows.length === shown.entries.length
        ? `${plural(shown.entries.length, list.noun)} at ${shown.hospital.name}.`
        : `Showing ${rows.length} of ${plural(shown.entries.length, list.noun)} at ${shown.hospital.name}.`;

    const body = $('catalog-body');
    if (!rows.length) {
      body.replaceChildren(
        kit.el(
          'div',
          { class: 'empty' },
          kit.el('strong', { text: shown.entries.length ? 'Nothing matches' : `No ${list.noun}s yet` }),
          kit.el('span', { text: shown.entries.length ? 'Try another search or filter.' : shown.canEdit ? `Use Add ${list.noun} to create the first one.` : 'None have been added for this hospital.' })
        )
      );
      return;
    }

    const header = list.columns.map((c) => {
      const active = shown.sort.key === c.sort;
      return kit.el(
        'th',
        { scope: 'col', class: c.numeric ? 'num' : null, 'aria-sort': active ? (shown.sort.dir === 1 ? 'ascending' : 'descending') : 'none' },
        kit.el(
          'button',
          {
            type: 'button',
            class: 'sort-btn',
            onclick: () => {
              shown.sort = { key: c.sort, dir: active ? -shown.sort.dir : 1 };
              render();
            },
          },
          c.label,
          kit.el('span', { class: 'sort-arrow', 'aria-hidden': 'true', text: active ? (shown.sort.dir === 1 ? '▲' : '▼') : '↕' })
        )
      );
    });
    const trs = rows.map((e) =>
      kit.el(
        'tr',
        { onclick: () => openEntry(list, e.id), class: e.isActive ? null : 'row-inactive' },
        list.columns.map((c, i) => {
          const content = c.cell(e);
          const td = kit.el('td', { 'data-label': c.label, class: [c.numeric ? 'num' : '', c.wide ? 'catalog-wide' : ''].join(' ').trim() || null });
          // The first cell holds the button that opens the entry, so the row works from the keyboard.
          if (i === 0) td.append(kit.el('button', { type: 'button', class: 'user-link catalog-open', 'aria-label': `Open ${list.noun} ${list.heading(e)}` }, content));
          else td.append(content);
          return td;
        })
      )
    );
    body.replaceChildren(
      kit.el(
        'section',
        { class: 'user-group' },
        kit.el('div', { class: 'table-wrap' }, kit.el('table', { class: 'user-table catalog-table' }, kit.el('thead', null, kit.el('tr', null, header)), kit.el('tbody', null, trs)))
      )
    );
  }

  /** Shows one list for the open hospital. hospital: { id, name }; canEdit: the list's edit privilege there. */
  async function show(tab, hospital, canEdit) {
    const list = byTab(tab);
    const mySeq = ++seq;
    const changed = shown?.tab !== tab || shown?.hospital.id !== hospital.id;
    if (changed) {
      $('catalog-search').value = '';
      $('catalog-filter').value = '';
    }
    $('catalog-intro').textContent = list.intro;
    $('catalog-add-label').textContent = `Add ${list.noun}`;
    $('catalog-add').hidden = !canEdit;
    $('catalog-search').placeholder = `Search ${list.title.toLowerCase()}…`;
    $('catalog-search-label').textContent = `Search ${list.title.toLowerCase()}`;
    $('catalog-summary').textContent = '';
    $('catalog-body').replaceChildren(kit.el('div', { class: 'empty', role: 'status' }, kit.el('span', { class: 'spinner dark' }), kit.el('span', { text: `Loading ${list.title.toLowerCase()}…` })));

    let entries;
    try {
      await loadLookups();
      ({ entries } = await getJson(`/api/admin/hospitals/${encodeURIComponent(hospital.id)}/${list.kind}`));
    } catch (err) {
      if (mySeq === seq && err.message !== 'unauthenticated') {
        $('catalog-body').replaceChildren(kit.el('div', { class: 'empty error' }, kit.el('strong', { text: `Could not load ${list.title.toLowerCase()}` }), kit.el('span', { text: err.message })));
      }
      return;
    }
    if (mySeq !== seq) return;

    const keepSort = !changed && shown?.sort;
    shown = { tab, hospital, entries, canEdit, sort: keepSort || { key: list.columns[0].sort, dir: 1 } };

    const filter = $('catalog-filter');
    const previous = filter.value;
    const opts = list.filter.options(entries).map((o) => (typeof o === 'string' ? { value: o, label: o } : o));
    filter.replaceChildren(kit.el('option', { value: '', text: list.filter.label }), ...opts.map((o) => kit.el('option', { value: o.value, text: o.label })));
    filter.setAttribute('aria-label', `Filter ${list.title.toLowerCase()}`);
    filter.value = opts.some((o) => o.value === previous) ? previous : '';
    render();
  }

  /* ---------- Add / edit / delete ---------- */

  const refresh = () => shown && show(shown.tab, shown.hospital, shown.canEdit);

  function formFor(list, submitLabel, { edit = false, del = null, meta = null } = {}) {
    return kit.formShell(
      submitLabel,
      { edit, del },
      ...list.form(),
      meta
        ? kit.readOnlyGroup('Record', [
            ['Hospital', meta.hospitalName],
            ['Created', helpers.formatDateTime(meta.createdAt)],
            ['Last updated', helpers.formatDateTime(meta.updatedAt)],
            ['Updated by', meta.updatedBy],
          ])
        : null
    );
  }

  async function openAdd() {
    if (!shown) return;
    const list = byTab(shown.tab);
    const hospital = shown.hospital;
    try {
      await loadLookups();
    } catch (err) {
      if (err.message !== 'unauthenticated') helpers.toast(err.message);
      return;
    }
    const form = formFor(list, `Add ${list.noun}`);
    kit.fillValues(form, list.defaults);
    kit.open(`Add ${list.noun}`, `At ${hospital.name}. Fields marked * are required.`, form);
    kit.wireForm(form, {
      mode: 'create',
      submitLabel: `Add ${list.noun}`,
      submit: (values) => kit.sendJson('POST', `/api/admin/hospitals/${encodeURIComponent(hospital.id)}/${list.kind}`, values),
      onSuccess: ({ entry }) => {
        helpers.toast(`${list.heading(entry)} was added.`);
        refresh();
      },
    });
  }

  async function openEntry(list, id) {
    kit.showLoading(list.title);
    let entry;
    try {
      await loadLookups();
      ({ entry } = await getJson(`/api/admin/${list.kind}/${encodeURIComponent(id)}`));
    } catch (err) {
      if (err.message !== 'unauthenticated') kit.showLoadError(err.message);
      return;
    }
    if ($('form-drawer').hidden) return;

    const name = list.heading(entry.fields);
    const del = entry.canEdit
      ? {
          allowed: true,
          onClick: async () => {
            const ok = await kit.confirmDialog({
              title: `Delete this ${list.noun}?`,
              message: `${name} will be removed from ${entry.hospitalName}. This cannot be undone.`,
              details: ['To keep it on record but stop it being used, untick Active instead.'],
              confirmLabel: `Delete ${list.noun}`,
            });
            if (!ok) return;
            try {
              const res = await helpers.api(`/api/admin/${list.kind}/${encodeURIComponent(entry.id)}?version=${encodeURIComponent(entry.version)}`, { method: 'DELETE' });
              const body = await res.json().catch(() => ({}));
              if (!res.ok) throw new Error(body.error?.message || `Could not delete this ${list.noun}.`);
              window.HScaleForms.close();
              helpers.toast(`${name} was deleted.`);
              refresh();
            } catch (err) {
              if (err.message !== 'unauthenticated') helpers.toast(err.message);
            }
          },
        }
      : null;

    const form = formFor(list, 'Update', { edit: true, del, meta: { ...entry.meta, hospitalName: entry.hospitalName } });
    const values = { ...entry.fields };
    for (const k of ['standardFee', 'durationMinutes', 'claimFilingDays', 'sortOrder']) if (k in values && values[k] !== null) values[k] = String(k === 'standardFee' ? values[k].toFixed(2) : values[k]);
    kit.fillValues(form, values);
    if (!entry.canEdit) kit.makeReadOnly(form, `You can view this entry but not change it. Changing it needs "${list.editPrivilege}" at this hospital.`);
    kit.open(name, list.summary(entry.fields), form);
    kit.wireForm(form, {
      mode: 'edit',
      submitLabel: 'Update',
      submit: (changes) => kit.sendJson('PUT', `/api/admin/${list.kind}/${encodeURIComponent(entry.id)}`, { version: entry.version, changes }),
      onSuccess: (result) => {
        if (!result.unchanged) helpers.toast(`${name} was updated.`);
        refresh();
      },
    });
  }

  function init(deps) {
    helpers = deps;
    kit = window.HScaleForms.kit;
    $('catalog-search').addEventListener('input', () => shown && render());
    $('catalog-filter').addEventListener('change', () => shown && render());
    $('catalog-add').addEventListener('click', openAdd);
  }

  window.HScaleCatalogs = { init, show };
})();
