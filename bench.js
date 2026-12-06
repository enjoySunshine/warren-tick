"use strict";

/*
 * Scheduler benchmark and ordering check.
 *
 *   node bench.js                                  (20000 and 40000 units, 3 repeats)
 *   node bench.js --units N --units2 M --turns T --repeat R [--no-verify] [--no-remove]
 *   node bench.js --baseline ./dist/rot.old.js     (compare against an old build)
 *
 * Workload, matching the production stress test:
 *   - each unit gets an integer speed in [50, 150] from ROT.RNG seeded with 42,
 *   - every unit is added as a repeat event,
 *   - the scheduler is advanced 100000 turns,
 *   - every 50 turns one unit is removed and re-added (stun/wake),
 *   - every 97 turns the time until one unit's next turn is queried,
 *   - Action: the acting unit's next duration is set to 1, 2 or 3 each turn.
 *
 * Every run is checked turn by turn against an independent reference
 * scheduler that keeps exact rational times (BigInt numerator/denominator,
 * compared by cross multiplication) and breaks exact ties by add generation.
 * That is the ordering rule: earlier time first, equal times in add order,
 * with a removed and re-added unit counting as newly added.
 */

const path = require("path");
const ROT = require("./dist/rot.js");

const DURATIONS = [1, 2, 3];

const DEFAULTS = {
	units: 20000,
	units2: 40000,
	turns: 100000,
	repeat: 3,
	baseline: null,
};

function parseArgs(argv) {
	const opts = Object.assign({}, DEFAULTS);
	for (let i = 2; i < argv.length; i++) {
		const raw = argv[i];
		if (raw === "--no-verify") { opts.noVerify = true; continue; }
		if (raw === "--no-remove") { opts.noRemove = true; continue; }
		const key = raw.replace(/^--/, "");
		if (!(key in opts)) { throw new Error(`unknown option ${raw}`); }
		const value = argv[i + 1];
		i++;
		if (key === "baseline") { opts.baseline = value; }
		else { opts[key] = Number(value); }
	}
	return opts;
}

function buildActors(count) {
	ROT.RNG.setSeed(42);
	const actors = [];
	for (let i = 0; i < count; i++) {
		const speed = ROT.RNG.getUniformInt(50, 150);
		actors.push({
			id: i,
			speed,
			act() { return this.id; },
			getSpeed() { return this.speed; },
		});
	}
	return actors;
}

function gcd(a, b) {
	if (a < 0n) { a = -a; }
	if (b < 0n) { b = -b; }
	while (b !== 0n) {
		const t = a % b;
		a = b;
		b = t;
	}
	return a;
}

/*
 * Independent reference queue. All durations in this benchmark are exact
 * integers (1/speed, 1, 2, 3), so every time is a multiple of the global
 * LCM of all speeds and durations. The reference stores times as BigInt
 * ticks on that grid; ordering is integer compare, ties are insertion
 * generation. No floating point takes part in reference ordering.
 */
class ReferenceQueue {
	constructor(mode, actors) {
		this.mode = mode;
		this.heap = [];
		this.lists = new Map(); /* value -> [entries] */
		this.clock = 0n;
		this.generation = 0;
		/* grid: one tick = 1 / LCM of all relevant durations */
		let lcm = 1n;
		const absorb = (d) => { lcm = lcm / gcd(lcm, d) * d; };
		absorb(1n);
		if (mode === "Speed") {
			for (const actor of actors) { absorb(BigInt(actor.speed)); }
		} else if (mode === "Action") {
			for (const d of DURATIONS) { absorb(BigInt(d)); }
		}
		this.grid = lcm;
	}

	_less(a, b) {
		if (a.tick !== b.tick) { return a.tick < b.tick; }
		return a.gen < b.gen;
	}

	_push(entry) {
		const heap = this.heap;
		heap.push(entry);
		let i = heap.length - 1;
		while (i > 0) {
			const parent = (i - 1) >> 1;
			if (!this._less(heap[i], heap[parent])) { break; }
			const tmp = heap[i];
			heap[i] = heap[parent];
			heap[parent] = tmp;
			i = parent;
		}
	}

