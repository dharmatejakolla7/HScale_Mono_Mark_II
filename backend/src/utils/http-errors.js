'use strict';

/** Errors whose message is safe to show the user. `fields` maps a form field name to its message. */
class HttpError extends Error {
  constructor(status, code, message, fields) {
    super(message);
    this.status = status;
    this.code = code;
    if (fields) this.fields = fields;
  }
}

class ValidationError extends HttpError {
  constructor(fields, message = 'Please correct the highlighted fields.') {
    super(400, 'VALIDATION', message, fields);
  }
}

class ConflictError extends HttpError {
  constructor(fields, message = 'Some of these details are already in use.') {
    super(409, 'CONFLICT', message, fields);
  }
}

module.exports = { HttpError, ValidationError, ConflictError };
