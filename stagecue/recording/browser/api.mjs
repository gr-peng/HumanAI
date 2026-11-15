/** HTTP transport only. The recording session owns configuration and cancellation. */
export function createRepairClient({ getToken, getSignal }) {
  return async function api(path, method = 'GET', body) {
    const headers = method === 'GET' ? {} : { 'x-stagecue-token': getToken() };
    if (body && !(body instanceof Blob)) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(body);
    }
    const response = await fetch(path, { method, headers, body, signal: getSignal() });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || '本机处理失败');
    return data;
  };
}
