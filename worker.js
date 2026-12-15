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

// Request body cap, enforced both from Content-Length and while streaming:
// a lying or absent Content-Length cannot get past the running total.
const MAX_BODY_BYTES = 8192;
// GitHub OAuth codes are opaque short ASCII strings; bound them so nothing
// huge or exotic is forwarded upstream.
const MAX_CODE_LENGTH = 256;
const MAX_REDIRECT_URI_LENGTH = 2048;
// Plain http redirect_uris are only tolerated for loopback development hosts.
const LOCAL_REDIRECT_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
// 1..256 printable ASCII characters: no spaces, no control characters.
const CODE_CHARACTERS = /^[\x21-\x7e]+$/;
// C0 controls, space and DEL must never appear raw in a redirect_uri.
const FORBIDDEN_URI_CHARACTERS = /[\u0000-\u0020\u007f]/;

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

// Returns the configured origin only when it is exactly one canonical
// origin: no wildcard, comma-separated list, "null", path, query, fragment,
// credentials or trailing slash. https is required except for a localhost
// http origin used in local development (see README).
function allowedOrigin(env) {
  const value = env?.ALLOWED_ORIGIN;
  if (typeof value !== "string" || value.length === 0) {
    return null;
  }
  if (value === "null" || value.includes("*") || value.includes(",")) {
    return null;
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.origin !== value) {
    return null;
  }
  if (url.username !== "" || url.password !== "") {
    return null;
  }
  if (url.protocol === "https:") {
    return value;
  }
  if (url.protocol === "http:" && url.hostname === "localhost") {
    return value;
  }
  return null;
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

function originRequired() {
  return tokenErrorResponse(
    "origin_required",
    "Origin header is required.",
    403,
  );
}

function originNotAllowed() {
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

// The exact media type before any "; charset=..." parameter, lowercased.
function mediaTypeOf(headerValue) {
  if (typeof headerValue !== "string") {
    return "";
  }
  const separator = headerValue.indexOf(";");
  return (separator === -1 ? headerValue : headerValue.slice(0, separator))
    .trim()
    .toLowerCase();
}

function isAllowedMediaType(mediaType) {
  if (
    mediaType === "application/x-www-form-urlencoded" ||
    mediaType === "application/json"
  ) {
    return true;
  }
  // Any structured-syntax JSON type: application/vnd.api+json, ...
  return /^application\/[a-z0-9!#$&^_.+-]+\+json$/.test(mediaType);
}

// Reads the request body as a stream, keeping a running total so the limit
// holds even when Content-Length is missing or lies.
async function readBodyLimited(request, limit) {
  if (!request.body) {
    return { ok: true, bytes: new Uint8Array(0) };
  }
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      total += value.byteLength;
      if (total > limit) {
        try {
          await reader.cancel();
        } catch {
          // The stream may already be closed; nothing left to cancel.
        }
        return { ok: false, tooLarge: true };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, readError: true };
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes };
}

// URLSearchParams silently picks the first value for a repeated key, so
// duplicates are rejected explicitly instead of being resolved silently.
function parseFormBody(text) {
  const params = new URLSearchParams(text);
  const seen = new Set();
  for (const key of params.keys()) {
    if (seen.has(key)) {
      return { ok: false, duplicate: key };
    }
    seen.add(key);
  }
  return {
    ok: true,
    payload: {
      code: params.get("code"),
      redirect_uri: params.get("redirect_uri"),
    },
  };
}

function isValidCode(code) {
  return (
    typeof code === "string" &&
    code.length >= 1 &&
    code.length <= MAX_CODE_LENGTH &&
    CODE_CHARACTERS.test(code)
  );
}

function isValidRedirectUri(value) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_REDIRECT_URI_LENGTH
  ) {
    return false;
  }
  if (FORBIDDEN_URI_CHARACTERS.test(value) || value.includes("#")) {
    return false;
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return false;
  }
  if (url.username !== "" || url.password !== "" || url.hash !== "") {
    return false;
  }
  if (url.protocol === "http:" && !LOCAL_REDIRECT_HOSTS.has(url.hostname)) {
    return false;
  }
  return true;
}

