# Opepen API

AdonisJS API for Opepen authentication, artwork, submissions, participation and
reveals. See [production deployment](docs/DEPLOYMENT.md) for the Kamal setup and
[the migration receipt](docs/MIGRATION-2026-10-21.md) for the Cleavr handover.

## Set participation

- `GET /v1/set-submissions/:uuid/participation` returns active contributions with pagination
  metadata, artwork and contributor details. Defaults: page 1, 24 per page, newest first.
  Pass `page`, `limit` (up to 100), `sort=createdAt` or `sort=-createdAt`, and optionally
  `filter[creatorAddress]` to narrow the result to one artist.
- `GET /v1/set-submissions/:uuid/participation-stats` returns active contribution and
  distinct contributor counts.
- Existing submission responses keep the embedded `participationImages` array. Clients
  that use pagination can pass `excludes[]=participationImages` on the submission request
  for a small response. `includes[]=participationImages` explicitly keeps the embed.
