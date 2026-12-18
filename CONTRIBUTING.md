# Contributing

Thanks for looking at Qwoop. All the code that runs the platform is in this repository: the contracts, the API, the indexer and the site.

## Found a vulnerability?

Don't open a public issue. Report it privately, as [SECURITY.md](SECURITY.md) explains: GitHub's "Report a vulnerability" on the Security tab first, email team@qwoop.fun if you cannot use it, and a DM to [@qwoopfun](https://x.com/qwoopfun) on X only to ask for a private channel, with no details. Every valid private report gets public credit; a reward is at the team's discretion (see SECURITY.md).

## Found a bug, or have an idea?

Open an issue. Say what you saw, what you expected, and how to reproduce it: the page or the API call, the wallet type, a transaction id if there is one. Screenshots help.

## Want to fix it yourself?

1. Fork the repository and branch from `main`.
2. Set it up as the README's [Run the tests](README.md#run-the-tests) section says: Node 22.12+, then `npm ci`.
3. Make the change. Keep it small and focused on one thing. Code and comments are in English.
4. Add or update a test for what you changed.
5. Check it locally:
   ```sh
   npm run typecheck
   npm test
   ```
   For contracts, the API, the indexer or the database, run the integration tests too (`npm run db:up`, `algokit localnet start`, `npm run test:integration`).
6. Open a pull request: what it changes, why, and how you tested it.

Don't run a formatter over whole files: a pull request that reformats code it doesn't change is hard to review.

## Who approves

The Qwoop team reviews every pull request, and only the team merges and deploys. Nobody outside the team can push to `main` or ship a change to qwoop.fun.

This repository is published from the team's own repository. When we accept your pull request, we apply it there, test it, and it comes back here with the next update, credited to you. GitHub may show your pull request as closed rather than merged; that is expected.

## The contracts

The contracts are immutable once deployed: no update, no delete, no key over user-deposited funds (the one key that decides a payout, the cashback poster, is described in SECURITY.md). A bug in a deployed contract can't be patched in place. The fix is a new version of the contract, deployed next to the old one. Users move over on their own where they can; what an old version locks for good, like the LP of tokens graduated on QwoopFactory 1.1, stays with that version. So a contract change is reviewed and tested harder than anything else, and it ships only as a new version.

## What we don't take

- changes that add an admin key, an upgrade path, or any way to move users' funds;
- new dependencies for something a few lines of code can do;
- copy that promises prices or returns.

## License

By contributing, you agree that your contribution is licensed under this repository's [LICENSE](LICENSE).
