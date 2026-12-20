// eslint-disable-next-line no-global-assign
require = global.alias(require)

/**
 * How far past its first schedule a pending evaluation may be pushed, in ms.
 * @type {number}
 */
const MAX_POSTPONE_DELAY = 30e3

/**
 * The people a channel's conversation is between, per channel.
 *
 * Membership has no per-member deadline: a member stays until the channel is
 * dropped, which the service does when the channel stops being watched. The
 * module keeps no clock and no timers; it only answers questions about the
 * sets it holds and does the postponement arithmetic.
 */
class KeyParticipants {
	/** @type {Map<string, Set<string>>} */
	_channels = new Map()

	/**
	 * @param {Object} [options={}]
	 * @param {number} [options.maxPostponeDelay=MAX_POSTPONE_DELAY]
	 */
	constructor(options = {}) {
		this.maxPostponeDelay = typeof options.maxPostponeDelay === 'number'
			? options.maxPostponeDelay
			: MAX_POSTPONE_DELAY
	}

	/**
	 * Add a member to a channel's set, or leave them where they already are.
	 * @param {string} channelId
	 * @param {string} memberId
	 * @returns {this}
	 */
	touch(channelId, memberId) {
		if (!channelId || !memberId)
			return this

		let members = this._channels.get(channelId)
		if (!members) {
			members = new Set()
			this._channels.set(channelId, members)
		}
		members.add(memberId)

		return this
	}

	/**
	 * Replace a channel's set with `memberIds`. Members that are not non-empty
	 * strings are ignored; a list that leaves nothing leaves the channel
	 * unchanged.
	 * @param {string} channelId
	 * @param {string[]} memberIds
	 * @returns {this}
	 */
	replace(channelId, memberIds) {
		const ids = Array.isArray(memberIds)
			? memberIds.filter(memberId => typeof memberId === 'string' && memberId)
			: []

		if (!channelId || !ids.length)
			return this

		this._channels.delete(channelId)

		for (const memberId of ids)
			this.touch(channelId, memberId)

		return this
	}

	/**
	 * @param {string} channelId
	 * @param {string} memberId
	 * @returns {boolean} True while the member is in the channel's set
	 */
	has(channelId, memberId) {
		return Boolean(this._channels.get(channelId)?.has(memberId))
	}

	/**
	 * Forget a channel's set entirely.
	 * @param {string} channelId
	 * @returns {boolean} True when the channel had a set
	 */
	drop(channelId) {
		return this._channels.delete(channelId)
	}

	/**
	 * Forget every channel.
	 * @returns {this}
	 */
	clear() {
		this._channels.clear()
		return this
	}

	/**
	 * Note a message and say whether its author should postpone the pending
	 * evaluation.
	 *
	 * A bot never counts. A message that addresses Mao always adds its author
	 * and always counts, watched or not; in a channel that is no longer watched
	 * the rest of the set goes and the author is the whole set. Any other
	 * message drops the set of an unwatched channel and counts only for a
	 * member of a watched one.
	 * @param {string} channelId
	 * @param {string} memberId
	 * @param {Object} [options={}]
	 * @param {boolean} [options.addressesMao=false]
	 * @param {boolean} [options.isBot=false]
	 * @param {boolean} [options.isWatched=true]
	 * @returns {boolean} True when the pending evaluation should be postponed
	 */
	observeMessage(channelId, memberId, { addressesMao = false, isBot = false, isWatched = true } = {}) {
		if (!channelId || !memberId || isBot)
			return false

		if (addressesMao) {
			if (!isWatched)
				this.drop(channelId)

			this.touch(channelId, memberId)
			return true
		}

		if (!isWatched) {
			this.drop(channelId)
			return false
		}

		return this.has(channelId, memberId)
	}

	/**
	 * Note a typing event. Only a non-bot member of a watched channel counts;
	 * a stranger's typing is ignored and does not add them.
	 * @param {string} channelId
	 * @param {string} memberId
	 * @param {Object} [options={}]
	 * @param {boolean} [options.isBot=false]
	 * @param {boolean} [options.isWatched=true]
	 * @returns {boolean} True when the pending evaluation should be postponed
	 */
	observeTyping(channelId, memberId, { isBot = false, isWatched = true } = {}) {
		if (!isWatched) {
			this.drop(channelId)
			return false
		}

		if (!channelId || !memberId || isBot)
			return false

		if (!this.has(channelId, memberId))
			return false

		this.touch(channelId, memberId)
		return true
	}

	/**
	 * When a pending evaluation should be postponed to.
	 *
	 * Every caller has already established that the event came from a
	 * participant, an address to Mao or a member's typing, so there is no
	 * membership test here. A ping entry keeps its own delay, and the ceiling
	 * bounds the whole postponement of one evaluation.
	 * @param {string} channelId
	 * @param {Object} options
	 * @param {number} options.now
	 * @param {number} options.step How far past `now` the evaluation moves
	 * @param {number} options.expiresAt The deadline currently in force
	 * @param {number} options.firstScheduledAt When the pending evaluation was first scheduled
	 * @param {boolean} [options.hasBeenPinged=false]
	 * @returns {number|null} The new deadline, or null to leave the queue alone
	 */
	postpone(channelId, { now, step, expiresAt, firstScheduledAt, hasBeenPinged = false }) {
		if (hasBeenPinged)
			return null

		const ceiling = firstScheduledAt + this.maxPostponeDelay
		const target = Math.min(now + step, ceiling)

		return target > expiresAt ? target : null
	}
}

KeyParticipants.MAX_POSTPONE_DELAY = MAX_POSTPONE_DELAY

module.exports = KeyParticipants
