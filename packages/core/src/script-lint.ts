import vm from "node:vm";
import {
  coordsFromIndex,
  voxelIndex,
  VoxelPresence,
  type Bounds3,
  type CanonicalVoxelIR,
  type IntentPatchGroup,
  type Vec3,
} from "@renoblock/contracts";

export interface ScriptLintIssue {
  readonly code:
    | "SYNTAX_ERROR"
    | "FORBIDDEN_IMPORT"
    | "MISSING_RENOVATE_EXPORT"
    | "ASYNC_RENOVATE_UNSUPPORTED"
    | "RNG_WRONG_CALL"
    | "NON_DETERMINISTIC_RANDOM"
    | "WRONG_PROPS_ACCESS"
    | "UNBOUNDED_LOOP"
    | "REVERSED_LOOP_STEP"
    | "SCRIPT_TRUNCATED_SHRINK";
  readonly severity: "ERROR" | "WARNING";
  readonly line?: number;
  readonly message: string;
  readonly hint?: string;
}

export interface ScriptLintOptions {
  /** Previous full script source for detecting accidental partial-snippet truncation (>50% shrink). */
  readonly previousSource?: string;
  /** Maximum allowed non-empty line reduction ratio before raising SCRIPT_TRUNCATED_SHRINK (default 0.50). */
  readonly maxShrinkRatio?: number;
  /** Set true only when intentionally deleting >50% of the script. */
  readonly allowShrink?: boolean;
}

export interface ScriptLintResult {
  readonly ok: boolean;
  readonly errors: readonly ScriptLintIssue[];
  readonly warnings: readonly ScriptLintIssue[];
  readonly lineCount: number;
  readonly nonEmptyLineCount: number;
  readonly durationMs: number;
}

/**
 * Replaces comments and string/template contents with spaces while preserving line breaks,
 * preventing regex/structural checks from false-positiving on comments or prose strings.
 */
function stripCommentsAndStringsPreserveLines(src: string): string {
  const n = src.length;
  const out: string[] = [];
  let i = 0;
  while (i < n) {
    const ch = src[i]!;
    const next = src[i + 1];
    if (ch === "/" && next === "/") {
      out.push("  ");
      i += 2;
      while (i < n && src[i] !== "\n") {
        out.push(" ");
        i++;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      out.push("  ");
      i += 2;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) {
        out.push(src[i] === "\n" ? "\n" : " ");
        i++;
      }
      if (i < n) {
        out.push("  ");
        i += 2;
      }
      continue;
    }
    if (ch === "'" || ch === "\"" || ch === "`") {
      const quote = ch;
      out.push(quote);
      i++;
      while (i < n) {
        const c = src[i]!;
        if (c === "\\" && i + 1 < n) {
          out.push(" ", src[i + 1] === "\n" ? "\n" : " ");
          i += 2;
          continue;
        }
        if (c === quote) {
          out.push(quote);
          i++;
          break;
        }
        out.push(c === "\n" ? "\n" : " ");
        i++;
      }
      continue;
    }
    out.push(ch);
    i++;
  }
  return out.join("");
}

function lineNumberAt(src: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < src.length; i++) {
    if (src[i] === "\n") line++;
  }
  return line;
}

function countNonEmptyCodeLines(stripped: string): number {
  let count = 0;
  for (const line of stripped.split(/\r?\n/)) {
    if (line.trim().length > 0) count++;
  }
  return count;
}

/**
 * Counts meaningful non-comment, non-whitespace JS tokens (identifiers, numbers, string literals,
 * operators, and structural punctuation) so reformatting / line-merging never false-triggers
 * `SCRIPT_TRUNCATED_SHRINK` (Wave 4A A7).
 */
function countMeaningfulCodeTokens(stripped: string): number {
  const tokenRe = /[A-Za-z_$][\w$]*|\d+(?:\.\d+)?|''|""|``|===|!==|<=|>=|=>|\+\+|--|&&|\|\||[{}()[\];,.?:+\-*/%<>=!&|^~]/g;
  let count = 0;
  while (tokenRe.exec(stripped) !== null) count++;
  return count;
}

