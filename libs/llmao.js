// eslint-disable-next-line no-global-assign
require = global.alias( require )

const fs = require( 'fs' )
const path = require( 'path' )
const YAML = require( 'yaml' )
const { Ollama } = require( 'ollama' )
const { DB_PATH } = require( '@/constants/ai' )
const bakadb = require( '@/instances/bakadb' )
const formatBytes = require( '@/utils/formatBytes' )

const PROVIDERS_FILE_PATH = path.resolve( __dirname, '../../ollama-providers.yml' )

const DEFAULT_OPTIONS = {
	stop: ["<|eot_id|>", "<|im_end|>"],
	repeat_penalty: 1.05,
	frequency_penalty: 0.0,
	temperature: 0.7,
	top_p: 0.9,
	num_predict: 8192,
	num_ctx: 1024 * 16,
}

class LLMao {
	constructor(){
		/** @type {Record<string, Ollama>} */
		this.clients = {}
		/** @type {Record<string, { name: string, host: string }>} */
		this.providers = {}
		this.loadProviders()
	}

	loadProviders(){
		if( !fs.existsSync( PROVIDERS_FILE_PATH ) ){
			const defaultConfig = {
				default: {
					name: 'Local Ollama',
					host: 'http://localhost:11434',
				},
			}
			fs.writeFileSync( PROVIDERS_FILE_PATH, YAML.stringify( defaultConfig ), 'utf8' )
			this.providers = defaultConfig
		} else {
			try {
				const content = fs.readFileSync( PROVIDERS_FILE_PATH, 'utf8' )
				this.providers = YAML.parse( content ) || {}
			} catch( err ){
				console.error( '[LLMao] Error reading ollama-providers.yml:', err )
				this.providers = {
					default: {
						name: 'Local Ollama',
						host: 'http://localhost:11434',
					},
				}
			}
		}
	}

	getProviders(){
		this.loadProviders()
		return this.providers
	}

	getProvider( key ){
		const providers = this.getProviders()
		return providers[key] || null
	}

	getCurrentProviderKey(){
		const providers = this.getProviders()
		const savedKey = bakadb.get( DB_PATH.PROVIDER ) || bakadb.get( 'llmao/provider' )

		if( savedKey && providers[savedKey] )
			return savedKey

		const keys = Object.keys( providers )
		return keys.includes( 'default' ) ? 'default' : ( keys[0] || 'default' )
	}

	getCurrentProvider(){
		const key = this.getCurrentProviderKey()
		return this.getProvider( key ) || { name: 'Default', host: 'http://localhost:11434' }
	}

	setProvider( key ){
		const providers = this.getProviders()

		if( !providers[key] )
			throw new Error( `Provider "${key}" does not exist in ollama-providers.yml` )

		bakadb.set( 'ai', 'provider', key )
		bakadb.save()

		return providers[key]
	}

	getClient( providerKey ){
		const key = providerKey || this.getCurrentProviderKey()

		if( !this.clients[key] ){
			const provider = this.getProvider( key )
			const host = provider ? provider.host : 'http://localhost:11434'
			this.clients[key] = new Ollama({ host })
		}

		return this.clients[key]
	}

	// --- Persisted Settings ---

	getDefaultModel(){
		return bakadb.get( DB_PATH.DEFAULT_MODEL ) || 'llama3.2:3b'
	}

	setDefaultModel( model ){
		bakadb.set( 'ai', 'defaultModel', model )
		bakadb.save()
		return model
	}

	getSystemPrompt(){
		return bakadb.get( DB_PATH.SYSTEM_PROMPT )
	}

	setSystemPrompt( prompt ){
		bakadb.set( 'ai', 'systemPrompt', prompt )
		bakadb.save()
		return prompt
	}

	getOptions(){
		const customOptions = bakadb.get( DB_PATH.OPTIONS ) || {}

		console.log({ ...DEFAULT_OPTIONS, ...customOptions })

		return { ...DEFAULT_OPTIONS, ...customOptions }
	}

	setOption( optionKey, value ){
		const customOptions = bakadb.get( DB_PATH.OPTIONS ) || {}

		if( value === undefined || value === null )
			delete customOptions[optionKey]
		else
			customOptions[optionKey] = value

		bakadb.set( 'ai', 'options', customOptions )
		bakadb.save()
		return this.getOptions()
	}

	// --- Discord Messages Normalization ---

