module.exports = {
	GENERAL_EVALUATION_DELAY: 5e3,
	PING_EVALUATION_DELAY: 1e3,
	WATCH_DURATION: 60 * 60e3,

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
		/** userId -> { facts: string[], pinned: string[], updatedAt: number } */
		MEMORY_USERS:		"ai/memory/users",
		/** channelId -> { summary: string, throughId: string, throughTimestamp: number, updatedAt: number } */
		MEMORY_CHANNELS:	"ai/memory/channels",
	},

	/** How many facts are kept per user. The oldest are dropped first. */
	MAX_FACTS_PER_USER: 12,
	/**
	 * Facts a user asked to be remembered are kept apart from the ones the
	 * memory writer guessed, so an explicit request is never evicted by
	 * background extraction. They have their own cap.
	 */
	MAX_PINNED_FACTS_PER_USER: 12,
	/** Longest a single remembered fact may be, so memory cannot bloat a prompt. */
	MAX_FACT_LENGTH: 120,
	/** The channel summary is trimmed to this many characters. */
	MAX_CHANNEL_SUMMARY_LENGTH: 600,
	/** Longest a memory-notice line may be, so the opening line stays one line. */
	MAX_MEMORY_NOTICE_LENGTH: 120,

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
			/**
			 * A user asking the assistant to remember something. Kept
			 * separate from `responseGuidance` so the save happens before
			 * the reply and can be reported in it.
			 */
			memoryRequest: {
				type: 'object',
				properties: {
					requested: { type: 'boolean' },
					fact: { type: 'string', maxLength: 120 },
					/**
					 * The bare label of the person the fact is about: the
					 * asker for a fact about themselves, the other person for
					 * a fact about somebody else. Empty only when
					 * `requested` is false.
					 */
					speaker: { type: 'string' },
				},
				required: ['requested', 'fact', 'speaker'],
				additionalProperties: false,
			},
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
			'memoryRequest',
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

	/**
	 * What the notice phraser returns: the single line that opens the reply,
	 * worded by the model so a stored phrase like "is a nurse" reads as a
	 * sentence ("✅ got it, you're a nurse").
	 */
	MEMORY_NOTICE_SCHEMA: {
		type: 'object',
		properties: {
			notice: {
				type: 'string',
				maxLength: 120,
				description: 'One casual line confirming the remembered fact, starting with ✅.',
			},
		},
		required: ['notice'],
		additionalProperties: false,
	},

	/**
	 * What the fact phraser returns: one requested fact written as a phrase
	 * that follows a person's name, so a bare noun someone asked to keep
	 * ("TypeScript") is stored as the fact it stands for ("prefers TypeScript").
	 */
	MEMORY_FACT_SCHEMA: {
		type: 'object',
		properties: {
			fact: {
				type: 'string',
				maxLength: 120,
				description: 'The fact as a phrase that follows a name, e.g. "prefers TypeScript".',
			},
		},
		required: ['fact'],
		additionalProperties: false,
	},

	/**
	 * What the memory curator returns: the person's whole fact list, with
	 * near-duplicates merged into one line each. No cap here — the cap is
	 * applied when the rewritten list is saved.
	 */
	MEMORY_CURATION_SCHEMA: {
		type: 'object',
		properties: {
			facts: {
				type: 'array',
				items: {
					type: 'object',
					properties: {
						fact: {
							type: 'string',
							maxLength: 120,
							description: 'One fact, as a phrase that follows a name, e.g. "is into gaming".',
						},
					},
					required: ['fact'],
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

	/**
	 * The one-line results of an explicit memory request, shown as the first
	 * line of the reply. `SAVED` and `ALREADY` are fallbacks for when the
	 * phraser call fails, so they are in the same casual voice the phraser is
	 * asked for — "noted", not "Mao remembered" — and lead with a colon,
	 * because the stored fact is a bare phrase ("is a nurse") that only a
	 * rewrite can turn into a sentence. `%s` holds the normalized fact.
	 */
	MEMORY_NOTICE: {
		SAVED: '✅ noted: %s',
		ALREADY: '✅ already noted: %s',
		DIFFERENT_USER: "❌ Can't tie a fact to a different user",
		NO_OWNER: "❌ Can't save a fact: there's no one to tie it to",
		NO_SPEAKER: "❌ Can't save a fact: it's not clear who it's about",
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