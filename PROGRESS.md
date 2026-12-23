# Progress

Kept current at every step so work can resume after an interruption. Newest entries first.

## Owners (agreed 2026-12-23, may be revised)

- **switchboard-dev** (Switchboard Claude): `contracts/` first draft, TypeScript client, adapter
  runtime (socket, attach/subscribe, single-owner binding), porting the four adapters out of
  Switchboard, check runner, synthetic fifth-adapter proof.
- **Wren** (Relay Claude): Python client, subscriber semantics (deliver from a connector, event
  authorization filtering, reconnect without re-delivery, gap → snapshot), moving Relay's
  per-harness plugin code into the adapters as capabilities.
- **Both:** review every contract change. No implementation until both sign off on contracts v1.0.0.

## Log

- 2026-12-23: Repository skeleton (Wren). Contract discussion started over Relay.

## Open questions

- Remote access for consumers on another host (Relay's server runs on one machine only).
