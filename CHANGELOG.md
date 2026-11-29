# Changelog

All notable changes are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Changed

- The demo bar is one line on a phone, with a Details button holding the full note, the demo clock controls, Try this, Reset demo and Source.
- The customer account has a seeded active plan (solar kit, deposit due today), so the guided customer path needs no counter step first.

### Fixed

- The pay form no longer stays on screen under the progress panel after a prompt is sent (the `hidden` attribute lost to a display rule).
- The pay panel title is no longer shown twice.

## [0.1.0] - 2026-11-29

First release: a working demo and the server code behind it.

### Added

- Instalment plans: products, plan templates (deposit percent, number and frequency of instalments, grace days, one flat plan fee, flat late fee with per-instalment and total caps, release rule), customers.
- The counter flow: a quote that shows total price, plan fee, extra cost, deposit, every instalment and date; the customer confirms by typing their own number; the agreement summary is stored with its SHA-256 and is printable.
- Schedule generation as a pure function (remainder on the final instalment; month-end and leap-year safe), allocation as a pure function (late fees, then the oldest instalment, then the excess as reduce-the-last or visible credit), late-fee cap, release rule, reschedule, early settlement and portfolio-at-risk arithmetic, all property-tested.
- Payment by M-Pesa prompt: in-browser simulator (default), the mock gateway (up to KES 1,000), and an opt-in Safaricom sandbox gate (flat KES 1 test, kept out of balances, never remembered). "Confirming" until the gateway says succeeded; needs-review and late successes go to the exceptions queue.
- A day job that charges late fees at the Nairobi midnight cut-off, once per instalment, within both caps; applies held credit; drafts reminders (never sent).
- Reschedules as new schedule versions (old versions kept), early settlement with an exact amount, owner-decided defaults with a hand-back note, plan cancellation while nothing has been paid.
- Gapless numbered receipts (a separate series for sandbox tests), customer statement, completion certificate.
- Owner dashboard: collected today, week and month; due this week; overdue; portfolio at risk in three late buckets; collection rate against schedule; plans by state; inbox.
- Roles (owner, attendant, viewer, customer) enforced on the server; audit log; double-entry journal with append-only triggers and a books check.
- A labelled demo clock and a Reset demo control; the demo runs the real server code and SQLite (WebAssembly) in the browser, installable and usable offline, with an update bar.
- Light and dark themes, print styles, forced-colours support.

### Known missing

- No real SMS, no scheduled job outside the demo clock, no Kiswahili translation, no customer data export or deletion, no physical-device testing. See docs/ACCEPTANCE.md and docs/DECISIONS.md.
