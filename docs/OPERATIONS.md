# Operations: what exists outside the repository

This project is a static demo. Nothing runs on a server that this project owns, and no secret exists.

## Created or changed outside the repository

| What                                     | Where                                                                                | When       | How to undo                                                                                        |
| ---------------------------------------- | ------------------------------------------------------------------------------------ | ---------- | -------------------------------------------------------------------------------------------------- |
| GitHub Pages site (build type: workflow) | `Victor-Wambua/lipa-mdogo`, Settings > Pages                                         | 2026-11-29 | `gh api -X DELETE repos/Victor-Wambua/lipa-mdogo/pages`                                            |
| Repository description, homepage, topics | `Victor-Wambua/lipa-mdogo` About box                                                 | 2026-11-29 | `gh repo edit Victor-Wambua/lipa-mdogo --homepage "" --description ""` and remove topics in the UI |
| GitHub release `v0.1.0` and tag          | `Victor-Wambua/lipa-mdogo`                                                           | 2026-11-29 | `gh release delete v0.1.0 --cleanup-tag --yes`                                                     |
| Social preview image                     | Settings > General > Social preview (uploaded by the owner; the API has no endpoint) | owner      | Remove it in the same screen                                                                       |

Nothing was deployed to Cloudflare or anywhere else. No Worker, database, DNS record, secret or paid resource was created. No other repository was written to.

## Open items for the owner

- Dependabot pull request #1 (actions group: checkout, upload-pages-artifact, deploy-pages) is green and **not merged**: the builder's merge was denied. Merge it or close it.
- Upload `docs/social-preview.png` in Settings > General > Social preview.

## Gateway use

The demo's default way of paying is an **in-browser simulator**: no request leaves the page. Two opt-in providers exist:

- **Mock gateway** `https://mpesa-gateway.victorwambua004.workers.dev`, with the gateway's public publishable demo key (public by design, capped at KES 1,000 a payment, mock Daraja, no real money).
- **Safaricom sandbox** `https://gateway-sbx.victorwambua004.workers.dev`, opt-in behind an acknowledgement that is never remembered, a flat KES 1 test charge and no phone prefill.

CI and the browser tests block `workers.dev`. The builder sent no payment to either gateway.

## If this becomes a real deployment

The server code in `server/` is written to run on Node or a Cloudflare Worker with D1. Things that would be needed and are **not** done here:

1. A server-side gateway key (a Worker secret, never in the repository) and a Daraja Go Live till or paybill.
2. A scheduled trigger at 00:05 Nairobi calling the day job (`runDay`), with an alert if a day is missed.
3. A phone-hash key (`LIPA_PHONE_KEY`) set as a host secret; the demo generates one per visitor.
4. A lower, measured PBKDF2 cost if the platform's CPU limit requires it (see docs/THREATS.md).
5. The shop's own data-protection registration, consent wording, retention period, and export and delete paths.
6. For a shared-state demo or product: a nightly reset (demo only), an owner-only reset, and a "shared demo" banner. Not needed here because state is per visitor.

## Routine checks

`npm run check`, `npm run test:coverage:enforce`, `npm run test:e2e`, `npm audit`, `npm run audit:licences`, `npm run secret-scan`, `npm run links`. Dependabot opens at most three grouped pull requests a week.
