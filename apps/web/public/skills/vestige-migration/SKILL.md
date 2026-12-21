---
name: vestige-to-qwoop
description: Move a codebase that reads Vestige's API (api.vestigelabs.org, v4) to Qwoop's Vestige-compatible API before Vestige closes on 31 December 2026. Use when a repository, bot or app calls api.vestigelabs.org for Algorand asset prices, lists, search or candles.
---

# Move from Vestige's API to Qwoop's

Vestige's API closes on 31 December 2026. Qwoop serves its v4 read routes at `https://vestige.api.qwoop.fun`, read only, no key, CORS open. For most clients the move is one base URL. This skill finds that URL, changes it, and checks the few places where the answer differs.

Reference, route by route: https://qwoop.fun/docs/vestige. OpenAPI 3.1: https://vestige.api.qwoop.fun/openapi.json.

## 1. Find every call

Search the repository (code, config, environment examples, docs):

```sh
git grep -nE "vestigelabs\.org|vestige\.fi/api|VESTIGE_(API|BASE|URL)" -- . ':!*.lock' ':!package-lock.json'
```

Most clients keep the base URL in one constant or one environment variable. List each hit with the route it calls before changing anything.

## 2. Change the base URL

| Was | Now |
|---|---|
| `https://api.vestigelabs.org` | `https://vestige.api.qwoop.fun` |
| `https://api.vestigelabs.org/v4/...` style paths built by hand | the same path after `https://vestige.api.qwoop.fun` |

Also served at `https://api.qwoop.fun/vestige/v4` (same answers) for a client that needs a path prefix.

If the client joins the base and the path with `new URL(path, base)`, a path starting with `/` drops any prefix in the base: use the host form above, or join as strings.

Keep the parsing code as it is: every field of Vestige's schemas is present.

## 3. Check what differs

Read https://qwoop.fun/docs/vestige for each route the code calls. In short:

- **Null fields.** A value Qwoop cannot fill honestly is `null`, never a guess (Vestige's own lockup and vault measures, for example). Code that does arithmetic on these fields needs a null check.
- **Not served.** Only the routes in the OpenAPI file. Not there: `/swap/v4` (quotes, fees, transactions), `/pools`, `/swaps`, `/assets/{id}/history` and `/composition`, the wallet routes (`/value`, `/pnl`, `/marks`, `/balances`, `/vaults`), `/notes`, `/protocols/volume` and `/usage`. If the code depends on one, this API is not a drop-in for it: say so to the person instead of patching around it.
- **Coverage.** Algorand mainnet only (`network_id` 0), prices in ALGO or USDC only. Assets are the tokens with an ALGO pool on Tinyman v2 (or Pact when there is none) and Qwoop launches on their curve, fewer than the roughly 17,000 Vestige listed: an asset the code expects may be missing.
- **Prices of tokens Qwoop does not index** come back as `0` with `confidence: 0`, as Vestige answered. Treat `confidence: 0` as unknown, not as worthless.
- **Limits.** 120 requests a minute per client across these routes, at most 60 of them to candles and search. Past it: 429 with `retry-after`. A bot that polled Vestige faster needs a slower loop or a cache.

## 4. Test before shipping

Run the client's own tests against the new base. Then check one live call per route it uses, for example:

```sh
curl -s "https://vestige.api.qwoop.fun/assets/price?asset_ids=0,31566704&denominating_asset_id=31566704"
curl -s "https://vestige.api.qwoop.fun/ping"
```

Compare the shape with what the code parses. Report to the person which routes moved, which fields may now be null, and anything the code uses that is not served.

## Rules

- Change only the base URL and the null checks the person agrees to. Do not rewrite working parsing code.
- Do not add keys or headers: none are needed.
- Prices and lists are data from Algorand pools, not investment advice.
