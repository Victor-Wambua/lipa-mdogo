# Contributing

Lipa Mdogo is a portfolio project, but it is built like a product, so changes are held to the same rules.

## Run it

```bash
npm ci
npm run dev          # the demo, with hot reload, at http://localhost:5271
npm run check        # lint, format check, types, tests
npm run test:e2e     # browser tests (needs: npx playwright install chromium firefox webkit)
```

Node 22.13 or newer. If Playwright's bundled Chromium does not match your Playwright version, set
`CHROME_PATH` to a Chrome for Testing binary.

## Rules that are not negotiable

1. **Money is an integer number of whole shillings.** No floats, no rounding outside `roundDiv`, no `Number()`
   on a user's text outside `parseKes`.
2. **Money rows are append-only.** A mistake is corrected with a new row and a reason, never an edit. If you
   add a money table, add it to the trigger list in `server/db/schema.ts` and to `verifyBooks`.
3. **A new money rule needs a test that fails without it**: a property test where it is an invariant, an
   exhaustive table where it is a finite rule, a regression test for any bug.
4. **Recording money is idempotent** (a `source_ref` and an `Idempotency-Key`), and a gateway success is applied
   only when the gateway says `succeeded`. `needs_review` and late successes go to a person.
5. **No real personal data, no secrets.** Test data is invented. Phone numbers are stored as a keyed hash and a
   mask only. `node scripts/secret-scan.mjs` must pass.
6. **No third-party requests at runtime**: no CDN, font, analytics or embed. The browser tests assert the only
   host contacted is this site.
7. **Build the DOM with `h()`**, never HTML strings (`innerHTML` is a lint error).
8. **All copy goes in `web/src/strings.ts`.** Plain, concrete sentences; say what happened and what to do next;
   no exclamation marks and no filler.
9. **CI and tests never call a live gateway.** Use the simulator or a fake `fetch`.
10. **Say what is verified and what is not.** Do not tick a row in `docs/ACCEPTANCE.md` without evidence.

## Pull requests

Small, atomic commits with short imperative messages ("Add instalment rounding table", not "Added some stuff"). Run
`npm run check` first, and `npm run test:e2e` if a screen changed. Fill in the pull request template. A
change that moves a money rule says which rule and which test proves it.

## Style

TypeScript with `strict`. Prettier formats (`npm run format`), ESLint lints. No `any` without a comment saying
why. Domain logic is pure and lives in `shared/`; I/O lives in `server/`. Small modules with one job.

## Reporting a security problem

See [SECURITY.md](SECURITY.md). Please do not open a public issue for one.
