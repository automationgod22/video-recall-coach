// One way to talk to the app's API. Errors come back as ApiError with the server's
// plain-language message, ready to show.

export class ApiError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export async function api(method, path, body) {
  const options = { method, headers: { accept: 'application/json' }, credentials: 'same-origin' };
  if (method !== 'GET' && method !== 'DELETE') {
    options.headers['content-type'] = 'application/json';
    options.body = JSON.stringify(body === undefined ? {} : body);
  }
  let res;
  try {
    res = await fetch(path, options);
  } catch {
    throw new ApiError(0, 'offline', 'Cannot reach the app. Is it still running? Your typing is kept on this page.');
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (res.status === 401 && data && data.error && data.error.code === 'auth_required') {
    location.href = '/login';
    throw new ApiError(401, 'auth_required', 'Sign in first.');
  }
  if (!res.ok) {
    const err = (data && data.error) || {};
    throw new ApiError(res.status, err.code || 'error', err.message || `The app answered with HTTP ${res.status}.`, err);
  }
  return data;
}
