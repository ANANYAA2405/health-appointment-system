'use strict';

class AppError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
    this.expected = true;
  }
}

const badRequest = (msg, details) => new AppError(400, 'bad_request', msg, details);
const unauthorized = (msg = 'Sign in to continue.') => new AppError(401, 'unauthorized', msg);
const forbidden = (msg = 'You do not have access to this.') => new AppError(403, 'forbidden', msg);
const notFound = (msg = 'Not found.') => new AppError(404, 'not_found', msg);
const conflict = (msg, details) => new AppError(409, 'conflict', msg, details);
const gone = (msg) => new AppError(410, 'gone', msg);
const tooMany = (msg = 'Too many attempts. Try again shortly.') => new AppError(429, 'rate_limited', msg);
const serverError = (msg = 'Something went wrong on our side.') => new AppError(500, 'server_error', msg);

module.exports = {
  AppError, badRequest, unauthorized, forbidden, notFound,
  conflict, gone, tooMany, serverError,
};
