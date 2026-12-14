# Contributing to FlightWeb

Thanks for your interest in FlightWeb! Issues and pull requests are welcome.

## Development setup

Requires Node.js `>= 20.11`.

```bash
npm ci
cp .env.example .env.local   # optional keys; the demo mode needs none
npm run dev                  # http://127.0.0.1:4325
```

No keys handy? `http://127.0.0.1:4325/?demo=1` runs the full UI against a
deterministic synthetic fleet, offline.

## Before opening a pull request

Run the quality gates — CI runs the same checks:

```bash
npm test                 # model assets + format + unit tests + perf + API build
npm run verify:static    # ESLint strict + tsc + i18n keys
```

Formatting is Prettier (repo-pinned config); `npm run format:check` must
pass. If you add a test file, register it in the `test:unit` list in
`package.json` — the list is explicit, so unregistered tests never run.

## Project conventions

- **Graceful degradation is a feature.** Optional data sources (VariFlight,
  weather providers, NOTAM) must degrade to an honest "source unavailable"
  state when unconfigured or down — never fake empty results, never crash
  the page.
- **Secrets stay server-side.** API keys are read in `server/providers/`
  from `.env.local`. Never add a `VITE_` prefix to a secret; never commit
  `.env.local`.
- **Layer contract.** Optional map layers are off by default with zero boot
  requests, fetch on open, refresh when the camera settles, and dispose
  their listeners on page hide.
- **One proxy registry.** New API routes go through
  `server/providers/index.js` so dev, preview, and production share one
  implementation. Routes should be same-origin checked, method-limited,
  rate-limited, and timeout-capped like the existing providers.
- **i18n.** UI strings go through `src/i18n/locales/`; new keys must be
  referenced (the i18n gate fails on unreferenced keys).

## Reporting bugs

Use the bug report template and include: what you did, what you expected,
what happened, and the data-source status shown in the status bar (live
source name + snapshot age) — that usually pinpoints upstream vs. local
issues immediately.

## License

By contributing, you agree that your contributions are licensed under the
[MIT License](LICENSE).
