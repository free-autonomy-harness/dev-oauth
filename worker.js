const GITHUB_TOKEN_URL = "https://github.com/login/oauth/access_token";
const JSON_HEADERS = { "Content-Type": "application/json; charset=utf-8" };
const NO_STORE_HEADERS = { "Cache-Control": "no-store" };
const HEALTH_PATHS = new Set(["/health", "/healthz"]);
// /token is an alias of /exchange; a trailing slash is normalised away.
const TOKEN_PATHS = new Set([
  "/exchange",
  "/exchange/",
  "/token",
  "/token/",
]);

function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...JSON_HEADERS, ...extraHeaders },
  });
}

function errorResponse(error, errorDescription, status, extraHeaders = {}) {
  return jsonResponse(
    { error, error_description: errorDescription },
    status,
    extraHeaders,
  );
}

// Every token-endpoint response (success or error) carries no-store so
// OAuth codes and tokens are never stored by shared/browser caches.
function tokenErrorResponse(
  error,
  errorDescription,
  status,
  extraHeaders = {},
) {
  return errorResponse(error, errorDescription, status, {
    ...NO_STORE_HEADERS,
    ...extraHeaders,
  });
}

function allowedOrigin(env) {
  const origin = env?.ALLOWED_ORIGIN;
  if (typeof origin !== "string" || origin.length === 0 || origin === "*") {
    return null;
  }
  return origin;
}

