# Changelog

## v1.3.0 (2026-05-16)
- Feat: admin page redesign — gradient header, pill badges, toolbar with total count, backdrop-blur modal, rounded table, empty state
- Feat: main page redesign to match admin style — link icon header, unified `.card`/`.field` layout, consistent footer
- Fix: admin login input-to-button spacing
- Fix: admin pagination `&middot;` rendering (innerHTML)

## v1.2.0 (2026-05-16)
- Feat: password is now optional (warning shown if not set)
- Feat: admin page at /admin with login, URL listing, search, edit, delete

## v1.1.0 (2026-05-16)
- Feat: support permanent URLs (expiresInDays = 0, never expires)
- Frontend: add Permanent label support in Create and Manage tabs

## v1.0.1 (2026-05-16)
- Fix: rate limiter KV TTL must be >= 60 seconds (miniflare3 compat)
- Fix: validate input before rate limit check to avoid wasting quota

## v1.0.0 (2026-05-16)
- Initial release
- URL shortening with password protection
- Auto-expiration (default 30 days)
- Management endpoints (info, update, delete)
- Rate limiting on URL creation
- Embedded frontend with Create/Manage tabs
