# Architecture

*On narrow screens, swipe tables horizontally to see every column.*

The repository has three runtime components: a Burrow mod server, settings and Archive UI contributions, and a standalone gateway package. Node Goblin remains an independent mod. Core owns the generic execution-provider contract, agent assignment, host admission, and permission decisions.

## Component map

<div class="diagram-scroll diagram-scroll-wide" role="region" tabindex="0" aria-label="Scrollable architecture diagram" markdown="1">

```mermaid
flowchart TB
  subgraph Controller[Burrow controller]
    UI[Host settings renderer] --> UIJS[ui/settings.js]
    UIJS --> API[Mod HTTP routes]
    CORE[Core processExecution contract] --> ADAPT[Process and filesystem adapter]
    API --> SVC[Controller service]
    ADAPT --> SVC
    SVC --> TLS[GatewayControllerListener]
    SVC --> SETTINGS[Mod settings and secrets]
  end
  subgraph Host[Execution host]
    NET[OutboundGatewayTransport] --> DAEMON[GatewayDaemon]
    DAEMON --> PROC[runProcess]
    DAEMON --> FILES[runFilesystem]
    DAEMON --> JOURNAL[OperationJournal]
    NET --> IDENTITY[Identity and trust files]
  end
  NET <-->|TLS JSON lines| TLS
```

</div>

*On narrow screens, scroll the diagram horizontally to read all labels.*

## Manifest and activation

`burrow.mod.json` declares ID `node-goblin`, `system: true`, `server/index.mjs`, `ui/settings.js`, `ui/archive.js`, the API-target contribution, and the privileged `execution-provider-v1` capability. The version appears in the manifest and gateway package/release files.

A system mod uses the same install, update, enable, disable, and uninstall lifecycle as any other mod. `system: true` is a trust classification: it permits the manifest to request explicitly named privileged Core capabilities that regular mods cannot request. It does not grant every privileged interface, change installation mechanics, imply that the mod is bundled, or make it non-removable. Core exposes only the declared capabilities it supports and rejects undeclared or unsupported requests.

Node Goblin requests only `execution-provider-v1`. That capability lets it register the controller-side process and native-filesystem execution provider. It does not grant privileged settings, diagnostics, mod-management, database, arbitrary filesystem, or arbitrary process access inside the Burrow controller. Core continues to own target admission, agent assignment, routing, and permission decisions.

`activate()` creates or accepts a controller service, registers a Core process controller when the declared `processExecution.registerController` interface exists, and registers the mod's HTTP routes. Its returned `close()` unregisters the controller and closes the listener.

The adapter exposes `executeProcess(request, { abortSignal })` and `executeNativeFilesystem(request, { abortSignal })`. Core supplies correlated operation IDs and target IDs. The target ID becomes the gateway ID. Process results are translated into the `shell_exec` result shape; filesystem results preserve their tool result and add remote execution provenance.

The Core process adapter forwards the execution form (`command` or `executable`/`args`), `cwd`, `env`, `timeoutMs`, and supported protected-value/binding inputs. It does not forward the wire protocol's `deadlineMs` or `maxOutputBytes` options in this baseline. Direct HTTP process dispatch and direct protocol callers have a different option surface; do not assume every wire option is available through the Core adapter.

## Controller service

The service reads listener settings, gateway trust records, pairing identity, and TLS secrets. It generates missing controller pairing keys and, when enabled, missing TLS material. It wraps the TLS listener with persistence and route-facing state.

Pairing approval first stores the trusted public key and gateway record, removes the pending record, and then commits the live approval. Persistence failures attempt rollback. Stored pending requests alone are informational after restart; the live nonce and pairing generation must match. Pending records have no automatic age-based expiry. The live connection has a 60-second authentication timeout by default, including time awaiting approval; a reconnect produces a new challenge and pairing code. A listed pending request therefore does not prove that its challenge is still live.

## Connection and execution lifecycle

<div class="diagram-scroll" role="region" tabindex="0" aria-label="Scrollable architecture diagram" markdown="1">

