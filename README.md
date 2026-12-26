# Renoblock

> **Renovate + Block** — An open-source (**GPL-3.0-only**) Minecraft workbench for lossless renovation and evolution of existing Java worlds and builds while preserving original silhouette, soul, redstone contraptions, entities, and containers.
>
> *Current stage (`v0.1a`, active development)* — The current workbench targets Minecraft Java 1.21.11 `.litematic` builds. It includes a local HTTP MCP daemon and a WebGL2 viewer. Standalone package verification is next. World-save editing, broader version support, and cross-session renovation records are planned. See the [roadmap](docs/IMPLEMENTATION_PLAN.md).

## Product goals

1. **Keep existing builds playable.** Preserve the features the owner values, from familiar landmarks to working redstone and storage. Review changes by group, check specific gameplay actions, and let players continue building from a projection or a new world copy.
2. **Work at several scales.** Connect local work on rooms, stations, and streets to a shared project plan. On a later visit, check the current build against previous decisions and completed work. The user's AI host can delegate tasks. Renoblock checks project revisions, protected areas, and changes at submission.

## Project Docs

- Live Status & Active Focus: [`docs/STATUS.md`](docs/STATUS.md)
- Unified Authoritative Roadmap (Milestones A → E): [`docs/IMPLEMENTATION_PLAN.md`](docs/IMPLEMENTATION_PLAN.md)
- Architecture Specification: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)
- UI Design System & Final Polish Spec: [`docs/UI_DESIGN_SYSTEM.md`](docs/UI_DESIGN_SYSTEM.md)
- Renovation Methodology: [`docs/RENOVATION_METHODOLOGY.md`](docs/RENOVATION_METHODOLOGY.md)
- Key Decisions & Dead-End Log (`D-01`–`D-28`): [`docs/DECISIONS.md`](docs/DECISIONS.md)
- Cost & Causal Evaluation Baseline: [`docs/GATE3_COST_AND_EVAL_PLAN.md`](docs/GATE3_COST_AND_EVAL_PLAN.md)
- Third-Party Open-Source Notices: [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)

## License

Licensed under the **GNU General Public License v3.0** — see [`LICENSE`](LICENSE).
Renoblock does not redistribute Mojang vanilla textures, `client.jar`, or copyrighted resource packs.
