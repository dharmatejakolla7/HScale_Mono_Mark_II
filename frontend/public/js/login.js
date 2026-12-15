(function () {
  'use strict';

  const REMEMBER_KEY = 'hscale.username';

  const form = document.getElementById('login-form');
  const username = document.getElementById('username');
  const password = document.getElementById('password');
  const remember = document.getElementById('remember');
  const button = document.getElementById('login-button');
  const errorBox = document.getElementById('login-error');
  const errorText = document.getElementById('login-error-text');
  const toggle = document.getElementById('toggle-password');
  const capsHint = document.getElementById('caps-hint');

  document.getElementById('year').textContent = new Date().getFullYear();

  function storageGet(key) {
    try {
      return window.localStorage.getItem(key);
    } catch {
      return null;
    }
  }

  function storageSet(key, value) {
    try {
      if (value === null) window.localStorage.removeItem(key);
      else window.localStorage.setItem(key, value);
    } catch {
      // storage unavailable (private mode / policy); remembering the username is optional
    }
  }

  const saved = storageGet(REMEMBER_KEY);
  if (saved) {
    username.value = saved;
    remember.checked = true;
    password.focus();
  }

  function showError(message, field) {
    errorText.textContent = message;
    errorBox.hidden = false;
    username.removeAttribute('aria-invalid');
    password.removeAttribute('aria-invalid');
    if (field) {
      field.setAttribute('aria-invalid', 'true');
      field.focus();
    }
  }

  function clearError() {
    errorBox.hidden = true;
    username.removeAttribute('aria-invalid');
    password.removeAttribute('aria-invalid');
  }

  function setBusy(busy) {
    button.disabled = busy;
    button.innerHTML = busy
      ? '<span class="spinner" aria-hidden="true"></span><span class="btn-label">Signing in&hellip;</span>'
      : '<span class="btn-label">Sign in</span>';
  }

  toggle.addEventListener('click', () => {
    const show = password.type === 'password';
    password.type = show ? 'text' : 'password';
    toggle.setAttribute('aria-pressed', String(show));
    toggle.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
    password.focus();
  });

  password.addEventListener('keyup', (e) => {
    if (typeof e.getModifierState === 'function') capsHint.hidden = !e.getModifierState('CapsLock');
  });
  password.addEventListener('blur', () => {
    capsHint.hidden = true;
  });
  [username, password].forEach((el) => el.addEventListener('input', clearError));

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    clearError();

    const user = username.value.trim();
    if (!user) return showError('Enter your username.', username);
    if (!password.value) return showError('Enter your password.', password);

    setBusy(true);
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ username: user, password: password.value }),
      });

      if (res.ok) {
        storageSet(REMEMBER_KEY, remember.checked ? user : null);
        window.location.replace('/app?welcome=1');
        return;
      }

      const body = await res.json().catch(() => ({}));
      const message = body.error?.message || 'Sign-in failed. Please try again.';
      password.value = '';
      showError(message, body.error?.code === 'VALIDATION' ? username : password);
    } catch {
      showError('Cannot reach the HScaleExpress service. Check that it is running and try again.');
    } finally {
      setBusy(false);
    }
  });
})();
