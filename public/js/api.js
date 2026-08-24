/* Thin fetch wrapper. Every call goes through here so error shape, credentials
   and idempotency keys are handled in exactly one place. */
(function (global) {
  'use strict';

  function idempotencyKey() {
    if (global.crypto && global.crypto.randomUUID) return global.crypto.randomUUID();
    return `k${Date.now()}${Math.random().toString(16).slice(2)}`;
  }

  async function request(method, path, body, options) {
    const opts = options || {};
    const headers = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (opts.idempotencyKey) headers['Idempotency-Key'] = opts.idempotencyKey;

    let res;
    try {
      res = await fetch(path, {
        method,
        headers,
        credentials: 'same-origin',
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (networkError) {
      const err = new Error('No connection to the clinic server. Check your network and try again.');
      err.code = 'offline';
      throw err;
    }

    if (res.status === 204) return null;
    const contentType = res.headers.get('content-type') || '';
    if (!contentType.includes('application/json')) {
      if (res.ok) return res.text();
      const err = new Error(`Request failed (${res.status}).`);
      err.status = res.status;
      throw err;
    }

    const payload = await res.json().catch(() => ({}));
    if (!res.ok) {
      const info = payload.error || {};
      const err = new Error(info.message || `Request failed (${res.status}).`);
      err.status = res.status;
      err.code = info.code;
      err.details = info.details;
      throw err;
    }
    return payload;
  }

  const api = {
    idempotencyKey,
    get: (p) => request('GET', p),
    post: (p, b, o) => request('POST', p, b === undefined ? {} : b, o),
    patch: (p, b) => request('PATCH', p, b || {}),
    del: (p) => request('DELETE', p),

    session: () => request('GET', '/api/auth/session'),
    login: (email, password) => request('POST', '/api/auth/login', { email, password }),
    register: (data) => request('POST', '/api/auth/register', data),
    logout: () => request('POST', '/api/auth/logout', {}),
  };

  global.api = api;
})(window);
