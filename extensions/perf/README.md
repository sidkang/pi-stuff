# perf

Request-level timing and token usage for Pi. Compact mode uses Pi's standard
footer status, so it works with `better-footer` without replacing it. Full mode
clears that status and adds one line below the editor; it drops trailing fields
as the terminal gets narrower.

| Command | Behavior |
| --- | --- |
| `/perf` | Open the statistics panel (TUI only). |
| `/perf compact` | Show the compact footer, e.g. `◷ 0.84s · 86 t/s`. This is the default. |
| `/perf full` | Show TG (generation TPS), client TTFT, PP≈ (estimated prefill TPS), cache hit rate and input/output on a separate line. |
| `/perf off` | Hide either display without stopping collection or disabling the panel. |
| `/perf reset` | Clear measurements on this branch without changing the display mode. |

Perf writes versioned `perf:v1` custom entries in the Pi session file: one
`turn` record containing a completed request sample or a failure marker, plus
any timed tool spans; a session-scoped `mode` record only when display mode
changes; and a branch-local `reset` marker. A turn normally flushes after Pi has
saved the assistant message and tool results.
Because the measurements follow that entry in the tree, choosing the exact
assistant message as a branch point can leave its later timing entry behind.
Reload, resume and `/tree` replay only the active branch and keep only the
interval after its last reset in the panel. A reset flushes finalized data
before appending the marker; it does not delete prior session-file entries.
A reset during a turn may split that turn’s record: an in-flight request or tool
can still finish after the marker and count in the new interval. Ephemeral
(`--no-session`) sessions have no on-disk history. Headless modes can collect telemetry but do not
render the footer, widget, or panel. Perf saves only model and tool names,
timestamps, durations and counts: no prompts, output text, tool arguments or
results are stored by this extension. It makes no network requests.

## Measurement

Perf currently measures client timing only. It has no server timing adapters.

- **TG (generation TPS):** finalized provider-reported output tokens over the
  whole observed decode window of this request, from the first to the last
  non-empty text, thinking or tool-call argument delta. The panel average is
  weighted: `Σ valid output / Σ valid decode seconds`. Dimmed generation speed is the live estimate, using streamed characters in the last
  three seconds of elapsed time, including pauses. It can differ from the final
  whole-request rate. A zero, missing or too-short decode window has no final
  rate. Provider usage may count reasoning differently.
- **Client TTFT:** time to the first non-empty output delta from the provider request
  hook, or turn start when that hook is unavailable. This includes network,
  queueing, and any invisible work before the first output. Request time runs
  to the last observed output (assistant start if no output); trailers are not
  included. Failed, aborted, or unfinished requests clear the status display
  without discarding older panel samples.
- **PP≈** is `(input + cacheWrite) / TTFT seconds`: a client-side proxy for
  uncached prompt throughput, **not** server-reported prefill speed. No known
  TTFT or a zero denominator means no rate.
- **Cache hit** is `cacheRead / (input + cacheRead + cacheWrite)`, when the total
  prompt size is available. The full line's `In` / `Out` shows total prompt tokens
  (including cache) and provider-reported output tokens for the latest request.
  A live request stays visible even if you switch models mid-stream, without
  borrowing earlier usage. A completed request is shown only for the model
  selected when it began. For virtual models, the panel groups by the actual
  serving model instead.
- **Tools** are timed separately from model requests using Pi's reported tool
  duration when available. During local tools, the display keeps the previous
  completed request instead of letting TPS decay. Parallel tool spans can overlap.

## Provenance

Adapted in-tree from [`pi-tps-stats` 0.3.2](https://github.com/restevean/pi-tps-stats)
(MIT; see [LICENSE](LICENSE)). This version splits telemetry, panel and display
integration, measures the client generation window separately from local tools,
adds branch-scoped persistence and an independent below-editor display, and uses
`/perf` instead of `/tps`. It does not require Gentle Shell or the upstream npm
package at runtime.
