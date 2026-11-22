module.exports = {
	GENERAL_EVALUATION_DELAY: 5e3,
	PING_EVALUATION_DELAY: 1e3,
	WATCH_DURATION: 10 * 60e3,

	/** A human answering the same message this soon means it is already handled. */
	COMPETING_REPLY_WINDOW: 15e3,
	/** Mao may send this many messages in a row, then has to let someone else talk. */
	MAX_CONSECUTIVE_SELF_MESSAGES: 2,

	DB_PATH: {
		ROOT: 				"ai",
		PROVIDER:			"ai/provider",
		DEFAULT_MODEL:		"ai/defaultModel",
		SYSTEM_PROMPT:		"ai/systemPrompt",
		OPTIONS:			"ai/options",
		WATCHED_CHANNELS:	"ai/watchedChannels",
		/** userId -> { facts: string[], updatedAt: number } */
		MEMORY_USERS:		"ai/memory/users",
		/** channelId -> { summary: string, throughId: string, throughTimestamp: number, updatedAt: number } */
		MEMORY_CHANNELS:	"ai/memory/channels",
	},

	/** How many facts are kept per user. The oldest are dropped first. */
	MAX_FACTS_PER_USER: 12,
	/** Longest a single remembered fact may be, so memory cannot bloat a prompt. */
	MAX_FACT_LENGTH: 120,
	/** The channel summary is trimmed to this many characters. */
	MAX_CHANNEL_SUMMARY_LENGTH: 600,

	INTERVENTION_VIBES: ['helpful', 'playful', 'empathetic', 'curious', 'casual'],
	INTERVENTION_REASONS: ['direct_address', 'question', 'conversation_opportunity', 'no_need', 'unclear'],
	/** How the assistant should answer: in words, or with a reaction on the message. */
	INTERVENTION_RESPONSE_MODES: ['text', 'react'],
	/**
	 * Reaction used when the judge picks `react` but names no usable emoji. A
	 * reaction was already decided on, so sending a fitting one beats dropping
	 * the response or turning it into words nobody asked for.
	 */
	REACTION_FALLBACK_BY_VIBE: {
		helpful: '👌',
		playful: '😄',
		empathetic: '💚',
		curious: '👀',
		casual: '👍',
	},
	INTERVENTION_DECISION_SCHEMA: {
		type: 'object',
		properties: {
			shouldRespond: { type: 'boolean' },
			shouldWatch: { type: 'boolean' },
			reason: {
				type: 'string',
				enum: ['direct_address', 'question', 'conversation_opportunity', 'no_need', 'unclear'],
			},
			conversationGoal: { type: 'string', maxLength: 160 },
			conversationState: { type: 'string', maxLength: 160 },
			keyParticipants: { type: 'array', items: { type: 'string', maxLength: 32 } },
			vibe: {
				type: 'string',
				enum: ['helpful', 'playful', 'empathetic', 'curious', 'casual'],
			},
			responseMode: {
				type: 'string',
				enum: ['text', 'react'],
			},
			/**
			 * Required on every call, not only for `react`: the judge that leaves
			 * it out is the one that also buries the emoji in `responseGuidance`,
			 * and then the reaction cannot use the emoji it was asked for.
			 */
			reactionEmoji: {
				type: 'string',
				minLength: 1,
				maxLength: 32,
				description: 'Exactly one plain unicode emoji to react with, e.g. 👍. Ignored when responseMode is text.',
			},
			responseGuidance: { type: 'string', maxLength: 300 },
		},
		required: [
			'shouldRespond',
			'shouldWatch',
			'reason',
			'conversationGoal',
			'conversationState',
			'keyParticipants',
			'vibe',
			'responseMode',
			'reactionEmoji',
			'responseGuidance',
		],
		additionalProperties: false,
	},

	/**
	 * What the memory writer returns: at most a couple of durable facts about
	 * the people in the conversation, each tied to one speaker label.
	 */
	MEMORY_EXTRACTION_SCHEMA: {
		type: 'object',
		properties: {
			facts: {
				type: 'array',
				maxItems: 2,
				items: {
					type: 'object',
					properties: {
						speaker: {
							type: 'string',
							description: 'The bare speaker label the fact is about, e.g. speaker_1.',
						},
						fact: {
							type: 'string',
							maxLength: 120,
							description: 'One durable fact, e.g. "is a Rust developer".',
						},
					},
					required: ['speaker', 'fact'],
					additionalProperties: false,
				},
			},
		},
		required: ['facts'],
		additionalProperties: false,
	},

	/** What the channel summarizer returns. */
	CHANNEL_SUMMARY_SCHEMA: {
		type: 'object',
		properties: {
			summary: {
				type: 'string',
				maxLength: 600,
				description: 'A compact running summary of what was discussed.',
			},
		},
		required: ['summary'],
		additionalProperties: false,
	},

	RESPONDING_MESSAGE_OPTIONS: {
		useEvenInterval: true,
		tailMode: true,
		multiMessage: true,
		seamlessSplit: true,
	},

	THINKING_MESSAGE_OPTIONS: {
		useEvenInterval: true,
		tailMode: true,
		cb: 'markdown',
	},

	/** @type {('high' | 'medium' | 'low')[]} */
	THINK_LEVELS: ['high', 'medium', 'low'],
}