/* 统一 HTTP 客户端：AbortController 超时、非 JSON 容错解析、标准错误封装 */

export class RequestError extends Error {
  constructor(message, { status = 0, code = 'REQUEST_FAILED', data = null, raw = '' } = {}) {
    super(message);
    this.name = 'RequestError';
    this.status = status;
    this.code = code;
    this.data = data;
    this.raw = raw;
  }
}

export async function requestJSON(url, options = {}) {
  const {
    method = 'GET',
    headers = {},
    body,
    timeoutMs = 30000,
    signal: externalSignal,
    cache = 'no-store',
  } = options;

  const ctrl = new AbortController();
  let timedOut = false;
  let onExternalAbort = null;

  if (externalSignal) {
    if (externalSignal.aborted) {
      ctrl.abort(externalSignal.reason);
    } else {
      onExternalAbort = () => ctrl.abort(externalSignal.reason);
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const timer = timeoutMs > 0
    ? setTimeout(() => {
        timedOut = true;
        ctrl.abort();
      }, timeoutMs)
    : null;

  try {
    const res = await fetch(url, {
      method,
      headers,
      body,
      cache,
      signal: ctrl.signal,
    });

    const raw = await res.text();
    let parsed = null;
    if (raw.trim() !== '') {
      try {
        parsed = JSON.parse(raw);
      } catch (_) {
        parsed = null;
      }
    } else if (res.ok) {
      parsed = {};
    }

    if (!res.ok) {
      const msg = (parsed && (parsed.error || parsed.message)) || `HTTP ${res.status}`;
      const code = (parsed && parsed.code) || `HTTP_${res.status}`;
      throw new RequestError(msg, { status: res.status, code, data: parsed, raw });
    }

    if (parsed === null) {
      throw new RequestError(`服务返回非 JSON 内容（HTTP ${res.status}）`, {
        status: res.status,
        code: 'INVALID_JSON',
        raw,
      });
    }

    return { ok: true, status: res.status, data: parsed };
  } catch (err) {
    if (err instanceof RequestError) throw err;
    if (err && err.name === 'AbortError') {
      if (timedOut) {
        throw new RequestError(`请求超时（${Math.round(timeoutMs / 1000)}s）`, {
          status: 0,
          code: 'TIMEOUT',
        });
      }
      throw new RequestError('请求已取消', { status: 0, code: 'ABORTED' });
    }
    throw new RequestError((err && err.message) || '网络请求失败', {
      status: 0,
      code: 'NETWORK_ERROR',
    });
  } finally {
    if (timer) clearTimeout(timer);
    if (externalSignal && onExternalAbort) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}
