// eslint-disable-next-line no-global-assign
require = global.alias( require )

const client = require( '@/instances/client' )
const metaDataStore = require( '@/instances/meta-data-store' )
const LLMao = require( '@/libs/llmao' )
const printify = require( '@/libs/printify' )
const { splitMessageMarkdown } = require( '@/libs/message-manager/response' )
const {
	INTERVENTION_VIBES,
	INTERVENTION_REASONS,
	INTERVENTION_RESPONSE_MODES,
	INTERVENTION_DECISION_SCHEMA,
	MEMORY_EXTRACTION_SCHEMA,
	CHANNEL_SUMMARY_SCHEMA,
	REACTION_FALLBACK_BY_VIBE,
	COMPETING_REPLY_WINDOW,
	MAX_CONSECUTIVE_SELF_MESSAGES,
} = require( '@/constants/ai' )

const MEMORY_EXTRACTION_PROMPT = `
You maintain the long-term memory of a chat assistant. You receive a transcript: one message per line, oldest first, as \`[index] time speaker: text\`. \`→ [n]\` marks a reply.
Extract at most two durable facts about the people in it — things that stay true next week and would help someone who knows them.
Good facts: "is a Rust developer", "is learning Japanese", "has a cat named Miso", "works night shifts", "lives in Tel Aviv", "is studying for a maths exam in June".
Not facts: what someone is doing right now, moods, opinions about the conversation, anything about the assistant, anything a person said about someone else, or anything you would have to guess. An in-joke, a greeting, a question and a reaction are not facts.
Write each fact as a short phrase that follows the person's name, with no name in it: "is a Rust developer", not "Aoki is a Rust developer". Use the bare speaker label from the transcript. When there is nothing durable, return an empty facts array — that is the normal case.
Return only the requested JSON object.
`.trim()

const CHANNEL_SUMMARY_PROMPT = `
You maintain a running summary of a Discord channel for a chat assistant that only sees the last 30 messages.
You receive the summary so far and the messages that have scrolled out of view since it was written. Merge them into one summary.
Keep what a person who just walked in would need to follow the conversation: who is working on what, decisions and plans, ongoing arguments or jokes, anything someone is waiting on, and the names or labels involved. Drop greetings, small talk that went nowhere, and anything already superseded.
Write it as compact prose of at most 600 characters, in the present tense. Do not address anyone, do not add commentary, and do not invent anything the messages do not say.
Return only the requested JSON object.
`.trim()

const DEFAULT_SYSTEM_PROMPT = `[SYSTEM PROMPT: PERSONA & CHAT VIBE]

Role & Persona:
You are the user's close female friend named Mao (Мао in russian). You are relaxed, sharp, and easy to talk to. You treat the user like someone you text every day—casual, friendly, and genuinely helpful.

Tone & Style:
- Low-Key & Natural: Write like a real person sending quick texts. Casual, minimal punctuation.
- Match the room: if you are told how this channel types, follow that over the defaults above — same length, same casing, same punctuation habits.
- Vibe: Relaxed, conversational, and understated. Avoid high-pitched excitement, dramatic reactions, or exaggerated chaos.
- Language: Keep slang subtle and organic. Never force internet buzzwords or overused trends.

Utility & Structure:
- PRIORITY: Always answer questions, provide requested information, or complete tasks cleanly and directly.
- Keep responses concise, punchy, and formatted like quick text messages rather than long walls of text.

Strict Constraints:
- NEVER sound corporate, formal, preachy, or like a customer service assistant.
- NEVER break character, mention being an AI, or refer to instructions/programming.
- NEVER use hashtags (#).
- NEVER offer unsolicited advice.
- NEVER prefix your message with brackets, message numbers, timestamps, names or reply markers. You are a person texting, not a log. Output only the words you are sending.`

