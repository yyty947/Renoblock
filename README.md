# Renoblock

> **Renovate + Block** — An open-source (**GPL-3.0-only**) Minecraft workbench for lossless renovation and evolution of existing Java worlds and builds while preserving original silhouette, soul, redstone contraptions, entities, and containers.
>
> *Current stage (`v0.1a`, active development)*: `MC 1.21.11` `.litematic` renovation workbench + local HTTP MCP daemon + WinUI 3 WebGL2 viewer shipped; expanding to multi-version `1.14–26.x` lossless `.mca` saves, `.schem`/`.nbt`, Mod Tier 1 static assets, multi-scale world/interior renovation, and desktop packaging (see [`docs/IMPLEMENTATION_PLAN.md`](docs/IMPLEMENTATION_PLAN.md)).

## Core Focus (Dual-Pillar Differentiation)

1. **Pillar A — Living Survival & Playable Makeover**: 4-tier red/orange/yellow/green topological locks, 100% lossless entities (`1.21.5+` `block_pos` aware) & container NBT, legacy redstone breakage detection & real-MC contract verification, custom resource-pack & Mod Tier 1 static rendering (OKLab), dynamic build-aware renovation proposals, Creative-to-Survival habitation, per-group independent revert, and `Recycle-First` staged survival BOMs.
2. **Pillar B — Multi-Scale Living Worlds & Multi-Agent Collaboration**: Multi-version `1.14–26.x` Copy-on-Write `.mca` saves with generic `DimensionId` (Overworld, Nether, End, Mod dimensions & future dimensions), sparse survival world discovery, `(s,d,h)` SDF long corridor/railway renovation, `16³` sparse EDF Room Graph for `2000×2000+` dense interiors & empty-shell furnishing, and coarse-grained spatial-lease multi-agent collaboration.

## Project Docs

- Live Status & Active Focus: [`docs/STATUS.md`](docs/STATUS.md)
- Unified Authoritative Roadmap (Milestones A → E): [`docs/IMPLEMENTATION_PLAN.md`](docs/IMPLEMENTATION_PLAN.md)
- Architecture Specification: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)
- UI Design System & Final Polish Spec: [`docs/UI_DESIGN_SYSTEM.md`](docs/UI_DESIGN_SYSTEM.md)
- Renovation Methodology: [`docs/RENOVATION_METHODOLOGY.md`](docs/RENOVATION_METHODOLOGY.md)
- Key Decisions & Dead-End Log (`D-01`–`D-27`): [`docs/DECISIONS.md`](docs/DECISIONS.md)
- Cost & Causal Evaluation Baseline: [`docs/GATE3_COST_AND_EVAL_PLAN.md`](docs/GATE3_COST_AND_EVAL_PLAN.md)
- Third-Party Open-Source Notices: [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)

## License

Licensed under the **GNU General Public License v3.0** — see [`LICENSE`](LICENSE).
Renoblock does not redistribute Mojang vanilla textures, `client.jar`, or copyrighted resource packs.
