/* HScale - Settings screen: system configuration for people holding "Can view system settings" (and, to change
   values, "Can change system settings"). The server decides what is allowed; this screen only reflects it. */
(() => {
  'use strict';

  let helpers = null;
  let kit = null;
  const $ = (id) => document.getElementById(id);

  const when = (s) => helpers.formatDateTime(s.updatedAt);

  function showError(wrapper, message) {
    const slot = wrapper.querySelector('.field-error');
    wrapper.classList.toggle('invalid', Boolean(message));
    slot.hidden = !message;
    slot.textContent = message || '';
  }

  function settingCard(s, canEdit, onSaved) {
    const control = kit.input(s.key, { value: s.value, placeholder: s.placeholder, spellcheck: 'false', readonly: !canEdit });
    const wrapper = kit.field(s.label, control, { wide: true });
    wrapper.querySelector('label').after(kit.el('div', { class: 'field-hint', text: s.description }));

    const status = kit.el('div', { class: 'field-hint' });
    const using = s.isDefault ? 'Using the default folder' : 'Changed from the default';
    status.textContent = `${using}: ${s.isDefault ? s.defaultValue : s.value}.${s.defaultValue && !s.isDefault ? ` Default: ${s.defaultValue}.` : ''}${
      s.updatedAt ? ` Last changed ${when(s)}${s.updatedBy ? ` by ${s.updatedBy}` : ''}.` : ''
    }`;

    const saveBtn = kit.el('button', { type: 'submit', class: 'btn btn-primary', text: 'Save', disabled: true });

    async function save(value) {
      showError(wrapper, '');
      saveBtn.disabled = true;
      try {
        await kit.sendJson('PUT', '/api/settings', { settings: { [s.key]: value } });
        helpers.toast(`${s.label} was updated.`);
        onSaved();
      } catch (err) {
        if (err.message === 'unauthenticated') return;
        showError(wrapper, err.fields?.[s.key] || err.message);
        saveBtn.disabled = false;
      }
    }

    control.addEventListener('input', () => {
      saveBtn.disabled = control.value.trim() === s.value.trim();
      wrapper.classList.toggle('changed', !saveBtn.disabled);
    });

    const resetBtn = kit.el('button', { type: 'button', class: 'btn btn-ghost', text: 'Use default', disabled: s.isDefault });
    resetBtn.addEventListener('click', async () => {
      const ok = await kit.confirmDialog({
        title: `Use the default ${s.label.toLowerCase()}?`,
        message: `New uploads will go to ${s.defaultValue}. Documents already saved stay where they are and keep opening.`,
        confirmLabel: 'Use default',
      });
      if (ok) save('');
    });

    const form = kit.el(
      'form',
      { class: 'form-grid', novalidate: true },
      wrapper,
      status,
      canEdit ? kit.el('div', { class: 'form-field wide', style: 'display:flex;gap:10px' }, saveBtn, resetBtn) : null
    );
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      if (!saveBtn.disabled) save(control.value);
    });
    return form;
  }

  /* ---------- Patient documents folders ---------- */

  let pollTimer = null;

  function folderRow(f, data, reload) {
    const badge = kit.el('span', { class: `pill${f.isActive ? '' : ' full'}`, text: f.status });
    const note = kit.el('div', { class: 'field-hint', text: f.message });
    const counts = `${f.documentCount} document${f.documentCount === 1 ? '' : 's'}${f.access === 'missing' ? ' - folder not created yet (it is created when first used)' : f.access === 'blocked' ? ' - folder cannot be reached right now' : ''}`;
    const actions = [];

    if (data.canEdit && !f.isActive) {
      actions.push(
        kit.el('button', {
          type: 'button',
          class: 'btn btn-ghost',
          text: 'Make active',
          onclick: () => act('POST', `/api/settings/document-folders/${f.id}/activate`, {}, `${f.path} is now where new documents are saved.`),
        })
      );
      if (f.documentCount === 0) {
        actions.push(
          kit.el('button', {
            type: 'button',
            class: 'btn btn-ghost',
            text: 'Remove from list',
            onclick: async () => {
              const ok = await kit.confirmDialog({
                title: 'Remove this folder from the list?',
                message: `${f.path} holds no documents. The folder itself and its files are not deleted.`,
                confirmLabel: 'Remove',
              });
              if (ok) act('DELETE', `/api/settings/document-folders/${f.id}`, {}, 'The folder was removed from the list.');
            },
          })
        );
      }
    }

    async function act(method, url, body, message) {
      try {
        await kit.sendJson(method, url, body);
        helpers.toast(message);
        reload();
      } catch (err) {
        if (err.message === 'unauthenticated') return;
        helpers.toast(err.message);
      }
    }

    return kit.el(
      'div',
      { class: 'folder-row' },
      kit.el('div', { class: 'folder-main' }, kit.el('strong', { class: 'folder-path', text: f.path }), badge, kit.el('span', { class: 'field-hint', text: counts })),
      note,
      actions.length ? kit.el('div', { class: 'folder-actions' }, actions) : null
    );
  }

  function addFolderForm(reload) {
    const control = kit.input('newFolder', { placeholder: 'E:\\HScaleDocuments2', spellcheck: 'false' });
    const wrapper = kit.field('Add a folder', control, { wide: true });
    wrapper
      .querySelector('label')
      .after(kit.el('div', { class: 'field-hint', text: 'Documents can sit in more than one folder, for example when a drive is running out of space. The new folder becomes the one new documents are saved in; the folder used until now is marked Full. Documents in both folders keep opening.' }));
    const button = kit.el('button', { type: 'submit', class: 'btn btn-primary', text: 'Add folder' });
    const form = kit.el('form', { class: 'form-grid', novalidate: true }, wrapper, kit.el('div', { class: 'form-field wide' }, button));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      showError(wrapper, '');
      button.disabled = true;
      try {
        await kit.sendJson('POST', '/api/settings/document-folders', { path: control.value });
        helpers.toast('Folder added. New documents are saved there.');
        reload();
      } catch (err) {
        if (err.message === 'unauthenticated') return;
        showError(wrapper, err.fields?.path || err.message);
      } finally {
        button.disabled = false;
      }
    });
    return form;
  }

  function moveStatusView(status) {
    if (!status || status.state === 'idle') return null;
    const running = status.state === 'running';
    const text = running
      ? `Moving documents from ${status.from} to ${status.to}: ${status.done} of ${status.total} checked (${status.moved} moved)...`
      : `Move from ${status.from} to ${status.to} ${status.state === 'finished' ? 'finished' : 'ended with problems'}: ${status.moved} moved${status.skipped ? `, ${status.skipped} changed meanwhile and skipped` : ''}${status.failed ? `, ${status.failed} could not be moved and stayed where they were` : ''}.`;
    const dismiss = running
      ? null
      : kit.el('button', {
          type: 'button',
          class: 'link-btn',
          text: 'Dismiss',
          onclick: async () => {
            await kit.sendJson('DELETE', '/api/settings/document-folders/move').catch(() => {});
            show();
          },
        });
    return kit.el(
      'div',
      { class: `form-alert ${running || status.state === 'finished' ? 'info' : ''}`, role: 'status' },
      text,
      dismiss ? kit.el('div', {}, dismiss) : null,
      status.errors?.length ? kit.el('ul', {}, status.errors.map((m) => kit.el('li', { text: m }))) : null
    );
  }

  function moveForm(data, reload) {
    const running = data.move?.state === 'running';
    const button = kit.el('button', { type: 'button', class: 'btn btn-primary', text: 'Move documents', disabled: running });
    button.addEventListener('click', () => openMoveDialog(data, reload, button));
    return kit.el(
      'div',
      { class: 'move-form' },
      kit.el('div', { class: 'field-hint', text: 'Move documents safely from one listed folder to another, for example to free up a drive. Each file is copied and verified before the old one is removed; a file that cannot be moved stays where it is.' }),
      kit.el('div', {}, button)
    );
  }

  function openMoveDialog(data, reload, opener) {
    const options = (selected) => data.folders.map((f) => kit.el('option', { value: String(f.id), ...(f.id === selected ? { selected: true } : {}), text: f.path }));
    const from = kit.el('select', { name: 'moveFrom' }, options(data.folders.find((f) => !f.isActive)?.id ?? data.folders[0].id));
    const to = kit.el('select', { name: 'moveTo' }, options(data.folders.find((f) => f.isActive)?.id));
    const error = kit.el('div', { class: 'modal-note', role: 'alert', hidden: true });
    const cancelBtn = kit.el('button', { type: 'button', class: 'btn btn-ghost btn-block', text: 'Cancel' });
    const moveBtn = kit.el('button', { type: 'button', class: 'btn btn-primary btn-block', text: 'Move documents' });

    const backdrop = kit.el(
      'div',
      { class: 'modal-backdrop' },
      kit.el(
        'div',
        { class: 'modal', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'move-title' },
        kit.el(
          'div',
          { class: 'modal-body' },
          kit.el('div', { class: 'modal-eyebrow', text: 'Patient documents' }),
          kit.el('h2', { id: 'move-title', text: 'Move documents' }),
          kit.el('p', { text: 'Every document saved in the From folder is copied to the To folder, checked, and then removed from the old folder. The application opens them from the new folder afterwards. You can keep using HScale while this runs.' }),
          kit.el('div', { class: 'form-grid', style: 'text-align:left' }, kit.field('From', from, { wide: true }), kit.field('To', to, { wide: true })),
          error,
          kit.el('div', { class: 'modal-actions' }, moveBtn, cancelBtn)
        )
      )
    );

    function close() {
      backdrop.remove();
      if (opener && document.contains(opener)) opener.focus();
    }
    cancelBtn.addEventListener('click', close);
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) close();
    });
    backdrop.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        close();
      }
    });
    moveBtn.addEventListener('click', async () => {
      error.hidden = true;
      if (from.value === to.value) {
        error.textContent = 'Choose two different folders.';
        error.hidden = false;
        return;
      }
      moveBtn.disabled = true;
      try {
        await kit.sendJson('POST', '/api/settings/document-folders/move', { fromId: Number(from.value), toId: Number(to.value) });
        close();
        reload();
      } catch (err) {
        if (err.message === 'unauthenticated') return close();
        error.textContent = err.fields?.path || err.message;
        error.hidden = false;
        moveBtn.disabled = false;
      }
    });

    document.body.append(backdrop);
    from.focus();
  }

  function foldersPanel(data, reload) {
    const status = moveStatusView(data.move);
    return kit.el(
      'section',
      { class: 'panel' },
      kit.el('div', { class: 'panel-head' }, kit.el('h3', { text: 'Patient documents folders' })),
      kit.el('div', { class: 'folder-list' }, data.folders.map((f) => folderRow(f, data, reload))),
      status,
      data.canEdit && data.folders.length > 1 ? moveForm(data, reload) : null,
      data.canEdit ? addFolderForm(reload) : null
    );
  }

  function schedulePoll(data) {
    clearTimeout(pollTimer);
    if (data.move?.state !== 'running') return;
    pollTimer = setTimeout(() => {
      if ($('view-settings').hidden) return;
      show();
    }, 2000);
  }

  function render(data, folders) {
    const body = $('settings-body');
    const groups = [...new Set(data.settings.map((s) => s.group))];
    body.replaceChildren(
      ...(data.canEdit ? [] : [kit.el('div', { class: 'form-alert info', role: 'note', text: 'You can view the settings but not change them. Changing them needs "Can change system settings".' })]),
      foldersPanel(folders, show),
      ...groups.map((group) =>
        kit.el(
          'section',
          { class: 'panel' },
          kit.el('div', { class: 'panel-head' }, kit.el('h3', { text: group })),
          data.settings.filter((s) => s.group === group).map((s) => settingCard(s, data.canEdit, show))
        )
      )
    );
  }

  async function show() {
    const body = $('settings-body');
    if (!body.children.length) body.replaceChildren(kit.el('p', { class: 'view-sub', text: 'Loading…' }));
    try {
      const [data, folders] = await Promise.all([kit.getJson('/api/settings'), kit.getJson('/api/settings/document-folders')]);
      render(data, folders);
      schedulePoll(folders);
    } catch (err) {
      if (err.message === 'unauthenticated') return;
      body.replaceChildren(kit.el('div', { class: 'form-alert', role: 'alert', text: err.message }));
    }
  }

  function init(deps) {
    helpers = deps;
    kit = window.HScaleForms.kit;
  }

  window.HScaleSettings = { init, show };
})();
