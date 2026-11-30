# `@kab/node` — the one image every pod runs

One image, one gateway, one bridge, one broker client. A project is a set of
pods that are all the same program: the **manager** is the pod whose
`KAB_ROLE` is `manager`, and every **agent** is a pod with a name. There is no
orchestrator between them; they address each other over a message broker
([SPEC §7.5](../SPEC.md)), and the chart deploys the broker.

```
                       ┌──────────────── nats-server (chart) ────────────────┐
   browser ──https──▶  │  kab.<app>.message.<workspace>    chat, addressed    │
                       │  kab.<app>.task.<agent>           task records       │
   manager pod ──────▶ │  kab.<app>.event.<agent>          transcript events  │
   agent pods  ──────▶ │  kab.<app>.presence.<node>        status, presence   │
                       │  kab.<app>.announce               boot / roll call   │
                       └─────────────────────────────────────────────────────┘
```

## What each pod runs

| Component | Manager | Agent | Port |
|---|---|---|---|
| gateway (the only Service port) | yes | yes | `8080` |
| chat panel (`/_builder/`) and its JSON API | yes | yes | via the gateway |
| harness bridge (`/_harness/`, `127.0.0.1:8081`) | yes | yes | `8081` |
| harness driver (DSH) | yes | yes | `3080`, loopback |
| preview devserver (the app at `/`) | yes | yes | `4100`, loopback |
| code-server (`/_code/`, started by first open) | optional | yes | `3095`, loopback |
| hub + realm + broker client | yes | yes | — |
| Kubernetes client, reconciler, RBAC | **no** | **no** | — |

The differences are configuration, not code: the manager is `KAB_ROLE=manager`
and `KAB_AGENT_NAME` unset; an agent is any DNS label and `KAB_AGENT_NAME` set.

## Addressing

A message goes to one workspace or to all of them:

| `to` | Behaviour |
|---|---|
| `auto` | the least-recently-used **idle agent**, chosen by the sender from presence; refused when none is idle, never queued behind a pod nobody can see |
| `dev1` | that agent, directly |
| `manager` | the manager's own session |
| `all` | **one turn**, run by the first free pod in the order `manager, dev1, dev2, …` |

A broadcast is one answer: it is addressed to one recipient, chosen by the
sender, so four harnesses do not produce four answers to one question. The
history groups every conversation by the pod that ran it, so a message to
`auto` or `all` appears under the agent that answered.

## The broker is what makes it distributed

- **Presence**, not a manager's report: each pod publishes its own record on
  its own key and every pod reads the union. A pod that stops reporting turns
  `unreachable` after `KAB_NODE_TTL_SECONDS`; nothing marks it down by fiat.
- **A retained log**, not a broadcast: JetStream keeps the project's subjects
  for `KAB_HISTORY_RETENTION_DAYS`, so a pod that restarts — or a manager that
  is created after a conversation happened — replays what it missed
  (AC-15).
- **Conditional writes**: the project's shared records are written with a
  revision compare-and-set, so two pods bumping one key never erase each other.
- **Deduplication**: a redelivered chat id, task state, or event is dropped
  before any side effect, because the broker may repeat a message after a
  reconnect.

## Commands

```
make check        # typecheck + assets + the whole suite (needs nats-server for the broker tests)
make test         # node --test over tests/**/*.test.ts
make build        # build and push :<short-sha> and :dev through buildkit
make image-tar    # an OCI archive without pushing
npm run compat    # the harness driver contract (AC-12)
```

The broker-backed tests start a real `nats-server` when one is on `PATH` and
skip with a message naming the binary when it is not — never against a stub.

## Layout

```
src/broker/      NATS transport, subjects, wire validation, compare-and-set
src/hub/         presence, routing, fan-out, the status document
src/realm/       the local turn runner: bridge -> transcript -> broker
src/transcripts/ the pod's durable JSONL history
src/gateway/     routes, panel, API, SSE, the app proxy, the harness UI
src/bridge/      the harness bridge (SPEC §6.5)
src/harness/     the driver seam and the DSH driver (SPEC §7)
src/workspace/   repositories.json, sync, git credentials, managed AGENTS.md
src/devserver/   the preview supervisor and code-server
opt/node/        entrypoint, bootstrap.d, the permission profile
```
