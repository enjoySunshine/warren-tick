interface Entry<T> {
    value: T | null;
    /** next live entry for the same value, when the value was scheduled more than once */
    next: Entry<T> | null;
    /** removed from the queue, but still referenced by (and later skipped in) the heap */
    dead: boolean;
    /** insertion order, breaks exact ties */
    timestamp: number;
    /** true when the time is stored as a small rational below */
    fixed: boolean;
    /** exact absolute time, numerator (fixed entries) */
    fastNum: number;
    /** exact absolute time, denominator > 0 (fixed entries) */
    fastDen: number;
    /** exact absolute time as bigints, only present on entries the doubles cannot hold */
    big: [bigint, bigint] | null;
    /** running float time, kept for the public getTime()/getTimeOf() bookkeeping */
    run: number;
}
export default class EventQueue<T = any> {
    /** running float clock; drives the public getTime() */
    _time: number;
    /** queue time: small rational while everything fits in doubles */
    _fixed: boolean;
    _fastNum: number;
    _fastDen: number;
    _bigNum: bigint;
    _bigDen: bigint;
    _events: Entry<T>[];
    _byValue: Map<T, Entry<T>>;
    _timestamp: number;
    _dead: number;
    _pool: Entry<T>[];
    /**
     * @class Generic event queue: stores events and retrieves them based on their time
     */
    constructor();
    /**
     * @returns {number} Elapsed time
     */
    getTime(): number;
    /**
     * Clear all scheduled events
     */
    clear(): this;
    /**
     * Public add: the duration is a plain number. Integer durations are exact; other
     * finite doubles are interpreted exactly as the double they are (m*2^e).
     * @param {?} event
     * @param {number} time
     */
    add(event: T, time: number): void;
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
    addPrecise(event: T, time: number, num: number, den: number): void;
    /**
     * Exact small-rational path; falls back to bigints when the numbers grow.
     */
    private _addExact;
    private _addBigFrom;
    /**
     * Locates the nearest event, advances time if necessary. Returns that event and removes it from the queue.
     * @returns {? || null} The event previously added by addEvent, null if no event available
     */
    get(): T | null;
    /**
     * Get the time associated with the given event
     * @param {?} event
     * @returns {number} time
     */
    getEventTime(event: T): number | undefined;
    /**
     * Remove an event from the queue. With duplicate entries for one value, the
     * earliest one is removed (that is the one the queue would have returned next).
     * @param {?} event
     * @returns {bool} success?
     */
    remove(event: T): boolean;
    private _allocate;
    private _release;
    /** make an entry's time the queue time; demote to small rationals when possible */
    private _setNow;
    private _isLater;
    /**
     * Strict weak order: earlier exact time first, equal times by insertion order.
     */
    private _less;
    private _insert;
    private _detach;
    private _popTop;
    private _siftDown;
    private _compact;
}
export {};
