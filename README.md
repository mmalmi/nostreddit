# Nostreddit

[Nostreddit](https://nostreddit.iris.to) is an offline-first, Reddit-style forum
on Nostr. Read discussions without signing in, browse any topic, or sign in with
your own Nostr identity to post, vote, and tip.

Source: [GitHub](https://github.com/mmalmi/nostreddit) ·
[git.iris.to](https://git.iris.to/#/npub1xdhnr9mrv47kkrn95k6cwecearydeh8e895990n3acntwvmgk2dsdeeycm/nostreddit)

## Highlights

- **Permissionless topics:** Any topic such as [/t/photography](https://nostreddit.iris.to/t/photography) works immediately through signed Nostr `t` tags or inline hashtags, with no channel creation step, owners, or admins.
- **Feeds and custom views:** Browse Hot, New, Top, Following, and In network, or create custom feeds filtered by topics, keywords, and authors.
- **Discussions and threads:** Signed kind-1 text and link posts with photo albums, native media, verified Hashtree attachments, nested collapsible comments (Top/New/Old), `note1…` permalinks, and Lightning tips.
- **Search:** Global and topic-scoped search supporting `"exact phrases"`, `-exclusions`, `from:`, `since:`/`until:`, `has:`, NIP-19/NIP-05 lookups, and optional on-device MiniLM semantic matching.
- **Accounts and offline PWA:** Local key generation, NIP-07 extensions, NIP-46 remote signers (`bunker://`), or Iris Login (`login.iris.to`), backed by an installable service worker, cached notifications, and an offline publishing outbox.
- **Web of trust:** Local `nostr-social-graph` filtering by follow distance (default 5 hops) and mute consensus, bootstrapped from a verified snapshot and updated via bounded NIP-77 catch-up.

The **Hot** feed and **Top** comments rank recent discussions and replies locally
in the browser using social-graph-weighted likes, replies, and tips (personalized
PageRank by default), recency decay, an on-device linear taste model trained on
your opens, bookmarks, votes, and replies, and optional local MiniLM interest
matching.

## Data and privacy

Dedicated feed and graph workers run `nostr-pubsub` and `nostr-social-graph`
with bounded relay requests, signature verification, and no backend database.
Remote images use the configurable Iris image proxy by default, Hashtree
attachments check SHA-256 hashes before opening, text searches contact search
relays only on submit, and optional local AI personalization and semantic search
run entirely inside a browser worker without sending post text or interests to
an external AI provider.

## Development and testing

Requires Node.js `>=22.12.0` and pnpm `10.28.2`. Dependencies and vendored
archives are pinned in `pnpm-lock.yaml` and checked on build.

```sh
pnpm install --frozen-lockfile
pnpm dev                 # Vite dev server at http://127.0.0.1:43162
pnpm check               # Svelte and TypeScript checks
pnpm test                # unit tests
pnpm build               # input verification + production build
pnpm test:browser        # Playwright browser suite (isolated loopback relay)
pnpm test:relay-privacy  # relay privacy checks
```

Set `VITE_NOSTR_RELAYS` before building to develop against your own relay
(disables public starter/bootstrap sources). Maintainers can refresh the signed
discovery graph with `pnpm refresh:social-graph`, sample idle CPU with
`node scripts/measure-idle.mjs <url>`, or compare ranking strategies offline
with `pnpm exec tsx scripts/compare-ranking.ts SNAPSHOT ROOT EVENTS.jsonl`.

## Deploying

- **Cloudflare Worker:** `pnpm build && pnpm run deploy` publishes `dist` using
  `wrangler.jsonc`.
- **Hashtree:** `pnpm release:hashtree` runs all checks, verifies the build
  through `IRIS_NATIVE_RELEASE_GATE` (Iris Drive), and publishes the
  `nostreddit-site` tree.

## License

Nostreddit is available under the [MIT License](./LICENSE).
