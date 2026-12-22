# Issue #141 — local large-canvas profiling note

Date: 2026-12-23. Environment: macOS (Darwin 25.6.0), Node 26.7.0, pnpm 11.24.0,
jsdom via Vitest 5.0.3. Measurements were taken from
`frontend/src/tests/largeCanvasProfile.test.tsx` on commit `e7f2bca` (main after
PR #268) in jsdom, not in a packaged desktop window.

| Measure (400-node canvas, jsdom) | Result |
| --- | --- |
| `persistentCanvasNodes` snapshot | ~0.57 ms per call (50 iterations) |
| Selection toggle (`setSelectedNodeId` on/off) | ~0.03 ms per toggle (25 iterations) |
| Undo snapshot push (`pushSnapshot`) | ~0.58 ms per call (20 iterations) |

The same test guards that the creation dock consumer, a workspace-frame slice
(`removeNode`<|place_holder_mm_span_0442|> plus the contained-image count selector) and a settings
consumer (`getEffectiveLanguage`) do not re-render when unrelated canvas,
settings, navigation or engine state changes, and that the frame slice does
re-render when the contained-image count changes.

## What this does and does not establish

- It records local regression measurements for the selector and polling work
  delivered in PR #267 and PR #268 (visibility-aware `useVisiblePolling`,
  focused Zustand selectors, lazy secondary views, inactive-view unmounting).
- It does **not** establish target-hardware frame times, initial usable canvas
  time, first-open secondary-view time, idle request counts, startup
  before/after, or native packaged 1024×700 / 125–150% DPI behaviour. Those
  remain the outstanding S12 acceptance evidence described in
  `docs/TEST_HANDOVER.md` and still need the clean target device.
- Bundle size is not treated as evidence of any startup improvement.

Raw numbers are printed by the test as `[large-canvas-profile] nodes=400 ...`
when run with `npx vitest run src/tests/largeCanvasProfile.test.tsx --reporter=verbose`.