function corsHeaders(origin) {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function corsHeadersForRequest(env, requestOrigin) {
  const origin = allowedOrigin(env);
  if (!requestOrigin || !origin || requestOrigin !== origin) {
    return {};
  }
  return corsHeaders(origin);
}

function corsError() {
  return tokenErrorResponse(
    "origin_not_allowed",
    "Origin is not allowed.",
    403,
  );
}

function serverMisconfigured() {
  return tokenErrorResponse(
    "server_misconfigured",
    "Server is not configured.",
    500,
  );
}

async function parseExchangePayload(request) {
  const contentType = (
    request.headers.get("Content-Type") ?? ""
  ).toLowerCase();

  if (contentType.includes("application/x-www-form-urlencoded")) {
    const params = new URLSearchParams(await request.text());
    return {
      ok: true,
      payload: {
        code: params.get("code"),
        redirect_uri: params.get("redirect_uri"),
      },
    };
  }

  if (
    contentType.includes("application/json") ||
    contentType.includes("+json")
  ) {
    try {
      return { ok: true, payload: await request.json() };
    } catch {
      return { ok: false };
    }
  }

  // Fallback for requests without a recognised Content-Type: parse the
  // body as JSON first, then as form-encoded data.
  let text;
  try {
    text = await request.text();
  } catch {
    return { ok: false };
  }
  if (!text.trim()) {
    return { ok: true, payload: {} };
  }
  try {
    return { ok: true, payload: JSON.parse(text) };
  } catch {
    // Not JSON; try form-encoded below.
  }
  const params = new URLSearchParams(text);
  if (params.has("code") || params.has("redirect_uri")) {
    return {
      ok: true,
      payload: {
        code: params.get("code"),
        redirect_uri: params.get("redirect_uri"),
      },
    };
  }
  return { ok: false };
}

async function handleExchange(request, env, requestOrigin) {
  const origin = allowedOrigin(env);
  if (requestOrigin && (!origin || requestOrigin !== origin)) {
    return corsError();
  }

  const headers = {
    ...NO_STORE_HEADERS,
    ...(requestOrigin ? corsHeaders(origin) : {}),
  };

  if (!env?.GITHUB_CLIENT_ID || !env?.GITHUB_CLIENT_SECRET) {
    return tokenErrorResponse(
      "server_misconfigured",
      "Server is not configured.",
      500,
      headers,
    );
  }

  const parsed = await parseExchangePayload(request);
  if (!parsed.ok) {
    return tokenErrorResponse(
      "invalid_json",
      "Request body is not valid JSON.",
      400,
      headers,
    );
  }
  const payload = parsed.payload;

  if (
    !payload ||
    typeof payload !== "object" ||
    typeof payload.code !== "string" ||
    payload.code.trim().length === 0 ||
    typeof payload.redirect_uri !== "string" ||
    payload.redirect_uri.trim().length === 0
  ) {
    return tokenErrorResponse(
      "code_and_redirect_uri_required",
      "code and redirect_uri are required.",
      400,
      headers,
    );
  }

  let githubResponse;
  try {
    githubResponse = await fetch(GITHUB_TOKEN_URL, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        client_id: env.GITHUB_CLIENT_ID,
        client_secret: env.GITHUB_CLIENT_SECRET,
        code: payload.code.trim(),
        redirect_uri: payload.redirect_uri.trim(),
      }),
    });
  } catch {
    return tokenErrorResponse(
      "github_unavailable",
      "GitHub is unavailable.",
      502,
      headers,
    );
  }

  let githubPayload;
  try {
    githubPayload = await githubResponse.json();
  } catch {
    return tokenErrorResponse(
      "github_invalid_response",
      "GitHub returned an invalid response.",
      502,
      headers,
    );
  }

  // Pass GitHub's OAuth error through unchanged so callers can show the
  // provider's own explanation. A usable error_description from GitHub is
  // preserved; otherwise fall back to our own description. The status keeps
  // the previous mapping: a 400 for an OAuth error on an ok upstream
  // response, 502 when GitHub itself failed.
  const githubError =
    typeof githubPayload?.error === "string" &&
    githubPayload.error.trim().length > 0
      ? githubPayload.error
      : null;
  const githubErrorDescription =
    typeof githubPayload?.error_description === "string" &&
    githubPayload.error_description.trim().length > 0
      ? githubPayload.error_description
      : null;
  if (githubPayload?.error) {
    if (githubError) {
      return tokenErrorResponse(
        githubError,
        githubErrorDescription ?? "GitHub OAuth exchange failed.",
        githubResponse.ok ? 400 : 502,
        headers,
      );
    }
    return tokenErrorResponse(
      "github_oauth_error",
      "GitHub OAuth exchange failed.",
      githubResponse.ok ? 400 : 502,
      headers,
    );
  }

  if (!githubResponse.ok) {
    return tokenErrorResponse(
      "github_upstream_error",
      "GitHub returned an unexpected error.",
      502,
      headers,
    );
  }

  if (
    typeof githubPayload?.access_token !== "string" ||
    githubPayload.access_token.trim().length === 0
  ) {
    return tokenErrorResponse(
      "github_invalid_response",
      "GitHub returned an invalid response.",
      502,
      headers,
    );
  }

  const responseBody = { access_token: githubPayload.access_token };
  if (typeof githubPayload.token_type === "string") {
    responseBody.token_type = githubPayload.token_type;
  }
  if (typeof githubPayload.scope === "string") {
    responseBody.scope = githubPayload.scope;
  }

  return jsonResponse(responseBody, 200, headers);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const requestOrigin = request.headers.get("Origin");

    if (HEALTH_PATHS.has(url.pathname)) {
      if (request.method !== "GET") {
        return errorResponse(
          "method_not_allowed",
          "Method not allowed.",
          405,
          { Allow: "GET" },
        );
      }
      return jsonResponse({ status: "ok" });
    }

    if (!TOKEN_PATHS.has(url.pathname)) {
      // Unknown routes still answer with CORS headers for a permitted
      // origin, so a browser caller can read the 404 instead of an opaque
      // CORS failure.
      return errorResponse("not_found", "Not found.", 404, {
        ...corsHeadersForRequest(env, requestOrigin),
      });
    }

    if (request.method === "OPTIONS") {
      const origin = allowedOrigin(env);
      if (!origin) {
        return serverMisconfigured();
      }
      if (requestOrigin !== origin) {
        return corsError();
      }
      return new Response(null, {
        status: 204,
        headers: { ...NO_STORE_HEADERS, ...corsHeaders(origin) },
      });
    }

    if (request.method !== "POST") {
      return tokenErrorResponse(
        "method_not_allowed",
        "Method not allowed.",
        405,
        {
          Allow: "POST, OPTIONS",
          ...corsHeadersForRequest(env, requestOrigin),
        },
      );
    }

    return handleExchange(request, env, requestOrigin);
  },
};
