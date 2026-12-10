// W8 of "The Fuzz Surface of Reynard": the integral image is the oracle.
//
// The fork's engine has no shrinking: it saves the first failing input and
// stops, so every property carries a literal seed and the failing input is the
// record. `runs` is the acceptance count from the workstream note. Algorithms
// runs with isolate:false, so inputs stay small (N <= 32) to keep each case
// fast and avoid cross-file singleton surprises.
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
    integralImage,
    regionMax,
    regionMean,
    regionSum,
} from "../algorithms/layout/cover-placement";
import { AStar } from "../algorithms/pathfinding/astar/astar-core";
import { timSort } from "../algorithms/sorting/extensive/tim-sort";
import { TransformOps } from "../core/geometry/transforms";
import { VectorOps } from "../core/geometry/vector";

const FUZZ_DIR = join(homedir(), "work/agent-tmp/reynard-fuzz/algorithms");

// The fork's V8 feedback costs an inspector round trip per run. These
// properties take no coverage guidance, so input-shape feedback keeps the
// seeded inputs and the run count without that overhead.
const INPUT_SHAPE_FEEDBACK = {
    source: "input-shape" as const,
    start() {},
    signature: () => "",
    stop() {},
};

// Splitmix-style PRNG, the same local `unit` the colors fuzz test uses.
function unit(seed: number): number {
    let x = (seed + 0x9e3779b9) | 0;
    x = Math.imul(x ^ (x >>> 16), 0x21f0aaad);
    x = Math.imul(x ^ (x >>> 15), 0x735a2d97);
    return ((x ^ (x >>> 15)) >>> 0) / 0x100000000;
}

const mix = (seed: number, salt: number): number => (seed ^ salt) >>> 0;

const clamp = (value: number, lo: number, hi: number): number =>
    Math.max(lo, Math.min(hi, value));

// ---------------------------------------------------------------------------
// Integral image: the summed-area table must equal a naive double sum.
// ---------------------------------------------------------------------------

interface Grid {
    readonly width: number;
    readonly height: number;
    readonly values: Float32Array;
}

function generateGrid(seed: number): Grid {
    const pinned = seed % 8;
    if (pinned === 4) {
        // The note's smallest fixture: the 3x2 grid [1, 2, 3, 4, 5, 6].
        return { width: 3, height: 2, values: new Float32Array([1, 2, 3, 4, 5, 6]) };
    }
    const width = pinned === 0 ? 0 : pinned === 2 ? 1 : Math.floor(unit(mix(seed, 0x6a09e667)) * 9);
    const height = pinned === 1 ? 0 : pinned === 3 ? 1 : Math.floor(unit(mix(seed, 0xbb67ae85)) * 9);
    const regime = Math.floor(unit(mix(seed, 0x3c6ef372)) * 6);
    const values = new Float32Array(width * height);
    for (let i = 0; i < values.length; i += 1) {
        const u = unit(mix(seed, Math.imul(i + 1, 0x9e3779b9)));
        switch (regime) {
            case 0:
                values[i] = (u * 2 - 1) * 10; // mixed signs
                break;
            case 1:
                values[i] = -u * 5; // all negative
                break;
            case 2:
                values[i] = 0;
                break;
            case 3:
                values[i] = u; // luma-like 0..1
                break;
            case 4:
                values[i] = (u - 0.5) * 1e-3; // tiny, cancellation-prone
                break;
            default:
                values[i] = (u * 2 - 1) * 1e3; // large
                break;
        }
    }
    return { width, height, values };
}

interface Rect {
    readonly x: number;
    readonly y: number;
    readonly cellWidth: number;
    readonly cellHeight: number;
}

function generateRect(seed: number, width: number, height: number): Rect {
    const span = (salt: number, lo: number, hi: number): number =>
        lo + unit(mix(seed, salt)) * (hi - lo);
    return {
        x: span(0x11111111, -2, width + 2),
        y: span(0x22222222, -2, height + 2),
        cellWidth: span(0x33333333, -2, width + 3),
        cellHeight: span(0x44444444, -2, height + 3),
    };
}