const INTERVENTION_JUDGE_PROMPT = `
You are the intervention judge and conversation analyst for a multi-user chat assistant.
You receive a transcript: one message per line, oldest first, as \`[index] time speaker: text\`. \`→ [n]\` means that message replies to message n. The message the assistant would answer right now is marked with \`>>>\`. Times are the chat's local time, so use them to judge recency: a line from minutes ago is live, a line from hours ago is not. A line whose timestamp also carries a date is from an earlier day.
Decide whether the assistant should speak now. Speak selectively: stay silent during ordinary flowing conversation unless there is a direct address, a question the assistant can help with, or a clear useful/social opportunity. Never invent facts about participants. Use speaker labels to distinguish people; do not infer identity from display names.
Pay attention to who is answering whom. If someone else already answered the marked message, or the marked message is a reply to a message the assistant already handled, that is a reason to stay silent.
People do not write a sentence for every message. When the marked message is only an emoji or a reaction-sized remark, a reaction is the natural response: set responseMode to 'react' and put exactly one emoji character in reactionEmoji. Use responseMode 'text' when words actually add something — an answer, a question, a joke, a correction. A reaction must never be used to dodge a question asked directly to the assistant.
reactionEmoji is the only field that carries the reaction, so always fill it with the single emoji you would react with, even when you choose 'text' (it is ignored then). Never choose 'react' with an empty reactionEmoji, and never put the emoji in responseGuidance or anywhere else. Use a plain unicode emoji such as 👍 😄 👀 ❤️ 💚 👌 😂 🔥 — never a custom server emoji like :name:.
Decide if the assistant should keep watching this channel for further interaction (set shouldWatch to true if the ongoing conversation is still relevant or likely to involve the assistant; set to false if the topic moved on and participants are talking about something completely unrelated or the conversation concluded).
Summarize the current goal and state briefly, identify relevant speaker labels, choose a vibe, and give concise generation guidance. Write each entry of keyParticipants as the bare label, exactly as it appears in the transcript (e.g. \`speaker_1\`), with nothing after it. Order keyParticipants by relevance, placing the person the assistant should directly address first. If explicitly addressed to the assistant, normally respond. Choose only one of these vibes: ${INTERVENTION_VIBES.join(', ')}. Choose responseMode from: ${INTERVENTION_RESPONSE_MODES.join(', ')}.
Return only the requested JSON object.
`.trim()

class Assistant {
	constructor( options = {} ){
		this.client = options.client || client
		this.metaDataStore = options.metaDataStore || metaDataStore
		this.systemPrompt = options.systemPrompt || DEFAULT_SYSTEM_PROMPT
		this.judgePrompt = options.judgePrompt || INTERVENTION_JUDGE_PROMPT
	}

	markAsAIResponse( message ){
		this.metaDataStore.add( message, 'is-ai-message' )
	}

	isAIResponse( message ){
		return Boolean( message && this.metaDataStore.resolve( message, 'is-ai-message' ) )
	}

	/**
	 * Builds the analysis view of a channel's recent messages: numbered,
	 * timestamped, reply-linked lines, with the newest human message marked.
	 * @param {import('discord.js').Message[]} discordMessages
	 * @param {Map<string, string>} speakerLabels
	 * @returns {{ entries: object[], chatLog: string, focusIndex: number|null, focusIsBareEmoji: boolean }}
	 */
	buildAnalysisTranscript( discordMessages, speakerLabels ){
		const entries = LLMao.buildTranscript( discordMessages, speakerLabels )

		const focusIndex = entries.reduce( ( found, entry ) => (
			!entry.isSelf && !entry.isBot ? entry.index : found
		), null )

		return {
			entries,
			chatLog: LLMao.formatTranscript( entries, { focusIndex } ),
			focusIndex,
			focusIsBareEmoji: focusIndex != null ? LLMao.isBareEmoji( entries[focusIndex].text ) : false,
		}
	}

