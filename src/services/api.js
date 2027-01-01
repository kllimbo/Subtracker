import { API_ORIGIN } from '../core/config.js';

export class ApiError extends Error {
  constructor(status, code = 'http_' + status) {
    super(code);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

let customFetcher = null;

export function setApiFetcher(fn) {
  customFetcher = typeof fn === 'function' ? fn : null;
}

export function resetApiFetcher() {
  customFetcher = null;
}

function getFetcher() {
  return customFetcher || globalThis.fetch;
}

export function apiUrl(path) {
  return `${API_ORIGIN}/api/${String(path).replace(/^\/+/, '')}`;
}

function buildAbortSignal(callerSignal, timeoutMs) {
  const controller = new AbortController();
  const onAbort = () => controller.abort(callerSignal.reason);
  if (callerSignal) {
    if (callerSignal.aborted) {
      controller.abort(callerSignal.reason);
    } else {
      callerSignal.addEventListener('abort', onAbort, { once: true });
    }
  }
  const timer = setTimeout(
    () => controller.abort(new DOMException('Timeout', 'TimeoutError')),
    timeoutMs,
  );
  return {
    signal: controller.signal,
    cleanup() {
      clearTimeout(timer);
      if (callerSignal) callerSignal.removeEventListener('abort', onAbort);
    },
  };
}

export async function apiRequest(
  path,
  { method = 'GET', body, signal, timeoutMs = 15000, expectBlob = false } = {},
) {
  const headers = {};
  const init = {
    method,
    credentials: 'include',
    headers,
  };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const guard = buildAbortSignal(signal, timeoutMs);
  init.signal = guard.signal;
  try {
    const response = await getFetcher()(apiUrl(path), init);
    if (!response.ok) {
      let code = 'http_' + response.status;
      try {
        const data = await response.json();
        if (data && typeof data.error === 'string' && data.error) code = data.error;
      } catch {
        /* Ignore non-JSON error responses. */
      }
      throw new ApiError(response.status, code);
    }
    if (response.status === 204) return null;
    if (expectBlob) return response.blob();
    return response.json();
  } finally {
    guard.cleanup();
  }
}

export const authApi = {
  register(payload) {
    return apiRequest('auth/register', { method: 'POST', body: payload });
  },
  login(payload) {
    return apiRequest('auth/login', { method: 'POST', body: payload });
  },
  logout() {
    return apiRequest('auth/logout', { method: 'POST' });
  },
  me(options) {
    return apiRequest('auth/me', options);
  },
  verifyEmail(token) {
    return apiRequest('auth/verify-email', { method: 'POST', body: { token } });
  },
  requestReset(email) {
    return apiRequest('auth/request-reset', { method: 'POST', body: { email } });
  },
  resetPassword(token, password) {
    return apiRequest('auth/reset-password', { method: 'POST', body: { token, password } });
  },
  changePassword(currentPassword, newPassword) {
    return apiRequest('auth/change-password', {
      method: 'POST',
      body: { currentPassword, newPassword },
    });
  },
  deleteAccount(password) {
    return apiRequest('auth/account', { method: 'DELETE', body: { password } });
  },
  listSessions() {
    return apiRequest('auth/sessions');
  },
  revokeSession(id) {
    return apiRequest(`auth/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },
};

export const syncApi = {
  sync(payload, options) {
    return apiRequest('sync', { method: 'POST', body: payload, timeoutMs: 25000, ...options });
  },
  migrate(payload, options) {
    return apiRequest('sync/migrate', {
      method: 'POST',
      body: payload,
      timeoutMs: 45000,
      ...options,
    });
  },
};

export const mediaApi = {
  upload({ contentType, dataBase64 }, options) {
    return apiRequest('media', {
      method: 'POST',
      body: { contentType, dataBase64 },
      timeoutMs: 25000,
      ...options,
    });
  },
  fetchBlob(sha256, options) {
    return apiRequest(`media/${encodeURIComponent(sha256)}`, {
      method: 'GET',
      expectBlob: true,
      timeoutMs: 20000,
      ...options,
    });
  },
  remove(sha256, options) {
    return apiRequest(`media/${encodeURIComponent(sha256)}`, { method: 'DELETE', ...options });
  },
};
