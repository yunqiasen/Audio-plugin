export async function withFakeNoizFetch(handler, runTest, baseUrl = 'https://fake-noiz.test/v1') {
  const requests = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const parsedUrl = new URL(request.url);
    const rawBody = Buffer.from(await request.arrayBuffer());
    const headers = {};
    request.headers.forEach((value, headerName) => {
      headers[headerName.toLowerCase()] = value;
    });
    const record = {
      method: request.method,
      url: request.url,
      pathname: parsedUrl.pathname,
      searchParams: Object.fromEntries(parsedUrl.searchParams.entries()),
      headers,
      redirect: init?.redirect ?? request.redirect,
      rawBody,
      textBody: rawBody.toString('utf8'),
      signal: init?.signal ?? request.signal,
      buildRequest() {
        return new Request(request.url, {
          method: request.method,
          headers: request.headers,
          body: rawBody.length > 0 && request.method !== 'GET' && request.method !== 'HEAD' ? rawBody : undefined,
        });
      },
      get request() {
        return this.buildRequest();
      },
      async formData() {
        return this.buildRequest().formData();
      },
    };
    requests.push(record);
    const reply = await handler(record);
    if (reply instanceof Response) {
      return reply;
    }
    const status = reply?.status ?? 200;
    const replyHeaders = new Headers(reply?.headers ?? {});
    if (reply?.body instanceof Uint8Array) {
      return new Response(Buffer.from(reply.body), { status, headers: replyHeaders });
    }
    if (typeof reply?.body === 'string') {
      return new Response(reply.body, { status, headers: replyHeaders });
    }
    if (reply?.json !== undefined) {
      if (!replyHeaders.has('content-type')) {
        replyHeaders.set('content-type', 'application/json; charset=utf-8');
      }
      return new Response(JSON.stringify(reply.json), { status, headers: replyHeaders });
    }
    return new Response(null, { status, headers: replyHeaders });
  };

  try {
    return await runTest({ baseUrl, requests });
  } finally {
    globalThis.fetch = originalFetch;
  }
}