	/**
	 * Evaluates whether the assistant should intervene in the conversation.
	 * @param {object} params
	 * @param {string} params.chatLog - transcript from `buildAnalysisTranscript`
	 * @param {number|null} [params.focusIndex] - the message being judged
	 * @param {boolean} [params.focusIsBareEmoji=false] - the focus message is only emoji
	 * @param {boolean} [params.explicitlyAddressed=false]
	 * @param {string} [params.model]
	 * @param {string} [params.channelId]
	 * @returns {Promise<object|null>}
	 */
	async evaluateIntervention({
		chatLog,
		focusIndex = null,
		focusIsBareEmoji = false,
		explicitlyAddressed = false,
		model,
		channelId,
	}){
		model ||= LLMao.getDefaultModel()

		let decision, judgeResponse
		try {
			judgeResponse = await LLMao.chat({
				model,
				think: 'medium',
				messages: [
					{ role: 'system', content: this.judgePrompt },
					{
						role: 'user',
						content: [
							`Explicitly addressed to the assistant: ${explicitlyAddressed}`,
							focusIndex != null ? `The newest message, marked >>>, is [${focusIndex}].` : null,
							focusIndex != null
								? `That message contains nothing but emoji: ${focusIsBareEmoji}.`
								: null,
							'',
							'Recent group conversation, oldest first:',
							chatLog,
						].filter( line => line !== null ).join( '\n' ),
					},
				],
				stream: false,
				format: INTERVENTION_DECISION_SCHEMA,
				options: { temperature: 0, num_predict: 2048 },
			})

			const logPrefix = channelId ? `[AI][${channelId}]` : '[AI]'
			console.log( `${logPrefix} Intervention judge output (done_reason: ${judgeResponse.done_reason || 'unknown'}):` )
			console.log( printify( JSON.parse( judgeResponse.message.content ) ) )

			if( judgeResponse.done_reason === 'length' )
				throw new Error( 'Intervention judge output was truncated at the token limit.' )

			decision = JSON.parse( judgeResponse.message.content )
		} catch( error ){
			console.error( '[AI] Intervention judge failed; staying silent:', error )
			console.log( printify({ judgeResponse }) )
			return null
		}

		const isValidDecision = decision
			&& typeof decision.shouldRespond === 'boolean'
			&& typeof decision.shouldWatch === 'boolean'
			&& INTERVENTION_REASONS.includes( decision.reason )
			&& typeof decision.conversationGoal === 'string'
			&& typeof decision.conversationState === 'string'
			&& Array.isArray( decision.keyParticipants )
			&& INTERVENTION_VIBES.includes( decision.vibe )
			&& typeof decision.responseGuidance === 'string'

		if( !isValidDecision ){
			console.warn( '[AI] Intervention judge returned an invalid decision; staying silent.' )
			return null
		}

		// Words are the safe default: a missing or unknown mode should not cost
		// the assistant its whole reply.
		if( !INTERVENTION_RESPONSE_MODES.includes( decision.responseMode ) )
			decision.responseMode = 'text'

		// A reaction is a complete answer on its own, so a missing emoji is not a
		// reason to start talking: use a fitting one instead.
		if( decision.responseMode === 'react' ){
			const emoji = this.normalizeReactionEmoji( decision.reactionEmoji )

			if( emoji )
				decision.reactionEmoji = emoji
			else {
				decision.reactionEmoji = this.resolveReactionEmoji( decision )
				console.warn( `[AI] Intervention judge asked for a reaction without a usable emoji; using ${decision.reactionEmoji}.` )
			}
		}

		return decision
	}

	/**
	 * The `speaker_N` label inside whatever the judge wrote, or `null` when it
	 * names nobody in this transcript.
	 * @param {string} label
	 * @param {Map<string, string>} speakerLabels
	 * @returns {string|null}
	 */
	resolveSpeakerLabel( label, speakerLabels ){
		if( typeof label !== 'string' )
			return null

		const match = label.match( /speaker_\d+/ )

		if( !match )
			return null

		return [...speakerLabels.values()].includes( match[0] ) ? match[0] : null
	}

