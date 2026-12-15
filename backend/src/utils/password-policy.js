'use strict';

/** Returns why `password` is not acceptable for `username`, or null when it is. */
function passwordProblem(password, username) {
  if (typeof password !== 'string' || !password) return 'Enter a password.';
  if (password.length < 8 || password.length > 128) return 'Use 8 to 128 characters.';
  if (!/[a-z]/.test(password) || !/[A-Z]/.test(password) || !/\d/.test(password)) {
    return 'Include upper-case and lower-case letters and at least one digit.';
  }
  if (username && password.toUpperCase().includes(String(username).toUpperCase())) {
    return 'The password must not contain the username.';
  }
  return null;
}

module.exports = { passwordProblem };
