import assert from "node:assert/strict";
import test from "node:test";

import worker from "../worker.js";

const ALLOWED_ORIGIN = "https://app.example.com";
const CLIENT_ID = "test-client-id";
const CLIENT_SECRET = "test-client-secret-do-not-log";

function environment(overrides = {}) {
  return {
    ALLOWED_ORIGIN,
    GITHUB_CLIENT_ID: CLIENT_ID,
    GITHUB_CLIENT_SECRET: CLIENT_SECRET,
    ...overrides,
  };
}

function exchangeRequest(body, origin = ALLOWED_ORIGIN, path = "/exchange") {
  return new Request(`https://worker.test${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(origin ? { Origin: origin } : {}),
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function formExchangeRequest(
  body,
  origin = ALLOWED_ORIGIN,
  path = "/exchange",
) {
  // Mirrors the console: fetch(..., { body: new URLSearchParams({...}) })
  // sends application/x-www-form-urlencoded.
  return new Request(`https://worker.test${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
      ...(origin ? { Origin: origin } : {}),
    },
    body:
      typeof body === "string" ? body : new URLSearchParams(body),
  });
}

function mockFetch(response) {
  const calls = [];
  const originalFetch = globalThis.fetch;

  globalThis.fetch = async (url, options) => {
    calls.push({ url, options });
    if (response instanceof Error) {
      throw response;
    }
    // A factory returns a fresh Response per call (a body can be read once).
    return typeof response === "function" ? response(url, options) : response;
  };

  return {
    calls,
    restore() {
      globalThis.fetch = originalFetch;
    },
  };
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function assertNoStore(response) {
  assert.equal(response.headers.get("Cache-Control"), "no-store");
}

function assertErrorDescription(body) {
  assert.equal(typeof body.error_description, "string");
  assert.notEqual(body.error_description.trim(), "");
}

test("POST /exchange exchanges a code for a GitHub access token", async (t) => {
  const fetchMock = mockFetch(
    jsonResponse({
      access_token: "gho_test_access_token",
      token_type: "bearer",
      scope: "read:user",
    }),
  );
  t.after(() => fetchMock.restore());

  const response = await worker.fetch(
    exchangeRequest({
      code: "oauth-code",
      redirect_uri: "https://app.example.com/auth/github/callback",
    }),
    environment(),
  );

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    access_token: "gho_test_access_token",
    token_type: "bearer",
    scope: "read:user",
  });
  assertNoStore(response);
  assert.equal(
    response.headers.get("Access-Control-Allow-Origin"),
    ALLOWED_ORIGIN,
  );
  assert.equal(fetchMock.calls.length, 1);

  const [call] = fetchMock.calls;
  assert.equal(call.url, "https://github.com/login/oauth/access_token");
  assert.equal(call.options.method, "POST");
  assert.equal(call.options.headers.Accept, "application/json");

  const body = new URLSearchParams(call.options.body);
  assert.equal(body.get("client_id"), CLIENT_ID);
  assert.equal(body.get("client_secret"), CLIENT_SECRET);
  assert.equal(body.get("code"), "oauth-code");
  assert.equal(
    body.get("redirect_uri"),
    "https://app.example.com/auth/github/callback",
  );
});

test("POST /exchange accepts form-encoded code and redirect_uri", async (t) => {
  const fetchMock = mockFetch(
    jsonResponse({
      access_token: "gho_form_access_token",
      token_type: "bearer",
      scope: "read:user",
    }),
  );
  t.after(() => fetchMock.restore());

  const response = await worker.fetch(
    formExchangeRequest({
      code: "form-oauth-code",
      redirect_uri: "https://app.example.com/auth/github/callback",
    }),
    environment(),
  );

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    access_token: "gho_form_access_token",
    token_type: "bearer",
    scope: "read:user",
  });
  assertNoStore(response);
  assert.equal(
    response.headers.get("Access-Control-Allow-Origin"),
    ALLOWED_ORIGIN,
  );
  assert.equal(fetchMock.calls.length, 1);

  const [call] = fetchMock.calls;
  assert.equal(call.url, "https://github.com/login/oauth/access_token");
  const body = new URLSearchParams(call.options.body);
  assert.equal(body.get("client_id"), CLIENT_ID);
  assert.equal(body.get("client_secret"), CLIENT_SECRET);
  assert.equal(body.get("code"), "form-oauth-code");
  assert.equal(
    body.get("redirect_uri"),
    "https://app.example.com/auth/github/callback",
  );
});