	normalizeContent( content, message ){
		if( !content )
			return ''

		const guild = message?.guild || message?.channel?.guild
		const client = message?.client

		return content
			// Member || User mentions
			.replace( /<@!?(\d+)>/gi, ( _, id ) => {
				if( id === client.user.id )
					return '@assistant'

				const member = guild?.members?.cache?.get( id )
				const user = client?.users?.cache?.get( id )
				const name = member?.displayName || user?.username || 'anon-user'
				return `@${name}`
			})
			// Channel mentions
			.replace( /<#(\d+)>/gi, ( _, id ) => {
				const channel = guild?.channels?.cache?.get( id )
				return `#${channel?.name || 'anon-channel'}`
			})
			// Custom emoji mentions
			.replace( /(<\w*:([\w_]+):(\d+)>)/gi, ( _, __, emojiName ) => {
				return `:${emojiName || 'unknown-emoji'}:`
			})
			// Role mentions
			.replace( /<@&(\d+)>/gi, ( _, id ) => {
				const role = guild?.roles?.cache?.get( id )
				return `@${role?.name || 'unknown-role'}`
			})
	}

	normalizeMessage( message ){
		const client = message.client
		const isBot = message.author.id === client.user.id
		const name = message.author.displayName || message.author.username
		const role = isBot ? 'assistant' : 'user'
		const content = this.normalizeContent( message.content, message )

		return { name, role, isBot, content, id: message.id }
	}

	formatEmbed( embed ){
		const parts = []
		if( embed.author?.name )
			parts.push( `Author: ${embed.author.name}` )
		if( embed.title )
			parts.push( `Title: ${embed.title}` )
		if( embed.description )
			parts.push( embed.description )
		if( embed.fields?.length )
			parts.push( ...embed.fields.map( field => `${field.name}: ${field.value}` ) )
		if( embed.footer?.text )
			parts.push( `Footer: ${embed.footer.text}` )
		if( embed.url )
			parts.push( `Link: ${embed.url}` )

		return parts.join( '\n' )
	}

	formatAttachment( attachment ){
		const details = [attachment.contentType, formatBytes( attachment.size, { decimals: 1, invalid: '' } )]
			.filter( Boolean )
			.join( ', ' )

		const description = attachment.description ? ` — ${attachment.description}` : ''
		return `Attached file: ${attachment.name || 'unnamed file'}${details ? ` (${details})` : ''}${description}`
	}

	formatChatLog( discordMessages ){
		const speakerLabels = new Map()
		let nextSpeakerIndex = 1

		return discordMessages.map( msg => {
			const norm = this.normalizeMessage( msg )
			let speaker = 'assistant'

			if( !norm.isBot ){
				if( !speakerLabels.has( msg.author.id ) )
					speakerLabels.set( msg.author.id, `speaker_${nextSpeakerIndex++}` )

				speaker = `${speakerLabels.get( msg.author.id )} (${norm.name})`
			} else if( msg.author.id !== msg.client?.user?.id ){
				speaker = `${norm.name} (bot)`
			}

			const contentParts = []
			if( norm.content )
				contentParts.push( norm.content )

			for( const embed of msg.embeds || [] ){
				const embedContent = this.formatEmbed( embed )
				if( embedContent )
					contentParts.push( `[Embed]\n${embedContent}` )
			}

			for( const attachment of msg.attachments?.values?.() || [] )
				contentParts.push( this.formatAttachment( attachment ) )

			return `[${speaker}]: ${contentParts.join( '\n' ) || '[No text content]'}`
		}).join( '\n\n' )
	}

	/**
	 * Composes prompt for Ollama chat with context as a standalone system message
	 * @param {object} params
	 * @param {string} [params.systemPrompt]
	 * @param {import('discord.js').Message[]} [params.discordMessages]
	 * @param {string} [params.chatLog] - Preformatted chat transcript
	 * @param {string|{content: string}} [params.userPrompt]
	 */
	composeChatPrompt({ systemPrompt, chatLog, userPrompt }){
		const messages = []

		const sysPrompt = systemPrompt != null ? systemPrompt : this.getSystemPrompt()

		if( sysPrompt ){
			messages.push({
				role: 'system',
				content: sysPrompt,
			})
		}

		if( chatLog ){
			messages.push({
				role: 'system',
				content: `[RECENT CHAT LOG CONTEXT]\n${chatLog}`,
			})
		}

		if( userPrompt ){
			const normalizedUserPrompt = typeof userPrompt === 'string' ? userPrompt : userPrompt.content

			messages.push({
				role: 'user',
				content: normalizedUserPrompt,
			})
		}

		return messages
	}

	// --- Bridge to Ollama Interaction ---

	/**
	 * @param { import('ollama').ChatRequest & { stream?: false; providerKey: string; } } params
	 * @return { Promise<import('ollama').ChatResponse> }
	 */
	async chat({ model, messages, stream, think, options, providerKey, format }){
		const ollamaClient = this.getClient( providerKey )
		model ||= this.getDefaultModel()
		options = { ...this.getOptions(), ...( options || {} ) }

		return ollamaClient.chat({
			model,
			messages,
			stream,
			think,
			format,
			options,
		})
	}

	async generate({ model, prompt, stream, options, keep_alive, providerKey }){
		const client = this.getClient( providerKey )
		const modelToUse = model || this.getDefaultModel()
		const mergedOptions = { ...this.getOptions(), ...( options || {} ) }

		return client.generate({
			model: modelToUse,
			prompt,
			stream,
			keep_alive,
			options: mergedOptions,
		})
	}

	async list( providerKey ){
		return this.getClient( providerKey ).list()
	}

	async ps( providerKey ){
		return this.getClient( providerKey ).ps()
	}

	async show({ model }, providerKey ){
		const modelToUse = model || this.getDefaultModel()
		return this.getClient( providerKey ).show({ model: modelToUse })
	}

	async pull({ model, stream }, providerKey ){
		return this.getClient( providerKey ).pull({ model, stream })
	}

	async delete({ model }, providerKey ){
		return this.getClient( providerKey ).delete({ model })
	}
}

module.exports = new LLMao()
