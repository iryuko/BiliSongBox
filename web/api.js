export function createApi(base = '/api/v1') {
  return async function api(path, body, timeoutMs = 6500) {
    const options = { credentials: 'same-origin', cache: 'no-store' };
    if (body !== undefined) {
      options.method = 'POST';
      const upload = path === '/library/import' && body instanceof File;
      options.headers = { 'Content-Type': upload ? 'application/octet-stream' : 'application/json', 'X-Songbox-Request': '1' };
      if (upload) options.headers['X-Songbox-Name'] = encodeURIComponent(body.name);
      options.body = upload ? body : JSON.stringify(body);
    }
    // Some embedded browser sources predate AbortSignal.timeout.
    const controller = new AbortController();
    options.signal = controller.signal;
    const timeout = setTimeout(() => controller.abort(new DOMException('请求超时','TimeoutError')), timeoutMs);
    let response, data;
    try {
      response = await fetch(base + path, options);
      data = await response.json().catch(() => null);
    } finally { clearTimeout(timeout); }
    if (!response.ok) {
      const message = data?.message || data?.error?.message || (typeof data?.error === 'string' && data.error);
      throw Object.assign(new Error(message || '本机服务返回 HTTP ' + response.status), { status: response.status });
    }
    if (data === null) throw new Error('本机服务返回了无法读取的状态');
    return data;
  };
}

export function idempotentPost(api) {
  const uncertain = new Map();
  return async function submit(path, body) {
    const key = JSON.stringify([path, body]);
    const id = uncertain.get(key) ?? crypto.randomUUID();
    uncertain.set(key, id);
    try {
      const result = await api(path, { ...body, requestId: id });
      uncertain.delete(key);
      return result;
    } catch (error) {
      if (error.status >= 400 && error.status < 500) uncertain.delete(key);
      throw error;
    }
  };
}
