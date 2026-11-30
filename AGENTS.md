# Working in the node image repository

One container image runs **every** pod of a project ([SPEC §7.5](../../SPEC.md)):
the manager is the pod whose `KAB_ROLE` is `manager`, and every agent is the same
program with a name. There is no second image and no orchestrator; pods talk to
each other through the message broker the chart deploys.

## The rules that shape the code

- **The broker is the only path between pods.** A pod never calls another pod's
  HTTP surface for control, and never forwards another pod's traffic. If two
  pods must coordinate, the answer is a subject plus a KV record
  (`src/broker/`), a published task or event (`src/hub/`, `src/realm/`), or a
  presence record — never an addressed socket.
- **No pod holds Kubernetes rights.** There is no client, no reconciler, and no
  token mount in this repository; the chart owns the pool (SPEC §5.3, §10.2).
  `tests/unit/image.test.ts` fails if one appears.
- **Approval is `never`** (SPEC §7.4), in the image, the profile, and the
  config loader: `DSH_PERMISSION_MODE=ask` is refused at startup with the
  sentence that says why.
- **Verbatim relay** (SPEC §5.4): the transcript stores exactly what the user
  typed and exactly what the harness produced. No prefix, no rewrite, no
  summary, and no folding of `reasoning` into `assistant`.
- **One turn per pod.** The realm runs one task at a time; a second message
  addressed to a busy pod is refused, never run concurrently on one harness
  (AC-6). `auto` and `all` pick from the presence every pod already sees.
- **A redelivery must be harmless.** Every consumer deduplicates before a side
  effect: the broker repeats messages after a reconnect, and a repeated prompt
  would run a turn twice.
- **Everything writable lives under `/data` and `/workspace`** (SPEC §3.4); the
  root filesystem is read-only and the pod is non-root.

## Checks

```
npm run check      # tsc --noEmit, the asset/CSP check, and the whole suite
```

The broker-backed tests need a real `nats-server` on `PATH` (JetStream on);
without one they skip with a message naming the binary, rather than passing
against a stub. CI installs the same version the chart pins.

## Commit and push

Commit in this repository, push to `origin`, then move the pin in the parent
with `make bump REASON="…"`. A change to a running behaviour updates the SPEC
section it moves in the same change.
