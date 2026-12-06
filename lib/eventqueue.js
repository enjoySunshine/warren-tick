const ZERO = BigInt(0);
const ONE = BigInt(1);
/** largest integer we can represent exactly */
const SAFE = 9007199254740991; /* 2^53 - 1 */
/** products of two integer factors are compared exactly below this size */
const SAFE_FACTOR = 94906265; /* floor(sqrt(2^53 - 1)) */
/** lazily deleted entries after which the heap is compacted */
const COMPACT_MIN = 1024;
/** branching factor of the heap; 4 sifts faster than 2 on these workloads */
const ARITY = 4;
function gcdBig(a, b) {
    if (a < ZERO) {
        a = -a;
    }
    if (b < ZERO) {
        b = -b;
    }
    while (b !== ZERO) {
        const t = a % b;
        a = b;
        b = t;
    }
    return a;
}
/** both factors small enough that their products (and sums) stay exact */
function small(a, b) {
    return (a < SAFE_FACTOR || a > -SAFE_FACTOR) && (b < SAFE_FACTOR || b > -SAFE_FACTOR);
}
function isSafe(value) {
    return value >= -SAFE && value <= SAFE;
}
/**
 * Exact representation of a finite double as a reduced fraction.
 * A double is m*2^e, so after removing the common power of two the numerator
 * is an odd integer of at most 53 significant bits.
 */
