import Scheduler from "./scheduler.js";

export interface SpeedActor {
	getSpeed: () => number;
}

/**
 * @class Speed-based scheduler
 */
export default class Speed<T extends SpeedActor = SpeedActor> extends Scheduler<T> {
	/**
	 * @param {object} item anything with "getSpeed" method
	 * @param {bool} repeat
	 * @param {number} [time=1/item.getSpeed()]
	 * @see ROT.Scheduler#add
	 */
	add(item:T, repeat:boolean, time?:number) {
		if (time !== undefined) {
			this._queue.add(item, time);
		} else {
			const speed = item.getSpeed();
			this._queue.addPrecise(item, 1/speed, 1, speed);
		}
		return super.add(item, repeat);
	}

	/**
	 * @see ROT.Scheduler#next
	 */
	next() {
		if (this._current && this._repeat.has(this._current)) {
			const speed = this._current.getSpeed();
			this._queue.addPrecise(this._current, 1/speed, 1, speed);
		}
		return super.next();
	}
}
