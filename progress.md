# Historical change record — mobile circuit-selector scrolling

> **Historical snapshot: 2026-07-30, commit `be3cdfe`.** The catalogue contained
> four cards when this fix and its verification were recorded. Monte Carlo was
> added afterward, so references to four cards and the contemporary probe results
> are intentionally historical, not current full-catalogue coverage.

Original report: on mobile, Play could not be tapped and the screen would not
scroll.

- Root cause: the four-card selector exceeded the portrait viewport, but
  `.ms-col` grew with its contents, so `.ms-scroll` never became a real scroll
  container.
- Fix: constrain `.ms-col` to its grid row and allow `.ms-list` to shrink/grow so
  the card list scrolls while Start remains pinned in view.
- Contemporary verification: the production build passed. In a 390×844
  touch-enabled Chromium context, the list scrolled through its available range,
  Start remained visible, and tapping Start entered the boot flow.
- Contemporary visual evidence: a local screenshot named
  `output/web-game-mobile-fix/touch-scrolled.png` was reviewed during the task.
  That local artifact was not committed and is not a repository reference.
- The project did not expose `render_game_to_text`; `window.__menu` and
  `window.__game` were the automation handles.

Current coverage note: `tools/probe72.mjs` still contains hard-coded four-card
assertions and is not a valid current catalogue gate without updating those checks
to derive their expectations from `CIRCUITS`.
