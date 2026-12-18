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
		/** providerKey -> the model its calls use; wins over the yml `default-model`. */
		PROVIDER_DEFAULT_MODEL:	"ai/providerDefaultModel",
		DEFAULT_MODEL:		"ai/defaultModel",
		SYSTEM_PROMPT:		"ai/systemPrompt",
		OPTIONS:			"ai/options",
		WATCHED_CHANNELS:	"ai/watchedChannels",
		/** providerKey -> the model ids that provider's listings show. */
		MODEL_FAVORITES:	"ai/modelFavorites",
		/** userId -> { facts: string[], pinned: string[], updatedAt: number } */
		MEMORY_USERS:		"ai/memory/users",
		/** channelId -> { summary: string, throughId: string, throughTimestamp: number, updatedAt: number } */
		MEMORY_CHANNELS:	"ai/memory/channels",
	},

	/** The client family an entry in completion-providers.yml speaks. */
	ENGINES: ['ollama', 'openai'],
	ENGINE_OLLAMA: 'ollama',
	ENGINE_OPENAI: 'openai',
	DEFAULT_ENGINE: 'ollama',
	/** A faulty entry's display-only engine; never compared to a real one. */
	ENGINE_INVALID: 'invalid',

	/** How long a provider's model listing may take before the configured list is used. */
	MODEL_LIST_TIMEOUT_MS: 5000,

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

	/** The option names Mao stores and passes, in display order. */
	CANONICAL_OPTIONS: ['temperature', 'topP', 'maxTokens', 'contextWindow', 'stop', 'frequencyPenalty', 'repeatPenalty'],

	/** The starting option values, under their canonical names. */
	DEFAULT_CANONICAL_OPTIONS: {
		stop: ['<|eot_id|>', '<|im_end|>'],
		repeatPenalty: 1.05,
		frequencyPenalty: 0.0,
		temperature: 0.7,
		topP: 0.9,
		maxTokens: 8192,
		contextWindow: 16384,
	},

	/**
	 * canonical -> wire name; a canonical name absent from an engine's row is not sent to that engine.
	 * `frequencyPenalty` is left out of the cloud row: Gemini's OpenAI-compatible endpoint answers a
	 * request carrying `frequency_penalty` with HTTP 400 "Unknown name", which fails the whole call.
	 * It has no chat flag, and its stored default is 0.0, so no command loses anything.
	 */
	OPTION_MAP: {
		ollama: { temperature: 'temperature', topP: 'top_p', maxTokens: 'num_predict', contextWindow: 'num_ctx', stop: 'stop', frequencyPenalty: 'frequency_penalty', repeatPenalty: 'repeat_penalty' },
		openai: { temperature: 'temperature', topP: 'top_p', maxTokens: 'max_tokens', stop: 'stop' },
	},

	/** Names written by older versions; read as canonical. */
	LEGACY_OPTION_NAMES: { num_predict: 'maxTokens', num_ctx: 'contextWindow', top_p: 'topP', repeat_penalty: 'repeatPenalty', frequency_penalty: 'frequencyPenalty' },

	/** The name a JSON schema is given inside `response_format`. */
	RESPONSE_FORMAT_NAME: 'response',

	/**
	 * The tool half of a reply turn. Mao is given `WEB_SEARCH_TOOL` and this
	 * instruction in one bounded non-streaming pass before she composes, so the
	 * decision to look something up is hers, not a separate judge's (S4).
	 */
	SEARCH_TOOL_PROMPT: `You can look things up on the live web with the webSearch tool. That is the only tool you have.
Call it before answering when the reply needs facts from outside this chat: news, prices, releases, versions, scores, dates, or anything recent or changing, or a fact you are not sure of. Write the query the way you would type it into a search box, in the language of the message marked >>>, with no pronouns, at most 160 characters.
Do not call it when the chat itself has the answer, when the message is social, or when you already looked something up this turn.
If you call the tool, call it once and say nothing else. If you do not, answer with the single word NONE and nothing else.`,
	/** What Ollama is told the web search tool is (src/ai-tools/index.js). */
	WEB_SEARCH_TOOL: {
		type: 'function',
		function: {
			name: 'webSearch',
			description: 'Search the live web and get back ranked results with a title, a URL and a snippet. Use it for current facts, news, prices, releases, versions, scores or dates.',
			parameters: {
				type: 'object',
				properties: {
					query: {
						type: 'string',
						description: `What to look up, as it would be typed into a search box, at most ${160} characters.`,
					},
				},
				required: ['query'],
			},
		},
	},

	/**
	 * The web search tool (src/ai-tools/tavily.js) and the reply path that
	 * uses it share these numbers: one source for the request, the preamble,
	 * the Sources block and the cooldown.
	 */
	WEB_SEARCH: {
		MAX_RESULTS: 3,
		TIMEOUT_MS: 8000,
		MAX_SOURCES: 3,
		/** How long a Source title may be once its markdown is stripped (S3). */
		MAX_SOURCE_TITLE: 80,
		MAX_PREAMBLE: 2000,
		MAX_QUERY: 160,
		MAX_SNIPPET: 400,
		MAX_TITLE: 120,
		MAX_URL: 300,
		/** How long the tool-planning pass may take before it is abandoned. */
		PLAN_TIMEOUT_MS: 12000,
		COOLDOWN_MS: 900e3,
		TASK_NOTE: 'The web search results above come from a live search just now: prefer them for current facts, and do not list their links yourself.',
	},
}