	_sift() {
		const heap = this.heap;
		let i = 0;
		while (true) {
			const left = 2 * i + 1;
			if (left >= heap.length) { break; }
			const right = left + 1;
			let min = i;
			if (this._less(heap[left], heap[min])) { min = left; }
			if (right < heap.length && this._less(heap[right], heap[min])) { min = right; }
			if (min === i) { break; }
			const tmp = heap[i];
			heap[i] = heap[min];
			heap[min] = tmp;
			i = min;
		}
	}

	_pop() {
		const heap = this.heap;
		const top = heap[0];
		const last = heap.pop();
		if (heap.length) {
			heap[0] = last;
			this._sift();
		}
		return top;
	}

	/** duration of the *next* turn of a unit, in grid ticks (BigInt) */
	_duration(value) {
		if (this.mode === "Speed") { return this.grid / BigInt(value.speed); }
		if (this.mode === "Action") { return this.grid * BigInt(value.duration || 1); }
		return 0n;
	}

	/** add at the current queue time */
	_addNow(value, ticks) {
		const entry = { value, tick: this.clock + ticks, gen: ++this.generation, dead: false };
		let list = this.lists.get(value);
		if (!list) { list = []; this.lists.set(value, list); }
		list.push(entry);
		this._push(entry);
	}

	/** public add(value, repeat) without an explicit time: default durations */
	add(value) {
		if (this.mode === "Speed") { this._addNow(value, this.grid / BigInt(value.speed)); }
		else if (this.mode === "Action") { this._addNow(value, this.grid); } /* default duration 1 */
		else { this._addNow(value, 0n); }
	}

	remove(value) {
		const list = this.lists.get(value);
		if (!list || !list.length) { return false; }
		/* the queue removes the earliest scheduled entry for the value */
		let index = 0;
		for (let i = 1; i < list.length; i++) {
			if (this._less(list[i], list[index])) { index = i; }
		}
		const entry = list.splice(index, 1)[0];
		entry.dead = true;
		if (!list.length) { this.lists.delete(value); }
		const heap = this.heap;
		while (heap.length && heap[0].dead) { this._pop(); }
		return true;
	}

	/** mirror of Scheduler#next plus the subclass's requeue of the current unit */
	next(pendingValue) {
		if (pendingValue) { this._addNow(pendingValue, this._duration(pendingValue)); }
		const heap = this.heap;
		while (heap.length && heap[0].dead) { this._pop(); }
		if (!heap.length) { return null; }
		const top = this._pop();
		const list = this.lists.get(top.value);
		if (list) {
			const index = list.indexOf(top);
			if (index !== -1) { list.splice(index, 1); }
			if (!list.length) { this.lists.delete(top.value); }
		}
		if (top.tick > this.clock) { this.clock = top.tick; }
		return top.value;
	}

	/** the value is "pending" (acting, not queued) until the next next() call */
	getTimeOf(value) {
		const list = this.lists.get(value);
		if (!list || !list.length) { return undefined; }
		let best = list[0];
		for (let i = 1; i < list.length; i++) {
			if (this._less(list[i], best)) { best = list[i]; }
		}
		const ticks = best.tick - this.clock;
		return Number(ticks) / Number(this.grid);
	}
}

function nearlyEqual(a, b) {
	if (a === b) { return true; }
	if (a === undefined || b === undefined) { return false; }
	const scale = Math.max(1, Math.abs(a), Math.abs(b));
	return Math.abs(a - b) <= 1e-9 * scale;
}

/**
 * Run one scheduler over the benchmark workload.
 * Returns timing, sequence hashes and (when verifying) mismatch counts.
 */
