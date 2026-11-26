# Changelog

All notable changes to this package are documented here. This project follows [Semantic Versioning](https://semver.org/).

## 1.0.1 - Unreleased

Documentation only. No code or behavior changes.

- Rewrote the README: plain wording, a full API reference with options tables, and examples that are checked against the build.
- Fixed type doc comments shown in editors: the `againly()` example now checks `res.ok`, so it retries server errors.

## 1.0.0 - 2026-11-24

First release.

- `againly(fn, options)` retries sync or async functions. `fn` gets `{ attempt, retriesLeft, elapsed, signal, bail }`.
- Exponential backoff (`retries`, `minDelay`, `maxDelay`, `factor`) with `'full'`, `'equal'` or no jitter.
- `delay(error, ctx)` to choose the delay yourself, e.g. from a `Retry-After` header.
- Per-attempt `timeout` that aborts the attempt's `AbortSignal` and fails it with a `TimeoutError`.
- `maxTime` total time budget that also stops a running attempt.
- External `signal` cancels everything and rejects with `signal.reason`.
- `shouldRetry(error, ctx)` (sync or async) and awaited `onRetry(error, ctx)` hooks.
- Stop early with `bail()` or `throw new StopError(error)`.
- `RetryError` keeps the last error as `cause`, plus `attempts` and `reason`. Non-Error throws are kept as is.
- `wrap(fn, options)` returns a retrying version of a function.
- ESM + CommonJS, TypeScript types, zero dependencies.
