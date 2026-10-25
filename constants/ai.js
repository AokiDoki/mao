module.exports = {
	GENERAL_EVALUATION_DELAY: 5e3,
	PING_EVALUATION_DELAY: 1e3,
	WATCH_DURATION: 10 * 60e3,

	DB_PATH: {
		ROOT: 				"ai",
		PROVIDER:			"ai/provider",
		DEFAULT_MODEL:		"ai/defaultModel",
		SYSTEM_PROMPT:		"ai/systemPrompt",
		OPTIONS:			"ai/options",
		WATCHED_CHANNELS:	"ai/watchedChannels",
	},

	INTERVENTION_VIBES: ['helpful', 'playful', 'empathetic', 'curious', 'casual'],
	INTERVENTION_REASONS: ['direct_address', 'question', 'conversation_opportunity', 'no_need', 'unclear'],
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
			'responseGuidance',
		],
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