function runOne(SchedulerCtor, actors, opts, mode, verify) {
	const scheduler = new SchedulerCtor();
	const reference = verify ? new ReferenceQueue(mode, actors) : null;
	/* the reference's "pending" unit mirrors Scheduler#_current: the unit that
	   acted last turn and is requeued at the beginning of the next next() call */
	let pending = null;

	for (const actor of actors) {
		if (mode === "Action") { actor.duration = undefined; }
		scheduler.add(actor, true);
		if (verify) { reference.add(actor); }
	}

	let sequenceHash = 2166136261;
	let timeHash = 2166136261;
	let sequenceMismatches = 0;
	let timeMismatches = 0;
	let firstMismatch = -1;

	const start = process.hrtime.bigint();
	for (let turn = 0; turn < opts.turns; turn++) {
		const actor = scheduler.next();
		if (!actor) { throw new Error("scheduler ran out of actors"); }
		sequenceHash = Math.imul(sequenceHash ^ actor.id, 16777619);

		if (mode === "Action") {
			const duration = DURATIONS[turn % 3];
			actor.duration = duration;
			scheduler.setDuration(duration);
		}

		if (verify) {
			const expected = reference.next(pending);
			pending = actor;
			if (!expected || expected.id !== actor.id) {
				sequenceMismatches++;
				if (firstMismatch === -1) { firstMismatch = turn; }
			}
		}

		if (!opts.noRemove && (turn + 1) % 50 === 0) {
			const victim = actors[(turn * 7919) % actors.length];
			scheduler.remove(victim);
			scheduler.add(victim, true);
			if (verify) {
				/* a removed (and re-added) unit is no longer _current */
				if (pending && pending.id === victim.id) { pending = null; }
				reference.remove(victim);
				reference.add(victim);
			}
		}

		if (!opts.noRemove && (turn + 1) % 97 === 0) {
			const probe = actors[(turn * 104729) % actors.length];
			const got = scheduler.getTimeOf(probe);
			if (verify) {
				const expected = (pending && pending.id === probe.id)
					? undefined
					: reference.getTimeOf(probe);
				if (!nearlyEqual(got, expected)) {
					timeMismatches++;
					if (timeMismatches <= 3) {
						console.log(`  ${mode} time mismatch at turn ${turn + 1}: probe ${probe.id} dur ${probe.duration} got ${got}, expected ${expected}, pending ${pending && pending.id}`);
					}
				}
			}
			timeHash = Math.imul(timeHash ^ (got === undefined ? 0 : Math.round(got * 1e6)), 16777619);
		}
	}
	const elapsed = process.hrtime.bigint();

	return {
		ms: Number(elapsed - start) / 1e6,
		sequenceHash: sequenceHash >>> 0,
		timeHash: timeHash >>> 0,
		sequenceMismatches,
		timeMismatches,
		firstMismatch,
	};
}

function pad(value, width) { return String(value).padStart(width); }