async function handleExchange(request, env, headers) {
  const mediaType = mediaTypeOf(request.headers.get("Content-Type"));
  if (!isAllowedMediaType(mediaType)) {
    return tokenErrorResponse(
      "unsupported_media_type",
      "Content-Type must be application/json, application/x-www-form-urlencoded or application/*+json.",
      415,
      headers,
    );
  }

  const contentLength = request.headers.get("Content-Length");
  if (contentLength !== null) {
    if (!/^\d+$/.test(contentLength)) {
      return tokenErrorResponse(
        "invalid_content_length",
        "Content-Length must be a non-negative integer.",
        400,
        headers,
      );
    }
    const length = Number(contentLength);
    if (!Number.isSafeInteger(length)) {
      return tokenErrorResponse(
        "invalid_content_length",
        "Content-Length must be a non-negative integer.",
        400,
        headers,
      );
    }
    if (length > MAX_BODY_BYTES) {
      return tokenErrorResponse(
        "payload_too_large",
        `Request body must not exceed ${MAX_BODY_BYTES} bytes.`,
        413,
        headers,
      );
    }
  }

  const body = await readBodyLimited(request, MAX_BODY_BYTES);
  if (!body.ok) {
    if (body.tooLarge) {
      return tokenErrorResponse(
        "payload_too_large",
        `Request body must not exceed ${MAX_BODY_BYTES} bytes.`,
        413,
        headers,
      );
    }
    return tokenErrorResponse(
      "invalid_body",
      "Request body could not be read.",
      400,
      headers,
    );
  }

  const text = new TextDecoder().decode(body.bytes);
  let payload;
  if (mediaType === "application/x-www-form-urlencoded") {
    const parsed = parseFormBody(text);
    if (!parsed.ok) {
      return tokenErrorResponse(
        "duplicate_parameter",
        `Duplicate parameter: ${parsed.duplicate}.`,
        400,
        headers,
      );
    }
    payload = parsed.payload;
  } else {
    try {
      payload = JSON.parse(text);
    } catch {
      return tokenErrorResponse(
        "invalid_json",
        "Request body is not valid JSON.",
        400,
        headers,
      );
    }
    if (
      payload === null ||
      typeof payload !== "object" ||
      Array.isArray(payload)
    ) {
      return tokenErrorResponse(
        "invalid_request_body",
        "Request body must be a JSON object.",
        400,
        headers,
      );
    }
  }

  const code = payload.code;
  const redirectUri = payload.redirect_uri;
  if (
    code === undefined ||
    code === null ||
    redirectUri === undefined ||
    redirectUri === null
  ) {
    return tokenErrorResponse(
      "code_and_redirect_uri_required",
      "code and redirect_uri are required.",
      400,
      headers,
    );
  }
  if (!isValidCode(code)) {
    return tokenErrorResponse(
      "invalid_code",
      "code must be 1-256 printable ASCII characters without spaces.",
      400,
      headers,
    );
  }
  if (!isValidRedirectUri(redirectUri)) {
    return tokenErrorResponse(
      "invalid_redirect_uri",
      `redirect_uri must be an absolute http(s) URL of at most ${MAX_REDIRECT_URI_LENGTH} characters without userinfo, fragment, spaces or control characters.`,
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
        code,
        redirect_uri: redirectUri,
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

    // /health is always 200, even when ALLOWED_ORIGIN itself is invalid:
    // it is the smoke endpoint and must not depend on token configuration.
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
      if (requestOrigin === null) {
        return originRequired();
      }
      if (requestOrigin !== origin) {
        return originNotAllowed();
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

    const origin = allowedOrigin(env);
    if (!origin) {
      return serverMisconfigured();
    }
    if (requestOrigin === null) {
      return originRequired();
    }
    if (requestOrigin !== origin) {
      return originNotAllowed();
    }

    const headers = {
      ...NO_STORE_HEADERS,
      ...corsHeaders(origin),
    };

    if (!env?.GITHUB_CLIENT_ID || !env?.GITHUB_CLIENT_SECRET) {
      return tokenErrorResponse(
        "server_misconfigured",
        "Server is not configured.",
        500,
        headers,
      );
    }

    return handleExchange(request, env, headers);
  },
};
