import Scheduler from "./scheduler.js";
/**
 * @class Simple fair scheduler (round-robin style)
 */
export default class Simple extends Scheduler {
    add(item, repeat) {
        this._queue.add(item, 0);
        return super.add(item, repeat);
    }
    next() {
        if (this._current !== null && this._repeat.has(this._current)) {
            this._queue.add(this._current, 0);
        }
        return super.next();
    }
}
