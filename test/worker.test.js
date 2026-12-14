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

function exchangeRequest(body, origin = ALLOWED_ORIGIN) {
  return new Request("https://worker.test/exchange", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(origin ? { Origin: origin } : {}),
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function formExchangeRequest(body, origin = ALLOWED_ORIGIN) {
  // Mirrors the console: fetch(..., { body: new URLSearchParams({...}) })
  // sends application/x-www-form-urlencoded.
  return new Request("https://worker.test/exchange", {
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
    return response;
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
  assert.deepEqual(await response.json(), { error: "github_oauth_error" });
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
  assert.deepEqual(await invalidJson.json(), { error: "invalid_json" });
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
      { error: "code_and_redirect_uri_required" },
      name,
    );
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
  assert.deepEqual(await response.json(), { error: "github_oauth_error" });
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
  assert.deepEqual(await response.json(), { error: "server_misconfigured" });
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
  assert.deepEqual(await rejected.json(), { error: "origin_not_allowed" });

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
