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
		const MESSAGE_LOG_LIMIT = 30

		let isEnabled = false
		/** @type {SegmentedTTLMap} */
		let channelQueue = null
		/** @type {BakaCache} */
		let watchChannelCache = null
		/** @type {Map<import('discord.js').TextChannel, number>} */
		let busyTimestampsMap = null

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

		async function _evaluateChannel( channel, hasBeenPinged ){
			if( !isEnabled || !channel?.messages?.fetch )
				return

			const fetchedMessages = await channel.messages.fetch({ limit: MESSAGE_LOG_LIMIT })
			if( !isEnabled )
				return

			const discordMessages = [...fetchedMessages.values()]
				.filter( message => !message.deleted )
				.sort( ( a, b ) => a.createdTimestamp - b.createdTimestamp )

			const latestUserMessage = [...discordMessages]
				.reverse()
				.find( message => !message.author.bot && message.author.id !== client.user.id )

			if( !latestUserMessage )
				return

			const model = LLMao.getDefaultModel()
			const modelData = await LLMao.show({ model }).catch( () => false )

			if( !modelData || !isEnabled )
				return

			const chatLog = LLMao.formatChatLog( discordMessages )
			const speakerLabels = new Map()

			for( const message of discordMessages ){
				if( message.author.bot || speakerLabels.has( message.author.id ) )
					continue
				speakerLabels.set( message.author.id, `speaker_${speakerLabels.size + 1}` )
			}

			const assistantMessageIds = new Set( discordMessages
				.filter( message => message.author.id === client.user.id )
				.map( message => message.id ) )
			const explicitlyAddressed = discordMessages.some( message =>
				message.mentions.has( client.user ) || assistantMessageIds.has( message.reference?.messageId ) )

			const decision = await assistant.evaluateIntervention({
				chatLog,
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
				chatLog,
				decision,
				speakerLabels,
				discordMessages,
				checkActive: () => isEnabled,
				model,
			})
		}

		sb.api( 'eval', ( channel ) => {
			evaluateChannel( channel )
		})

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
		})
	},
}