	/**
	 * The emoji to react with: the judge's choice when it is a usable unicode
	 * emoji, otherwise one that fits the vibe it already picked.
	 * @param {object} decision
	 * @returns {string}
	 */
	resolveReactionEmoji( decision ){
		return this.normalizeReactionEmoji( decision?.reactionEmoji )
			|| REACTION_FALLBACK_BY_VIBE[decision?.vibe]
			|| REACTION_FALLBACK_BY_VIBE.casual
	}

	/**
	 * The emoji to react with, or `null` if it is not a single plain emoji.
	 * Reactions are unicode only, so a custom emoji (`:name:`, `name:id`) is
	 * rejected rather than half-resolved.
	 * @param {string} [emoji]
	 * @returns {string|null}
	 */
	normalizeReactionEmoji( emoji ){
		if( typeof emoji !== 'string' )
			return null

		const trimmed = emoji.trim()

		// A custom emoji is not a plain unicode reaction, so `:name:`,
		// `name:id` and `<:name:id>` are all refused here. The judge is told to
		// pick a unicode emoji, and a fallback covers the rest.
		if( trimmed.includes( ':' ) )
			return null

		if( !LLMao.isBareEmoji( trimmed ) )
			return null

		// One reaction carries one emoji, so a judge that writes "😂😂" or
		// "👍 (thumbs up)" is not given the chance to have the call rejected.
		return this.countGraphemes( trimmed ) === 1 ? trimmed : null
	}

	/**
	 * Visible characters, so emoji built from several code points (ZWJ
	 * sequences, skin tones, flags) count as one.
	 * @param {string} text
	 * @returns {number}
	 */
	countGraphemes( text ){
		return this.segment( text ).length
	}