test("POST /exchange rejects a bad code sent form-encoded", async (t) => {
  const fetchMock = mockFetch(
    jsonResponse({
      error: "bad_verification_code",
      error_description: "The code passed is incorrect or expired.",
    }),
  );
  t.after(() => fetchMock.restore());

  const response = await worker.fetch(
    formExchangeRequest({
      code: "expired-form-code",
      redirect_uri: "https://app.example.com/auth/github/callback",
    }),
    environment(),
  );

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), {
    error: "bad_verification_code",
    error_description: "The code passed is incorrect or expired.",
  });
  assertNoStore(response);
  assert.equal(fetchMock.calls.length, 1);
});

test("POST /exchange still accepts JSON (regression)", async (t) => {
  const fetchMock = mockFetch(
    jsonResponse({
      access_token: "gho_json_regression_token",
      token_type: "bearer",
      scope: "",
    }),
  );
  t.after(() => fetchMock.restore());

  const response = await worker.fetch(
    exchangeRequest({
      code: "json-oauth-code",
      redirect_uri: "https://app.example.com/auth/github/callback",
    }),
    environment(),
  );

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    access_token: "gho_json_regression_token",
    token_type: "bearer",
    scope: "",
  });
  assert.equal(fetchMock.calls.length, 1);
  const body = new URLSearchParams(fetchMock.calls[0].options.body);
  assert.equal(body.get("code"), "json-oauth-code");
  assert.equal(
    body.get("redirect_uri"),
    "https://app.example.com/auth/github/callback",
  );

  const invalidJson = await worker.fetch(
    exchangeRequest("{not json"),
    environment(),
  );
  assert.equal(invalidJson.status, 400);
  assert.deepEqual(await invalidJson.json(), {
    error: "invalid_json",
    error_description: "Request body is not valid JSON.",
  });
  assertNoStore(invalidJson);
  assert.equal(fetchMock.calls.length, 1);
});

test("POST /exchange falls back to text-parsing form data", async (t) => {
  const fetchMock = mockFetch(
    jsonResponse({ access_token: "gho_fallback_token" }),
  );
  t.after(() => fetchMock.restore());

  const formBody = new URLSearchParams({
    code: "fallback-code",
    redirect_uri: "https://app.example.com/auth/github/callback",
  }).toString();
  const response = await worker.fetch(
    new Request("https://worker.test/exchange", {
      method: "POST",
      headers: {
        "Content-Type": "text/plain",
        Origin: ALLOWED_ORIGIN,
      },
      body: formBody,
    }),
    environment(),
  );

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    access_token: "gho_fallback_token",
  });
  assert.equal(fetchMock.calls.length, 1);
  const body = new URLSearchParams(fetchMock.calls[0].options.body);
  assert.equal(body.get("code"), "fallback-code");
});

test("POST /exchange rejects missing code or redirect_uri", async (t) => {
  const fetchMock = mockFetch(jsonResponse({ access_token: "unexpected" }));
  t.after(() => fetchMock.restore());

  const cases = [
    ["form without redirect_uri", formExchangeRequest({ code: "abc" })],
    [
      "form without code",
      formExchangeRequest({
        redirect_uri: "https://app.example.com/auth/github/callback",
      }),
    ],
    ["form with blank code", formExchangeRequest({ code: "  ", redirect_uri: "https://app.example.com/auth/github/callback" })],
    ["JSON without code", exchangeRequest({ redirect_uri: "https://app.example.com/auth/github/callback" })],
    ["JSON without redirect_uri", exchangeRequest({ code: "abc" })],
    ["JSON empty object", exchangeRequest({})],
    ["empty form body", formExchangeRequest("")],
  ];

  for (const [name, request] of cases) {
    const response = await worker.fetch(request, environment());
    assert.equal(response.status, 400, name);
    assert.deepEqual(
      await response.json(),
      {
        error: "code_and_redirect_uri_required",
        error_description: "code and redirect_uri are required.",
      },
      name,
    );
    assertNoStore(response);
  }
  assert.equal(fetchMock.calls.length, 0);
});

