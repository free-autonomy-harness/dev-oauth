const GITHUB_TOKEN_URL = "https://github.com/login/oauth/access_token";
const JSON_HEADERS = { "Content-Type": "application/json; charset=utf-8" };

function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...JSON_HEADERS, ...extraHeaders },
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

function corsError() {
  return jsonResponse({ error: "origin_not_allowed" }, 403);
}

function serverMisconfigured() {
  return jsonResponse({ error: "server_misconfigured" }, 500);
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

  const headers = requestOrigin ? corsHeaders(origin) : {};

  if (!env?.GITHUB_CLIENT_ID || !env?.GITHUB_CLIENT_SECRET) {
    return jsonResponse({ error: "server_misconfigured" }, 500, headers);
  }

  const parsed = await parseExchangePayload(request);
  if (!parsed.ok) {
    return jsonResponse({ error: "invalid_json" }, 400, headers);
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
    return jsonResponse(
      { error: "code_and_redirect_uri_required" },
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
    return jsonResponse({ error: "github_unavailable" }, 502, headers);
  }

  let githubPayload;
  try {
    githubPayload = await githubResponse.json();
  } catch {
    return jsonResponse({ error: "github_invalid_response" }, 502, headers);
  }

  if (!githubResponse.ok) {
    return jsonResponse({ error: "github_upstream_error" }, 502, headers);
  }

  if (githubPayload?.error) {
    return jsonResponse({ error: "github_oauth_error" }, 400, headers);
  }

  if (typeof githubPayload.access_token !== "string") {
    return jsonResponse({ error: "github_invalid_response" }, 502, headers);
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

    if (url.pathname === "/health") {
      if (request.method !== "GET") {
        return jsonResponse(
          { error: "method_not_allowed" },
          405,
          { Allow: "GET" },
        );
      }
      return jsonResponse({ status: "ok" });
    }

    if (url.pathname !== "/exchange") {
      return jsonResponse({ error: "not_found" }, 404);
    }

    if (request.method === "OPTIONS") {
      const origin = allowedOrigin(env);
      if (!origin) {
        return serverMisconfigured();
      }
      if (requestOrigin !== origin) {
        return corsError();
      }
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    if (request.method !== "POST") {
      return jsonResponse(
        { error: "method_not_allowed" },
        405,
        { Allow: "POST, OPTIONS" },
      );
    }

    return handleExchange(request, env, requestOrigin);
  },
};