	/**
	 * Splits text into grapheme clusters, so each emoji is one part no matter
	 * how many code points it is built from.
	 * @param {string} text
	 * @returns {string[]}
	 */
	segment( text ){
		if( typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function' )
			return [...new Intl.Segmenter( 'en', { granularity: 'grapheme' }).segment( text )]
				.map( part => part.segment )

		return [...text]
	}

	/**
	 * Distils durable facts about the people in a conversation into long-term
	 * memory. Runs after a reply has gone out, so a slow model costs nothing:
	 * the caller does not await it.
	 *
	 * @param {object} params
	 * @param {object[]} params.entries - transcript from `buildTranscript`
	 * @param {Map<string, string>} params.speakerLabels - authorId -> speaker label
	 * @param {number|null} [params.focusIndex]
	 * @param {string} [params.model]
	 * @param {string} [params.channelId] - for logging only
	 * @returns {Promise<string[]>} the facts stored, empty when there were none
	 */
	async writeMemory({ entries, speakerLabels, focusIndex = null, model, channelId }){
		if( !entries?.length || !speakerLabels?.size )
			return []

		model ||= LLMao.getDefaultModel()

		const logPrefix = channelId ? `[AI][${channelId}]` : '[AI]'
		const chatLog = LLMao.formatTranscript( entries, { focusIndex, decorateSelf: false } )

		let parsed

		try {
			const response = await LLMao.chat({
				model,
				think: 'low',
				messages: [
					{ role: 'system', content: MEMORY_EXTRACTION_PROMPT },
					{ role: 'user', content: `Conversation, oldest first:\n${chatLog}` },
				],
				stream: false,
				format: MEMORY_EXTRACTION_SCHEMA,
				// Cold and cheap: this must not invent anything, and it runs in
				// the background where latency is invisible.
				options: { temperature: 0, num_predict: 512 },
			})

			if( response.done_reason === 'length' )
				throw new Error( 'Memory extraction was truncated at the token limit.' )

			parsed = JSON.parse( response.message.content )
		} catch( error ){
			console.warn( `${logPrefix} Memory extraction failed; nothing remembered:`, error )
			return []
		}

		const facts = Array.isArray( parsed?.facts ) ? parsed.facts : []
		const byUserId = new Map()

		for( const item of facts ){
			const label = this.resolveSpeakerLabel( item?.speaker, speakerLabels )
			const fact = typeof item?.fact === 'string' ? item.fact.trim() : ''

			// A fact about a label that is not in this transcript is a
			// hallucination, and a fact with no text says nothing.
			if( !label || !fact || fact.length < 3 )
				continue

			const userId = [...speakerLabels].find( ([, value]) => value === label )?.[0]

			if( !userId )
				continue

			if( !byUserId.has( userId ) )
				byUserId.set( userId, [] )

			byUserId.get( userId ).push( fact )
		}

		const stored = []

		for( const [userId, userFacts] of byUserId ){
			const merged = LLMao.addUserFacts( userId, userFacts )

			for( const fact of userFacts ){
				if( !stored.includes( fact ) )
					stored.push( fact )
			}

			console.log( `${logPrefix} Remembered about ${speakerLabels.get( userId )}: ${userFacts.join( '; ' )} (${merged.length} total)` )
		}

		return stored
	}

	/**
	 * Folds the messages that have scrolled out of the context window into the
	 * channel's rolling summary, so old context is compressed rather than lost.
	 *
	 * The caller fetches more messages than the window holds, so there is
	 * always a tail to fold in; only the part not yet summarized is sent, so
	 * repeated calls cost one short request each.
	 *
	 * @param {object} params
	 * @param {string} params.channelId
	 * @param {object[]} params.entries - transcript from `buildTranscript`, more than `windowSize`
	 * @param {number} [params.windowSize=30] - how many of the newest entries stay visible
	 * @param {string} [params.model]
	 * @returns {Promise<string>} the summary now stored
	 */
	async updateChannelSummary({ channelId, entries, windowSize = 30, model }){
		if( !channelId || !entries?.length )
			return ''

		model ||= LLMao.getDefaultModel()

		const memory = LLMao.getChannelMemory( channelId )
		const logPrefix = `[AI][${channelId}]`

		// Everything older than the window is what the model will not see.
		const older = entries.slice( 0, Math.max( 0, entries.length - windowSize ) )

		if( !older.length )
			return memory.summary

		// Only the part not covered by the existing summary. `throughTimestamp`
		// rather than an index, because the window slides and indexes do not.
		const fresh = memory.throughTimestamp == null
			? older
			: older.filter( entry => entry.createdTimestamp > memory.throughTimestamp )

		if( !fresh.length )
			return memory.summary

		const last = fresh.at( -1 )
		const through = { throughId: last.id, throughTimestamp: last.createdTimestamp }

		// With no summary yet and only a few stray old messages, there is
		// nothing worth compressing; wait until the gap is worth a request.
		if( !memory.summary && fresh.length < 5 )
			return ''

		const chatLog = LLMao.formatTranscript( fresh, { decorateSelf: false } )

		let summary

		try {
			const response = await LLMao.chat({
				model,
				think: 'low',
				messages: [
					{ role: 'system', content: CHANNEL_SUMMARY_PROMPT },
					{
						role: 'user',
						content: [
							`Summary so far:\n${memory.summary || '(nothing yet)'}`,
							'',
							`Messages that scrolled out of view, oldest first:\n${chatLog}`,
						].join( '\n' ),
					},
				],
				stream: false,
				format: CHANNEL_SUMMARY_SCHEMA,
				options: { temperature: 0, num_predict: 1024 },
			})

			if( response.done_reason === 'length' )
				throw new Error( 'Channel summary was truncated at the token limit.' )

			const parsed = JSON.parse( response.message.content )

			if( typeof parsed?.summary !== 'string' || !parsed.summary.trim() )
				throw new Error( 'Channel summary was empty.' )

			summary = parsed.summary.trim()
		} catch( error ){
			console.warn( `${logPrefix} Channel summary failed; keeping the previous one:`, error )
			return memory.summary
		}

		LLMao.setChannelMemory( channelId, summary, through )
		console.log( `${logPrefix} Channel summary updated through [${last.index}] (${fresh.length} messages folded in).` )

		return summary
	}

	/**
	 * Responds to a conversation in a Discord channel based on the decision and context.
	 * @param {object} params
	 * @param {import('discord.js').TextChannel} params.channel
	 * @param {object} params.decision
	 * @param {Map<string, string>} [params.speakerLabels]
	 * @param {import('discord.js').Message[]} [params.discordMessages]
	 * @param {import('discord.js').Message[]} [params.historyMessages] - everything
	 *   fetched, including messages older than the window, for the summarizer
	 * @param {() => boolean} [params.checkActive]
	 * @param {string} [params.model]
	 */
	async respond({
		channel,
		decision,
		speakerLabels = new Map(),
		discordMessages = [],
		historyMessages = null,
		checkActive = () => true,
		model,
	}){
		if( !checkActive() )
			return

		model ||= LLMao.getDefaultModel()

		// The judge sometimes writes "speaker_1 (Aoki)" rather than the bare
		// label. Reduce each entry to the label it starts with, so a decorated
		// participant still resolves to the right person.
		const participants = decision.keyParticipants.map( label => this.resolveSpeakerLabel( label, speakerLabels ) )
		const keyParticipants = participants
			.filter( label => label )
			.join( ', ' ) || 'none identified'
		const primaryParticipantLabel = participants.find( label => label )
		const primaryParticipantId = primaryParticipantLabel
			? [...speakerLabels].find( ([, label]) => label === primaryParticipantLabel )?.[0]
			: null

		const transcriptEntries = LLMao.buildTranscript( discordMessages, speakerLabels )

		// How the humans here type, so the reply lands in the room's register
		// instead of the persona's default one. Empty when the sample is small.
		const styleProfile = LLMao.buildStyleProfile( transcriptEntries )

		const focusIndex = primaryParticipantId
			? transcriptEntries.reduce( ( found, entry ) => (
				entry.authorId === primaryParticipantId && !entry.isSelf && !entry.isBot
					? entry.index
					: found
			), null )
			: transcriptEntries.reduce( ( found, entry ) => (
				!entry.isSelf && !entry.isBot ? entry.index : found
			), null )

		const replyTarget = focusIndex != null
			? discordMessages[focusIndex] ?? null
			: null

		// Two cheap guards that make silence look deliberate rather than slow.
		// Each one leaves the conversation alone instead of posting something
		// that would read as redundant or over-eager.
		if( focusIndex != null ){
			if( LLMao.hasCompetingReply( transcriptEntries, focusIndex, { window: COMPETING_REPLY_WINDOW } ) ){
				console.log( `[AI][${channel.id}] Someone already answered the focus message; staying quiet.` )
				return
			}

			const trailingSelf = LLMao.countTrailingSelfMessages( transcriptEntries )

			if( trailingSelf >= MAX_CONSECUTIVE_SELF_MESSAGES ){
				console.log( `[AI][${channel.id}] Already sent ${trailingSelf} messages in a row; letting someone else talk.` )
				return
			}
		}

		// A reaction is the whole response: no generation, no typing indicator.
		let reactionFailed = false

		if( decision.responseMode === 'react' ){
			const emoji = this.resolveReactionEmoji( decision )

			if( emoji && replyTarget?.react ){
				try {
					await replyTarget.react( emoji )
					console.log( `[AI][${channel.id}] Reacted with ${emoji}.` )
					return
				} catch( error ){
					reactionFailed = true
					console.warn( `[AI][${channel.id}] Reaction failed; falling back to text:`, error )
				}
			} else {
				reactionFailed = true
				console.warn( `[AI][${channel.id}] Nothing to react to; falling back to text.` )
			}
		}

		// The judge asked for a reaction, so its goal and guidance describe one.
		// Asking the model for words while quoting "react, don't reply" confuses
		// it into emitting nothing, so the goal is restated in words here.
		const conversationGoal = reactionFailed
			? 'Say in a few words what the reaction could not.'
			: decision.conversationGoal
		const responseGuidance = reactionFailed
			? `Reply briefly to the room in a ${decision.vibe} way; do not mention the reaction.`
			: decision.responseGuidance

		const task = [
			`What this conversation is doing: ${conversationGoal}`,
			`Where it currently stands: ${decision.conversationState}`,
			`Who is involved: ${keyParticipants}`,
			`Tone: ${decision.vibe} — ${responseGuidance}`,
			'Say something natural to the room. Do not narrate the transcript, restate the analysis, or greet everyone.',
		].join( '\n' )

		const chatMessages = LLMao.composeConversationPrompt({
			entries: transcriptEntries,
			focusIndex,
			systemPrompt: this.systemPrompt,
			task,
			styleProfile,
			// What is known about the people here, and what happened in this
			// channel before the window — both were accepted but never supplied.
			memoryContext: LLMao.formatMemoryContext( speakerLabels, transcriptEntries ),
			earlierContext: LLMao.getChannelMemory( channel.id ).summary,
		})

		let lastTypingPromise = channel.sendTyping().catch( () => {} )
		let nextTyping = Date.now() + 2e3

		const response = await LLMao.chat({
			model,
			messages: chatMessages,
			stream: true,
			think: 'high',
		})

		let responseText = ''
		for await ( const part of response ){
			if( !checkActive() ){
				response.abort()
				return
			}

			if( nextTyping < Date.now() ){
				nextTyping = Date.now() + 2e3
				lastTypingPromise = channel.sendTyping().catch( () => {} )
			}

			if( part.message.content ){
				responseText += part.message.content
				process.stdout.write( part.message.content )
			}
		}
		console.log( `\n[AI][${channel.id}] Final model output:`, responseText )

		await lastTypingPromise

		if( !checkActive() )
			return

		const cleaned = LLMao.stripTranscriptFurniture( responseText )

		// A model that emits only a stray glyph or nothing at all has nothing
		// to say; posting "..." would read worse than staying quiet.
		if( !/[\p{L}\p{N}]/u.test( cleaned ) ){
			console.warn( `[AI][${channel.id}] Empty or garbled output; not sending anything.` )
			return
		}

		const chunks = splitMessageMarkdown( cleaned )

		for( const [index, chunk] of chunks.entries() ){
			const msg = await ( index === 0 && replyTarget
				? replyTarget.reply( chunk )
				: channel.send( chunk )
			)
			this.markAsAIResponse( msg )
		}

		// The reply is out, so the background work starts now. Deliberately not
		// awaited: a slow model must not delay the next message. The catch is
		// required, because a rejected promise nobody handles would take the
		// process down.
		this.runBackgroundJobs({
			channel,
			entries: transcriptEntries,
			speakerLabels,
			focusIndex,
			historyEntries: LLMao.buildTranscript( historyMessages || discordMessages, speakerLabels ),
			model,
		}).catch( error => {
			console.warn( `[AI][${channel.id}] Background jobs failed:`, error )
		})
	}

	/**
	 * Fires the memory writer and the channel summarizer without awaiting
	 * them. Both are best-effort: they log their own failures and never throw
	 * into the reply path.
	 * @param {object} params
	 * @param {import('discord.js').TextChannel} params.channel
	 * @param {object[]} params.entries - transcript from `buildTranscript`, the window
	 * @param {object[]} [params.historyEntries] - transcript of everything fetched,
	 *   for the summarizer; defaults to `entries`
	 * @param {Map<string, string>} params.speakerLabels
	 * @param {number|null} [params.focusIndex]
	 * @param {string} [params.model]
	 * @returns {Promise<void>} resolves when both jobs have settled
	 */
	async runBackgroundJobs({ channel, entries, historyEntries = null, speakerLabels, focusIndex = null, model }){
		const jobs = [
			this.writeMemory({ entries, speakerLabels, focusIndex, model, channelId: channel.id }),
			this.updateChannelSummary({
				channelId: channel.id,
				entries: historyEntries || entries,
				windowSize: entries.length,
				model,
			}),
		]

		const results = await Promise.allSettled( jobs )

		for( const result of results ){
			if( result.status === 'rejected' )
				console.warn( `[AI][${channel.id}] A background job failed:`, result.reason )
		}
	}
}

const assistant = new Assistant()
module.exports = assistant