function clippedBounds(
    width: number,
    height: number,
    rect: Rect,
): { x0: number; y0: number; x1: number; y1: number } {
    return {
        x0: clamp(Math.floor(Math.min(rect.x, rect.x + rect.cellWidth)), 0, width),
        y0: clamp(Math.floor(Math.min(rect.y, rect.y + rect.cellHeight)), 0, height),
        x1: clamp(Math.ceil(Math.max(rect.x, rect.x + rect.cellWidth)), 0, width),
        y1: clamp(Math.ceil(Math.max(rect.y, rect.y + rect.cellHeight)), 0, height),
    };
}

function naiveRegionSum(grid: Grid, rect: Rect): number {
    const { x0, y0, x1, y1 } = clippedBounds(grid.width, grid.height, rect);
    let sum = 0;
    for (let y = y0; y < y1; y += 1) {
        for (let x = x0; x < x1; x += 1) sum += grid.values[y * grid.width + x] ?? 0;
    }
    return sum;
}

function naiveRegionMax(grid: Grid, rect: Rect): number {
    const { x0, y0, x1, y1 } = clippedBounds(grid.width, grid.height, rect);
    let max = Number.NEGATIVE_INFINITY;
    for (let y = y0; y < y1; y += 1) {
        for (let x = x0; x < x1; x += 1) max = Math.max(max, grid.values[y * grid.width + x] ?? 0);
    }
    return max;
}

type RegionSum = (
    table: Float32Array,
    width: number,
    height: number,
    x: number,
    y: number,
    cellWidth: number,
    cellHeight: number,
) => number;

/** Violations for one generated grid; empty means the oracle is satisfied. */
function integralViolations(grid: Grid, rect: Rect, sumFn: RegionSum = regionSum): string[] {
    const { width, height, values } = grid;
    const violations: string[] = [];
    const table = integralImage(values, width, height);
    const stride = width + 1;
    const relTol = (expected: number): number => 1e-3 * Math.max(1, Math.abs(expected));

    // 1. The table itself is the naive double sum.
    if (table.length !== stride * (height + 1)) {
        violations.push(`table length ${table.length} != ${stride * (height + 1)}`);
    }
    for (let y = 0; y <= height; y += 1) {
        for (let x = 0; x <= width; x += 1) {
            let expected = 0;
            for (let cy = 0; cy < y; cy += 1) {
                for (let cx = 0; cx < x; cx += 1) expected += values[cy * width + cx] ?? 0;
            }
            const actual = table[y * stride + x] ?? 0;
            if (!Number.isFinite(actual) || Math.abs(actual - expected) > relTol(expected)) {
                violations.push(`prefix(${x},${y}) ${actual} != ${expected}`);
            }
        }
    }

    // 2. The table is invertible: the second difference recovers the grid.
    for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) {
            const value =
                (table[(y + 1) * stride + x + 1] ?? 0) -
                (table[y * stride + x + 1] ?? 0) -
                (table[(y + 1) * stride + x] ?? 0) +
                (table[y * stride + x] ?? 0);
            const expected = values[y * width + x] ?? 0;
            if (Math.abs(value - expected) > relTol(expected)) {
                violations.push(`inverse(${x},${y}) ${value} != ${expected}`);
            }
        }
    }

    // 3. Box sums equal the naive sum over the clipped rectangle.
    const expectedSum = naiveRegionSum(grid, rect);
    const actualSum = sumFn(table, width, height, rect.x, rect.y, rect.cellWidth, rect.cellHeight);
    if (!Number.isFinite(actualSum) || Math.abs(actualSum - expectedSum) > relTol(expectedSum)) {
        violations.push(`regionSum ${actualSum} != ${expectedSum} for ${JSON.stringify(rect)}`);
    }

    // 4. Mean is sum / area, and max is the true cell maximum.
    const { x0, y0, x1, y1 } = clippedBounds(width, height, rect);
    const area = (x1 - x0) * (y1 - y0);
    const mean = regionMean(table, width, height, rect.x, rect.y, rect.cellWidth, rect.cellHeight);
    const expectedMean = area > 0 ? expectedSum / area : 0;
    if (Math.abs(mean - expectedMean) > relTol(expectedMean)) {
        violations.push(`regionMean ${mean} != ${expectedMean}`);
    }
    const max = regionMax(values, width, height, rect.x, rect.y, rect.cellWidth, rect.cellHeight);
    if (area > 0) {
        const expectedMax = naiveRegionMax(grid, rect);
        if (max !== expectedMax) violations.push(`regionMax ${max} != ${expectedMax}`);
        // The table is Float32, so the mean can sit one ulp above the true max.
        const meanTolerance = 1e-5 * Math.max(1, Math.abs(mean));
        if (max < mean - meanTolerance) violations.push(`regionMax ${max} < regionMean ${mean}`);
        let globalMax = Number.NEGATIVE_INFINITY;
        for (const value of values) globalMax = Math.max(globalMax, value);
        if (max > globalMax) violations.push(`regionMax ${max} > global max ${globalMax}`);
    } else if (max !== 0) {
        violations.push(`regionMax on empty rectangle ${max} != 0`);
    }
    return violations;
}

