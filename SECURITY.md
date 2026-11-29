# Security policy

## Reporting a vulnerability

Please report it privately through GitHub's "Report a vulnerability" button on the Security tab of this
repository (private vulnerability reporting). If that is unavailable, open an issue titled "Security: please
contact me" with no details and I will reply with a private channel.

Please include what you found, how to reproduce it, and what you think the impact is. Use invented data.
Do not test against anything other than your own copy or the public demo, and never send a payment to a real
number you do not own.

I will acknowledge a report within a week and say what I plan to do. This is a personal portfolio project: there
is **no bounty** and no service-level agreement.

## Scope

In scope: the code in this repository and the demo at <https://victor-wambua.github.io/lipa-mdogo/>, including the
money rules (allocation, the journal, idempotency), role checks, input handling and the demo's handling of
data.

Out of scope: the M-Pesa gateways themselves (report those at
[Victor-Wambua/mpesa-gateway](https://github.com/Victor-Wambua/mpesa-gateway)), Safaricom, GitHub Pages,
denial-of-service by volume, social engineering, and findings that need the visitor's own devtools to change
their own demo data (the demo is per-visitor by design).

## What is known and documented

[`docs/THREATS.md`](docs/THREATS.md) lists the threat model, the demo-only deviations (a public demo PIN, a
session held by the page, a `<meta>` content policy) and the residual risks. Please read it before reporting
one of those.

## Secrets

There are no secrets in this repository. The key in the demo is the gateway's publishable demo key, public by
design and capped. If you find anything that looks like a real credential, report it.