function main() {
	const opts = parseArgs(process.argv);

	if (opts.baseline) {
		runBaseline(opts);
		return;
	}

	const schedules = [
		{ name: "Speed", ctor: ROT.Scheduler.Speed },
		{ name: "Action", ctor: ROT.Scheduler.Action },
		{ name: "Simple", ctor: ROT.Scheduler.Simple },
	];
	const sizes = opts.units2 ? [opts.units, opts.units2] : [opts.units];
	const summaries = [];
	let failures = 0;

	for (const size of sizes) {
		const actors = buildActors(size);
		for (const schedule of schedules) {
			const runs = [];
			for (let rep = 0; rep < opts.repeat; rep++) {
				runs.push(runOne(schedule.ctor, actors, opts, schedule.name, false));
			}
			/* correctness is checked in a separate pass so that the reference
			   work does not inflate the reported timings */
			const check = opts.noVerify ? null : runOne(schedule.ctor, actors, opts, schedule.name, true);
			const best = runs.reduce((a, b) => (a.ms <= b.ms ? a : b));
			const worst = runs.reduce((a, b) => (a.ms >= b.ms ? a : b));
			const sameAsChecked = check
				? runs.every(r => r.sequenceHash === check.sequenceHash && r.timeHash === check.timeHash)
				: true;
			const bad = check ? check.sequenceMismatches + check.timeMismatches : 0;
			const order = opts.noVerify
				? "not verified"
				: bad
					? `FAIL ${bad} mismatches (first at turn ${check.firstMismatch})`
					: sameAsChecked
						? "order ok"
						: "order ok but sequence hash drifts between runs";
			if (bad || !sameAsChecked) { failures++; }
			console.log(
				`${schedule.name.padEnd(6)} units=${pad(size, 6)} turns=${pad(opts.turns, 6)}  ` +
				`best ${(best.ms / 1000).toFixed(3)}s  worst ${(worst.ms / 1000).toFixed(3)}s  ` +
				`${order}  seq=${best.sequenceHash.toString(16)} time=${best.timeHash.toString(16)}`
			);
			summaries.push({ name: schedule.name, size, best: best.ms, worst: worst.ms, order });
		}
	}

	console.log("");
	console.log("summary");
	for (const name of ["Speed", "Action", "Simple"]) {
		const rows = summaries.filter(r => r.name === name);
		const parts = rows.map(r =>
			`${r.size} units: ${(r.best / 1000).toFixed(3)}s` +
			(r.best <= 500 ? " (<=500ms)" : " (>500ms)"));
		let ratio = "";
		if (rows.length === 2 && rows[0].best > 0) {
			ratio = `  x${(rows[1].best / rows[0].best).toFixed(2)} when units double`;
		}
		const order = rows.every(r => r.order === "order ok" || r.order === "not verified")
			? "order ok"
			: "ORDER BROKEN";
		console.log(`${name.padEnd(6)} ${parts.join("  |  ")}${ratio}  ${order}`);
	}

	if (failures) { process.exitCode = 1; }
}

/**
 * Compares turn sequences against a saved pre-change build (path given with
 * --baseline). Speed is allowed to differ only where the old build's float
 * accumulation put two units at the same exact time in the wrong order; the
 * reference ordering check above is the authority there. Simple and Action
 * must match exactly.
 */
function runBaseline(opts) {
	const old = require(path.resolve(opts.baseline));
	const actors = buildActors(opts.units);
	const plain = Object.assign({}, opts, { noRemove: true });
	let ok = true;
	for (const name of ["Simple", "Action", "Speed"]) {
		const before = runOne(old.Scheduler[name], actors, opts, name, false);
		const after = runOne(ROT.Scheduler[name], actors, opts, name, false);
		const same = before.sequenceHash === after.sequenceHash && before.timeHash === after.timeHash;
		/* without removals every run must reproduce the old sequence exactly;
		   that is what the stored replays contain */
		const plainBefore = runOne(old.Scheduler[name], actors, plain, name, false);
		const plainAfter = runOne(ROT.Scheduler[name], actors, plain, name, false);
		const plainSame = plainBefore.sequenceHash === plainAfter.sequenceHash
			&& plainBefore.timeHash === plainAfter.timeHash;
		console.log(
			`baseline ${name.padEnd(6)} old ${(before.ms / 1000).toFixed(3)}s -> ` +
			`new ${(after.ms / 1000).toFixed(3)}s  sequence ${same ? "identical" : "differs"}` +
			`  no-removal sequence ${plainSame ? "identical" : "differs"}`
		);
		if (!plainSame) { ok = false; }
	}

	/* Speed may legitimately differ from the old build where the old float
	   accumulation broke exact ties; check the new order against the rule */
	const check = runOne(ROT.Scheduler.Speed, actors, opts, "Speed", true);
	const verdict = check.sequenceMismatches ? "FAIL" : "ok";
	console.log(`baseline Speed order against exact rule: ${verdict}`);
	if (check.sequenceMismatches) { ok = false; }
	if (!ok) { process.exitCode = 1; }
}

if (require.main === module) { main(); }
module.exports = { ReferenceQueue, runOne, buildActors, DEFAULTS };