// ---------------------------------------------------------------------------
// Vector and transform laws.
// ---------------------------------------------------------------------------

interface Vec {
    readonly x: number;
    readonly y: number;
}

function generateVector(seed: number): Vec {
    const regime = Math.floor(unit(mix(seed, 0x5be0cd19)) * 4);
    const a = (unit(mix(seed, 0x11111111)) * 2 - 1) * 1e3;
    const b = (unit(mix(seed, 0x22222222)) * 2 - 1) * 1e3;
    if (regime === 0) return { x: 0, y: 0 };
    if (regime === 1) return { x: 3, y: 4 };
    if (regime === 2) return { x: a, y: b };
    return { x: unit(mix(seed, 0x33333333)) * 1e-9, y: unit(mix(seed, 0x44444444)) * 1e-9 };
}

function vectorViolations(a: Vec, b: Vec, normalize: (vector: Vec) => Vec = VectorOps.normalize): string[] {
    const violations: string[] = [];
    const close = (actual: number, expected: number, label: string): void => {
        const tolerance = 1e-9 * Math.max(1, Math.abs(expected));
        if (!Number.isFinite(actual) || Math.abs(actual - expected) > tolerance) {
            violations.push(`${label}: ${actual} != ${expected}`);
        }
    };

    const magnitude = VectorOps.magnitude(a);
    close(VectorOps.magnitudeSquared(a), magnitude * magnitude, "magnitudeSquared");

    const normalized = normalize(a);
    if (a.x === 0 && a.y === 0) {
        if (normalized.x !== 0 || normalized.y !== 0) violations.push("zero normalized to non-zero");
    } else {
        close(VectorOps.magnitude(normalized), 1, "normalize length");
    }

    close(VectorOps.dot(a, b), VectorOps.dot(b, a), "dot symmetry");
    close(VectorOps.cross(a, b), -VectorOps.cross(b, a), "cross antisymmetry");

    const sum = VectorOps.add(a, b);
    close(VectorOps.subtract(sum, b).x, a.x, "add/subtract x");
    close(VectorOps.subtract(sum, b).y, a.y, "add/subtract y");
    return violations;
}

interface Xform {
    readonly translateX: number;
    readonly translateY: number;
    readonly scaleX: number;
    readonly scaleY: number;
    readonly rotation: number;
}

function generateUniformTransform(seed: number): Xform {
    const span = (salt: number, scale: number): number => (unit(mix(seed, salt)) * 2 - 1) * scale;
    const scale = span(0x33333333, 3) || 0.5;
    return {
        translateX: span(0x11111111, 100),
        translateY: span(0x22222222, 100),
        scaleX: scale,
        scaleY: scale,
        rotation: span(0x55555555, Math.PI * 2),
    };
}

function generateGeneralTransform(seed: number): Xform {
    const span = (salt: number, scale: number): number => (unit(mix(seed, salt)) * 2 - 1) * scale;
    return {
        translateX: span(0x11111111, 100),
        translateY: span(0x22222222, 100),
        scaleX: span(0x33333333, 3) || 0.5,
        scaleY: span(0x44444444, 3) || 0.5,
        rotation: span(0x55555555, Math.PI * 2),
    };
}

function transformViolations(a: Xform, b: Xform, point: Vec): string[] {
    const violations: string[] = [];
    const close = (actual: Vec, expected: Vec, label: string): void => {
        const tolerance = 1e-9 * Math.max(1, Math.abs(expected.x), Math.abs(expected.y));
        if (
            !Number.isFinite(actual.x) ||
            !Number.isFinite(actual.y) ||
            Math.abs(actual.x - expected.x) > tolerance ||
            Math.abs(actual.y - expected.y) > tolerance
        ) {
            violations.push(`${label}: (${actual.x},${actual.y}) != (${expected.x},${expected.y})`);
        }
    };

    const identity = TransformOps.identity();
    close(TransformOps.applyToPoint(identity, point), point, "identity");

    // combine(a, b) applies b first, then a. Scales are uniform here because
    // combine composes as "rotations add, scales multiply", which is only exact
    // when the scale does not interact with the rotation.
    close(
        TransformOps.applyToPoint(TransformOps.combine(a, b), point),
        TransformOps.applyToPoint(a, TransformOps.applyToPoint(b, point)),
        "combine order",
    );

    // Inverse round trip for non-zero uniform scales.
    if (a.scaleX !== 0) {
        close(
            TransformOps.applyToPoint(TransformOps.inverse(a), TransformOps.applyToPoint(a, point)),
            point,
            "inverse round trip",
        );
    }
    return violations;
}

