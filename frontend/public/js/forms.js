(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);

  const GENDERS = ['Female', 'Male', 'Other', 'Unknown'];
  const MARITAL_STATUSES = ['Single', 'Married', 'Divorced', 'Widowed', 'Separated', 'Unknown'];

  let helpers = null;
  let active = null; // { form, isDirty() }
  let returnFocus = null;

  /* ---------- Small DOM builders ---------- */

  function el(tag, props, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props || {})) {
      if (value === null || value === undefined || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = value;
      else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
      else node.setAttribute(key, value === true ? '' : value);
    }
    for (const child of children.flat()) {
      if (child === null || child === undefined || child === false) continue;
      node.append(child instanceof Node ? child : String(child));
    }
    return node;
  }

  let fieldSeq = 0;

  /** A labelled control with a slot for its error message. opts: { required, hint, wide, wrapper } */
  function field(label, control, opts = {}) {
    const id = `ff-${++fieldSeq}`;
    const errorId = `${id}-err`;
    control.id = id;
    control.setAttribute('aria-describedby', errorId);
    if (opts.required) control.required = true;
    return el(
      'div',
      { class: `form-field${opts.wide ? ' wide' : ''}`, 'data-field': control.name },
      el('label', { for: id }, label, opts.required ? el('span', { class: 'req', 'aria-hidden': 'true', text: ' *' }) : null),
      opts.wrapper || control,
      opts.hint ? el('div', { class: 'field-hint', text: opts.hint }) : null,
      el('div', { class: 'field-error', id: errorId, hidden: true })
    );
  }

  const input = (name, attrs = {}) => el('input', { name, type: 'text', autocomplete: 'off', ...attrs });

  const NAME_PREFIXES = ['Mr.', 'Mrs.', 'Ms.', 'Miss', 'Mx.', 'Dr.', 'Prof.', 'Rev.', 'Fr.', 'Sr.', 'Hon.', 'Capt.', 'Col.', 'Maj.', 'Lt.'];
  const NAME_SUFFIXES = ['Jr.', 'Sr.', 'II', 'III', 'IV', 'V', 'MD', 'DO', 'PhD', 'DDS', 'DVM', 'RN', 'NP', 'PA', 'Esq.'];
  const COUNTRIES = [
    'Afghanistan', 'Albania', 'Algeria', 'Andorra', 'Angola', 'Antigua and Barbuda', 'Argentina', 'Armenia',
    'Australia', 'Austria', 'Azerbaijan', 'Bahamas', 'Bahrain', 'Bangladesh', 'Barbados', 'Belarus', 'Belgium',
    'Belize', 'Benin', 'Bhutan', 'Bolivia', 'Bosnia and Herzegovina', 'Botswana', 'Brazil', 'Brunei', 'Bulgaria',
    'Burkina Faso', 'Burundi', 'Cabo Verde', 'Cambodia', 'Cameroon', 'Canada', 'Central African Republic', 'Chad',
    'Chile', 'China', 'Colombia', 'Comoros', 'Congo', 'Costa Rica', 'Croatia', 'Cuba', 'Cyprus', 'Czechia', 'Denmark',
    'Djibouti', 'Dominica', 'Dominican Republic', 'Ecuador', 'Egypt', 'El Salvador', 'Equatorial Guinea', 'Eritrea',
    'Estonia', 'Eswatini', 'Ethiopia', 'Fiji', 'Finland', 'France', 'Gabon', 'Gambia', 'Georgia', 'Germany', 'Ghana',
    'Greece', 'Grenada', 'Guatemala', 'Guinea', 'Guinea-Bissau', 'Guyana', 'Haiti', 'Honduras', 'Hungary', 'Iceland',
    'India', 'Indonesia', 'Iran', 'Iraq', 'Ireland', 'Israel', 'Italy', 'Jamaica', 'Japan', 'Jordan', 'Kazakhstan',
    'Kenya', 'Kiribati', 'Kuwait', 'Kyrgyzstan', 'Laos', 'Latvia', 'Lebanon', 'Lesotho', 'Liberia', 'Libya',
    'Liechtenstein', 'Lithuania', 'Luxembourg', 'Madagascar', 'Malawi', 'Malaysia', 'Maldives', 'Mali', 'Malta',
    'Marshall Islands', 'Mauritania', 'Mauritius', 'Mexico', 'Micronesia', 'Moldova', 'Monaco', 'Mongolia',
    'Montenegro', 'Morocco', 'Mozambique', 'Myanmar', 'Namibia', 'Nauru', 'Nepal', 'Netherlands', 'New Zealand',
    'Nicaragua', 'Niger', 'Nigeria', 'North Korea', 'North Macedonia', 'Norway', 'Oman', 'Pakistan', 'Palau',
    'Palestine', 'Panama', 'Papua New Guinea', 'Paraguay', 'Peru', 'Philippines', 'Poland', 'Portugal', 'Qatar',
    'Romania', 'Russia', 'Rwanda', 'Saint Kitts and Nevis', 'Saint Lucia', 'Saint Vincent and the Grenadines', 'Samoa',
    'San Marino', 'Sao Tome and Principe', 'Saudi Arabia', 'Senegal', 'Serbia', 'Seychelles', 'Sierra Leone',
    'Singapore', 'Slovakia', 'Slovenia', 'Solomon Islands', 'Somalia', 'South Africa', 'South Korea', 'South Sudan',
    'Spain', 'Sri Lanka', 'Sudan', 'Suriname', 'Sweden', 'Switzerland', 'Syria', 'Taiwan', 'Tajikistan', 'Tanzania',
    'Thailand', 'Timor-Leste', 'Togo', 'Tonga', 'Trinidad and Tobago', 'Tunisia', 'Turkey', 'Turkmenistan', 'Tuvalu',
    'Uganda', 'Ukraine', 'United Arab Emirates', 'United Kingdom', 'United States', 'Uruguay', 'Uzbekistan', 'Vanuatu',
    'Vatican City', 'Venezuela', 'Vietnam', 'Yemen', 'Zambia', 'Zimbabwe',
  ];
  const SUGGESTIONS = { prefix: NAME_PREFIXES, suffix: NAME_SUFFIXES, country: COUNTRIES };

  /** A text input that suggests values from a list (prefix, suffix or country) and still accepts anything typed. */
  function suggestInput(name, kind, attrs = {}) {
    const listId = `suggest-${kind}`;
    if (!document.getElementById(listId)) {
      document.body.appendChild(el('datalist', { id: listId }, SUGGESTIONS[kind].map((v) => el('option', { value: v }))));
    }
    return input(name, { list: listId, ...attrs });
  }

  function select(name, options, placeholder) {
    return el(
      'select',
      { name },
      el('option', { value: '', text: placeholder }),
      options.map((o) => (typeof o === 'string' ? el('option', { value: o, text: o }) : el('option', { value: o.value, text: o.label })))
    );
  }

  const group = (title, ...fields) =>
    el('fieldset', { class: 'form-section' }, el('legend', { text: title }), el('div', { class: 'form-grid' }, fields));

  function readOnlyGroup(title, items) {
    return el(
      'section',
      { class: 'detail-section' },
      el('h3', { text: title }),
      el(
        'dl',
        { class: 'detail-grid' },
        items.map(([label, value]) =>
          el('div', null, el('dt', { text: label }), el('dd', { class: value ? null : 'empty-val', text: value || '—' }))
        )
      )
    );
  }

  /* ---------- Generic field values and change tracking ---------- */

  /** Every named control in the form, hidden ones included. Fields added to a form later are included automatically. */
  const controls = (form) =>
    [...form.querySelectorAll('input[name], select[name], textarea[name]')].filter((c) => !c.disabled && c.type !== 'button' && c.type !== 'submit');

  /** Normalised the same way the server stores it, so retyping a value identically does not count as a change. */
  function readControl(c) {
    if (c.type === 'checkbox') return c.checked;
    if (c.type === 'password') return c.value;
    if (c.tagName === 'TEXTAREA') return c.value.trim();
    return c.value.trim().replace(/\s+/g, ' ');
  }

  function readValues(form) {
    const values = {};
    for (const c of controls(form)) values[c.name] = readControl(c);
    return values;
  }

  function fillValues(form, values) {
    for (const c of controls(form)) {
      if (!(c.name in values)) continue;
      const value = values[c.name];
      if (c.type === 'checkbox') c.checked = Boolean(value);
      else c.value = value ?? '';
    }
  }

  /**
   * Field names whose current value differs from the snapshot. Comparison ignores leading/trailing spaces.
   * A field missing from the snapshot (added to the form after it opened) is compared with an empty value.
   */
  function changedFields(form, snapshot) {
    const now = readValues(form);
    return Object.keys(now).filter((k) => now[k] !== (k in snapshot ? snapshot[k] : typeof now[k] === 'boolean' ? false : ''));
  }

  /* ---------- Errors and saving state ---------- */

  function clearErrors(form) {
    form.querySelectorAll('.form-field.invalid').forEach((f) => f.classList.remove('invalid'));
    form.querySelectorAll('.field-error').forEach((e) => {
      e.hidden = true;
      e.textContent = '';
    });
    form.querySelectorAll('[aria-invalid]').forEach((c) => c.removeAttribute('aria-invalid'));
    form.querySelector('.form-alert').hidden = true;
  }

  function showFieldErrors(form, fields) {
    let first = null;
    for (const [name, message] of Object.entries(fields || {})) {
      const wrap = form.querySelector(`.form-field[data-field="${CSS.escape(name)}"]`);
      if (!wrap) continue;
      const control = wrap.querySelector('input:not([type="hidden"]), select, textarea');
      wrap.classList.add('invalid');
      control.setAttribute('aria-invalid', 'true');
      const err = wrap.querySelector('.field-error');
      err.textContent = message;
      err.hidden = false;
      if (!first) first = control;
    }
    return first;
  }

  function showFormAlert(form, message, tone = 'error') {
    const alert = form.querySelector('.form-alert');
    alert.classList.toggle('info', tone === 'info');
    alert.querySelector('span').textContent = message;
    alert.hidden = false;
    alert.scrollIntoView({ block: 'nearest' });
  }

  function requiredMissing(form) {
    const missing = {};
    form.querySelectorAll('[required]').forEach((c) => {
      if (!c.disabled && !c.value.trim()) {
        const label = form.querySelector(`label[for="${c.id}"]`)?.firstChild?.textContent?.trim() || 'This field';
        missing[c.name] = `${label} is required.`;
      }
    });
    return missing;
  }

  function setBusy(form, busy, label) {
    const btn = form.querySelector('button[type="submit"]');
    btn.disabled = busy;
    btn.replaceChildren(...(busy ? [el('span', { class: 'spinner', 'aria-hidden': 'true' }), el('span', { text: 'Saving…' })] : [el('span', { text: label })]));
    form.querySelectorAll('input, select, textarea, button').forEach((c) => {
      if (c === btn || c.dataset.locked) return;
      c.disabled = busy;
    });
  }

  async function sendJson(method, path, data) {
    const res = await helpers.api(path, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(body.error?.message || 'Could not save. Please try again.');
      err.code = body.error?.code;
      err.fields = body.error?.fields;
      throw err;
    }
    return body;
  }

  async function getJson(path) {
    const res = await helpers.api(path);
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error?.message || 'Could not load the details. Please try again.');
    return body;
  }

  /**
   * Wires validation and submit for a form.
   *  mode 'create': submit(values) gets every field.
   *  mode 'edit':   the submit button stays disabled until a field differs from the snapshot taken when the
   *                 form opened; submit(changes) gets only the changed fields. Works for any field added later.
   */
  function wireForm(form, { mode, submitLabel, submit, onSuccess, validate }) {
    const submitBtn = form.querySelector('button[type="submit"]');
    if (submitBtn.hidden) return;
    const snapshot = readValues(form);
    const status = form.querySelector('.form-status');
    let saving = false;

    function refresh() {
      if (mode !== 'edit' || saving) return;
      const changed = changedFields(form, snapshot);
      submitBtn.disabled = changed.length === 0;
      if (status) {
        status.textContent = changed.length ? `${changed.length} unsaved change${changed.length === 1 ? '' : 's'}` : 'No changes';
        status.classList.toggle('dirty', changed.length > 0);
      }
      form.querySelectorAll('.form-field.changed').forEach((f) => f.classList.remove('changed'));
      for (const name of changed) form.querySelector(`.form-field[data-field="${CSS.escape(name)}"]`)?.classList.add('changed');
    }

    function onEdit(e) {
      const wrap = e.target.closest('.form-field');
      if (wrap?.classList.contains('invalid')) {
        wrap.classList.remove('invalid');
        e.target.removeAttribute('aria-invalid');
        wrap.querySelector('.field-error').hidden = true;
      }
      refresh();
    }
    form.addEventListener('input', onEdit);
    form.addEventListener('change', onEdit);

    active.isDirty = () => changedFields(form, snapshot).length > 0;

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (saving) return;
      clearErrors(form);

      const required = requiredMissing(form);
      const problems = { ...required, ...(validate?.() || {}) };
      if (Object.keys(problems).length) {
        showFormAlert(form, Object.keys(required).length ? 'Please fill in the required fields.' : 'Please correct the highlighted fields.');
        showFieldErrors(form, problems)?.focus();
        return;
      }

      let payload = readValues(form);
      if (mode === 'edit') {
        const changed = changedFields(form, snapshot);
        if (!changed.length) return refresh();
        payload = Object.fromEntries(changed.map((k) => [k, payload[k]]));
      }

      saving = true;
      setBusy(form, true, submitLabel);
      try {
        const body = await submit(payload);
        close(true);
        onSuccess(body);
      } catch (err) {
        saving = false;
        setBusy(form, false, submitLabel);
        refresh();
        if (err.message === 'unauthenticated') return;
        showFormAlert(form, err.message || 'Could not save. Please try again.');
        if (err.code === 'STALE') submitBtn.disabled = true;
        showFieldErrors(form, err.fields)?.focus();
      }
    });

    refresh();
  }

  /* ---------- Drawer ---------- */

  function open(title, subtitle, form) {
    returnFocus = document.activeElement;
    $('form-drawer-title').textContent = title;
    $('form-drawer-sub').textContent = subtitle;
    $('form-drawer-body').replaceChildren(form);
    $('form-drawer').classList.remove('drawer-results');
    $('form-drawer-backdrop').hidden = false;
    $('form-drawer').hidden = false;
    active = { form, isDirty: () => false };
    form.querySelector('input:not([type="hidden"]):not(:disabled), select:not(:disabled), textarea')?.focus();
  }

  function showLoading(title) {
    returnFocus = document.activeElement;
    $('form-drawer-title').textContent = title;
    $('form-drawer-sub').textContent = '';
    $('form-drawer-body').replaceChildren(
      el('div', { class: 'empty', role: 'status' }, el('span', { class: 'spinner dark' }), el('span', { text: 'Loading…' }))
    );
    $('form-drawer-backdrop').hidden = false;
    $('form-drawer').hidden = false;
    active = { form: null, isDirty: () => false };
    $('form-drawer-close').focus();
  }

  function showLoadError(message) {
    $('form-drawer-body').replaceChildren(
      el('div', { class: 'empty error' }, el('strong', { text: 'Could not open this record' }), el('span', { text: message }))
    );
  }

  function close(force = false) {
    if (!active || $('form-drawer').hidden) return;
    if (!force && active.isDirty() && !window.confirm('Discard your unsaved changes?')) return;
    $('form-drawer').hidden = true;
    $('form-drawer').classList.remove('drawer-results');
    $('form-drawer-backdrop').hidden = true;
    $('form-drawer-body').replaceChildren();
    active = null;
    if (returnFocus && document.contains(returnFocus)) returnFocus.focus();
  }

  function onKeydown(e) {
    if (e.key === 'Escape') {
      e.stopPropagation();
      close();
      return;
    }
    if (e.key !== 'Tab') return;
    const focusable = [...$('form-drawer').querySelectorAll('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled)')];
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  }

  /**
   * del (edit forms only): { allowed, reason, onClick }. A blocked delete shows the button disabled, with the
   * reason as its tooltip and in the record section.
   */
  /**
   * Turns an edit form into a view: fields and in-form buttons are disabled (the Privileges/Password rows and
   * Delete keep their own rules), Update is hidden and a note explains why.
   */
  function makeReadOnly(form, message) {
    form.querySelectorAll('.form-section input, .form-section select, .form-section textarea').forEach((c) => {
      c.disabled = true;
      c.dataset.locked = '1';
    });
    form.querySelectorAll('.form-section button').forEach((b) => {
      if (b.closest('.password-row')) return;
      b.disabled = true;
      b.dataset.locked = '1';
    });
    form.querySelector('button[type="submit"]').hidden = true;
    form.querySelector('.form-status')?.remove();
    form.prepend(el('div', { class: 'form-alert info', role: 'note' }, el('span', { text: message })));
  }

  function formShell(submitLabel, { edit = false, del = null } = {}, ...sections) {
    const deleteBtn = del
      ? el('button', {
          type: 'button',
          class: 'btn btn-danger-ghost',
          text: 'Delete',
          disabled: !del.allowed,
          'data-locked': del.allowed ? null : '1',
          title: del.allowed ? null : del.reason,
          onclick: del.onClick,
        })
      : null;
    return el(
      'form',
      { class: 'entity-form', novalidate: true },
      el('div', { class: 'alert form-alert', role: 'alert', hidden: true }, el('span')),
      sections,
      el(
        'div',
        { class: 'form-actions' },
        deleteBtn,
        edit ? el('span', { class: 'form-status', 'aria-live': 'polite' }) : null,
        el('button', { type: 'button', class: 'btn btn-ghost', text: 'Cancel', onclick: () => close() }),
        el('button', { type: 'submit', class: 'btn btn-primary' }, el('span', { text: submitLabel }))
      )
    );
  }

  /* ---------- Delete confirmation ---------- */

  /** Shows a confirmation dialog; resolves true when the user confirms. Cancel is focused by default. */
  function confirmDialog({ title, message, details = [], confirmLabel }) {
    return new Promise((resolve) => {
      const previous = document.activeElement;
      const cancelBtn = el('button', { type: 'button', class: 'btn btn-ghost', text: 'Cancel' });
      const okBtn = el('button', { type: 'button', class: 'btn btn-danger', text: confirmLabel });
      const titleId = `cd-${++fieldSeq}`;
      const dialog = el(
        'div',
        { class: 'modal-backdrop confirm-backdrop' },
        el(
          'div',
          { class: 'confirm-dialog', role: 'alertdialog', 'aria-modal': 'true', 'aria-labelledby': titleId },
          el('div', { class: 'confirm-icon', 'aria-hidden': 'true', text: '!' }),
          el('h2', { id: titleId, text: title }),
          el('p', { text: message }),
          details.length ? el('ul', { class: 'confirm-details' }, details.map((d) => el('li', { text: d }))) : null,
          el('div', { class: 'confirm-actions' }, cancelBtn, okBtn)
        )
      );

      function finish(answer) {
        dialog.remove();
        if (previous && document.contains(previous)) previous.focus();
        resolve(answer);
      }
      cancelBtn.addEventListener('click', () => finish(false));
      okBtn.addEventListener('click', () => finish(true));
      dialog.addEventListener('click', (e) => {
        if (e.target === dialog) finish(false);
      });
      dialog.addEventListener('keydown', (e) => {
        e.stopPropagation();
        if (e.key === 'Escape') finish(false);
        if (e.key === 'Tab') {
          e.preventDefault();
          (document.activeElement === cancelBtn ? okBtn : cancelBtn).focus();
        }
      });

      document.body.append(dialog);
      cancelBtn.focus();
    });
  }

  /** Opens a document (PDF, image, or a TIFF notice) in a large dialog over the current screen. */
  function viewDocument({ title, url, mimeType }) {
    const previous = document.activeElement;
    const titleId = `vd-${++fieldSeq}`;
    const closeBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: 'Close' });
    const body =
      mimeType === 'application/pdf'
        ? el('iframe', { src: url, title, class: 'doc-modal-frame' })
        : mimeType === 'image/tiff'
          ? el('p', { class: 'muted doc-modal-note', text: 'TIFF scans cannot be shown in the browser. Use Download to open it.' })
          : el('img', { src: url, alt: title, class: 'doc-modal-image' });
    const dialog = el(
      'div',
      { class: 'modal-backdrop doc-modal-backdrop' },
      el(
        'div',
        { class: 'doc-modal', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': titleId },
        el(
          'div',
          { class: 'doc-modal-head' },
          el('strong', { id: titleId, text: title }),
          el(
            'div',
            { class: 'doc-modal-actions' },
            el('a', { class: 'btn btn-ghost btn-sm', href: url, target: '_blank', rel: 'noopener', text: 'Open in new tab' }),
            el('a', { class: 'btn btn-ghost btn-sm', href: `${url}?download=1`, text: 'Download' }),
            closeBtn
          )
        ),
        el('div', { class: 'doc-modal-body' }, body)
      )
    );
    function close() {
      dialog.remove();
      if (previous && document.contains(previous)) previous.focus();
    }
    closeBtn.addEventListener('click', close);
    dialog.addEventListener('mousedown', (e) => {
      if (e.target === dialog) close();
    });
    dialog.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape') close();
    });
    document.body.append(dialog);
    closeBtn.focus();
  }

  async function deleteRecord(form, { path, version, label }) {
    const btn = form.querySelector('.btn-danger-ghost');
    btn.disabled = true;
    try {
      const res = await helpers.api(`${path}?version=${encodeURIComponent(version)}`, { method: 'DELETE' });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error?.message || `Could not delete this ${label}. Please try again.`);
      return body.deleted;
    } catch (err) {
      btn.disabled = false;
      if (err.message !== 'unauthenticated') showFormAlert(form, err.message);
      return null;
    }
  }

  /* ---------- Temporary password ---------- */

  function generatePassword() {
    const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
    const lower = 'abcdefghijkmnopqrstuvwxyz';
    const digits = '23456789';
    const symbols = '!@#$%*?';
    const all = upper + lower + digits + symbols;
    const pick = (set) => set[crypto.getRandomValues(new Uint32Array(1))[0] % set.length];
    const chars = [pick(upper), pick(lower), pick(digits), pick(symbols)];
    while (chars.length < 14) chars.push(pick(all));
    for (let i = chars.length - 1; i > 0; i--) {
      const j = crypto.getRandomValues(new Uint32Array(1))[0] % (i + 1);
      [chars[i], chars[j]] = [chars[j], chars[i]];
    }
    return chars.join('');
  }

  /** Password input with Show and (optionally) Generate buttons. name/label/hint vary by form. */
  function passwordControl({ name = 'password', label = 'Temporary password', hint, generate = true, autocomplete = 'new-password' } = {}) {
    const pwd = input(name, { type: 'password', autocomplete, maxlength: '128', spellcheck: 'false' });
    const toggle = el('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: 'Show' });
    toggle.addEventListener('click', () => {
      const show = pwd.type === 'password';
      pwd.type = show ? 'text' : 'password';
      toggle.textContent = show ? 'Hide' : 'Show';
    });
    const gen = el('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: 'Generate' });
    gen.addEventListener('click', () => {
      pwd.value = generatePassword();
      pwd.type = 'text';
      toggle.textContent = 'Hide';
      pwd.dispatchEvent(new Event('input', { bubbles: true }));
      pwd.focus();
      pwd.select();
    });
    return field(label, pwd, {
      required: true,
      wide: true,
      wrapper: el('div', { class: 'input-row' }, pwd, toggle, generate ? gen : null),
      hint: hint ?? 'At least 8 characters with upper-case, lower-case and a digit. The user must change it after signing in.',
    });
  }

  const PASSWORD_RULE = 'At least 8 characters with upper-case, lower-case and a digit, not containing the username.';

  /** Small form in the drawer for a password change; submit(values) posts it. */
  function openPasswordForm({ title, subtitle, submitLabel, intro, controls, submit, onSuccess, validate }) {
    const form = formShell(
      submitLabel,
      {},
      intro ? el('div', { class: 'form-alert info', role: 'note' }, el('span', { text: intro })) : null,
      group('Password', ...controls)
    );
    open(title, subtitle, form);
    wireForm(form, { mode: 'create', submitLabel, submit, onSuccess, validate: () => validate?.(form) });
  }

  /** Administrator sets a new temporary password for another user. */
  function openResetPassword(user, { onDone }) {
    openPasswordForm({
      title: `Reset password for ${user.displayName}`,
      subtitle: user.username,
      submitLabel: 'Reset password',
      intro:
        'The user is signed out of every device, the account is unlocked, and they must choose a new password the next time they sign in. Give them the temporary password in person or by phone.',
      controls: [passwordControl({ label: 'New temporary password', hint: PASSWORD_RULE })],
      submit: (values) => sendJson('POST', `/api/admin/users/${encodeURIComponent(user.id)}/reset-password`, { password: values.password }),
      onSuccess: () => onDone(user),
    });
  }

  /** Signed-in users change their own password. */
  function openChangeOwnPassword({ forced = false, onDone } = {}) {
    openPasswordForm({
      title: 'Change password',
      subtitle: forced ? 'Your password was set by an administrator.' : 'Choose a new password for your account.',
      submitLabel: 'Change password',
      intro: forced ? 'You are using a temporary password. Choose your own password to continue.' : null,
      controls: [
        passwordControl({ name: 'currentPassword', label: 'Current password', hint: '', generate: false, autocomplete: 'current-password' }),
        passwordControl({ name: 'newPassword', label: 'New password', hint: PASSWORD_RULE, generate: false }),
        passwordControl({ name: 'confirmPassword', label: 'Confirm new password', hint: '', generate: false }),
      ],
      validate: (form) => {
        const v = readValues(form);
        return v.newPassword && v.confirmPassword && v.newPassword !== v.confirmPassword ? { confirmPassword: 'The two new passwords do not match.' } : null;
      },
      submit: (values) => sendJson('POST', '/api/auth/change-password', { currentPassword: values.currentPassword, newPassword: values.newPassword }),
      onSuccess: () => onDone?.(),
    });
  }

  /* ---------- User form (shared by Add and Edit) ---------- */

  /** Default roles (for the main role) and each hospital's own roles (for the hospital rows). */
  async function loadRoles() {
    const [{ roles }, { rolesByHospital }] = await Promise.all([getJson('/api/admin/roles'), getJson('/api/admin/hospital-roles')]);
    return { defaults: roles, byHospital: rolesByHospital };
  }

  function todayIso() {
    const t = new Date();
    return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`;
  }

  const SPECIALTIES = [
    'Anesthesiology', 'Cardiology', 'Dermatology', 'Emergency Medicine', 'Endocrinology', 'Family Medicine',
    'Gastroenterology', 'General Surgery', 'Hematology', 'Infectious Disease', 'Internal Medicine', 'Nephrology',
    'Neurology', 'Neurosurgery', 'Nuclear Medicine', 'Obstetrics & Gynecology', 'Oncology', 'Ophthalmology',
    'Orthopedic Surgery', 'Otolaryngology (ENT)', 'Pathology', 'Pediatrics', 'Physical Medicine & Rehabilitation',
    'Psychiatry', 'Pulmonology', 'Radiation Oncology', 'Radiology', 'Interventional Radiology', 'Rheumatology', 'Urology',
  ];

  /** Suggestions for the Specialty input; the field still accepts free text. */
  function specialtyOptions() {
    return $('specialty-options') ? null : el('datalist', { id: 'specialty-options' }, SPECIALTIES.map((s) => el('option', { value: s })));
  }

  /** The profile sections every user form has. Add a field here and both Add and Edit pick it up. */
  function userProfileGroups() {
    return [
      group(
        'Name & demographics',
        field('Prefix', suggestInput('prefix', 'prefix', { maxlength: '20', placeholder: 'e.g. Dr.' })),
        field('First name', input('firstName', { maxlength: '100' }), { required: true }),
        field('Middle name', input('middleName', { maxlength: '100' })),
        field('Last name', input('lastName', { maxlength: '100' }), { required: true }),
        field('Suffix', suggestInput('suffix', 'suffix', { maxlength: '20', placeholder: 'e.g. Jr.' })),
        field('Gender', select('gender', GENDERS, 'Not specified')),
        field('Date of birth', input('dateOfBirth', { type: 'date', min: '1900-01-01', max: todayIso() })),
        field('Marital status', select('maritalStatus', MARITAL_STATUSES, 'Not specified')),
        field('Nationality', input('nationality', { maxlength: '60' })),
        field('Preferred language', input('preferredLanguage', { maxlength: '40' }))
      ),
      group(
        'Professional',
        field('NPI', input('npi', { inputmode: 'numeric', maxlength: '10', spellcheck: 'false', placeholder: '10 digits' }), {
          hint: 'National Provider Identifier, for clinicians who have one. Checked for a valid check digit.',
        }),
        field('Specialty', input('specialty', { maxlength: '100', list: 'specialty-options', placeholder: 'e.g. Radiology' }), {
          hint: 'Choose from the list or type your own.',
        }),
        specialtyOptions()
      ),
      group(
        'Contact details',
        field('Email', input('email', { type: 'email', maxlength: '256' }), { wide: true }),
        field('Mobile phone', input('mobilePhone', { type: 'tel', maxlength: '30' })),
        field('Work phone', input('workPhone', { type: 'tel', maxlength: '30' })),
        field('Extension', input('workPhoneExt', { inputmode: 'numeric', maxlength: '10' }))
      ),
      group(
        'Emergency contact',
        field('Name', input('emergencyContactName', { maxlength: '150' }), { wide: true }),
        field('Relationship', input('emergencyContactRelationship', { maxlength: '50' })),
        field('Phone', input('emergencyContactPhone', { type: 'tel', maxlength: '30' }))
      ),
      group(
        'Address',
        field('Address line 1', input('addressLine1', { maxlength: '200' }), { wide: true }),
        field('Address line 2', input('addressLine2', { maxlength: '200' }), { wide: true }),
        field('City', input('city', { maxlength: '100' })),
        field('State / Province', input('stateProvince', { maxlength: '100' })),
        field('Postal code', input('postalCode', { maxlength: '20' })),
        field('Country', input('country', { maxlength: '100' }))
      ),
    ];
  }

  const roleSelect = (roles) => select('roleCode', roles.map((r) => ({ value: r.code, label: r.name })), 'Choose a role');

  function activeCheckbox(text) {
    return el(
      'div',
      { class: 'form-field wide', 'data-field': 'isActive' },
      el(
        'label',
        { class: 'check-row' },
        el('input', { type: 'checkbox', name: 'isActive', checked: true }),
        el('span', null, el('strong', { text: 'Active' }), el('span', { text }))
      ),
      el('div', { class: 'field-error', hidden: true })
    );
  }

  /* ---------- Hospitals & roles ---------- */

  /**
   * Editor for the hospitals a user belongs to, with a role in each. The list lives in a hidden input named
   * "memberships" (JSON sorted by hospital), so validation, change tracking and submit treat it like any field.
   */
  /**
   * canManage(hospitalId): whether this editor may change the row at that hospital (rows it cannot manage are
   * shown read-only and the server keeps them as they are). Hospitals that cannot be managed are not offered
   * in "Add hospital".
   */
  function membershipsField(hospitals, rolesByHospital, initial, { canManage = () => true } = {}) {
    const hidden = el('input', { type: 'hidden', name: 'memberships' });
    const rows = el('div', { class: 'membership-rows' });
    const empty = el('div', { class: 'membership-empty', text: 'Not in any hospital yet. A user must belong to at least one.' });
    const addSelect = el('select', { 'aria-label': 'Hospital to add' });
    const addBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: 'Add hospital' });
    const hospitalById = new Map(hospitals.map((h) => [h.id, h]));
    let list = initial.map((m) => ({ hospitalId: m.hospitalId, roleCode: m.roleCode }));

    function sync(notify) {
      const sorted = [...list].sort((a, b) => a.hospitalId - b.hospitalId);
      hidden.value = JSON.stringify(sorted);
      if (notify) hidden.dispatchEvent(new Event('input', { bubbles: true }));
    }

    function render() {
      rows.replaceChildren(
        ...list.map((m) => {
          const h = hospitalById.get(m.hospitalId);
          const here = rolesByHospital[m.hospitalId] || [];
          const roleSel = select('', here.map((r) => ({ value: r.code, label: r.name })), here.length ? 'Choose a role' : 'This hospital has no roles');
          roleSel.removeAttribute('name');
          roleSel.setAttribute('aria-label', `Role at ${h?.name ?? 'hospital'}`);
          roleSel.value = here.some((r) => r.code === m.roleCode) ? m.roleCode : '';
          const locked = !canManage(m.hospitalId);
          if (locked) {
            roleSel.disabled = true;
            roleSel.dataset.locked = '1';
          }
          roleSel.addEventListener('change', (e) => {
            e.stopPropagation();
            m.roleCode = roleSel.value;
            sync(true);
          });
          const removeBtn = el('button', {
            type: 'button',
            class: 'icon-btn membership-remove',
            'aria-label': `Remove ${h?.name ?? 'hospital'}`,
            title: locked ? 'You cannot change access at this hospital' : 'Remove from this hospital',
            text: '×',
            disabled: locked,
            'data-locked': locked ? '1' : null,
            onclick: () => {
              list = list.filter((x) => x !== m);
              render();
              sync(true);
            },
          });
          return el(
            'div',
            { class: 'membership-row' },
            el(
              'div',
              { class: 'membership-hospital' },
              el('strong', { text: h?.name ?? `Hospital ${m.hospitalId}` }),
              el('span', { text: [h?.issuerOfPatientId && `Issuer ${h.issuerOfPatientId}`, h?.city].filter(Boolean).join(' · ') }),
              h && !h.isActive ? el('span', { class: 'badge muted', text: 'Inactive hospital' }) : null
            ),
            roleSel,
            removeBtn
          );
        })
      );
      empty.hidden = list.length > 0;
      const available = hospitals.filter((h) => canManage(h.id) && !list.some((m) => m.hospitalId === h.id));
      addSelect.replaceChildren(
        el('option', { value: '', text: available.length ? 'Choose a hospital to add…' : 'No other hospital you can add' }),
        ...available.map((h) => el('option', { value: String(h.id), text: h.name }))
      );
      addSelect.disabled = addBtn.disabled = available.length === 0;
    }

    addSelect.addEventListener('change', (e) => e.stopPropagation());
    addSelect.addEventListener('input', (e) => e.stopPropagation());
    addBtn.addEventListener('click', () => {
      const id = Number(addSelect.value);
      if (!id) {
        addSelect.focus();
        return;
      }
      list.push({ hospitalId: id, roleCode: '' });
      render();
      sync(true);
      rows.lastElementChild?.querySelector('select')?.focus();
    });

    render();
    sync(false);

    const wrap = el(
      'div',
      { class: 'form-field wide', 'data-field': 'memberships' },
      el('div', { class: 'membership-help', text: 'The role can be different in each hospital. Each hospital offers its own roles.' }),
      hidden,
      rows,
      empty,
      el('div', { class: 'membership-add' }, addSelect, addBtn),
      el('div', { class: 'field-error', hidden: true })
    );
    return { wrap, isComplete: () => list.length > 0 && list.every((m) => m.roleCode) };
  }

  function membershipsGroup(editor, hiddenCount = 0) {
    return el(
      'fieldset',
      { class: 'form-section' },
      el('legend', { text: 'Hospitals & roles' }),
      el(
        'div',
        { class: 'form-grid' },
        editor.wrap,
        hiddenCount
          ? el('div', { class: 'membership-help wide', text: `This user also belongs to ${hiddenCount} hospital${hiddenCount === 1 ? '' : 's'} you do not have access to; those are not shown and are kept unchanged.` })
          : null
      )
    );
  }

  /** System administrator switch (shown to system administrators only). */
  function systemAdminCheckbox(locked) {
    const box = el('input', { type: 'checkbox', name: 'isSystemAdmin', disabled: locked, 'data-locked': locked ? '1' : null });
    return el(
      'div',
      { class: 'form-field wide', 'data-field': 'isSystemAdmin' },
      el(
        'label',
        { class: 'check-row sysadmin-row' },
        box,
        el(
          'span',
          null,
          el('strong', { text: 'System administrator' }),
          el('span', {
            text: locked
              ? 'HSCALEADMIN and your own account always keep system administrator access.'
              : 'Every privilege in every hospital, including hospitals added later. Can create hospitals, imaging centers and roles.',
          })
        )
      ),
      el('div', { class: 'field-error', hidden: true })
    );
  }

  /** Disables the personal-detail sections, leaving Hospitals & roles and the action rows usable. */
  function lockProfile(form, message) {
    form.querySelectorAll('.form-section').forEach((section) => {
      if (section.querySelector('[data-field="memberships"]')) return;
      section.querySelectorAll('input, select, textarea').forEach((c) => {
        c.disabled = true;
        c.dataset.locked = '1';
      });
    });
    form.prepend(el('div', { class: 'form-alert info', role: 'note' }, el('span', { text: message })));
  }

  /** Client-side check before submit; the server validates the same rules. */
  function membershipProblem(editor) {
    return editor.isComplete() ? null : { memberships: 'Add at least one hospital and choose a role for each.' };
  }

  /* ---------- Add user ---------- */

  async function openAddUser({ preselectRole, preselectHospital = null, onSaved }) {
    let roles;
    let hospitals;
    try {
      [roles, { hospitals }] = await Promise.all([loadRoles(), getJson('/api/admin/hospitals')]);
    } catch (err) {
      if (err.message !== 'unauthenticated') helpers.toast('Could not load roles and hospitals. Please try again.');
      return;
    }

    const roleField = roleSelect(roles.defaults);
    if (preselectRole && roles.defaults.some((r) => r.code === preselectRole)) roleField.value = preselectRole;
    const canManage = (id) => helpers.hasPrivilegeAt('USERS_EDIT', id);
    const addable = hospitals.filter((h) => canManage(h.id));
    // Pre-fill the hospital being viewed, or the only hospital the editor can add users to.
    const startHospital = addable.some((h) => h.id === preselectHospital) ? preselectHospital : addable.length === 1 ? addable[0].id : null;
    const editor = membershipsField(hospitals, roles.byHospital, startHospital ? [{ hospitalId: startHospital, roleCode: preselectRole || roleField.value }] : [], { canManage });

    const form = formShell(
      'Add user',
      {},
      group(
        'Account',
        field('Username', input('username', { maxlength: '50', autocapitalize: 'characters', spellcheck: 'false' }), {
          required: true,
          hint: 'Letters, digits, dots, hyphens or underscores. Saved in upper case.',
        }),
        field('Role', roleField, { required: true, hint: 'Main role: used to group the user. Privileges come from the role in each hospital below.' }),
        passwordControl(),
        activeCheckbox('The user can sign in once the account is created.'),
        helpers.isSystemAdmin() ? systemAdminCheckbox(false) : null
      ),
      membershipsGroup(editor),
      ...userProfileGroups()
    );

    open('Add user', 'Create a staff account. Fields marked * are required.', form);
    wireForm(form, {
      mode: 'create',
      submitLabel: 'Add user',
      validate: () => membershipProblem(editor),
      submit: (values) => sendJson('POST', '/api/admin/users', { ...values, memberships: JSON.parse(values.memberships) }),
      onSuccess: ({ user }) => onSaved(user),
    });
  }

  /* ---------- Edit user ---------- */

  /**
   * Password row in the user form. For another user it resets the password (after confirming that unsaved
   * profile edits would be discarded); for yourself it opens Change password.
   */
  function privilegesActionRow(user) {
    const btn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: 'Edit privileges' });
    btn.addEventListener('click', async () => {
      if (active?.isDirty()) {
        const ok = await confirmDialog({
          title: 'Discard unsaved changes?',
          message: 'You have unsaved changes on this form. Opening Edit privileges discards them.',
          confirmLabel: 'Discard and continue',
        });
        if (!ok) return;
      }
      openEditUserPrivileges(user, {
        onDone: (result) => {
          if (!result.unchanged) helpers.toast(`Privileges for ${user.displayName} were updated.`);
        },
      });
    });
    return el(
      'div',
      { class: 'password-row wide' },
      el('div', null, el('strong', { text: 'Privileges' }), el('span', { text: 'What this user can do, from their roles plus any extra privileges.' })),
      btn
    );
  }

  function passwordActionRow(user, isSelf) {
    const btn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: isSelf ? 'Change my password' : 'Reset password' });
    btn.addEventListener('click', async () => {
      if (active?.isDirty()) {
        const ok = await confirmDialog({
          title: 'Discard unsaved changes?',
          message: 'You have unsaved changes on this form. Opening the password screen discards them.',
          confirmLabel: 'Discard and continue',
        });
        if (!ok) return;
      }
      if (isSelf) {
        openChangeOwnPassword({ onDone: () => helpers.toast('Your password was changed.') });
      } else {
        openResetPassword(user, {
          onDone: (u) => helpers.toast(`The password for ${u.displayName} (${u.username}) was reset. They must change it at next sign-in.`),
        });
      }
    });
    return el(
      'div',
      { class: 'password-row wide' },
      el(
        'div',
        null,
        el('strong', { text: 'Password' }),
        el('span', {
          text: isSelf
            ? 'Change the password you use to sign in.'
            : 'Set a new temporary password. Use this when the user has forgotten theirs or is locked out.',
        })
      ),
      btn
    );
  }

  async function openEditUser(userId, { onSaved, onDeleted }) {
    showLoading('Edit user');
    let user;
    let roles;
    let hospitals;
    try {
      [{ user }, roles, { hospitals }] = await Promise.all([
        getJson(`/api/admin/users/${encodeURIComponent(userId)}`),
        loadRoles(),
        getJson('/api/admin/hospitals'),
      ]);
    } catch (err) {
      if (err.message !== 'unauthenticated') showLoadError(err.message);
      return;
    }
    if ($('form-drawer').hidden) return;
    const perms = user.permissions;
    const manageable = new Set(perms.manageHospitals);
    const editor = membershipsField(hospitals, roles.byHospital, user.memberships, {
      canManage: (id) => manageable.has(id) && !user.fields.isSystemAdmin,
    });

    const usernameInput = input('username', { value: user.username, disabled: true, 'data-locked': '1' });
    const a = user.account;
    const status = a.isLockedOut ? 'Locked (too many failed sign-ins)' : user.fields.isActive ? 'Active' : 'Inactive';
    const isSelf = user.id === helpers.currentUserId();

    const del = {
      allowed: user.canDelete.allowed,
      reason: user.canDelete.reason,
      onClick: async () => {
        const unsaved = active?.isDirty();
        const ok = await confirmDialog({
          title: `Delete ${user.displayName}?`,
          message: `The account ${user.username} will be removed permanently. This cannot be undone.`,
          details: [
            'They will no longer be able to sign in.',
            'Their sign-in history is kept for auditing.',
            'A DELETED event is written to EVENT_QUEUE.',
            ...(unsaved ? ['Your unsaved changes on this form are discarded.'] : []),
          ],
          confirmLabel: 'Delete user',
        });
        if (!ok) return;
        const deleted = await deleteRecord(form, { path: `/api/admin/users/${encodeURIComponent(user.id)}`, version: user.version, label: 'user' });
        if (!deleted) return;
        close(true);
        onDeleted({ ...deleted, displayName: user.displayName });
      },
    };

    const form = formShell(
      'Update',
      { edit: true, del },
      group(
        'Account',
        field('Username', usernameInput, { hint: 'The username cannot be changed.' }),
        field('Role', roleSelect(roles.defaults), { required: true, hint: 'Main role: used to group the user. Privileges come from the role in each hospital.' }),
        activeCheckbox('Clear this to stop the user from signing in.'),
        helpers.isSystemAdmin() ? systemAdminCheckbox(isSelf || user.username === 'HSCALEADMIN') : null,
        privilegesActionRow(user),
        isSelf || perms.resetPassword ? passwordActionRow(user, isSelf) : null
      ),
      membershipsGroup(editor, user.hiddenMembershipCount),
      ...userProfileGroups(),
      readOnlyGroup('Record', [
        ['Status', status],
        ['Password', a.mustChangePassword ? 'Change required at next sign-in' : 'Set by user'],
        ['Last sign-in', a.lastLoginAt ? helpers.formatDateTime(a.lastLoginAt) : 'Never'],
        ['Created', helpers.formatDateTime(a.createdAt)],
        ['Last updated', helpers.formatDateTime(a.updatedAt)],
        ['Updated by', a.updatedBy],
        ...(user.canDelete.allowed ? [] : [['Cannot be deleted', user.canDelete.reason]]),
      ])
    );
    fillValues(form, user.fields);

    if (perms.builtIn && !isSelf) {
      makeReadOnly(form, 'HSCALEADMIN is the built-in administrator account. It always has every privilege, and only HSCALEADMIN can change it.');
    } else if (!perms.editProfile && !perms.manageHospitals.length) {
      makeReadOnly(form, 'You can view this user but not change them.');
    } else if (!perms.editProfile) {
      lockProfile(form, 'You can change this user\'s role at your hospitals. Their personal details can be changed only by someone who can edit users at every hospital they belong to.');
    }
    open(user.displayName, `${user.username} · ${user.role.name}`, form);
    wireForm(form, {
      mode: 'edit',
      submitLabel: 'Update',
      validate: () => membershipProblem(editor),
      submit: (changes) => {
        if ('memberships' in changes) changes.memberships = JSON.parse(changes.memberships);
        return sendJson('PUT', `/api/admin/users/${encodeURIComponent(user.id)}`, { version: user.version, changes });
      },
      onSuccess: (result) => onSaved(result),
    });
  }

  /* ---------- Privileges ---------- */

  let privilegeCatalog = null;
  async function loadPrivileges() {
    privilegeCatalog ||= (await getJson('/api/admin/privileges')).privileges;
    return privilegeCatalog;
  }

  /**
   * Checklist of privileges grouped by category, stored in a hidden input named `name` (sorted JSON array) so
   * change tracking and submit treat the whole selection as one field.
   *  locked(code) -> text: shows the box ticked and disabled, with the reason (e.g. "From role Physician").
   *  readOnly: every box disabled.
   */
  function privilegeChecklist(catalog, selected, { name = 'privileges', locked = () => null, readOnly = false, hint, disabledCodes = [] } = {}) {
    const notGrantable = new Set(disabledCodes);
    const hidden = el('input', { type: 'hidden', name });
    const chosen = new Set(selected);
    const sync = (notify) => {
      hidden.value = JSON.stringify([...chosen].sort());
      if (notify) hidden.dispatchEvent(new Event('input', { bubbles: true }));
    };
    const categories = [...new Set(catalog.map((p) => p.category))];
    const groups = categories.map((category) =>
      el(
        'div',
        { class: 'priv-category' },
        el('div', { class: 'priv-category-name', text: category }),
        catalog
          .filter((p) => p.category === category)
          .map((p) => {
            const lockReason = locked(p.code);
            const box = el('input', {
              type: 'checkbox',
              value: p.code,
              checked: chosen.has(p.code) || Boolean(lockReason),
              disabled: readOnly || Boolean(lockReason) || notGrantable.has(p.code),
            });
            box.addEventListener('change', (e) => {
              e.stopPropagation();
              if (box.checked) chosen.add(p.code);
              else chosen.delete(p.code);
              sync(true);
            });
            return el(
              'label',
              { class: `priv-option${lockReason ? ' locked' : ''}`, title: p.description || '' },
              box,
              el(
                'span',
                { class: 'priv-text' },
                el('span', { class: 'priv-name', text: p.name }),
                lockReason
                  ? el('span', { class: 'priv-source', text: lockReason })
                  : notGrantable.has(p.code)
                    ? el('span', { class: 'priv-source muted', text: 'You do not hold this here' })
                    : null
              )
            );
          })
      )
    );
    sync(false);
    return el(
      'div',
      { class: 'form-field wide', 'data-field': name },
      hint ? el('div', { class: 'membership-help', text: hint }) : null,
      hidden,
      el('div', { class: 'priv-grid' }, groups),
      el('div', { class: 'field-error', hidden: true })
    );
  }

  const describeSource = (s) =>
    s.type === 'user'
      ? `Added for this user${s.grantedBy ? ` by ${s.grantedBy}` : ''}`
      : `From role ${s.roleName}${s.hospitalName ? ` at ${s.hospitalName}` : ' (main role)'}`;

  /**
   * Edit Privileges for one user: privileges from their roles are ticked and locked, showing where they come
   * from; the others can be ticked to give this user extra privileges.
   */
  /**
   * Edit Privileges, per hospital: for each hospital the user belongs to (that the editor can see), the privileges
   * from their role there are ticked and locked; other privileges can be ticked to give them at that hospital only.
   * One hospital is edited at a time.
   */
  async function openEditUserPrivileges(user, { onDone, hospitalId: startHospital } = {}) {
    showLoading('Edit privileges');
    let data;
    let catalog;
    try {
      [data, catalog] = await Promise.all([getJson(`/api/admin/users/${encodeURIComponent(user.id)}/privileges`), loadPrivileges()]);
    } catch (err) {
      if (err.message !== 'unauthenticated') showLoadError(err.message);
      return;
    }
    if ($('form-drawer').hidden) return;

    if (data.user.isSystemAdmin) {
      const form = formShell('Save privileges', {}, el('div', { class: 'form-alert info', role: 'note' }, el('span', {
        text: `${data.user.displayName} is a system administrator and has every privilege in every hospital.`,
      })));
      form.querySelector('button[type="submit"]').hidden = true;
      open(`Privileges: ${data.user.displayName}`, data.user.username, form);
      return;
    }
    if (!data.hospitals.length) {
      showLoadError('This user does not belong to any hospital you have access to.');
      return;
    }

    const current = data.hospitals.find((h) => h.hospitalId === startHospital) || data.hospitals[0];
    const roleLabel = (srcs) => srcs.filter((x) => x.type === 'role').map((x) => `From role ${x.roleName}`).join(' · ');
    const extraLabel = (srcs) => {
      const x = srcs.find((y) => y.type === 'user');
      return x ? `Added for this hospital${x.grantedBy ? ` by ${x.grantedBy}` : ''}` : '';
    };

    const tabs = el(
      'nav',
      { class: 'segmented priv-hospital-tabs', 'aria-label': 'Hospital' },
      data.hospitals.map((h) =>
        el('button', {
          type: 'button',
          class: 'segment',
          'aria-current': h.hospitalId === current.hospitalId ? 'page' : null,
          text: h.hospitalName,
          onclick: async () => {
            if (h.hospitalId === current.hospitalId) return;
            if (active?.isDirty()) {
              const ok = await confirmDialog({ title: 'Discard unsaved changes?', message: 'Switching hospital discards the changes you made here.', confirmLabel: 'Discard and switch' });
              if (!ok) return;
            }
            openEditUserPrivileges(user, { onDone, hospitalId: h.hospitalId });
          },
        })
      )
    );

    const here = current.sources;
    const effective = catalog.filter((p) => (here[p.code] || []).length);
    const grantable = current.grantable ? new Set(current.grantable) : null;
    const intro = current.canEdit
      ? `At ${current.hospitalName} this user is ${current.roleName}. Privileges from that role are ticked and locked (change them on the Roles screen). Tick others to give them at ${current.hospitalName} only.`
      : `At ${current.hospitalName} this user is ${current.roleName}. You can view these privileges but not change them: ${
          data.user.username === 'HSCALEADMIN'
            ? 'only HSCALEADMIN can change the HSCALEADMIN account'
            : data.user.id === helpers.currentUserId()
              ? 'your own privileges must be changed by another administrator'
              : `that needs "Can edit privileges" at ${current.hospitalName}`
        }.`;

    const form = formShell(
      'Save privileges',
      { edit: current.canEdit },
      data.hospitals.length > 1 ? tabs : null,
      el('div', { class: 'form-alert info', role: 'note' }, el('span', { text: intro })),
      el(
        'fieldset',
        { class: 'form-section' },
        el('legend', { text: `Privileges at ${current.hospitalName}` }),
        el(
          'div',
          { class: 'form-grid' },
          privilegeChecklist(catalog, current.extra, {
            locked: (code) => roleLabel(here[code] || []) || null,
            // Privileges the editor does not hold at this hospital cannot be handed out by them.
            disabledCodes: current.canEdit && grantable ? catalog.map((p) => p.code).filter((c) => !grantable.has(c) && !current.extra.includes(c)) : [],
            readOnly: !current.canEdit,
          })
        )
      ),
      el(
        'section',
        { class: 'detail-section' },
        el('h3', { text: `Privileges at ${current.hospitalName} (${effective.length} of ${catalog.length})` }),
        effective.length
          ? el(
              'ul',
              { class: 'priv-summary' },
              effective.map((p) => el('li', null, el('strong', { text: p.name }), el('span', { text: [roleLabel(here[p.code]), extraLabel(here[p.code])].filter(Boolean).join(' · ') })))
            )
          : el('p', { class: 'muted', text: 'No privileges at this hospital.' })
      )
    );
    if (!current.canEdit) form.querySelector('button[type="submit"]').hidden = true;

    open(`Privileges: ${data.user.displayName}`, `${data.user.username} · ${current.hospitalName}`, form);
    if (!current.canEdit) return;
    wireForm(form, {
      mode: 'edit',
      submitLabel: 'Save privileges',
      submit: (changes) =>
        sendJson('PUT', `/api/admin/users/${encodeURIComponent(user.id)}/privileges`, {
          hospitalId: current.hospitalId,
          privileges: JSON.parse(changes.privileges),
        }),
      onSuccess: (result) => onDone?.(result),
    });
  }

  /* ---------- Role form ---------- */

  const codeFromName = (name) =>
    name
      .toUpperCase()
      .replace(/[^A-Z0-9]+/g, '_')
      .replace(/^[^A-Z]+/, '')
      .replace(/_+$/, '')
      .slice(0, 30);

  const roleNameField = (name) => field('Role name', name, { required: true, wide: true, hint: 'Shown on screens, e.g. "Radiologist".' });
  const roleDescriptionField = () =>
    field('Description', el('textarea', { name: 'description', rows: '4', maxlength: '400' }), {
      wide: true,
      hint: 'What people with this role do in HScale (optional).',
    });

  /** opts.noPrivilegeEdit: the editor may change the role but not its privileges ("Can edit privileges" missing). */
  function rolePrivilegesGroup(catalog, selected, isAdminRole, { readOnly = false, hospitalName = null, noPrivilegeEdit = false } = {}) {
    return el(
      'fieldset',
      { class: 'form-section' },
      el('legend', { text: 'Privileges' }),
      el(
        'div',
        { class: 'form-grid' },
        privilegeChecklist(catalog, selected, {
          readOnly: isAdminRole || readOnly || noPrivilegeEdit,
          hint: isAdminRole
            ? 'The System Administrator role always has every privilege.'
            : noPrivilegeEdit
              ? `Changing a role's privileges needs "Can edit privileges"${hospitalName ? ` at ${hospitalName}` : ''}.`
              : hospitalName
                ? `Every user with this role at ${hospitalName} gets these privileges there.`
                : 'New hospitals copy these privileges with the role. Changing them here does not change existing hospitals.',
        })
      )
    );
  }

  /** hospital: { id, name } adds the role to that hospital only; null adds a default role. */
  async function openAddRole({ hospital = null, onSaved }) {
    let catalog;
    try {
      catalog = await loadPrivileges();
    } catch (err) {
      if (err.message !== 'unauthenticated') helpers.toast('Could not load the privilege list. Please try again.');
      return;
    }
    const name = input('name', { maxlength: '100' });
    const code = input('code', { maxlength: '30', autocapitalize: 'characters', spellcheck: 'false' });
    let codeEdited = false;
    name.addEventListener('input', () => {
      if (!codeEdited) code.value = codeFromName(name.value);
    });
    code.addEventListener('input', () => {
      codeEdited = code.value.trim() !== '';
      code.value = code.value.toUpperCase();
    });

    const form = formShell(
      'Add role',
      {},
      group(
        'Role',
        roleNameField(name),
        field('Role code', code, {
          required: true,
          wide: true,
          hint: 'Short unique code used by the system, e.g. RADIOLOGIST. Filled in from the name; you can change it.',
        }),
        roleDescriptionField()
      ),
      rolePrivilegesGroup(catalog, [], false, {
        hospitalName: hospital?.name,
        noPrivilegeEdit: !helpers.isSystemAdmin() && !(hospital && helpers.hasPrivilegeAt('PRIVILEGES_EDIT', hospital.id)),
      })
    );

    open(
      'Add role',
      hospital ? `For ${hospital.name} only. Other hospitals are not affected.` : 'A default role: every hospital created from now on starts with it. Existing hospitals are not affected.',
      form
    );
    wireForm(form, {
      mode: 'create',
      submitLabel: 'Add role',
      submit: (values) => sendJson('POST', '/api/admin/roles', { ...values, privileges: JSON.parse(values.privileges), hospitalId: hospital?.id ?? null }),
      onSuccess: ({ role }) => onSaved(role),
    });
  }

  async function openEditRole(roleId, { onSaved, onDeleted }) {
    showLoading('Edit role');
    let role;
    let catalog;
    try {
      [{ role }, catalog] = await Promise.all([getJson(`/api/admin/roles/${encodeURIComponent(roleId)}`), loadPrivileges()]);
    } catch (err) {
      if (err.message !== 'unauthenticated') showLoadError(err.message);
      return;
    }
    if ($('form-drawer').hidden) return;

    const m = role.meta;
    const del = {
      allowed: role.canDelete.allowed,
      reason: role.canDelete.reason,
      onClick: async () => {
        const unsaved = active?.isDirty();
        const ok = await confirmDialog({
          title: `Delete the ${role.fields.name} role?`,
          message: `The role ${role.code} will be removed permanently. This cannot be undone.`,
          details: [
            'No users have this role, so no accounts are affected.',
            ...(unsaved ? ['Your unsaved changes on this form are discarded.'] : []),
          ],
          confirmLabel: 'Delete role',
        });
        if (!ok) return;
        const deleted = await deleteRecord(form, { path: `/api/admin/roles/${encodeURIComponent(role.id)}`, version: role.version, label: 'role' });
        if (!deleted) return;
        close(true);
        onDeleted(deleted);
      },
    };
    const form = formShell(
      'Update',
      { edit: true, del },
      group(
        'Role',
        roleNameField(input('name', { maxlength: '100' })),
        field('Role code', input('code', { value: role.code, disabled: true, 'data-locked': '1' }), {
          wide: true,
          hint: 'The code cannot be changed: HScale uses it to recognise the role.',
        }),
        roleDescriptionField()
      ),
      rolePrivilegesGroup(catalog, role.fields.privileges, role.code === 'ADMIN', {
        readOnly: !role.canEdit,
        hospitalName: role.hospitalName,
        noPrivilegeEdit: role.canEdit && !role.canEditPrivileges,
      }),
      readOnlyGroup('Record', [
        ['Hospital', role.hospitalName || 'Default role (copied to new hospitals)'],
        ['Users with this role', String(m.userCount)],
        ['Created', helpers.formatDateTime(m.createdAt)],
        ['Last updated', helpers.formatDateTime(m.updatedAt)],
        ['Updated by', m.updatedBy],
        ...(role.canDelete.allowed ? [] : [['Cannot be deleted', role.canDelete.reason]]),
      ])
    );
    const { privileges: _rolePrivileges, ...roleFields } = role.fields;
    fillValues(form, roleFields);

    if (!role.canEdit) {
      makeReadOnly(
        form,
        role.hospitalName
          ? `You can view this role but not change it. Changing ${role.hospitalName}'s roles needs "Can edit users" there.`
          : 'This is a default role, copied to each new hospital. Only a system administrator can change it.'
      );
    }
    open(role.fields.name, [`Role code ${role.code}`, role.hospitalName || 'Default role'].join(' · '), form);
    wireForm(form, {
      mode: 'edit',
      submitLabel: 'Update',
      submit: (changes) => {
        if ('privileges' in changes) changes.privileges = JSON.parse(changes.privileges);
        return sendJson('PUT', `/api/admin/roles/${encodeURIComponent(role.id)}`, { version: role.version, changes });
      },
      onSuccess: (result) => onSaved(result),
    });
  }

  /* ---------- Hospitals and imaging centers ---------- */

  const addressGroup = () =>
    group(
      'Address',
      field('Address line 1', input('addressLine1', { maxlength: '200' }), { wide: true }),
      field('Address line 2', input('addressLine2', { maxlength: '200' }), { wide: true }),
      field('City', input('city', { maxlength: '100' })),
      field('State / Province', input('stateProvince', { maxlength: '100' })),
      field('Postal code', input('postalCode', { maxlength: '20' })),
      field('Country', input('country', { maxlength: '100' }))
    );

  const contactGroup = (titleExample) =>
    group(
      'Point of contact',
      field('Name', input('contactName', { maxlength: '150' })),
      field('Title', input('contactTitle', { maxlength: '100', placeholder: titleExample })),
      field('Phone', input('contactPhone', { type: 'tel', maxlength: '30' })),
      field('Email', input('contactEmail', { type: 'email', maxlength: '256' }))
    );

  const activeToggle = activeCheckbox;

  function hospitalForm(submitLabel, { edit, meta } = {}) {
    return formShell(
      submitLabel,
      { edit },
      group(
        'Hospital',
        field('Hospital name', input('name', { maxlength: '200' }), { required: true, wide: true }),
        field('Issuer of Patient ID', input('issuerOfPatientId', { maxlength: '64', spellcheck: 'false' }), {
          required: true,
          wide: true,
          hint: 'Identifies who assigns this hospital\'s patient IDs (DICOM 0010,0021). Unique per hospital, up to 64 characters, no backslash.',
        }),
        activeToggle('Inactive hospitals stay on record but are marked as not in use.')
      ),
      addressGroup(),
      contactGroup('e.g. Practice Manager'),
      meta
        ? readOnlyGroup('Record', [
            ['Users', String(meta.userCount)],
            ['Active users', String(meta.activeCount)],
            ['Created', helpers.formatDateTime(meta.createdAt)],
            ['Last updated', helpers.formatDateTime(meta.updatedAt)],
            ['Updated by', meta.updatedBy],
          ])
        : null
    );
  }

  function openAddHospital({ onSaved }) {
    const form = hospitalForm('Add hospital');
    open('Add hospital', 'Fields marked * are required.', form);
    wireForm(form, {
      mode: 'create',
      submitLabel: 'Add hospital',
      submit: (values) => sendJson('POST', '/api/admin/hospitals', values),
      onSuccess: ({ hospital }) => onSaved(hospital),
    });
  }

  async function openEditHospital(id, { onSaved }) {
    showLoading('Edit hospital');
    let hospital;
    try {
      ({ hospital } = await getJson(`/api/admin/hospitals/${encodeURIComponent(id)}`));
    } catch (err) {
      if (err.message !== 'unauthenticated') showLoadError(err.message);
      return;
    }
    if ($('form-drawer').hidden) return;
    const form = hospitalForm('Update', { edit: true, meta: hospital.meta });
    fillValues(form, hospital.fields);
    open(hospital.fields.name, `Issuer of Patient ID ${hospital.fields.issuerOfPatientId}`, form);
    wireForm(form, {
      mode: 'edit',
      submitLabel: 'Update',
      submit: (changes) => sendJson('PUT', `/api/admin/hospitals/${encodeURIComponent(hospital.id)}`, { version: hospital.version, changes }),
      onSuccess: (result) => onSaved(result),
    });
  }

  /**
   * Modality picker: one checkbox per modality. The selection lives in a hidden "modalities" input (sorted
   * JSON array) so validation and change tracking treat it as a single field.
   */
  function modalitiesField(modalities, selected) {
    const hidden = el('input', { type: 'hidden', name: 'modalities' });
    const chosen = new Set(selected);
    const sync = (notify) => {
      hidden.value = JSON.stringify([...chosen].sort());
      if (notify) hidden.dispatchEvent(new Event('input', { bubbles: true }));
    };
    const count = el('span', { class: 'modality-count' });
    const updateCount = () => {
      count.textContent = chosen.size ? `${chosen.size} selected` : 'None selected';
    };
    const boxes = modalities.map((m) => {
      const box = el('input', { type: 'checkbox', value: m.code, checked: chosen.has(m.code) });
      box.addEventListener('change', (e) => {
        e.stopPropagation();
        if (box.checked) chosen.add(m.code);
        else chosen.delete(m.code);
        updateCount();
        sync(true);
      });
      return el('label', { class: 'modality-option' }, box, el('span', { class: 'modality-code', text: m.code }), el('span', { class: 'modality-name', text: m.name }));
    });
    sync(false);
    updateCount();
    return el(
      'div',
      { class: 'form-field wide', 'data-field': 'modalities' },
      el('div', { class: 'modality-head' }, el('span', { text: 'Resources available at this center (DICOM modality codes).' }), count),
      hidden,
      el('div', { class: 'modality-grid' }, boxes),
      el('div', { class: 'field-error', hidden: true })
    );
  }

  function facilityForm(submitLabel, modalities, selected, { edit, meta, hospitalName } = {}) {
    return formShell(
      submitLabel,
      { edit },
      group(
        'Imaging center',
        hospitalName ? field('Hospital', el('input', { type: 'text', value: hospitalName, disabled: true }), { hint: 'Imaging centers belong to one hospital.' }) : null,
        field('Imaging center name', input('name', { maxlength: '200' }), { required: true, wide: true }),
        activeToggle('Inactive centers stay on record but are marked as not in use.')
      ),
      el('fieldset', { class: 'form-section' }, el('legend', { text: 'Modalities' }), el('div', { class: 'form-grid' }, modalitiesField(modalities, selected))),
      addressGroup(),
      contactGroup('e.g. Imaging Manager'),
      meta
        ? readOnlyGroup('Record', [
            ['Created', helpers.formatDateTime(meta.createdAt)],
            ['Last updated', helpers.formatDateTime(meta.updatedAt)],
            ['Updated by', meta.updatedBy],
          ])
        : null
    );
  }

  const parseModalities = (values) => {
    if ('modalities' in values) values.modalities = JSON.parse(values.modalities);
    return values;
  };

  /** hospital: { id, name } — the hospital the new center belongs to. */
  async function openAddFacility(hospital, { onSaved }) {
    let modalities;
    try {
      ({ modalities } = await getJson('/api/admin/modalities'));
    } catch (err) {
      if (err.message !== 'unauthenticated') helpers.toast('Could not load the modality list. Please try again.');
      return;
    }
    const form = facilityForm('Add imaging center', modalities, [], { hospitalName: hospital.name });
    open('Add imaging center', `At ${hospital.name}. Fields marked * are required.`, form);
    wireForm(form, {
      mode: 'create',
      submitLabel: 'Add imaging center',
      submit: (values) => sendJson('POST', `/api/admin/hospitals/${encodeURIComponent(hospital.id)}/imaging-centers`, parseModalities(values)),
      onSuccess: ({ facility }) => onSaved(facility),
    });
  }

  async function openEditFacility(id, { onSaved }) {
    showLoading('Edit imaging center');
    let facility;
    let modalities;
    try {
      [{ facility }, { modalities }] = await Promise.all([getJson(`/api/admin/imaging-centers/${encodeURIComponent(id)}`), getJson('/api/admin/modalities')]);
    } catch (err) {
      if (err.message !== 'unauthenticated') showLoadError(err.message);
      return;
    }
    if ($('form-drawer').hidden) return;
    const { modalities: selected, ...fields } = facility.fields;
    const form = facilityForm('Update', modalities, selected, { edit: true, meta: facility.meta, hospitalName: facility.hospitalName });
    fillValues(form, fields);
    open(fields.name, selected.length ? selected.join(' · ') : 'No modalities listed', form);
    wireForm(form, {
      mode: 'edit',
      submitLabel: 'Update',
      submit: (changes) => sendJson('PUT', `/api/admin/imaging-centers/${encodeURIComponent(facility.id)}`, { version: facility.version, changes: parseModalities(changes) }),
      onSuccess: (result) => onSaved(result),
    });
  }

  /* ---------- Public API ---------- */

  function init(deps) {
    helpers = deps;
    $('form-drawer-close').addEventListener('click', () => close());
    $('form-drawer-backdrop').addEventListener('click', () => close());
    $('form-drawer').addEventListener('keydown', onKeydown);
  }

  window.HScaleForms = {
    init,
    openAddUser,
    openEditUser,
    openAddRole,
    openEditRole,
    openAddHospital,
    openEditHospital,
    openAddFacility,
    openEditFacility,
    openChangeOwnPassword,
    openEditUserPrivileges,
    close: () => close(true),
    // Building blocks for other screens' forms (patients), so they share change tracking and validation.
    kit: { el, field, input, suggestInput, select, group, readOnlyGroup, formShell, wireForm, fillValues, open, showLoading, showLoadError, confirmDialog, viewDocument, makeReadOnly, sendJson, getJson, showFormAlert, isDirty: () => Boolean(active?.isDirty()) },
  };
})();
