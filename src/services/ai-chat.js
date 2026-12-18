// eslint-disable-next-line no-global-assign
require = global.alias( require )

/** @type {import('@/libs/service-manager').Inclusion} */
module.exports = {
	id: 'ai',
	name: 'AI',
	init({ sb }){
		const client = require( '@/instances/client' )
		const bakadb = require( '@/instances/bakadb' )
		const assistant = require( '@/instances/assistant' )

		const LLMao = require( '@/libs/llmao' )
		const SegmentedTTLMap = require( '@/libs/SegmentedTTLMap' )
		const BakaCache = require( '@/libs/bakadb/cache' )

		const BUSY_TIME_BUFFER = 60e3
		const MESSAGE_HANDLER_PRIORITIES = require( '@/constants/message-handler-priorities' )
		const {
			GENERAL_EVALUATION_DELAY,
			PING_EVALUATION_DELAY,
			WATCH_DURATION,
			DB_PATH,
		} = require( '@/constants/ai' )
		// The window the model reads. Anything fetched beyond it is older context
		// that the summarizer compresses, so a fetch of just the window would
		// leave the summary with nothing to do and old context silently dropped.
		const CONTEXT_WINDOW = 30
		const HISTORY_FETCH_LIMIT = 100
		const ADDRESSING_WINDOW = 3

		let isEnabled = false
		/** @type {SegmentedTTLMap} */
		let channelQueue = null
		/** @type {BakaCache} */
		let watchChannelCache = null
		/** @type {Map<import('discord.js').TextChannel, number>} */
		let busyTimestampsMap = null
		/** The last provider fault warned about, so a broken entry is logged once. */
		let lastProviderFault = null

		/**
		 * Warn about a provider fault once in a row. A channel evaluates on every
		 * message, so without this a misconfigured provider would write the same
		 * line all day. A successful show() clears the slot, so a fault that comes
		 * back after a fix is warned about again.
		 * @param {Error & { code?: string, providerKey?: string }} error
		 */
		function logProviderFault( error ){
			const code = error?.name === 'ProviderConfigError' ? error.code : 'request_failed'
			const providerKey = error?.providerKey || LLMao.getCurrentProviderKey()
			const fault = `${providerKey}/${code}`

			if( fault === lastProviderFault )
				return

			lastProviderFault = fault
			console.warn( code === 'request_failed'
				? `[AI] AI chat is paused after a failed request: ${error.message || error}`
				: `[AI] AI chat is off until the provider is fixed: ${error.message || error}` )
		}

		sb.onEnabled( () => {
			isEnabled = true
			watchChannelCache = new BakaCache( bakadb, DB_PATH.WATCHED_CHANNELS )
			channelQueue = new SegmentedTTLMap({
				onExpire: ( channelId, entry ) => {
					if( !entry?.channel )
						return

					const busyUntil = busyTimestampsMap.get( entry.channel )

					if( busyUntil && busyUntil > Date.now() ){
						channelQueue.scheduleFor( channelId, busyUntil )
						return
					}

					evaluateChannel( entry.channel, entry.hasBeenPinged ).catch( error => {
						console.error( `[AI] Channel ${channelId} evaluation failed:`, error )
					})
				},
			})
			busyTimestampsMap = new Map()
		})

		sb.onDisabled( () => {
			isEnabled = false
			watchChannelCache?.destroy()
			watchChannelCache = null
			channelQueue?.destroy()
			channelQueue = null
			busyTimestampsMap = null
		})

		async function evaluateChannel( channel, hasBeenPinged ){
			busyTimestampsMap.set( channel, Date.now() + BUSY_TIME_BUFFER )

			await _evaluateChannel( channel, hasBeenPinged )
				.finally( () => {
					busyTimestampsMap.delete( channel )

					const delay = hasBeenPinged ? PING_EVALUATION_DELAY : GENERAL_EVALUATION_DELAY

					channelQueue.resetTTL( channel.id, delay )
				})
		}

		async function _evaluateChannel( channel ){
			if( !isEnabled || !channel?.messages?.fetch )
				return

			const fetchedMessages = await channel.messages.fetch({ limit: HISTORY_FETCH_LIMIT })
			if( !isEnabled )
				return

			const allMessages = [...fetchedMessages.values()]
				.filter( message => !message.deleted )
				.sort( ( a, b ) => a.createdTimestamp - b.createdTimestamp )

			// The judge and the responder only see the window; the extra history
			// above it exists for the channel summary.
			const discordMessages = allMessages.slice( -CONTEXT_WINDOW )

			const latestUserMessage = [...discordMessages]
				.reverse()
				.find( message => !message.author.bot && message.author.id !== client.user.id )

			if( !latestUserMessage )
				return

			// The default model is the provider's own now, on either engine; a
			// missing one raises no_model through the same catch as any fault.
			let model
			const modelData = await ( async () => {
				const key = LLMao.getCurrentProviderKey()
				model = LLMao.getDefaultModel( key )
				return LLMao.show({ model })
			} )().catch( error => {
				logProviderFault( error )
				return false
			})

			if( modelData )
				lastProviderFault = null

			if( !modelData || !isEnabled )
				return

			// Speaker labels are built once from the full fetch and passed down,
			// so the judge, the responder and the summarizer always agree on who
			// speaker_N is — including for messages older than the window.
			const speakerLabels = LLMao.buildSpeakerLabels( allMessages )

			const { chatLog, focusIndex, focusIsBareEmoji } = assistant.buildAnalysisTranscript( discordMessages, speakerLabels )

			// Only the most recent messages count as addressing the assistant,
			// so an old ping does not bias every later evaluation.
			const recentMessages = discordMessages.slice( -ADDRESSING_WINDOW )

			const assistantMessageIds = new Set( discordMessages
				.filter( message => message.author.id === client.user.id )
				.map( message => message.id ) )
			const explicitlyAddressed = recentMessages.some( message =>
				message.mentions.has( client.user ) || assistantMessageIds.has( message.reference?.messageId ) )

			const decision = await assistant.evaluateIntervention({
				chatLog,
				focusIndex,
				focusIsBareEmoji,
				explicitlyAddressed,
				model,
				channelId: channel.id,
			})

			if( !decision )
				return

			if( !decision.shouldRespond && !decision.shouldWatch ){
				console.log( `[AI][${channel.id}] Intervention judge determined the topic moved on; stopping watch.` )
				watchChannelCache?.delete( channel.id )
			}

			if( !decision.shouldRespond || !isEnabled )
				return

			await assistant.respond({
				channel,
				decision,
				speakerLabels,
				discordMessages,
				// Older messages, so the summarizer can fold in what the window
				// no longer holds.
				historyMessages: allMessages,
				checkActive: () => isEnabled,
				model,
			})
		}

		// Returned so callers (and tests) can await the whole evaluation.
		sb.api( 'eval', ( channel ) => evaluateChannel( channel ) )

		sb.onMessage( MESSAGE_HANDLER_PRIORITIES.AI, async msg => {
			if( msg.author.id === client.user.id )
				return

			if( !isEnabled || !channelQueue )
				return

			const isDirectMention = msg.mentions.has( client.user )
			const hasBeenPinged = isDirectMention || assistant.isAIResponse( await msg.getReferencedMessage() )
			const channelId = msg.channel.id

			if( hasBeenPinged ){
				watchChannelCache?.set( channelId, true, WATCH_DURATION )
			}

			const isWatched = Boolean( watchChannelCache?.has( channelId ) )
			if( !hasBeenPinged && !isWatched ) return

			const entry = channelQueue.get( channelId )

			if( entry && entry.hasBeenPinged ) return
			if( entry && !entry.hasBeenPinged && hasBeenPinged ) return

			const delay = hasBeenPinged ? PING_EVALUATION_DELAY : GENERAL_EVALUATION_DELAY

			console.log( `[AI] Scheduling evaluation for #${msg.channel.name} channel in ${delay}ms (explicitly addressed: ${hasBeenPinged})` )

			channelQueue.set( channelId, {
				channel: msg.channel,
				hasBeenPinged,
			}, delay )

			return true
		})
	},
}