interface Rect {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
}

type ApplyToRectangle = (transform: Xform, rect: Rect) => Rect;

function rectangleViolations(
    transform: Xform,
    rect: Rect,
    apply: ApplyToRectangle = TransformOps.applyToRectangle,
): string[] {
    const violations: string[] = [];
    const bounds = apply(transform, rect);
    const corners = [
        { x: rect.x, y: rect.y },
        { x: rect.x + rect.width, y: rect.y },
        { x: rect.x, y: rect.y + rect.height },
        { x: rect.x + rect.width, y: rect.y + rect.height },
    ].map((corner) => TransformOps.applyToPoint(transform, corner));

    let minX = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    for (const corner of corners) {
        minX = Math.min(minX, corner.x);
        maxX = Math.max(maxX, corner.x);
        minY = Math.min(minY, corner.y);
        maxY = Math.max(maxY, corner.y);
    }

    const tolerance = 1e-9 * Math.max(1, Math.abs(minX), Math.abs(maxX), Math.abs(minY), Math.abs(maxY));
    if (
        !Number.isFinite(bounds.x) ||
        !Number.isFinite(bounds.y) ||
        !Number.isFinite(bounds.width) ||
        !Number.isFinite(bounds.height)
    ) {
        violations.push(`non-finite bounds ${JSON.stringify(bounds)}`);
        return violations;
    }
    if (Math.abs(bounds.x - minX) > tolerance) violations.push(`x ${bounds.x} != ${minX}`);
    if (Math.abs(bounds.y - minY) > tolerance) violations.push(`y ${bounds.y} != ${minY}`);
    if (Math.abs(bounds.width - (maxX - minX)) > tolerance) violations.push(`width ${bounds.width}`);
    if (Math.abs(bounds.height - (maxY - minY)) > tolerance) violations.push(`height ${bounds.height}`);
    if (bounds.width < 0 || bounds.height < 0) violations.push("negative bounds size");
    return violations;
}

// ---------------------------------------------------------------------------
// TimSort: permutation and non-decreasing order.
// ---------------------------------------------------------------------------

function generateSortInput(seed: number): number[] {
    const pinned = seed % 8;
    if (pinned === 0) return [3, 1, 2, 2];
    const length = Math.floor(unit(mix(seed, 0x510e527f)) * 33); // 0..32
    const regime = Math.floor(unit(mix(seed, 0x9b05688c)) * 5);
    const values: number[] = [];
    for (let i = 0; i < length; i += 1) {
        const u = unit(mix(seed, Math.imul(i + 1, 0x85ebca6b)));
        switch (regime) {
            case 0:
                values.push(Math.floor(u * 5)); // many duplicates
                break;
            case 1:
                values.push(Math.floor(u * 1000));
                break;
            case 2:
                values.push(length - i); // descending
                break;
            case 3:
                values.push(i); // ascending
                break;
            default:
                values.push(Math.floor(u * 21) - 10); // negatives
                break;
        }
    }
    return values;
}

function sortViolations(
    values: readonly number[],
    result: readonly number[] = timSort([...values], (a, b) => a - b, {
        recordSteps: false,
        calculateMetrics: false,
    }).sorted,
): string[] {
    const violations: string[] = [];

    if (result.length !== values.length) {
        violations.push(`length ${result.length} != ${values.length}`);
        return violations;
    }
    const expected = [...values].sort((a, b) => a - b);
    for (let i = 0; i < expected.length; i += 1) {
        if (result[i] !== expected[i]) {
            violations.push(`permutation/order at ${i}: ${result[i]} != ${expected[i]}`);
            break;
        }
    }
    for (let i = 1; i < result.length; i += 1) {
        if ((result[i - 1] ?? 0) > (result[i] ?? 0)) {
            violations.push(`not ordered at ${i}: ${result[i - 1]} > ${result[i]}`);
            break;
        }
    }
    return violations;
}

