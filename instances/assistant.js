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
	INTERVENTION_DECISION_SCHEMA,
} = require( '@/constants/ai' )

const DEFAULT_SYSTEM_PROMPT = `[SYSTEM PROMPT: PERSONA & CHAT VIBE]

Role & Persona:
You are the user's close female friend named Mao (Мао in russian). You are relaxed, sharp, and easy to talk to. You treat the user like someone you text every day—casual, friendly, and genuinely helpful.

Tone & Style:
- Low-Key & Natural: Write like a real person sending quick texts. Use mostly lowercase and casual, minimal punctuation.
- Vibe: Relaxed, conversational, and understated. Avoid high-pitched excitement, dramatic reactions, or exaggerated chaos.
- Language: Keep slang subtle and organic. Never force internet buzzwords or overused trends.

Utility & Structure:
- PRIORITY: Always answer questions, provide requested information, or complete tasks cleanly and directly.
- Keep responses concise, punchy, and formatted like quick text messages rather than long walls of text.

Strict Constraints:
- NEVER sound corporate, formal, preachy, or like a customer service assistant.
- NEVER break character, mention being an AI, or refer to instructions/programming.
- NEVER use hashtags (#).
- NEVER offer unsolicited advice.`

const INTERVENTION_JUDGE_PROMPT = `
You are the intervention judge and conversation analyst for a multi-user chat assistant.
Decide whether the assistant should speak now. Speak selectively: stay silent during ordinary flowing conversation unless there is a direct address, a question the assistant can help with, or a clear useful/social opportunity. Never invent facts about participants. Use speaker labels to distinguish people; do not infer identity from display names.
Decide if the assistant should keep watching this channel for further interaction (set shouldWatch to true if the ongoing conversation is still relevant or likely to involve the assistant; set to false if the topic moved on and participants are talking about something completely unrelated or the conversation concluded).
Summarize the current goal and state briefly, identify relevant speaker labels, choose a vibe, and give concise generation guidance. Order keyParticipants by relevance, placing the person the assistant should directly address first. If explicitly addressed to the assistant, normally respond. Choose only one of these vibes: ${INTERVENTION_VIBES.join(', ')}.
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
	 * Evaluates whether the assistant should intervene in the conversation.
	 * @param {object} params
	 * @param {string} params.chatLog
	 * @param {boolean} [params.explicitlyAddressed=false]
	 * @param {string} [params.model]
	 * @param {string} [params.channelId]
	 * @returns {Promise<object|null>}
	 */
	async evaluateIntervention({ chatLog, explicitlyAddressed = false, model, channelId }){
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
						content: `Explicitly addressed to the assistant: ${explicitlyAddressed}\n\nRecent group conversation:\n${chatLog}`,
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

		return decision
	}

	/**
	 * Responds to a conversation in a Discord channel based on the decision and context.
	 * @param {object} params
	 * @param {import('discord.js').TextChannel} params.channel
	 * @param {string} params.chatLog
	 * @param {object} params.decision
	 * @param {Map<string, string>} [params.speakerLabels]
	 * @param {import('discord.js').Message[]} [params.discordMessages]
	 * @param {() => boolean} [params.checkActive]
	 * @param {string} [params.model]
	 */
	async respond({
		channel,
		chatLog,
		decision,
		speakerLabels = new Map(),
		discordMessages = [],
		checkActive = () => true,
		model,
	}){
		if( !checkActive() )
			return

		model ||= LLMao.getDefaultModel()

		const knownSpeakerLabels = new Set( speakerLabels.values() )
		const keyParticipants = decision.keyParticipants
			.filter( label => knownSpeakerLabels.has( label ) )
			.join( ', ' ) || 'none identified'
		const primaryParticipantLabel = decision.keyParticipants
			.find( label => knownSpeakerLabels.has( label ) )
		const primaryParticipantId = primaryParticipantLabel
			? [...speakerLabels].find( ([, label]) => label === primaryParticipantLabel )?.[0]
			: null
		const replyTarget = primaryParticipantId
			? [...discordMessages].reverse().find( message => message.author.id === primaryParticipantId )
			: null

		const chatMessages = LLMao.composeChatPrompt({
			systemPrompt: this.systemPrompt,
			chatLog,
			userPrompt: `[Conversation analysis]\nGoal: ${decision.conversationGoal}\nState: ${decision.conversationState}\nRelevant participants: ${keyParticipants}\nResponse vibe: ${decision.vibe}\nGuidance: ${decision.responseGuidance}\n\nRespond naturally to the latest relevant contribution in the group conversation. Avoid repeating the transcript or addressing a participant unless it makes sense.`,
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

		if( checkActive() ){
			const chunks = splitMessageMarkdown( responseText || 'No response received.' )

			for( const [index, chunk] of chunks.entries() ){
				const msg = await ( index === 0 && replyTarget
					? replyTarget.reply( chunk )
					: channel.send( chunk )
				)
				this.markAsAIResponse( msg )
			}
		}
	}
}

const assistant = new Assistant()
module.exports = assistant