```mermaid
stateDiagram-v2
  [*] --> Authenticating
  Authenticating --> Pending: New signed node identity
  Pending --> Ready: Operator approval
  Authenticating --> Ready: Known identity proves possession
  Pending --> Closed: Rejected or disconnected
  Ready --> Closed: Socket closes or identity revoked
  Closed --> Authenticating: Host reconnects
```

</div>

*On narrow screens, scroll the diagram horizontally to read all labels.*

Archive uses `ui/archive.js` and `server/operation-archive.mjs` to project the listener’s volatile operation metadata. It does not expose process output or replace the host replay journal; see the [Archive API](api.md#archive-operation-window).

The host transport reconnects with exponential backoff from 100 ms to a maximum 5 seconds. Authentication success resets the attempt counter. A disconnected controller rejects pending dispatch promises with `gateway_disconnected`; that is uncertainty about execution completion, not a rollback.

The daemon validates a request, checks completed replay and active-operation state, sends `accepted`, runs the operation, stores terminal evidence in the journal, then sends the final response. A duplicate active ID returns `operation_in_progress`; a reused ID with a different digest returns `operation_id_conflict`.

## Persistence ownership

| Owner | Stored data | Purpose |
| --- | --- | --- |
| Burrow mod settings | Controller config, API targets, gateway metadata, pending pairings, TLS metadata, operation correlation | Controller-side configuration and correlation |
| Burrow mod secrets | TLS private material, pairing identity, trusted public keys, HMAC secrets | Credential/identity storage supplied by the host |
| Gateway state directory | Node identity, controller trust/pins, enrollment-consumed marker, current pairing code, completed operations | Durable host identity and bounded replay |
| Listener memory | Active connections, pending requests, bounded activity | Current connection/dispatch bookkeeping |

Controller operation correlation keeps up to 256 terminal records by default and does not expire unresolved records. It stores digests and terminal references, not a recoverable copy of gateway outcomes; it does not extend the gateway replay window. Listener activity is a separate, bounded in-memory view.

Core storage implementation and encryption guarantees are outside this repository. Back up the Core-owned secrets store with its required keys, not just the mod's visible settings. See [configuration](configuration.md) for names and paths.

## Native minion transport

The execution provider also exposes private `codexRpc` for `codex.*` app-server, `claude.*` headless JSONL `gemini.*` headless stream-JSON and `antigravity.*` ACP and sign-in sessions. All use the already authenticated TLS channel, with no additional listener. They are connection-owned processes, not journaled shell/filesystem operations. Disconnect destroys them; native operation replay does not use the ordinary journal or Archive. Host metadata advertises Codex, Claude and Gemini CLI availability. Antigravity exposes its sign-in and availability state through the private RPC. See [native transport contracts](protocol.md#private-codex-app-server-transport).

## Source references

- [`burrow.mod.json`](https://github.com/GoblinKing-Burrow/Node-Goblin/blob/main/burrow.mod.json)
- [`server/index.mjs`](https://github.com/GoblinKing-Burrow/Node-Goblin/blob/main/server/index.mjs)
- [`gateway/lib/controller-listener.mjs`](https://github.com/GoblinKing-Burrow/Node-Goblin/blob/main/gateway/lib/controller-listener.mjs)
- [`gateway/lib/daemon.mjs`](https://github.com/GoblinKing-Burrow/Node-Goblin/blob/main/gateway/lib/daemon.mjs)


## Selected-host network provenance

Mini Node Goblin collects its current hostname, OS platform and external interface
addresses for each authenticated `hello`. The controller's optional
`describeHost(targetId)` execution-provider method requests that fresh snapshot,
validates and bounds it, and stamps `observedAt` on receipt. Core can include it
in the selected-host prompt context without changing target IDs or routing.
Offline, old, malformed or unresponsive hosts return no address metadata; a short
deadline prevents metadata discovery from holding up a turn. Reports are not
saved as static host addresses. Interface-name hints distinguish likely host,
container and VPN interfaces but never establish reachability from a browser or
another execution host. Settings display is unchanged.

This requires the updated controller mod, Mini Node Goblin host package and Core
execution-provider bridge. They remain backward-compatible when updated in any
order; missing metadata does not block ordinary execution.