// ---------------------------------------------------------------------------
// A*: path validity, cost accounting, and reachability against BFS.
// ---------------------------------------------------------------------------

interface AstarCase {
    readonly width: number;
    readonly height: number;
    readonly cells: boolean[][];
    readonly start: { x: number; y: number };
    readonly goal: { x: number; y: number };
}

function generateAstarCase(seed: number): AstarCase {
    if (seed % 8 === 0) {
        const cells = Array.from({ length: 5 }, () => new Array<boolean>(5).fill(true));
        return { width: 5, height: 5, cells, start: { x: 0, y: 0 }, goal: { x: 4, y: 4 } };
    }
    const width = 3 + Math.floor(unit(mix(seed, 0x1f83d9ab)) * 8); // 3..10
    const height = 3 + Math.floor(unit(mix(seed, 0x5be0cd19)) * 8);
    const cells = Array.from({ length: height }, (_, y) =>
        Array.from({ length: width }, (_, x) => unit(mix(seed, Math.imul(y * width + x + 1, 0xc2b2ae35))) > 0.25),
    );
    const walkable: Array<{ x: number; y: number }> = [];
    for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) if (cells[y]?.[x] === true) walkable.push({ x, y });
    }
    if (walkable.length === 0) {
        cells[0]![0] = true;
        walkable.push({ x: 0, y: 0 });
    }
    const start = walkable[Math.floor(unit(mix(seed, 0x11111111)) * walkable.length)] ?? walkable[0]!;
    const goal = walkable[Math.floor(unit(mix(seed, 0x22222222)) * walkable.length)] ?? walkable[0]!;
    return { width, height, cells, start, goal };
}

function bfsReachable(c: AstarCase): boolean {
    const seen = new Set<string>([`${c.start.x},${c.start.y}`]);
    const queue = [c.start];
    while (queue.length > 0) {
        const current = queue.shift()!;
        if (current.x === c.goal.x && current.y === c.goal.y) return true;
        for (let dy = -1; dy <= 1; dy += 1) {
            for (let dx = -1; dx <= 1; dx += 1) {
                if (dx === 0 && dy === 0) continue;
                const x = current.x + dx;
                const y = current.y + dy;
                if (x < 0 || x >= c.width || y < 0 || y >= c.height) continue;
                if (c.cells[y]?.[x] !== true) continue;
                const key = `${x},${y}`;
                if (seen.has(key)) continue;
                seen.add(key);
                queue.push({ x, y });
            }
        }
    }
    return false;
}

function astarViolations(c: AstarCase): string[] {
    const result = new AStar({ enableCaching: false, enableStats: false }).findPath(c.start, c.goal, {
        width: c.width,
        height: c.height,
        cells: c.cells,
        cellSize: 1,
    });
    const reachable = bfsReachable(c);

    if (reachable && !result.success) {
        return [`BFS reachable but A* failed (${c.start.x},${c.start.y})->(${c.goal.x},${c.goal.y}) grid ${c.width}x${c.height}`];
    }
    if (!reachable && result.success) {
        return ["A* found a path BFS says is unreachable"];
    }
    if (!result.success) return [];
    return pathViolations(c, result.path, result.totalCost);
}

function pathViolations(c: AstarCase, path: AstarCase["start"][], totalCost: number): string[] {
    const violations: string[] = [];
    if (path.length === 0) {
        violations.push("success with empty path");
        return violations;
    }
    const first = path[0]!;
    const last = path[path.length - 1]!;
    if (first.x !== c.start.x || first.y !== c.start.y) violations.push("path does not start at start");
    if (last.x !== c.goal.x || last.y !== c.goal.y) violations.push("path does not end at goal");

    let cost = 0;
    for (let i = 1; i < path.length; i += 1) {
        const prev = path[i - 1]!;
        const next = path[i]!;
        const dx = Math.abs(next.x - prev.x);
        const dy = Math.abs(next.y - prev.y);
        if (dx > 1 || dy > 1 || (dx === 0 && dy === 0)) {
            violations.push(`non-adjacent step ${prev.x},${prev.y} -> ${next.x},${next.y}`);
            break;
        }
        cost += dx === 1 && dy === 1 ? Math.SQRT2 : 1;
        if (c.cells[next.y]?.[next.x] !== true) {
            violations.push(`path crosses an obstacle at ${next.x},${next.y}`);
            break;
        }
    }
    if (Math.abs(cost - totalCost) > 1e-9 * Math.max(1, cost)) {
        violations.push(`reported cost ${totalCost} != step cost ${cost}`);
    }
    return violations;
}

