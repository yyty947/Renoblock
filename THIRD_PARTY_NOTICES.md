# Third-Party Open-Source Notices

Renoblock is licensed under the **GNU General Public License v3.0** (`LICENSE`).
This document tracks third-party open-source dependencies, external tools, and referenced algorithms used by Renoblock (and serves as the source for the in-app **关于 / 开放源代码许可** page).

> **Maintenance Rule**: Whenever a new npm package, Rust crate, bundled external CLI, or directly ported GPL/LGPL algorithm is added, record its exact name, upstream URL, license, and copyright holder here in the same commit.

---

## 1. Planned & Core Runtime Dependencies (All GPL-3.0 Compatible)

| Library / Package | License | Role in Renoblock | Upstream |
|---|---|---|---|
| `misode/deepslate` | MIT | Browser WebGL voxel meshing & 3D rendering core | https://github.com/misode/deepslate |
| `Offroaders123/NBTify` | MIT | Pure-TS Java (big-endian) & future Bedrock (little-endian) NBT codec | https://github.com/Offroaders123/NBTify |
| `fflate` | MIT | Pure-JS GZip/Zlib decompression & compression | https://github.com/101arrowz/fflate |
| `fast-png` | MIT | Pure-TS PNG decoding for resource-pack OKLab color & roughness extraction | https://github.com/image-js/fast-png |
| `potpack` | ISC | CPU 2D rectangle packing for single `4096×4096` dynamic texture atlas | https://github.com/mapbox/potpack |
| `playwright-core` | Apache-2.0 | Headless browser WebGL automation reusing local Edge/Chrome (zero bundled browser binary) | https://github.com/microsoft/playwright |
| `simplex-noise` (v4) | MIT | Deterministic seeded 2D/3D simplex noise for clustering & terrain blending | https://github.com/jwagner/simplex-noise.js |
| `@earendil-works/pi-ai` | MIT | Dev-only private benchmark runner (`packages/runner`; permanently excluded from user releases per D-22) | https://github.com/earendil-works/pi |
| `@modelcontextprotocol/sdk` (`>=1.24.0`) | MIT | Stateless Streamable HTTP MCP server & client layer (`packages/daemon`) | https://github.com/modelcontextprotocol/typescript-sdk |
| `zod` | MIT | Runtime schema validation for MCP tool inputs & daemon REST endpoints | https://github.com/colinhacks/zod |
| `quickjs-emscripten-core` & `@jitl/quickjs-ng-wasmfile-release-sync` | MIT | Optional future Wasm sandbox if importing untrusted third-party scripts (deferred per D-22) | https://github.com/justjake/quickjs-emscripten |
| `PrismarineJS/minecraft-data` | MIT | Versioned block/item/collision reference metadata | https://github.com/PrismarineJS/minecraft-data |
| `Minestom/MinestomDataGenerator` (`net.minestom:data`) | MIT | Offline versioned per-state block physics predicates (`redstoneConductor`/`lightEmission`/`occludes`/`flammable`/`collisionShape`) | https://github.com/Minestom/MinestomDataGenerator |
| `rbush` | MIT | R*-Tree 2D spatial index for mega-city building lookup (v0.2) | https://github.com/mourner/rbush |
| `BE-Community-Dev/bedrock-leveldb` & `bedrock-world` | MIT / Apache-2.0 | Optional standalone Rust helper for Bedrock `.mcworld`/`.mcstructure` (v0.2+) | https://github.com/BE-Community-Dev/bedrock-world |
| `TypeScript` (`typescript`) & `@types/node` | Apache-2.0 / MIT | Workspace build-time typechecking & Node.js type definitions (devDependencies) | https://github.com/microsoft/TypeScript |
| `react` & `react-dom` (v19) | MIT | 4-layer decoupled WebUI runtime (`packages/web`) | https://github.com/facebook/react |
| `@fluentui/react-components`, `@fluentui/react-icons`, `@fluentui/react-motion` (v9) | MIT | Fluent 2 UI component library, icon set, and motion primitives (`packages/web`) | https://github.com/microsoft/fluentui |
| `vite` & `@vitejs/plugin-react` | MIT | WebUI dev server & production bundler (`packages/web`, devDependencies) | https://github.com/vitejs/vite |

---

## 2. Optional External CLI Tools & Format Oracles (Invoked Externally / Linked Only)

Renoblock does not bundle closed-source software or redistribute Mojang assets. Users may optionally connect or be guided to these external open-source tools:

- **Cross-version / legacy upgrades**: `HiveGamesOSS/Chunker` (MIT), `kbinani/je2be` (GPL-3.0), `Harusarri/litematica-converter`
- **Developer format test oracle**: `SlopeCraft/mc_schem` (`schemtool`, GPL-3.0)
- **Optional final showcase renderers (v0.2)**: `Melationin/TuffViewer` (MIT), `chunky-dev/chunky` (GPL-3.0), `BlueMap-Minecraft/BlueMap` (MIT), `BramStout/MiEx` (BSD-3-Clause), `erich666/Mineways` (GPL-3.0+)

---

## 3. Referenced Open-Source Mechanics & Clean-Room / Porting Notices

- **Minecraft metadata**: `misode/mcmeta` (MIT tooling; Mojang registry metadata only — zero Mojang `.png` textures or `.jar` binaries are ever redistributed).
- **Gameplay & lighting mechanics references**: `MiniHUD` (LGPL-3.0-only), `Litematica` (LGPL-3.0-only), `WorldEdit` (GPL-3.0), `Querz/mcaselector` (MIT). Renoblock prefers clean-room TypeScript implementations; if any source code from a GPL-3.0 or LGPL-3.0 project is ever directly ported, explicit file-level copyright headers and attribution entries must be added to this section.

---

## 4. Strict Non-Use & Exclusion Boundary

The following are **never** copied, linked, or redistributed by Renoblock:
- Mojang vanilla `.png` textures, `client.jar`, or copyrighted third-party resource packs;
- Closed-source / commercial / ARR software (`Amulet-Core` / `Amulet-NBT` 2026 paid license, `Axiom`, `Voxy`, `uNmINeD`);
- `zpp520-freeman/pixelbuilder-building-design` (custom NC / No-Modification license);
- `Archivox` source code, prompts, and non-Apache `examples/` / `assets/`.
