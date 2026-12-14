# oauth-worker-tool

A minimal server-side [Cloudflare Worker](https://workers.cloudflare.com/) that
exchanges a GitHub OAuth `code` for an access token. It is plain JavaScript: no
Vite, bundler, framework, or runtime dependencies.

## API

### `GET /health` (alias: `GET /healthz`)

Returns `200` with `{"status":"ok"}`. `/healthz` is an alias of `/health`.

### `POST /exchange` (alias: `POST /token`)

`/token` is an alias of `/exchange`. A trailing slash is normalised, so
`/exchange/` and `/token/` are accepted as well. The request contract is the
same on every alias: JSON or form-encoded, as described below.

Request body — either JSON:

```json
{
  "code": "github-oauth-code",
  "redirect_uri": "https://app.example.com/auth/github/callback"
}
```

— or form-encoded (`application/x-www-form-urlencoded`), as sent by the
console with `new URLSearchParams({ code, redirect_uri })`:

```
code=github-oauth-code&redirect_uri=https%3A%2F%2Fapp.example.com%2Fauth%2Fgithub%2Fcallback
```

Bodies without a recognised `Content-Type` are parsed as JSON first, then as
form-encoded data. Both fields are required and must be non-empty.

On success, the Worker returns GitHub's access token:

```json
{
  "access_token": "gho_...",
  "token_type": "bearer",
  "scope": ""
}
```

All token-endpoint responses — success and errors alike, on `/exchange` and
`/token` — carry `Cache-Control: no-store`.

Invalid input returns `400`. Missing Worker configuration returns `500`, and an
unavailable or malformed GitHub response returns `502`. If GitHub itself
returns an OAuth error, its `error` and `error_description` are passed through
unchanged (`400` when GitHub's token response carries the error, `502` when
GitHub's response itself failed), with a Worker-supplied `error_description`
if GitHub did not provide a usable one. The Worker's own errors likewise always
include both an `error` code and a human-readable `error_description`, for
example:

```json
{
  "error": "code_and_redirect_uri_required",
  "error_description": "code and redirect_uri are required."
}
```

A GitHub response whose `access_token` is missing, not a string, or an empty
or whitespace-only string is treated as malformed and returns
`502 {"error":"github_invalid_response", ...}`.

Requests to unknown routes return `404 {"error":"not_found", ...}`. When the
request `Origin` matches `ALLOWED_ORIGIN`, that `404` response includes the
CORS headers, so a browser caller can read it.

### CORS

`ALLOWED_ORIGIN` must contain exactly one origin, without a trailing slash or
wildcard. Preflight requests are accepted only when the request `Origin`
matches it exactly; this applies on `/exchange`, `/token`, and their
trailing-slash variants. `POST` responses from an allowed browser origin
include the matching `Access-Control-Allow-Origin` header, as do `404`
responses for unknown routes when the origin is allowed.

## Configuration

Configure all GitHub OAuth credentials as Worker environment variables. They
must never be committed to this repository.

- `GITHUB_CLIENT_ID` — GitHub OAuth App client ID
- `GITHUB_CLIENT_SECRET` — GitHub OAuth App client secret
- `ALLOWED_ORIGIN` — the exact browser origin allowed to call the Worker

`wrangler.toml` contains only the non-secret `ALLOWED_ORIGIN` placeholder. Set
both GitHub values as encrypted Worker secrets:

```sh
npx wrangler secret put GITHUB_CLIENT_ID
npx wrangler secret put GITHUB_CLIENT_SECRET
```

Edit `ALLOWED_ORIGIN` in `wrangler.toml` to the real application origin before
deploying.

## Tests

The tests are fully offline. They use Node's built-in test runner and replace
`fetch` with a local mock; they never call GitHub.

```sh
npm test
```

## Deploy

1. Install the Cloudflare Wrangler CLI and authenticate it.
2. Set `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` as Worker secrets.
3. Set the exact production origin in `ALLOWED_ORIGIN` in `wrangler.toml`.
4. Configure the same callback URL as `redirect_uri` in the GitHub OAuth App.
5. Deploy and check the health endpoint.

```sh
npx wrangler deploy
curl https://<worker-name>.<account-subdomain>.workers.dev/health
```

The Worker sends the client ID and secret only to GitHub's OAuth token
endpoint. It does not log credentials, OAuth codes, or access tokens.