// ---------------------------------------------------------------------------
// Properties.
// ---------------------------------------------------------------------------

describe("W8 algorithms fuzz", () => {
    it("regression: an all-negative rectangle keeps its true maximum", () => {
        const values = new Float32Array([-2, -5, -1, -3]);
        expect(regionMax(values, 2, 2, 0, 0, 2, 2)).toBe(-1);
        expect(regionMax(values, 2, 2, 0, 0, 1, 1)).toBe(-2);
        // Still 0 for a rectangle with no cells.
        expect(regionMax(values, 2, 2, 5, 5, 1, 1)).toBe(0);
    });

    it("regression: a negative extent is the same rectangle traversed backwards", () => {
        const values = new Float32Array([1, 2, 3, 4, 5, 6]);
        const table = integralImage(values, 3, 2);
        expect(regionSum(table, 3, 2, 2, 1, -2, -1)).toBe(regionSum(table, 3, 2, 0, 0, 2, 1));
        expect(regionSum(table, 3, 2, 0, 0, -2, -1)).toBe(regionSum(table, 3, 2, -2, -1, 2, 1));
        expect(regionMean(table, 3, 2, 2, 1, -2, -1)).toBe(regionMean(table, 3, 2, 0, 0, 2, 1));
        expect(regionMax(values, 3, 2, 2, 1, -2, -1)).toBe(regionMax(values, 3, 2, 0, 0, 2, 1));
    });
    it.fuzz(
        "integral image equals the naive double sum and box queries match it",
        (seed) => {
            const grid = generateGrid(seed);
            const rect = generateRect(seed, grid.width, grid.height);
            expect(integralViolations(grid, rect)).toEqual([]);
        },
        {
            seed: 20261240,
            runs: 500,
            dir: FUZZ_DIR,
            generator: "integral-image-grids-v1",
            generate: (seed: number): number => seed,
            feedback: INPUT_SHAPE_FEEDBACK,
        },
        30_000,
    );

    it("integral canary: a sign-swapped regionSum is rejected", () => {
        const grid = generateGrid(4); // the 3x2 fixture
        // y0 > 0 so both border terms are non-zero and the sign swap shows.
        const rect = { x: 1, y: 1, cellWidth: 1, cellHeight: 1 };
        expect(integralViolations(grid, rect)).toEqual([]);
        const broken: RegionSum = (table, width, height, x, y, w, h) => {
            const x0 = clamp(Math.floor(x), 0, width);
            const y0 = clamp(Math.floor(y), 0, height);
            const x1 = clamp(Math.ceil(x + w), 0, width);
            const y1 = clamp(Math.ceil(y + h), 0, height);
            const stride = width + 1;
            // '+' and '-' swapped relative to the real inclusion-exclusion.
            return (
                (table[y1 * stride + x1] ?? 0) +
                (table[y0 * stride + x1] ?? 0) -
                (table[y1 * stride + x0] ?? 0) -
                (table[y0 * stride + x0] ?? 0)
            );
        };
        expect(integralViolations(grid, rect, broken).length).toBeGreaterThan(0);
    });

    it.fuzz(
        "vector normalize, dot, cross and add/subtract obey their laws",
        (seed) => {
            expect(vectorViolations(generateVector(seed), generateVector(mix(seed, 0xdeadbeef)))).toEqual([]);
        },
        {
            seed: 20261241,
            runs: 500,
            dir: FUZZ_DIR,
            generator: "vector-pairs-v1",
            generate: (seed: number): number => seed,
            feedback: INPUT_SHAPE_FEEDBACK,
        },
        30_000,
    );

    it("vector canary: a normalize that returns its input is rejected", () => {
        const a = { x: 3, y: 4 };
        expect(vectorViolations(a, { x: 1, y: 2 })).toEqual([]);
        expect(vectorViolations(a, { x: 1, y: 2 }, (vector) => vector).length).toBeGreaterThan(0);
    });

    it.fuzz(
        "transform combine order and inverse round trip hold for uniform scales",
        (seed) => {
            const point = generateVector(mix(seed, 0xabcdef01));
            expect(
                transformViolations(
                    generateUniformTransform(seed),
                    generateUniformTransform(mix(seed, 0x12345678)),
                    point,
                ),
            ).toEqual([]);
        },
        {
            seed: 20261242,
            runs: 500,
            dir: FUZZ_DIR,
            generator: "transform-pairs-uniform-v1",
            generate: (seed: number): number => seed,
            feedback: INPUT_SHAPE_FEEDBACK,
        },
        30_000,
    );

    it("transform canary: an inverse without reciprocal scales is rejected", () => {
        const t = generateUniformTransform(1);
        const p = { x: 5, y: 11 };
        const inverse = TransformOps.inverse(t);
        const broken = { ...inverse, scaleX: 1, scaleY: 1 };
        const roundTrip = TransformOps.applyToPoint(broken, TransformOps.applyToPoint(t, p));
        expect(Math.hypot(roundTrip.x - p.x, roundTrip.y - p.y)).toBeGreaterThan(1e-6);
    });

    it.fuzz(
        "applyToRectangle is the tight axis-aligned bound of the transformed corners",
        (seed) => {
            const rect = {
                x: (unit(mix(seed, 0x77777777)) * 2 - 1) * 100,
                y: (unit(mix(seed, 0x88888888)) * 2 - 1) * 100,
                width: unit(mix(seed, 0x99999999)) * 100,
                height: unit(mix(seed, 0xaaaaaaaa)) * 100,
            };
            expect(rectangleViolations(generateGeneralTransform(seed), rect)).toEqual([]);
        },
        {
            seed: 20261245,
            runs: 500,
            dir: FUZZ_DIR,
            generator: "transform-rectangles-v1",
            generate: (seed: number): number => seed,
            feedback: INPUT_SHAPE_FEEDBACK,
        },
        30_000,
    );

    it("rectangle canary: returning the input rectangle is rejected under rotation", () => {
        const t = generateGeneralTransform(1);
        const rect = { x: 10, y: 20, width: 30, height: 5 };
        expect(rectangleViolations(t, rect)).toEqual([]);
        const broken = rectangleViolations(t, rect, (_transform, input) => input);
        expect(broken.length).toBeGreaterThan(0);
    });

    it.fuzz(
        "timSort returns a permutation of the input in non-decreasing order",
        (seed) => {
            expect(sortViolations(generateSortInput(seed))).toEqual([]);
        },
        {
            seed: 20261243,
            runs: 500,
            dir: FUZZ_DIR,
            generator: "timsort-small-arrays-v1",
            generate: (seed: number): number => seed,
            feedback: INPUT_SHAPE_FEEDBACK,
        },
        30_000,
    );

    it("sort canary: a sort that drops the last element is rejected", () => {
        const values = generateSortInput(0); // [3, 1, 2, 2]
        const sorted = [...values].sort((a, b) => a - b);
        expect(sortViolations(values, sorted)).toEqual([]);
        expect(sortViolations(values, sorted.slice(0, -1)).length).toBeGreaterThan(0);
    });

    it.fuzz(
        "A* paths are valid, costed correctly, and agree with BFS reachability",
        (seed) => {
            expect(astarViolations(generateAstarCase(seed))).toEqual([]);
        },
        {
            seed: 20261244,
            runs: 500,
            dir: FUZZ_DIR,
            generator: "astar-small-grids-v1",
            generate: (seed: number): number => seed,
            feedback: INPUT_SHAPE_FEEDBACK,
        },
        30_000,
    );

    it("A* canary: a path with one skipped cell is rejected", () => {
        const c: AstarCase = {
            width: 5,
            height: 5,
            cells: Array.from({ length: 5 }, () => new Array<boolean>(5).fill(true)),
            start: { x: 0, y: 0 },
            goal: { x: 4, y: 4 },
        };
        const result = new AStar({ enableCaching: false, enableStats: false }).findPath(c.start, c.goal, {
            width: c.width,
            height: c.height,
            cells: c.cells,
            cellSize: 1,
        });
        expect(result.success).toBe(true);
        expect(pathViolations(c, result.path, result.totalCost)).toEqual([]);
        const tampered = [result.path[0]!, result.path[result.path.length - 1]!];
        expect(pathViolations(c, tampered, result.totalCost).length).toBeGreaterThan(0);
    });
});