test("POST /exchange rejects a bad GitHub authorization code", async (t) => {
  const fetchMock = mockFetch(
    jsonResponse({
      error: "bad_verification_code",
      error_description: "The code passed is incorrect or expired.",
    }),
  );
  t.after(() => fetchMock.restore());

  const response = await worker.fetch(
    exchangeRequest({
      code: "expired-code",
      redirect_uri: "https://app.example.com/auth/github/callback",
    }),
    environment(),
  );

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), {
    error: "bad_verification_code",
    error_description: "The code passed is incorrect or expired.",
  });
  assertNoStore(response);
  assert.equal(fetchMock.calls.length, 1);
});

test("POST /exchange fails closed when the client secret is missing", async (t) => {
  const fetchMock = mockFetch(jsonResponse({ access_token: "unexpected" }));
  t.after(() => fetchMock.restore());

  const response = await worker.fetch(
    exchangeRequest({
      code: "oauth-code",
      redirect_uri: "https://app.example.com/auth/github/callback",
    }),
    environment({ GITHUB_CLIENT_SECRET: undefined }),
  );

  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), {
    error: "server_misconfigured",
    error_description: "Server is not configured.",
  });
  assertNoStore(response);
  assert.equal(fetchMock.calls.length, 0);
});

test("CORS preflight allows only the exact configured origin", async (t) => {
  const fetchMock = mockFetch(jsonResponse({}));
  t.after(() => fetchMock.restore());

  const allowed = await worker.fetch(
    new Request("https://worker.test/exchange", {
      method: "OPTIONS",
      headers: { Origin: ALLOWED_ORIGIN },
    }),
    environment(),
  );

  assert.equal(allowed.status, 204);
  assertNoStore(allowed);
  assert.equal(
    allowed.headers.get("Access-Control-Allow-Origin"),
    ALLOWED_ORIGIN,
  );
  assert.equal(allowed.headers.get("Vary"), "Origin");

  const rejected = await worker.fetch(
    new Request("https://worker.test/exchange", {
      method: "OPTIONS",
      headers: { Origin: "https://attacker.example.com" },
    }),
    environment(),
  );

  assert.equal(rejected.status, 403);
  assert.equal(rejected.headers.get("Access-Control-Allow-Origin"), null);
  assert.deepEqual(await rejected.json(), {
    error: "origin_not_allowed",
    error_description: "Origin is not allowed.",
  });
  assertNoStore(rejected);

  const postFromRejectedOrigin = await worker.fetch(
    exchangeRequest(
      {
        code: "oauth-code",
        redirect_uri: "https://app.example.com/auth/github/callback",
      },
      "https://attacker.example.com",
    ),
    environment(),
  );

  assert.equal(postFromRejectedOrigin.status, 403);
  assert.equal(
    postFromRejectedOrigin.headers.get("Access-Control-Allow-Origin"),
    null,
  );
  assert.equal(fetchMock.calls.length, 0);
});

test("GET /health does not call GitHub", async (t) => {
  const fetchMock = mockFetch(jsonResponse({}));
  t.after(() => fetchMock.restore());

  const response = await worker.fetch(
    new Request("https://worker.test/health"),
    environment(),
  );

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: "ok" });
  assert.equal(fetchMock.calls.length, 0);
});

test("the Worker never logs or returns the client secret", async (t) => {
  const fetchMock = mockFetch(new Error("upstream failure"));
  t.after(() => fetchMock.restore());

  const originalConsole = {
    log: console.log,
    info: console.info,
    warn: console.warn,
    error: console.error,
    debug: console.debug,
  };
  const logged = [];
  for (const level of Object.keys(originalConsole)) {
    console[level] = (...args) => logged.push(args);
  }
  t.after(() => {
    for (const [level, original] of Object.entries(originalConsole)) {
      console[level] = original;
    }
  });

  const response = await worker.fetch(
    exchangeRequest(
      {
        code: "oauth-code",
        redirect_uri: "https://app.example.com/auth/github/callback",
      },
      ALLOWED_ORIGIN,
    ),
    environment(),
  );
  const responseText = await response.text();
  const loggedText = JSON.stringify(logged);

  assert.equal(response.status, 502);
  assert.equal(responseText.includes(CLIENT_SECRET), false);
  assert.equal(loggedText.includes(CLIENT_SECRET), false);
  assert.deepEqual(logged, []);
});

