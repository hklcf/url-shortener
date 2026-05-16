# URL Shortener - Design Spec

## Overview
A serverless URL shortener web app built on Cloudflare Workers + KV. Single Worker serves both the API and a static frontend HTML page. KV stores URL mappings with automatic TTL-based expiration.

## Architecture

```
[Browser] → *.workers.dev → Cloudflare Worker (single script: worker.js)
                                    ↕
                              Cloudflare KV (url-shortener-kv)
```

- **Worker script** (`worker.js`): handles routing, API logic, frontend serving
- **KV namespace**: stores URL mapping data with KV TTL for automatic expiration
- **Frontend**: static HTML/CSS/JS embedded in Worker, served at `GET /`

## Data Model

KV key-value pairs:

| Key | Value | KV TTL |
|-----|-------|--------|
| `<shortCode>` | `{ originalUrl, passwordHash, passwordSalt, createdAt, expiresAt }` | Set to `expiresAt` |

**Short code generation**: 6-character random alphanumeric (`a-zA-Z0-9`), 62^6 ≈ 56 billion combinations.

## API Endpoints

| Method | Path | Purpose | Authentication |
|--------|------|---------|---------------|
| `GET` | `/` | Serve frontend HTML | None |
| `POST` | `/api/shorten` | Create short URL | None (rate-limited) |
| `GET` | `/api/info?code=xxx&password=yyy` | Get URL info | Password via query param |
| `PUT` | `/api/update` | Update URL/expiration | Password in body |
| `DELETE` | `/api/delete` | Delete short URL | Password in body |
| `GET` | `/:code` | Redirect to original URL | None |

Request/response formats:
- **POST /api/shorten**: `{ url, password, expiresInDays? }` → `{ success, code?, error? }`
- **GET /api/info**: query params `code`, `password` → `{ success, originalUrl?, createdAt?, expiresAt?, error? }` (password never returned)
- **PUT /api/update**: `{ code, password, newUrl?, newExpiresInDays? }` → `{ success, error? }`
- **DELETE /api/delete**: `{ code, password }` → `{ success, error? }`
- **GET /:code**: Redirect 302 or expired page

## Security

- Passwords hashed with SHA-256 + unique salt per entry
- Rate limiting: in-worker counter, max 10 creations/minute
- 6-char random codes prevent guessing
- Management endpoints require password; expired URLs are locked
- Redirect endpoint never reveals original URL in response body
- CORS restricted to own domain

## Frontend

Single HTML page, no external dependencies, embedded in Worker:
- **Create tab**: URL input, password input, expiration days, shorten button, result with copy
- **Manage tab**: Code input, password input, fetch info, edit fields, delete button

## Version Control

- `VERSION` file with current semver
- `CHANGELOG.md` per-version entries
- `// vX.Y.Z` header in each source file
- Git commit history matching versions

## Files

```
urlShortener/
├── worker.js          # Main Worker (v1.0.0)
├── wrangler.toml      # CF Workers config (v1.0.0)
├── package.json       # Tooling deps (v1.0.0)
├── VERSION            # Current version
├── CHANGELOG.md       # Version history
└── docs/superpowers/specs/2026-05-16-url-shortener-design.md
```