function extractBalancedBody(src: string, openBraceIndex: number): string | null {
  if (src[openBraceIndex] !== "{") return null;
  let depth = 0;
  for (let i = openBraceIndex; i < src.length; i++) {
    const ch = src[i]!;
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return src.slice(openBraceIndex + 1, i);
    }
  }
  return null;
}

/**
 * Millisecond static pre-flight linter for AI renovation scripts (D-19 / D-20):
 * Catches `ctx.rng() <`, `.props` misuse, unbounded/reversed loops, forbidden imports,
 * syntax errors, missing `export function renovate`, and accidental >50% script truncation.
 */
export function lintRenovationScript(source: string, opts: ScriptLintOptions = {}): ScriptLintResult {
  const t0 = performance.now();
  const errors: ScriptLintIssue[] = [];
  const warnings: ScriptLintIssue[] = [];

  const stripped = stripCommentsAndStringsPreserveLines(source);
  const lineCount = source.length === 0 ? 0 : source.split(/\r?\n/).length;
  const nonEmptyLineCount = countNonEmptyCodeLines(stripped);

  // 1. Forbidden ESM imports (scripts must use renovate(ctx, helpers) with zero package imports)
  const importRe = /(?:^|[;\n])\s*import\s+(?:[\s\S]*?\s+from\s+)?['"`]/g;
  const importMatch = importRe.exec(stripped);
  if (importMatch) {
    errors.push({
      code: "FORBIDDEN_IMPORT",
      severity: "ERROR",
      line: lineNumberAt(stripped, importMatch.index),
      message: "Static import statements are forbidden inside renovation scripts.",
      hint: "Use helpers passed to `export function renovate(ctx, { makeBlockState })` instead of importing modules.",
    });
  }

  // 2. Parse-only JS syntax validation (never executes code!)
  try {
    const parseable = source
      .replace(/(^|[;\n]\s*)export\s+default\s+/g, "$1")
      .replace(/(^|[;\n]\s*)export\s+(?=(?:async\s+)?(?:function|const|let|var|class)\b)/g, "$1");
    new vm.Script(parseable, { filename: "renovation-script.mjs" });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const stackLine = err instanceof Error && err.stack ? /renovation-script\.mjs:(\d+)/.exec(err.stack)?.[1] : undefined;
    errors.push({
      code: "SYNTAX_ERROR",
      severity: "ERROR",
      ...(stackLine ? { line: Number(stackLine) } : {}),
      message: `JavaScript syntax error: ${msg}`,
    });
  }

  // 3. Required synchronous `export function renovate`
  const asyncRenovate = /\bexport\s+async\s+function\s+renovate\b/.exec(stripped);
  if (asyncRenovate) {
    errors.push({
      code: "ASYNC_RENOVATE_UNSUPPORTED",
      severity: "ERROR",
      line: lineNumberAt(stripped, asyncRenovate.index),
      message: "`renovate(ctx, helpers)` must be synchronous (remove `async`).",
    });
  } else if (!/\bexport\s+(?:function\s+renovate\b|(?:const|let|var)\s+renovate\s*=)/.test(stripped)) {
    errors.push({
      code: "MISSING_RENOVATE_EXPORT",
      severity: "ERROR",
      message: "Missing required `export function renovate(ctx, helpers)` entrypoint.",
    });
  }

  // 4. `ctx.rng(...)` returns a PRNG function `() => number`, NOT a number! Catch `ctx.rng() < 0.3` / `ctx.rng("salt") < 0.5`.
  const rngWrongRe = /\bctx\.rng\s*\([^()]*\)\s*(?:[<>]=?|===?|!==?|[+\-*/%])/g;
  let m: RegExpExecArray | null;
  while ((m = rngWrongRe.exec(stripped)) !== null) {
    errors.push({
      code: "RNG_WRONG_CALL",
      severity: "ERROR",
      line: lineNumberAt(stripped, m.index),
      message: "`ctx.rng(salt)` returns a PRNG function `() => number`, not a number — comparing it directly always yields NaN/false.",
      hint: "Call `const rand = ctx.rng(\"salt\"); if (rand() < 0.3) ...` or `ctx.rng(\"salt\")() < 0.3` (or use `ctx.noise3D(x, y, z)`).",
    });
    if (errors.length >= 16) break;
  }

  // 5. Non-deterministic Math.random() guard
  const mathRandRe = /\bMath\.random\s*\(/g;
  while ((m = mathRandRe.exec(stripped)) !== null) {
    warnings.push({
      code: "NON_DETERMINISTIC_RANDOM",
      severity: "WARNING",
      line: lineNumberAt(stripped, m.index),
      message: "`Math.random()` breaks deterministic replay.",
      hint: "Use `const rand = ctx.rng(\"my_salt\")` or `ctx.noise3D(x, y, z)` instead.",
    });
  }

  // 6. `.props` misuse (`BlockStateSpec` uses `.properties`, NEVER `.props`)
  // Allow legitimate `ctx.pick(...)` items AND user-authored helper objects `{ id, props }` without sub-property access,
  // while still catching `ctx.baseAt(...).props`, `ctx.currentAt(...).props`, or `.props.facing` / `.props[...]` bugs!
  const pickVars = new Set<string>();
  const pickAssignRe = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*ctx\.pick\s*\(/g;
  while ((m = pickAssignRe.exec(stripped)) !== null) {
    pickVars.add(m[1]!);
  }
  const blockSpecVars = new Set<string>();
  const specAssignRe = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:ctx\.(?:baseAt|currentAt)|[A-Za-z_$][\w$]*\.(?:baseAt|at))\s*\(/g;
  while ((m = specAssignRe.exec(stripped)) !== null) {
    blockSpecVars.add(m[1]!);
  }
  const propsRe = /([A-Za-z_$][\w$]*|\)\s*|\])\s*(\?\.|\.)props(?![\w$])(\s*(?:\?\.|\.|\[))?/g;
  while ((m = propsRe.exec(stripped)) !== null) {
    const receiver = m[1]!.trim();
    const hasSubAccess = Boolean(m[3]);
    // Always allow `ctx.pick(...)` result variables (both `p.props` and `p.props?.axis`)!
    if (pickVars.has(receiver)) continue;
    // Direct call receiver like `ctx.baseAt(Math.floor(x), y, z)?.props` (supports nested parens!)
    const prefixWindow = stripped.slice(Math.max(0, m.index - 80), m.index + receiver.length);
    const isDirectVoxelCall = receiver.endsWith(")") && /\b(?:baseAt|currentAt|\.at)\s*\(/.test(prefixWindow);
    const isKnownBlockSpecVar = blockSpecVars.has(receiver);
    if (!isDirectVoxelCall && !isKnownBlockSpecVar && !hasSubAccess) continue;
    errors.push({
      code: "WRONG_PROPS_ACCESS",
      severity: "ERROR",
      line: lineNumberAt(stripped, m.index),
      message: `Accessed \`.props\` on "${receiver}" — BlockStateSpec uses \`.properties\` (string map), NOT \`.props\`.`,
      hint: "Replace `.props` with `.properties` (e.g. `ctx.baseAt(x, y, z)?.properties.facing`).",
    });
    if (errors.length >= 24) break;
  }

  // 7. Unbounded infinite loops (`while (true)`, `while (1)`, `for (;;)`) without break/return, and reversed numeric for-loops
  const infLoopRe = /\b(?:while\s*\(\s*(?:true|1)\s*\)|for\s*\(\s*;\s*;\s*\))\s*(\{)?/g;
  while ((m = infLoopRe.exec(stripped)) !== null) {
    const line = lineNumberAt(stripped, m.index);
    if (!m[1]) {
      // Single-statement infinite loop without block e.g. `while (true) x++;`
      const restLine = stripped.slice(m.index + m[0].length).split("\n")[0] ?? "";
      if (!/\b(?:break|return|throw)\b/.test(restLine)) {
        errors.push({
          code: "UNBOUNDED_LOOP",
          severity: "ERROR",
          line,
          message: "Unbounded infinite loop detected without a break/return exit.",
          hint: "Replace with a bounded `for` loop or add an explicit iteration cap + `break`.",
        });
      }
      continue;
    }
    const body = extractBalancedBody(stripped, m.index + m[0].length - 1);
    if (body === null || !/\b(?:break|return|throw)\b/.test(body)) {
      errors.push({
        code: "UNBOUNDED_LOOP",
        severity: "ERROR",
        line,
        message: "Unbounded infinite loop (`while (true)` / `for (;;)`) with no `break` or `return` inside its body.",
        hint: "Use bounded coordinate loops or add an explicit step limit and `break`.",
      });
    }
  }

  const revForRe = /\bfor\s*\(\s*(?:let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(-?\d+)\s*;\s*\1\s*(<=|<|>=|>)\s*(-?\d+)\s*;\s*(?:\1(\+\+|--)|(\+\+|--)\1|\1\s*([+-])=\s*(\d+))\s*\)/g;
  while ((m = revForRe.exec(stripped)) !== null) {
    const startVal = Number(m[2]);
    const op = m[3]!;
    const endVal = Number(m[4]);
    const dir = m[5] ?? m[6] ?? (m[7] === "+" ? "++" : "--");
    const stepAmt = m[8] !== undefined ? Number(m[8]) : 1;
    const enters =
      (op === "<=" && startVal <= endVal) ||
      (op === "<" && startVal < endVal) ||
      (op === ">=" && startVal >= endVal) ||
      (op === ">" && startVal > endVal);
    const diverges =
      stepAmt === 0 ||
      ((op === "<=" || op === "<") && dir === "--") ||
      ((op === ">=" || op === ">") && dir === "++");
    if (enters && diverges) {
      errors.push({
        code: "REVERSED_LOOP_STEP",
        severity: "ERROR",
        line: lineNumberAt(stripped, m.index),
        message: `Loop on \`${m[1]}\` starts at ${startVal} with condition \`${op} ${endVal}\` but steps in the diverging direction (\`${dir}\`), causing an infinite loop.`,
      });
    }
  }

  // 8. Accidental script truncation / waist-cut (>50% meaningful token drop vs previous full script, Wave 4A A7)
  // Comparing stripped meaningful tokens instead of raw line count avoids false-blocking line merges / reformatting!
  if (opts.previousSource && !opts.allowShrink) {
    const prevStripped = stripCommentsAndStringsPreserveLines(opts.previousSource);
    const prevLines = countNonEmptyCodeLines(prevStripped);
    const prevTokens = countMeaningfulCodeTokens(prevStripped);
    const nextTokens = countMeaningfulCodeTokens(stripped);
    const maxShrink = opts.maxShrinkRatio ?? 0.50;
    if (prevTokens >= 200 && nextTokens < Math.ceil(prevTokens * (1 - maxShrink))) {
      const pctDrop = Math.round(((prevTokens - nextTokens) / prevTokens) * 100);
      errors.push({
        code: "SCRIPT_TRUNCATED_SHRINK",
        severity: "ERROR",
        message: `Script shrank by ${pctDrop}% (${prevTokens} -> ${nextTokens} code tokens, ${prevLines} -> ${nonEmptyLineCount} lines), exceeding the ${Math.round(maxShrink * 100)}% safety guard.`,
        hint: "Renoblock scripts are full-file stateless blueprints; edit the existing script file incrementally instead of replacing it with a short snippet (or pass allowShrink=true if intentional).",
      });
    }
  }

  const durationMs = Number((performance.now() - t0).toFixed(2));
  return {
    ok: errors.length === 0,
    errors,
    warnings,
    lineCount,
    nonEmptyLineCount,
    durationMs,
  };
}

export interface CompactWriteDiffOptions {
  readonly baseOffset?: Vec3;
  readonly previousIr?: CanonicalVoxelIR;
  readonly previousBaseOffset?: Vec3;
  readonly maxTopEntries?: number;
}

export interface CompactWriteDiff {
  readonly comparedAgainst: "base" | "previous";
  readonly totalChangedVoxels: number;
  readonly addedCount: number;
  readonly removedCount: number;
  readonly replacedCount: number;
  readonly changedBounds: Bounds3 | null;
  readonly byGroup: readonly { readonly groupId: string; readonly opsCount: number; readonly bounds: Bounds3 | null }[];
  readonly materialDeltaTop: readonly { readonly blockId: string; readonly delta: number; readonly before: number; readonly after: number }[];
  readonly topReplacements: readonly { readonly from: string; readonly to: string; readonly count: number }[];
  readonly compactText: string;
}

/**
 * Computes a fast, base-anchored before/after write diff and `materialDeltaTop` telemetry
 * so agents immediately verify what actually changed on disk after `materialize()`.
 */
export function computeCompactWriteDiff(
  baseIr: CanonicalVoxelIR,
  afterIr: CanonicalVoxelIR,
  groups: readonly IntentPatchGroup[],
  opts: CompactWriteDiffOptions = {},
): CompactWriteDiff {
  const beforeIr = opts.previousIr ?? baseIr;
  const bOff = opts.previousIr ? (opts.previousBaseOffset ?? { x: 0, y: 0, z: 0 }) : { x: 0, y: 0, z: 0 };
  const aOff = opts.baseOffset ?? { x: 0, y: 0, z: 0 };
  const maxTop = opts.maxTopEntries ?? 10;

  const minX = Math.min(-bOff.x, -aOff.x);
  const minY = Math.min(-bOff.y, -aOff.y);
  const minZ = Math.min(-bOff.z, -aOff.z);
  const maxX = Math.max(beforeIr.size.x - 1 - bOff.x, afterIr.size.x - 1 - aOff.x);
  const maxY = Math.max(beforeIr.size.y - 1 - bOff.y, afterIr.size.y - 1 - aOff.y);
  const maxZ = Math.max(beforeIr.size.z - 1 - bOff.z, afterIr.size.z - 1 - aOff.z);

  // Precompute short block IDs & state strings per palette entry for O(1) inner loop
  const bState = beforeIr.palette.map((p) => p.stateStr);
  const bShort = beforeIr.palette.map((p) => p.blockId.replace(/^minecraft:/, ""));
  const aState = afterIr.palette.map((p) => p.stateStr);
  const aShort = afterIr.palette.map((p) => p.blockId.replace(/^minecraft:/, ""));

  let totalChangedVoxels = 0;
  let addedCount = 0;
  let removedCount = 0;
  let replacedCount = 0;
  let cMinX = 1e9, cMinY = 1e9, cMinZ = 1e9;
  let cMaxX = -1e9, cMaxY = -1e9, cMaxZ = -1e9;

  const beforeCounts = new Map<string, number>();
  const afterCounts = new Map<string, number>();
  const transitionCounts = new Map<string, number>();

  const bSize = beforeIr.size;
  const aSize = afterIr.size;
  const bLayer = bSize.x * bSize.z;
  const aLayer = aSize.x * aSize.z;

  for (let y = minY; y <= maxY; y++) {
    const by = y + bOff.y;
    const ay = y + aOff.y;
    const bInY = by >= 0 && by < bSize.y;
    const aInY = ay >= 0 && ay < aSize.y;
    const bYOff = by * bLayer;
    const aYOff = ay * aLayer;

    for (let z = minZ; z <= maxZ; z++) {
      const bz = z + bOff.z;
      const az = z + aOff.z;
      const bInYZ = bInY && bz >= 0 && bz < bSize.z;
      const aInYZ = aInY && az >= 0 && az < aSize.z;
      const bYZOff = bYOff + bz * bSize.x;
      const aYZOff = aYOff + az * aSize.x;

      for (let x = minX; x <= maxX; x++) {
        const bx = x + bOff.x;
        const ax = x + aOff.x;
        let bBlock = false;
        let bPi = 0;
        if (bInYZ && bx >= 0 && bx < bSize.x) {
          const bi = bYZOff + bx;
          if (beforeIr.presence[bi] === VoxelPresence.BLOCK) {
            bBlock = true;
            bPi = beforeIr.paletteIndices[bi]!;
          }
        }
        let aBlock = false;
        let aPi = 0;
        if (aInYZ && ax >= 0 && ax < aSize.x) {
          const ai = aYZOff + ax;
          if (afterIr.presence[ai] === VoxelPresence.BLOCK) {
            aBlock = true;
            aPi = afterIr.paletteIndices[ai]!;
          }
        }

        if (!bBlock && !aBlock) continue;
        const bId = bBlock ? bShort[bPi]! : "air";
        const aId = aBlock ? aShort[aPi]! : "air";
        if (bBlock) beforeCounts.set(bId, (beforeCounts.get(bId) ?? 0) + 1);
        if (aBlock) afterCounts.set(aId, (afterCounts.get(aId) ?? 0) + 1);

        const bs = bBlock ? bState[bPi]! : "AIR";
        const as = aBlock ? aState[aPi]! : "AIR";
        if (bs === as) continue;

        totalChangedVoxels++;
        if (!bBlock && aBlock) addedCount++;
        else if (bBlock && !aBlock) removedCount++;
        else replacedCount++;

        if (x < cMinX) cMinX = x; if (x > cMaxX) cMaxX = x;
        if (y < cMinY) cMinY = y; if (y > cMaxY) cMaxY = y;
        if (z < cMinZ) cMinZ = z; if (z > cMaxZ) cMaxZ = z;

        const key = `${bId}->${aId}`;
        transitionCounts.set(key, (transitionCounts.get(key) ?? 0) + 1);
      }
    }
  }

  const changedBounds: Bounds3 | null =
    totalChangedVoxels > 0
      ? { min: { x: cMinX, y: cMinY, z: cMinZ }, max: { x: cMaxX, y: cMaxY, z: cMaxZ } }
      : null;

  const byGroup = groups.map((g) => {
    if (g.ops.length === 0) return { groupId: g.groupId, opsCount: 0, bounds: null as Bounds3 | null };
    let gx0 = 1e9, gy0 = 1e9, gz0 = 1e9, gx1 = -1e9, gy1 = -1e9, gz1 = -1e9;
    for (const op of g.ops) {
      if (op.pos.x < gx0) gx0 = op.pos.x; if (op.pos.x > gx1) gx1 = op.pos.x;
      if (op.pos.y < gy0) gy0 = op.pos.y; if (op.pos.y > gy1) gy1 = op.pos.y;
      if (op.pos.z < gz0) gz0 = op.pos.z; if (op.pos.z > gz1) gz1 = op.pos.z;
    }
    return {
      groupId: g.groupId,
      opsCount: g.ops.length,
      bounds: { min: { x: gx0, y: gy0, z: gz0 }, max: { x: gx1, y: gy1, z: gz1 } } as Bounds3,
    };
  });

  const allBlocks = new Set<string>([...beforeCounts.keys(), ...afterCounts.keys()]);
  const materialDeltaTop = [...allBlocks]
    .map((blockId) => {
      const before = beforeCounts.get(blockId) ?? 0;
      const after = afterCounts.get(blockId) ?? 0;
      return { blockId: `minecraft:${blockId}`, delta: after - before, before, after };
    })
    .filter((d) => d.delta !== 0)
    .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta) || a.blockId.localeCompare(b.blockId))
    .slice(0, maxTop);

  const topReplacements = [...transitionCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, maxTop)
    .map(([k, count]) => {
      const [from, to] = k.split("->") as [string, string];
      return { from, to, count };
    });

  const boundsLine = changedBounds
    ? `[${changedBounds.min.x}..${changedBounds.max.x}, Y=${changedBounds.min.y}..${changedBounds.max.y}, ${changedBounds.min.z}..${changedBounds.max.z}]`
    : "none";
  const topLines = topReplacements.slice(0, 6).map((r) => `  ${r.from} -> ${r.to} (${r.count})`);
  const deltaLines = materialDeltaTop
    .slice(0, 6)
    .map((d) => `  ${d.blockId.replace(/^minecraft:/, "")}: ${d.delta > 0 ? `+${d.delta}` : String(d.delta)} (${d.before}->${d.after})`);
  const compactText = [
    `Diff vs ${opts.previousIr ? "previous" : "base"}: ${totalChangedVoxels} voxels changed (+${addedCount} added, -${removedCount} removed, ~${replacedCount} replaced) | bounds=${boundsLine}`,
    ...(topLines.length > 0 ? ["Top writes:", ...topLines] : []),
    ...(deltaLines.length > 0 ? ["Net material delta:", ...deltaLines] : []),
  ].join("\n");

  return {
    comparedAgainst: opts.previousIr ? "previous" : "base",
    totalChangedVoxels,
    addedCount,
    removedCount,
    replacedCount,
    changedBounds,
    byGroup,
    materialDeltaTop,
    topReplacements,
    compactText,
  };
}