test("POST /token and trailing-slash variants alias /exchange", async (t) => {
  const fetchMock = mockFetch(() =>
    jsonResponse({
      access_token: "gho_alias_token",
      token_type: "bearer",
      scope: "read:user",
    }),
  );
  t.after(() => fetchMock.restore());

  for (const path of ["/token", "/token/", "/exchange/", "/exchange"]) {
    fetchMock.calls.length = 0;
    const response = await worker.fetch(
      exchangeRequest(
        {
          code: "alias-code",
          redirect_uri: "https://app.example.com/auth/github/callback",
        },
        ALLOWED_ORIGIN,
        path,
      ),
      environment(),
    );

    assert.equal(response.status, 200, path);
    assert.deepEqual(
      await response.json(),
      {
        access_token: "gho_alias_token",
        token_type: "bearer",
        scope: "read:user",
      },
      path,
    );
    assertNoStore(response);
    assert.equal(
      response.headers.get("Access-Control-Allow-Origin"),
      ALLOWED_ORIGIN,
      path,
    );
    assert.equal(fetchMock.calls.length, 1, path);
    const body = new URLSearchParams(fetchMock.calls[0].options.body);
    assert.equal(body.get("code"), "alias-code", path);
  }
});

test("POST /token accepts form-encoded code and redirect_uri (alias)", async (t) => {
  const fetchMock = mockFetch(() =>
    jsonResponse({ access_token: "gho_token_form_token" }),
  );
  t.after(() => fetchMock.restore());

  const response = await worker.fetch(
    formExchangeRequest(
      {
        code: "token-form-code",
        redirect_uri: "https://app.example.com/auth/github/callback",
      },
      ALLOWED_ORIGIN,
      "/token/",
    ),
    environment(),
  );

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    access_token: "gho_token_form_token",
  });
  assertNoStore(response);
  assert.equal(fetchMock.calls.length, 1);
  const body = new URLSearchParams(fetchMock.calls[0].options.body);
  assert.equal(body.get("code"), "token-form-code");
});

test("OPTIONS preflight works on the /token alias and trailing slash", async (t) => {
  const fetchMock = mockFetch(jsonResponse({}));
  t.after(() => fetchMock.restore());

  for (const path of ["/token", "/token/", "/exchange/"]) {
    const response = await worker.fetch(
      new Request(`https://worker.test${path}`, {
        method: "OPTIONS",
        headers: { Origin: ALLOWED_ORIGIN },
      }),
      environment(),
    );

    assert.equal(response.status, 204, path);
    assertNoStore(response);
    assert.equal(
      response.headers.get("Access-Control-Allow-Origin"),
      ALLOWED_ORIGIN,
      path,
    );
  }
  assert.equal(fetchMock.calls.length, 0);
});

test("unknown routes return 404 with CORS only for the allowed origin", async (t) => {
  const fetchMock = mockFetch(jsonResponse({}));
  t.after(() => fetchMock.restore());

  const allowed = await worker.fetch(
    new Request("https://worker.test/unknown", {
      headers: { Origin: ALLOWED_ORIGIN },
    }),
    environment(),
  );
  assert.equal(allowed.status, 404);
  assert.deepEqual(await allowed.json(), {
    error: "not_found",
    error_description: "Not found.",
  });
  assert.equal(
    allowed.headers.get("Access-Control-Allow-Origin"),
    ALLOWED_ORIGIN,
  );
  assert.equal(allowed.headers.get("Vary"), "Origin");

  const rejected = await worker.fetch(
    new Request("https://worker.test/unknown", {
      method: "POST",
      headers: { Origin: "https://attacker.example.com" },
    }),
    environment(),
  );
  assert.equal(rejected.status, 404);
  assert.equal(rejected.headers.get("Access-Control-Allow-Origin"), null);
  assert.deepEqual(await rejected.json(), {
    error: "not_found",
    error_description: "Not found.",
  });

  const noOrigin = await worker.fetch(
    new Request("https://worker.test/tokn"),
    environment(),
  );
  assert.equal(noOrigin.status, 404);
  assert.equal(noOrigin.headers.get("Access-Control-Allow-Origin"), null);
  assert.equal(fetchMock.calls.length, 0);
});