function doubleToFraction(value) {
    if (Number.isInteger(value) && isSafe(value)) {
        return [BigInt(value), ONE];
    }
    let num = value;
    let den = 1;
    let steps = 0;
    while (!Number.isInteger(num) && steps < 1100) {
        num *= 2;
        den *= 2;
        steps++;
    }
    if (steps === 1100) {
        return [BigInt(Math.round(value * 4503599627370496)), BigInt(4503599627370496)];
    }
    let bigNum = BigInt(num);
    let bigDen = BigInt(den);
    const g = gcdBig(bigNum, bigDen);
    if (g > ONE) {
        bigNum = bigNum / g;
        bigDen = bigDen / g;
    }
    return [bigNum, bigDen];
}
/** correctly (within one ulp) rounded double for num/den */
function ratioToDouble(num, den) {
    if (num === ZERO) {
        return 0;
    }
    if (num < ZERO || den < ZERO) {
        return -ratioToDouble(-num, den);
    }
    const n = Number(num);
    const d = Number(den);
    if (Number.isFinite(n) && Number.isFinite(d) && d !== 0) {
        return n / d;
    }
    /* very large numbers: scale down to keep both operands finite */
    const shift = BigInt(Math.max(0, num.toString(2).length - 53));
    const q = num / (ONE << shift);
    return Number(q) / Number(den) * Math.pow(2, Number(shift));
}
export default class EventQueue {
    /**
     * @class Generic event queue: stores events and retrieves them based on their time
     */
    constructor() {
        this._time = 0;
        this._fixed = true;
        this._fastNum = 0;
        this._fastDen = 1;
        this._bigNum = ZERO;
        this._bigDen = ONE;
        this._events = [];
        this._byValue = new Map();
        this._timestamp = 0;
        this._dead = 0;
        this._pool = [];
    }
    /**
     * @returns {number} Elapsed time
     */
    getTime() { return this._time; }
    /**
     * Clear all scheduled events
     */
    clear() {
        /* the elapsed time is intentionally left untouched, as before */
        this._events = [];
        this._byValue = new Map();
        this._timestamp = 0;
        this._dead = 0;
        this._pool = [];
        return this;
    }
    /**
     * Public add: the duration is a plain number. Integer durations are exact; other
     * finite doubles are interpreted exactly as the double they are (m*2^e).
     * @param {?} event
     * @param {number} time
     */
    add(event, time) {
        if (Number.isSafeInteger(time)) {
            this._addExact(event, time, 1, time);
            return;
        }
        if (Number.isFinite(time)) {
            const fraction = doubleToFraction(time);
            this._addBigFrom(event, fraction[0], fraction[1], time);
            return;
        }
        this._addExact(event, 0, 1, 0);
    }
    /**
     * Add with an exact duration known by the caller, as the fraction num/den.
     * This is what the Speed and Action schedulers use so that 1/speed, integer
     * durations and their sums never suffer floating point drift. The float form
     * of the duration is only used for the public getEventTime() bookkeeping.
     * @param {?} event
     * @param {number} time the duration as a float, for getTime() compatibility
     * @param {number} num numerator
     * @param {number} den denominator (positive)
     */
    addPrecise(event, time, num, den) {
        if (Number.isSafeInteger(num) && Number.isSafeInteger(den) && den > 0
            && den < SAFE_FACTOR && num < SAFE_FACTOR && num > -SAFE_FACTOR) {
            this._addExact(event, num, den, time);
        }
        else {
            const fraction = doubleToFraction(time);
            this._addBigFrom(event, fraction[0], fraction[1], time);
        }
    }
    /**
     * Exact small-rational path; falls back to bigints when the numbers grow.
     */
    _addExact(event, dNum, dDen, run) {
        const nowNum = this._fixed ? this._fastNum : 0;
        const nowDen = this._fixed ? this._fastDen : 1;
        if (this._fixed
            && nowNum < SAFE_FACTOR && nowNum > -SAFE_FACTOR
            && nowDen < SAFE_FACTOR && dNum < SAFE_FACTOR && dNum > -SAFE_FACTOR) {
            const a = nowNum * dDen;
            const b = dNum * nowDen;
            const c = nowDen * dDen;
            const num = a + b;
            if (num < SAFE && num > -SAFE) {
                let g = num < 0 ? -num : num;
                let h = c;
                while (h !== 0) {
                    const t = g % h;
                    g = h;
                    h = t;
                }
                const entry = this._allocate();
                entry.timestamp = ++this._timestamp;
                entry.dead = false;
                entry.value = event;
                entry.run = this._time + run;
                entry.next = this._byValue.get(event) || null;
                this._byValue.set(event, entry);
                entry.fixed = true;
                entry.fastNum = g > 1 ? num / g : num;
                entry.fastDen = g > 1 ? c / g : c;
                this._insert(entry);
                return;
            }
        }
        /* fall back to the exact bigint path */
        this._addBigFrom(event, BigInt(dNum), BigInt(dDen), run);
    }
    _addBigFrom(event, dNum, dDen, run) {
        let timeNum;
        let timeDen;
        if (this._fixed) {
            timeNum = BigInt(this._fastNum);
            timeDen = BigInt(this._fastDen);
            this._fixed = false;
            this._bigNum = timeNum;
            this._bigDen = timeDen;
        }
        else {
            timeNum = this._bigNum;
            timeDen = this._bigDen;
        }
        let num = timeNum * dDen + dNum * timeDen;
        let den = timeDen * dDen;
        const g = gcdBig(num, den);
        if (g > ONE) {
            num = num / g;
            den = den / g;
        }
        const entry = this._allocate();
        entry.timestamp = ++this._timestamp;
        entry.dead = false;
        entry.value = event;
        entry.run = this._time + run;
        entry.next = this._byValue.get(event) || null;
        this._byValue.set(event, entry);
        entry.fixed = false;
        entry.big = [num, den];
        this._insert(entry);
    }
    /**
     * Locates the nearest event, advances time if necessary. Returns that event and removes it from the queue.
     * @returns {? || null} The event previously added by addEvent, null if no event available
     */
    get() {
        const heap = this._events;
        while (heap.length && heap[0].dead) {
            this._release(this._popTop());
            this._dead--;
        }
        if (!heap.length) {
            return null;
        }
        const top = this._popTop();
        /* detach: the popped entry is usually the head of its value's list */
        this._detach(top);
        if (this._isLater(top)) { /* advance */
            this._time = top.run;
            if (top.fixed && this._fixed) {
                /* both clocks are small rationals: update in place */
                this._fastNum = top.fastNum;
                this._fastDen = top.fastDen;
                this._bigNum = ZERO;
                this._bigDen = ONE;
            }
            else {
                this._setNow(top);
            }
        }
        const value = top.value;
        this._release(top);
        return value;
    }
    /**
     * Get the time associated with the given event
     * @param {?} event
     * @returns {number} time
     */
    getEventTime(event) {
        const head = this._byValue.get(event);
        if (!head) {
            return undefined;
        }
        let best = head;
        let entry = head.next;
        while (entry) {
            if (this._less(entry, best)) {
                best = entry;
            }
            entry = entry.next;
        }
        if (best.fixed && this._fixed) {
            const a = best.fastNum * this._fastDen;
            const b = this._fastNum * best.fastDen;
            const c = best.fastDen * this._fastDen;
            if (small(best.fastNum, this._fastDen) && small(this._fastNum, best.fastDen)
                && small(best.fastDen, this._fastDen) && isSafe(a - b)) {
                return (a - b) / c;
            }
        }
        else if (best.fixed) {
            const bPow = BigInt(best.fastNum);
            const bDen = BigInt(best.fastDen);
            if (this._fixed) {
                const a = bPow * BigInt(this._fastDen) - BigInt(this._fastNum) * bDen;
                return ratioToDouble(a, bDen * BigInt(this._fastDen));
            }
            const diff = bPow * this._bigDen - this._bigNum * bDen;
            return ratioToDouble(diff, bDen * this._bigDen);
        }
        else {
            const big = best.big;
            const a = big[0];
            const bDen = big[1];
            if (this._fixed) {
                const diff = a * BigInt(this._fastDen) - BigInt(this._fastNum) * bDen;
                return ratioToDouble(diff, bDen * BigInt(this._fastDen));
            }
            const diff = a * this._bigDen - this._bigNum * bDen;
            return ratioToDouble(diff, bDen * this._bigDen);
        }
        return undefined;
    }
    /**
     * Remove an event from the queue. With duplicate entries for one value, the
     * earliest one is removed (that is the one the queue would have returned next).
     * @param {?} event
     * @returns {bool} success?
     */
    remove(event) {
        const head = this._byValue.get(event);
        if (!head) {
            return false;
        }
        /* find the earliest live entry for this value */
        let target = head;
        if (head.next) {
            let entry = head.next;
            while (entry) {
                if (this._less(entry, target)) {
                    target = entry;
                }
                entry = entry.next;
            }
        }
        if (target === head) {
            if (head.next) {
                this._byValue.set(event, head.next);
            }
            else {
                this._byValue.delete(event);
            }
        }
        else {
            let current = head;
            while (current.next && current.next !== target) {
                current = current.next;
            }
            if (current.next === target) {
                current.next = target.next;
            }
        }
        target.next = null;
        target.dead = true;
        this._dead++;
        const heap = this._events;
        while (heap.length && heap[0].dead) {
            this._release(this._popTop());
            this._dead--;
        }
        if (this._dead > COMPACT_MIN && this._dead * 2 > heap.length) {
            this._compact();
        }
        return true;
    }
    _allocate() {
        const entry = this._pool.pop();
        if (entry) {
            return entry;
        }
        return {
            value: null, next: null, dead: false, timestamp: 0, fixed: true,
            fastNum: 0, fastDen: 1, big: null, run: 0
        };
    }
    _release(entry) {
        entry.value = null;
        entry.next = null;
        this._pool.push(entry);
    }
    /** make an entry's time the queue time; demote to small rationals when possible */
    _setNow(entry) {
        this._fastNum = 0;
        this._fastDen = 1;
        this._bigNum = ZERO;
        this._bigDen = ONE;
        if (entry.fixed) {
            this._fixed = true;
            this._fastNum = entry.fastNum;
            this._fastDen = entry.fastDen;
            return;
        }
        const big = entry.big;
        if (isSafe(Number(big[0])) && isSafe(Number(big[1]))) {
            this._fixed = true;
            this._fastNum = Number(big[0]);
            this._fastDen = Number(big[1]);
            return;
        }
        this._fixed = false;
        this._bigNum = big[0];
        this._bigDen = big[1];
    }
    _isLater(entry) {
        if (entry.fixed && this._fixed) {
            if (small(entry.fastNum, this._fastDen) && small(this._fastNum, entry.fastDen)) {
                return entry.fastNum * this._fastDen > this._fastNum * entry.fastDen;
            }
        }
        const aNum = entry.fixed ? BigInt(entry.fastNum) : entry.big[0];
        const aDen = entry.fixed ? BigInt(entry.fastDen) : entry.big[1];
        const bNum = this._fixed ? BigInt(this._fastNum) : this._bigNum;
        const bDen = this._fixed ? BigInt(this._fastDen) : this._bigDen;
        return aNum * bDen > bNum * aDen;
    }
    /**
     * Strict weak order: earlier exact time first, equal times by insertion order.
     */
    _less(a, b) {
        /* the exact comparison is cheap for the common small-rational case and
           decides every tie correctly, so no float prefilter is involved */
        if (a.fixed && b.fixed) {
            if (small(a.fastNum, b.fastDen) && small(b.fastNum, a.fastDen)) {
                const left = a.fastNum * b.fastDen;
                const right = b.fastNum * a.fastDen;
                if (left !== right) {
                    return left < right;
                }
                return a.timestamp < b.timestamp;
            }
        }
        const aNum = a.fixed ? BigInt(a.fastNum) : a.big[0];
        const aDen = a.fixed ? BigInt(a.fastDen) : a.big[1];
        const bNum = b.fixed ? BigInt(b.fastNum) : b.big[0];
        const bDen = b.fixed ? BigInt(b.fastDen) : b.big[1];
        const left = aNum * bDen;
        const right = bNum * aDen;
        if (left !== right) {
            return left < right;
        }
        return a.timestamp < b.timestamp;
    }
    _insert(entry) {
        const heap = this._events;
        heap.push(entry);
        let i = heap.length - 1;
        while (i > 0) {
            const parent = (i - 1) / ARITY | 0;
            if (!this._less(heap[i], heap[parent])) {
                break;
            }
            const tmp = heap[i];
            heap[i] = heap[parent];
            heap[parent] = tmp;
            i = parent;
        }
    }
    _detach(entry) {
        const value = entry.value;
        const head = this._byValue.get(value);
        if (head === entry) {
            if (entry.next) {
                this._byValue.set(value, entry.next);
            }
            else {
                this._byValue.delete(value);
            }
        }
        else if (head) {
            let current = head;
            while (current.next && current.next !== entry) {
                current = current.next;
            }
            if (current.next === entry) {
                current.next = entry.next;
            }
        }
        entry.next = null;
    }
    _popTop() {
        const heap = this._events;
        const top = heap[0];
        const last = heap.pop();
        const len = heap.length;
        if (len) {
            heap[0] = last;
            /* sift down; the comparison is inlined to avoid a method call per child */
            let i = 0;
            while (true) {
                const first = ARITY * i + 1;
                if (first >= len) {
                    break;
                }
                let min = i;
                const lastChild = first + ARITY;
                for (let k = first; k < lastChild && k < len; k++) {
                    const x = heap[k];
                    const y = heap[min];
                    if (x.fixed && y.fixed) {
                        const left = x.fastNum * y.fastDen;
                        const right = y.fastNum * x.fastDen;
                        if (left > right || (left === right && x.timestamp >= y.timestamp)) {
                            continue;
                        }
                    }
                    else if (!this._less(x, y)) {
                        continue;
                    }
                    min = k;
                }
                if (min === i) {
                    break;
                }
                const tmp = heap[i];
                heap[i] = heap[min];
                heap[min] = tmp;
                i = min;
            }
        }
        return top;
    }
    _siftDown(start) {
        const heap = this._events;
        const len = heap.length;
        let i = start;
        while (true) {
            const first = ARITY * i + 1;
            if (first >= len) {
                break;
            }
            let min = i;
            const lastChild = first + ARITY;
            for (let k = first; k < lastChild && k < len; k++) {
                if (this._less(heap[k], heap[min])) {
                    min = k;
                }
            }
            if (min === i) {
                break;
            }
            const tmp = heap[i];
            heap[i] = heap[min];
            heap[min] = tmp;
            i = min;
        }
    }
    _compact() {
        const heap = this._events;
        let i = 0;
        for (let j = 0; j < heap.length; j++) {
            const entry = heap[j];
            if (entry.dead) {
                this._release(entry);
                continue;
            }
            heap[i++] = entry;
        }
        heap.length = i;
        this._dead = 0;
        for (let k = (i >> 2) - 1; k >= 0; k--) {
            this._siftDown(k);
        }
    }
}
