# Manga request history

The public `/request/` page shows six native `<details>` dropdowns, newest first, covering the previous six completed calendar months in Europe/London. All are initially collapsed. The request form and vote submission endpoint are unchanged.

`GET /api/requests?history=6` returns `{ ok: true, months: [{ month: 'YYYY-MM', published: boolean, requests: [{ title, count }] }] }`. The history query reads approved monthly snapshots only. Missing, pending and rejected snapshots all appear as unpublished, with no titles or counts exposed. Approved empty snapshots are distinguished from unpublished months. Existing `GET /api/requests?limit=3` clients retain their original response. Only the literal, single `history=6` parameter is accepted.

Approved snapshots retain all leaders tied with third place. Loading failures are explained without disabling the request form. Titles are inserted as text, never HTML.

## Verification

- `NODE_PATH=<existing-api-node_modules> node --test signup-api/test/*.test.js`
- `node --test scripts/test-*.cjs`
- `node --test scripts/request-history-browser.cjs` (explicit optional Playwright QA; set `PLAYWRIGHT_MODULE` and `CHROMIUM_PATH` for other environments)
- Production Hugo build, then `python3 scripts/test-seo-output.py <built-directory>`
- Browser-check the actual built and live page at 320, 390, 768 and 1440 pixels, opening every dropdown and checking horizontal overflow.

Browser fixtures are synthetic and never submit production requests, approve rankings or send customer email. Live verification is read-only.

## Deployment and rollback

No schema change or result approval is needed. Deploy the source-only API first through the existing manifest-verified `dokkadoki-deploy` helper, then publish the site to GitHub Pages. This order preserves compatibility with the old page during rollout. Keep the helper's source/dependency backup and a Git restore branch for the previous main commit. A later rollback requires approval: restore the site first and, if required, restore the exact previous API source/dependency set using the documented host recovery procedure. Never overwrite protected runtime data or ranking records.