test("GET /healthz aliases GET /health", async (t) => {
  const fetchMock = mockFetch(jsonResponse({}));
  t.after(() => fetchMock.restore());

  for (const path of ["/health", "/healthz"]) {
    const response = await worker.fetch(
      new Request(`https://worker.test${path}`),
      environment(),
    );
    assert.equal(response.status, 200, path);
    assert.deepEqual(await response.json(), { status: "ok" }, path);
  }

  const wrongMethod = await worker.fetch(
    new Request("https://worker.test/healthz", { method: "POST" }),
    environment(),
  );
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get("Allow"), "GET");
  assert.deepEqual(await wrongMethod.json(), {
    error: "method_not_allowed",
    error_description: "Method not allowed.",
  });
  assert.equal(fetchMock.calls.length, 0);
});

test("GitHub error and error_description are passed through on /token", async (t) => {
  const fetchMock = mockFetch(() =>
    jsonResponse({
      error: "bad_verification_code",
      error_description: "The code passed is incorrect or expired.",
      error_uri: "https://docs.github.com/example",
    }),
  );
  t.after(() => fetchMock.restore());

  const response = await worker.fetch(
    exchangeRequest(
      {
        code: "expired-code",
        redirect_uri: "https://app.example.com/auth/github/callback",
      },
      ALLOWED_ORIGIN,
      "/token",
    ),
    environment(),
  );

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), {
    error: "bad_verification_code",
    error_description: "The code passed is incorrect or expired.",
  });
  assertNoStore(response);
  assert.equal(
    response.headers.get("Access-Control-Allow-Origin"),
    ALLOWED_ORIGIN,
  );
  assert.equal(fetchMock.calls.length, 1);
});

test("a GitHub error without error_description gets our own description", async (t) => {
  const fetchMock = mockFetch(() => jsonResponse({ error: "access_denied" }));
  t.after(() => fetchMock.restore());

  const response = await worker.fetch(
    exchangeRequest({
      code: "denied-code",
      redirect_uri: "https://app.example.com/auth/github/callback",
    }),
    environment(),
  );

  assert.equal(response.status, 400);
  const body = await response.json();
  assert.deepEqual(body, {
    error: "access_denied",
    error_description: "GitHub OAuth exchange failed.",
  });
  assertErrorDescription(body);
  assertNoStore(response);
  assert.equal(fetchMock.calls.length, 1);
});

test("an empty or non-string access_token from GitHub is a 502", async (t) => {
  let upstreamPayload;
  const fetchMock = mockFetch(() => jsonResponse(upstreamPayload));
  t.after(() => fetchMock.restore());

  const payloads = [
    ["empty string token", { access_token: "" }],
    ["whitespace token", { access_token: "   " }],
    ["missing token", {}],
    ["null token", { access_token: null }],
    ["numeric token", { access_token: 42 }],
  ];

  for (const [name, payload] of payloads) {
    upstreamPayload = payload;
    fetchMock.calls.length = 0;
    const response = await worker.fetch(
      exchangeRequest(
        {
          code: "oauth-code",
          redirect_uri: "https://app.example.com/auth/github/callback",
        },
        ALLOWED_ORIGIN,
        "/token",
      ),
      environment(),
    );

    assert.equal(response.status, 502, name);
    assert.deepEqual(
      await response.json(),
      {
        error: "github_invalid_response",
        error_description: "GitHub returned an invalid response.",
      },
      name,
    );
    assertNoStore(response);
    assert.equal(fetchMock.calls.length, 1, name);
  }
});

test("token endpoint success and own errors carry no-store and error_description", async (t) => {
  let handler = () => jsonResponse({ access_token: "gho_no_store_token" });
  const fetchMock = mockFetch(() => handler());
  t.after(() => fetchMock.restore());

  const validBody = {
    code: "oauth-code",
    redirect_uri: "https://app.example.com/auth/github/callback",
  };

  // Success.
  let response = await worker.fetch(
    exchangeRequest(validBody, ALLOWED_ORIGIN, "/token"),
    environment(),
  );
  assert.equal(response.status, 200);
  assertNoStore(response);
  assert.deepEqual(await response.json(), {
    access_token: "gho_no_store_token",
  });

  // Invalid JSON (own error).
  response = await worker.fetch(
    exchangeRequest("{not json", ALLOWED_ORIGIN, "/token/"),
    environment(),
  );
  assert.equal(response.status, 400);
  assertNoStore(response);
  let body = await response.json();
  assert.equal(body.error, "invalid_json");
  assertErrorDescription(body);

  // Missing fields (own error).
  response = await worker.fetch(
    exchangeRequest({}, ALLOWED_ORIGIN, "/exchange/"),
    environment(),
  );
  assert.equal(response.status, 400);
  assertNoStore(response);
  body = await response.json();
  assert.equal(body.error, "code_and_redirect_uri_required");
  assertErrorDescription(body);

  // Disallowed origin (own error).
  response = await worker.fetch(
    exchangeRequest(validBody, "https://attacker.example.com", "/token"),
    environment(),
  );
  assert.equal(response.status, 403);
  assertNoStore(response);
  body = await response.json();
  assert.equal(body.error, "origin_not_allowed");
  assertErrorDescription(body);

  // Misconfigured server (own error).
  response = await worker.fetch(
    exchangeRequest(validBody, ALLOWED_ORIGIN, "/token"),
    environment({ GITHUB_CLIENT_SECRET: undefined }),
  );
  assert.equal(response.status, 500);
  assertNoStore(response);
  body = await response.json();
  assert.equal(body.error, "server_misconfigured");
  assertErrorDescription(body);

  // GitHub unavailable (own error).
  handler = () => {
    throw new Error("upstream down");
  };
  response = await worker.fetch(
    exchangeRequest(validBody, ALLOWED_ORIGIN, "/token"),
    environment(),
  );
  assert.equal(response.status, 502);
  assertNoStore(response);
  body = await response.json();
  assert.deepEqual(body, {
    error: "github_unavailable",
    error_description: "GitHub is unavailable.",
  });
});

test("a failed GitHub response still passes through its error fields as 502", async (t) => {
  let handler = () =>
    jsonResponse(
      {
        error: "server_error",
        error_description: "GitHub had a problem.",
      },
      500,
    );
  const fetchMock = mockFetch(() => handler());
  t.after(() => fetchMock.restore());

  const validBody = {
    code: "oauth-code",
    redirect_uri: "https://app.example.com/auth/github/callback",
  };

  let response = await worker.fetch(
    exchangeRequest(validBody, ALLOWED_ORIGIN, "/token"),
    environment(),
  );
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), {
    error: "server_error",
    error_description: "GitHub had a problem.",
  });
  assertNoStore(response);

  handler = () => jsonResponse({}, 500);
  response = await worker.fetch(
    exchangeRequest(validBody, ALLOWED_ORIGIN, "/token"),
    environment(),
  );
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), {
    error: "github_upstream_error",
    error_description: "GitHub returned an unexpected error.",
  });
  assertNoStore(response);
});

test("non-POST methods on the /token alias are 405 with CORS and no-store", async (t) => {
  const fetchMock = mockFetch(jsonResponse({}));
  t.after(() => fetchMock.restore());

  const response = await worker.fetch(
    new Request("https://worker.test/token/", {
      method: "GET",
      headers: { Origin: ALLOWED_ORIGIN },
    }),
    environment(),
  );

  assert.equal(response.status, 405);
  assert.equal(response.headers.get("Allow"), "POST, OPTIONS");
  assert.equal(
    response.headers.get("Access-Control-Allow-Origin"),
    ALLOWED_ORIGIN,
  );
  assertNoStore(response);
  assert.deepEqual(await response.json(), {
    error: "method_not_allowed",
    error_description: "Method not allowed.",
  });
  assert.equal(fetchMock.calls.length, 0);
});
