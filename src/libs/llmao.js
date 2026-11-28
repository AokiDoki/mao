// eslint-disable-next-line no-global-assign
require = global.alias( require )

const fs = require( 'fs' )
const path = require( 'path' )
const YAML = require( 'yaml' )
const { Ollama } = require( 'ollama' )
const { DB_PATH, MAX_FACTS_PER_USER, MAX_PINNED_FACTS_PER_USER, MAX_FACT_LENGTH, MAX_CHANNEL_SUMMARY_LENGTH } = require( '@/constants/ai' )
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

	// --- Long-Term Memory ---

	/**
	 * The facts remembered about one person.
	 * @param {string} userId
	 * @returns {string[]}
	 */
	getUserFacts( userId ){
		if( !userId )
			return []

		const record = bakadb.get( DB_PATH.MEMORY_USERS, userId )
		return Array.isArray( record?.facts ) ? record.facts : []
	}

	/**
	 * The facts a person explicitly asked to be remembered, oldest first.
	 * Stored apart from `getUserFacts` so background extraction cannot evict
	 * something someone asked for.
	 * @param {string} userId
	 * @returns {string[]}
	 */
	getPinnedFacts( userId ){
		if( !userId )
			return []

		const record = bakadb.get( DB_PATH.MEMORY_USERS, userId )
		return Array.isArray( record?.pinned ) ? record.pinned : []
	}

	/**
	 * Everything remembered about one person: what they asked to be
	 * remembered first, then what the memory writer picked up. This is what
	 * both the prompt and the memory writer treat as already known.
	 * @param {string} userId
	 * @returns {string[]}
	 */
	getAllUserFacts( userId ){
		return [...this.getPinnedFacts( userId ), ...this.getUserFacts( userId )]
	}

	/**
	 * The fact as it should be stored, or an empty string when there is
	 * nothing worth keeping.
	 * @param {string} raw
	 * @returns {string}
	 */
	normalizeFact( raw ){
		if( typeof raw !== 'string' )
			return ''

		return raw.trim().replace( /\s+/g, ' ' ).slice( 0, MAX_FACT_LENGTH )
	}

	/**
	 * Writes both fact lists of one person in a single save.
	 * @param {string} userId
	 * @param {string[]} facts
	 * @param {string[]} pinned
	 * @returns {{ facts: string[], pinned: string[] }}
	 */
	saveUserFacts( userId, facts, pinned ){
		const record = {
			facts: facts.slice( -MAX_FACTS_PER_USER ),
			pinned: pinned.slice( -MAX_PINNED_FACTS_PER_USER ),
			updatedAt: Date.now(),
		}

		bakadb.set( DB_PATH.MEMORY_USERS, userId, record )
		bakadb.save()

		return record
	}

	/**
	 * Adds facts to what is remembered about one person, dropping duplicates
	 * and the oldest entries so the list stays small enough to put in a prompt.
	 * @param {string} userId
	 * @param {string[]} facts - already trimmed, each a phrase like "is a Rust dev"
	 * @returns {string[]} the facts as stored
	 */
	addUserFacts( userId, facts ){
		if( !userId || !Array.isArray( facts ) || !facts.length )
			return this.getUserFacts( userId )

		// Deduplicated against both lists: a fact someone asked to be
		// remembered must not come back as an extracted duplicate.
		const seen = new Set( this.getAllUserFacts( userId ).map( fact => fact.toLowerCase() ) )
		const merged = [...this.getUserFacts( userId )]

		for( const raw of facts ){
			const fact = this.normalizeFact( raw )

			if( !fact || seen.has( fact.toLowerCase() ) )
				continue

			seen.add( fact.toLowerCase() )
			merged.push( fact )
		}

		return this.saveUserFacts( userId, merged, this.getPinnedFacts( userId ) ).facts
	}

	/**
	 * Replaces the extracted fact list of one person with a rewritten one,
	 * leaving the pinned facts alone. Used after a model has merged
	 * near-duplicates: the list it returns is normalised, de-duplicated
	 * against the pinned facts as well, and capped like any other write.
	 * @param {string} userId
	 * @param {string[]} facts
	 * @returns {string[]} the facts as stored
	 */
	replaceUserFacts( userId, facts ){
		if( !userId )
			return []

		const pinned = this.getPinnedFacts( userId )
		// A pinned fact is someone's explicit request, so a curated list may
		// not quietly re-add it as an extracted duplicate.
		const seen = new Set( pinned.map( fact => fact.toLowerCase() ) )
		const merged = []

		for( const raw of Array.isArray( facts ) ? facts : [] ){
			const fact = this.normalizeFact( raw )

			if( !fact || seen.has( fact.toLowerCase() ) )
				continue

			seen.add( fact.toLowerCase() )
			merged.push( fact )
		}

		return this.saveUserFacts( userId, merged, pinned ).facts
	}

	/**
	 * Stores a fact a person asked to be remembered. It is kept in the pinned
	 * list, which background extraction never evicts, and an identical fact
	 * that was extracted before is promoted rather than duplicated.
	 * @param {string} userId
	 * @param {string} fact
	 * @returns {{ stored: string|null, facts: string[] }} the stored fact, or
	 *   `null` when it was already pinned
	 */
	addPinnedFact( userId, fact ){
		if( !userId )
			return { stored: null, facts: [] }

		const normalized = this.normalizeFact( fact )

		if( !normalized )
			return { stored: null, facts: this.getPinnedFacts( userId ) }

		const pinned = this.getPinnedFacts( userId )

		if( pinned.some( entry => entry.toLowerCase() === normalized.toLowerCase() ) )
			return { stored: null, facts: pinned }

		const extracted = this.getUserFacts( userId )
			.filter( entry => entry.toLowerCase() !== normalized.toLowerCase() )

		const record = this.saveUserFacts( userId, extracted, [...pinned, normalized] )

		return { stored: normalized, facts: record.pinned }
	}

	/**
	 * Rewrites one already-pinned fact in place, keeping its position in the
	 * list. Used when a request that was stored short ("TypeScript") is asked
	 * again and can now be written as a real phrase ("prefers TypeScript"):
	 * the two are one fact, so the old wording is replaced rather than kept
	 * beside the new one forever.
	 *
	 * Nothing happens when the old wording is not pinned. When the new wording
	 * is already pinned too, the short copy is dropped and `duplicate` says so:
	 * that is a repeat request, not a new save.
	 * @param {string} userId
	 * @param {string} from - the wording currently pinned
	 * @param {string} to - the wording to store instead
	 * @returns {{ changed: boolean, duplicate: boolean, facts: string[] }}
	 */
	replacePinnedFact( userId, from, to ){
		if( !userId )
			return { changed: false, duplicate: false, facts: [] }

		const pinned = this.getPinnedFacts( userId )
		const oldKey = this.normalizeFact( from ).toLowerCase()
		const newFact = this.normalizeFact( to )

		if( !oldKey || !newFact )
			return { changed: false, duplicate: false, facts: pinned }

		const index = pinned.findIndex( entry => entry.toLowerCase() === oldKey )

		if( index === -1 )
			return { changed: false, duplicate: false, facts: pinned }

		// Already there under its new wording: drop the short copy, which is
		// the same fact and would otherwise show up twice in the prompt.
		const newKey = newFact.toLowerCase()

		if( pinned.some( ( entry, i ) => i !== index && entry.toLowerCase() === newKey ) ){
			return {
				changed: true,
				duplicate: true,
				facts: this.saveUserFacts(
					userId,
					this.getUserFacts( userId ),
					pinned.filter( ( _, i ) => i !== index ),
				).pinned,
			}
		}

		const next = [...pinned]
		next[index] = newFact

		return {
			changed: true,
			duplicate: false,
			facts: this.saveUserFacts( userId, this.getUserFacts( userId ), next ).pinned,
		}
	}

	/**
	 * Drops an already-pinned wording that a fuller one now says in full, and
	 * reports whether it did. A fact pinned before requests were phrased is a
	 * bare fragment ("TypeScript"), and a later request can arrive worded
	 * differently ("TypeScript as a preferred language") yet mean the same
	 * thing. `replacePinnedFact` only matches the wording that was asked, so
	 * without this the fragment would sit beside its phrase forever: curation
	 * never touches the pinned list.
	 *
	 * Only a fragment is dropped, never a full phrase: a pinned line with no
	 * space in it says nothing on its own, so a phrase that contains it is the
	 * same fact written properly. A phrase is never removed on a guess.
	 * @param {string} userId
	 * @param {string} fact - the full wording about to be stored or already is
	 * @returns {{ removed: boolean, facts: string[] }}
	 */
	dropSupersededPinnedFact( userId, fact ){
		if( !userId )
			return { removed: false, facts: [] }

		const pinned = this.getPinnedFacts( userId )
		const full = this.normalizeFact( fact )

		// Only a phrase can cover a fragment. When phrasing failed the fact is
		// stored as it was given, and a bare word must not drop itself.
		if( !full || !/\s/.test( full ) )
			return { removed: false, facts: pinned }

		const key = full.toLowerCase()
		// Matched as a whole word of the phrase, not as any substring: a
		// pinned "art" must not be dropped because a later fact mentions
		// "martial arts". Surrounding punctuation is trimmed so "TypeScript."
		// still counts as the word TypeScript.
		const trimToken = token => token.replace( /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '' )
		const words = key.split( /\s+/ ).map( trimToken ).filter( Boolean )
		// The fragment has to be what the phrase is about, near its start
		// ("prefers TypeScript"), never an aside further along ("prefers
		// TypeScript over Kotlin"): deleting a fact someone asked for on a
		// passing mention is not a tidy-up.
		const subjectWords = new Set( words.slice( 0, 3 ) )
		// The last match, so the most recent request goes. Only a real word
		// counts as the fragment this exists for, and only a single word.
		const index = pinned.reduce( ( found, entry, i ) => {
			const candidate = trimToken( entry.toLowerCase() )

			return candidate.length >= 3 && !/\s/.test( candidate ) && subjectWords.has( candidate )
				? i
				: found
		}, -1 )

		if( index === -1 )
			return { removed: false, facts: pinned }

		const next = this.saveUserFacts(
			userId,
			this.getUserFacts( userId ),
			pinned.filter( ( _, i ) => i !== index ),
		)

		return { removed: true, facts: next.pinned }
	}

	/**
	 * Everything remembered about the people in a transcript, as prompt text:
	 * one line per speaker, using the same labels the model already sees.
	 * Facts someone asked to be remembered come first in each line, so they
	 * survive a prompt that is cut short.
	 * @param {Map<string, string>} speakerLabels - authorId -> speaker label
	 * @param {object[]} [entries] - from `buildTranscript`, to name only people present
	 * @returns {string} empty when nothing is remembered
	 */
	formatMemoryContext( speakerLabels, entries = [] ){
		const present = new Set( entries.map( entry => entry.authorId ) )
		const lines = []

		for( const [userId, label] of speakerLabels ){
			// Only people in this conversation: remembering someone who is not
			// here would waste prompt space and invite the model to bring them up.
			if( present.size && !present.has( userId ) )
				continue

			const facts = this.getAllUserFacts( userId )

			if( !facts.length )
				continue

			lines.push( `${label}: ${facts.join( '; ' )}` )
		}

		return lines.join( '\n' )
	}

	/**
	 * The rolling summary of what was said in a channel before the window.
	 * @param {string} channelId
	 * @returns {{ summary: string, throughId: string|null, throughTimestamp: number|null }}
	 */
	getChannelMemory( channelId ){
		const record = channelId ? bakadb.get( DB_PATH.MEMORY_CHANNELS, channelId ) : null

		return {
			summary: typeof record?.summary === 'string' ? record.summary : '',
			throughId: record?.throughId ?? null,
			throughTimestamp: record?.throughTimestamp ?? null,
		}
	}

	/**
	 * Stores a channel's rolling summary, remembering which message it reached
	 * so the next pass summarizes only what is newer than that.
	 * @param {string} channelId
	 * @param {string} summary
	 * @param {{ throughId?: string|null, throughTimestamp?: number|null }} [through]
	 */
	setChannelMemory( channelId, summary, through = {} ){
		if( !channelId )
			return

		bakadb.set( DB_PATH.MEMORY_CHANNELS, channelId, {
			summary: String( summary || '' ).slice( 0, MAX_CHANNEL_SUMMARY_LENGTH ),
			throughId: through.throughId ?? null,
			throughTimestamp: through.throughTimestamp ?? null,
			updatedAt: Date.now(),
		})
		bakadb.save()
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
		const selfId = message.client?.user?.id
		const isSelf = message.author.id === selfId
		const name = message.author.displayName || message.author.username

		return {
			name,
			role: isSelf ? 'assistant' : 'user',
			isSelf,
			isBot: Boolean( message.author.bot ),
			content: this.normalizeContent( message.content, message ),
			id: message.id,
			createdTimestamp: message.createdTimestamp,
			replyToId: message.reference?.messageId ?? null,
		}
	}

	/**
	 * Everything a message says, as text: its content, embeds and attachments.
	 * @param {import('discord.js').Message} message
	 * @param {string} [content] - already-normalized content, to avoid redoing the work
	 * @returns {string}
	 */
	describeMessage( message, content = this.normalizeContent( message.content, message ) ){
		const parts = []

		if( content )
			parts.push( content )

		for( const embed of message.embeds || [] ){
			const embedContent = this.formatEmbed( embed )

			if( embedContent )
				parts.push( `[Embed]\n${embedContent}` )
		}

		for( const attachment of message.attachments?.values?.() || [] )
			parts.push( this.formatAttachment( attachment ) )

		return parts.join( '\n' ) || '[No text content]'
	}

	/** @param {number} timestamp */
	formatTimestamp( timestamp ){
		const date = new Date( timestamp )
		const pad = value => String( value ).padStart( 2, '0' )

		return `${pad( date.getHours() )}:${pad( date.getMinutes() )}:${pad( date.getSeconds() )}`
	}

	/**
	 * A date the model can orient by: `Sun 22 Nov 2026`. Included alongside the
	 * clock time because a bare `23:41` says nothing about whether it was
	 * tonight or last week, and chat logs often span days.
	 * @param {number} timestamp
	 */
	formatDate( timestamp ){
		const date = new Date( timestamp )
		const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
		const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

		return `${days[date.getDay()]} ${date.getDate()} ${months[date.getMonth()]} ${date.getFullYear()}`
	}

	/**
	 * Stable `speaker_N` labels for every human author in the transcript.
	 * Other bots get no label, so a label always points at a person.
	 * @param {import('discord.js').Message[]} discordMessages
	 * @returns {Map<string, string>} authorId -> speaker label
	 */
	buildSpeakerLabels( discordMessages ){
		const labels = new Map()

		for( const message of discordMessages ){
			if( message.author.bot || labels.has( message.author.id ) )
				continue

			labels.set( message.author.id, `speaker_${labels.size + 1}` )
		}

		return labels
	}

	/**
	 * Turns Discord messages into ordered transcript entries, with reply links
	 * resolved to transcript indexes. Each entry carries `content` (text plus
	 * embed and attachment blocks, for the transcript) and `text` (the author's
	 * own words only, for style metrics).
	 * @param {import('discord.js').Message[]} discordMessages
	 * @param {Map<string, string>} [speakerLabels]
	 * @returns {object[]}
	 */
	buildTranscript( discordMessages, speakerLabels = new Map() ){
		const entries = []
		const indexById = new Map()

		for( const message of discordMessages ){
			const norm = this.normalizeMessage( message )

			indexById.set( message.id, entries.length )

			entries.push({
				index: entries.length,
				id: message.id,
				authorId: message.author.id,
				role: norm.role,
				isSelf: norm.isSelf,
				isBot: norm.isBot,
				name: norm.name,
				speaker: speakerLabels.get( message.author.id ) ?? null,
				createdTimestamp: norm.createdTimestamp,
				replyToId: norm.replyToId,
				replyToIndex: null,
				content: this.describeMessage( message, norm.content ),
				// The author's own words only, without embed/attachment blocks,
				// so style metrics are not skewed by machine-generated text.
				text: norm.content,
			})
		}

		for( const entry of entries ){
			if( entry.replyToId )
				entry.replyToIndex = indexById.get( entry.replyToId ) ?? null
		}

		return entries
	}

	/**
	 * One transcript line: `[7] 21:04:12 speaker_1 (aoki) → [5]: text`
	 * @param {object} entry
	 * @param {number|null} [focusIndex] - the entry under discussion, marked with `>>>`
	 * @param {{ decorateSelf?: boolean, referenceTimestamp?: number }} [options] -
	 *   `decorateSelf: false` renders the assistant's own turns as bare text, so the
	 *   model does not learn to imitate the prefix; `referenceTimestamp` adds the
	 *   date to any line from a different day than that moment
	 */
	formatTranscriptLine( entry, focusIndex = null, options = {} ){
		const decorateSelf = options.decorateSelf ?? true
		const marker = entry.index === focusIndex ? '>>> ' : ''

		// The assistant's own words are rendered exactly as they were sent.
		// Anything else teaches the model to copy transcript furniture into replies.
		// The focus line keeps its marker even when it is the assistant's own.
		if( entry.isSelf && !decorateSelf && entry.index !== focusIndex )
			return entry.content

		const stamp = this.formatEntryTimestamp( entry.createdTimestamp, options.referenceTimestamp )

		const author = entry.isSelf
			? 'assistant (mao)'
			: entry.isBot
				? `${entry.name} (bot)`
				: `${entry.speaker} (${entry.name})`

		const reply = entry.replyToIndex != null ? ` → [${entry.replyToIndex}]` : ''

		return `${marker}[${entry.index}] ${stamp} ${author}${reply}: ${entry.content}`
	}

	/**
	 * `21:04:12` for same-day lines, `Sun 22 Nov 21:04:12` when the line is from
	 * another day than the reference. Keeps every line short while making a
	 * multi-day log readable.
	 * @param {number} timestamp
	 * @param {number} [referenceTimestamp]
	 */
	formatEntryTimestamp( timestamp, referenceTimestamp ){
		const time = this.formatTimestamp( timestamp )

		if( !referenceTimestamp )
			return time

		const sameDay = new Date( timestamp ).toDateString() === new Date( referenceTimestamp ).toDateString()

		return sameDay ? time : `${this.formatDate( timestamp )} ${time}`
	}

	/**
	 * The whole transcript as text, for the analysis stages.
	 * @param {object[]} entries
	 * @param {{ focusIndex?: number|null, decorateSelf?: boolean, referenceTimestamp?: number }} [options]
	 */
	formatTranscript( entries, options = {} ){
		const focusIndex = options.focusIndex ?? null
		const referenceTimestamp = options.referenceTimestamp
			?? ( focusIndex != null ? entries[focusIndex]?.createdTimestamp : entries.at( -1 )?.createdTimestamp )

		return entries
			.map( entry => this.formatTranscriptLine( entry, focusIndex, { ...options, referenceTimestamp } ) )
			.join( '\n' )
	}

	/**
	 * Emoji in a normalized message: unicode pictographs plus the `:name:` form
	 * that `normalizeContent` produces for custom server emoji.
	 * @param {string} content
	 * @returns {number}
	 */
	countEmojis( content ){
		const unicode = content.match( /\p{Extended_Pictographic}/gu )?.length ?? 0
		// Custom emoji, as `normalizeContent` renders them. Must start with a
		// letter, so `11:44:42` is not counted as an emoji.
		const custom = content.match( /:[a-z][a-z0-9_+-]*:/gi )?.length ?? 0

		return unicode + custom
	}

	/**
	 * One line describing how the humans in this channel actually type, worked
	 * out from the transcript with no model call. Form only — length, casing,
	 * punctuation, emoji, reply habits — so it never argues with the persona or
	 * the judge's tone choice. Bots and the assistant's own turns are excluded:
	 * the point is how *they* type, not what Mao already sounds like.
	 *
	 * @param {object[]} entries - from `buildTranscript`
	 * @param {{ minSample?: number, maxLength?: number }} [options]
	 * @returns {string} empty when there are too few messages to mean anything
	 */
	buildStyleProfile( entries, options = {} ){
		const minSample = options.minSample ?? 8
		const maxLength = options.maxLength ?? 200

		// `entry.text` is the author's own words; embed and attachment blocks are
		// excluded because they are machine-generated and would skew the metrics.
		const humanEntries = entries
			.filter( entry => !entry.isSelf && !entry.isBot )
			.map( entry => ({ entry, text: ( entry.text ?? '' ).replace( /\s+/g, ' ' ).trim() }) )
			.filter( ( { text } ) => text )

		if( humanEntries.length < minSample )
			return ''

		const messages = humanEntries.map( ( { text } ) => text )
		const wordCounts = messages.map( content => content.split( ' ' ).filter( Boolean ).length )
		const avgWords = wordCounts.reduce( ( sum, count ) => sum + count, 0 ) / messages.length

		const share = predicate => messages.filter( predicate ).length / messages.length

		const noTerminalPunct = share( content => !/[.!?…]["')\]]*$/.test( content.trim() ) )

		// Only messages that actually open with a letter can say anything about
		// casing; ones opening with an emoji or digit are left out of the share.
		const letterStarts = messages
			.map( content => content.trim() )
			.filter( content => /^[a-zа-яё]/i.test( content ) )
		const lowercaseStart = letterStarts.length
			? letterStarts.filter( content => content[0] === content[0].toLowerCase() ).length / letterStarts.length
			: null

		const emojiPerMessage = messages
			.reduce( ( sum, content ) => sum + this.countEmojis( content ), 0 ) / messages.length
		const replies = humanEntries.filter( ( { entry } ) => entry.replyToIndex != null ).length / humanEntries.length

		const clauses = []

		if( avgWords < 8 )
			clauses.push( `short messages (~${Math.round( avgWords )} words)` )
		else if( avgWords < 20 )
			clauses.push( `medium-length messages (~${Math.round( avgWords )} words)` )
		else
			clauses.push( `long messages (~${Math.round( avgWords )} words)` )

		if( lowercaseStart != null && lowercaseStart >= 0.75 )
			clauses.push( 'mostly lowercase' )
		else if( lowercaseStart != null && lowercaseStart <= 0.2 )
			clauses.push( 'normal capitalisation' )

		if( noTerminalPunct >= 0.7 )
			clauses.push( 'usually no trailing punctuation' )
		else if( noTerminalPunct <= 0.2 )
			clauses.push( 'properly punctuated' )

		if( emojiPerMessage >= 0.75 )
			clauses.push( 'emoji-heavy' )
		else if( emojiPerMessage >= 0.2 )
			clauses.push( 'some emoji' )
		else
			clauses.push( 'no emoji' )

		// Descriptive, not prescriptive: the responder always posts as a Discord
		// reply to the focus message, so this must not read as "don't reply".
		if( replies >= 0.35 )
			clauses.push( 'people here use Discord replies a lot' )
		else if( replies <= 0.05 )
			clauses.push( 'people here rarely use Discord replies' )

		const suffix = ' Match this register.'
		let profile = ''

		for( const clause of clauses ){
			const candidate = profile ? `${profile}, ${clause}` : clause

			if( `${candidate}.${suffix}`.length > maxLength )
				break

			profile = candidate
		}

		return profile ? `${profile}.${suffix}` : ''
	}

	/**
	 * `true` when `text` says nothing but emoji and whitespace — the kind of
	 * message a person acknowledges with a reaction rather than words.
	 * @param {string} text
	 */
	isBareEmoji( text ){
		if( typeof text !== 'string' )
			return false

		const trimmed = text.trim()

		if( !trimmed )
			return false

		// Something that is only digits (a score, a time, a year) is not an
		// emoji, so require an actual pictograph, flag or custom emoji first.
		// Keycaps count too: the digits they are built from carry a U+20E3.
		if( !/\p{Extended_Pictographic}|\p{Regional_Indicator}|:[a-z][a-z0-9_+-]*:|\u20E3/iu.test( trimmed ) )
			return false

		// Strip the pieces emoji are built from, without the `v`-flag `RGI_Emoji`
		// set: pictographs, flags, skin-tone modifiers, variation selectors, ZWJ
		// and keycaps. Digits are deliberately *not* stripped, so "👍 2" is text.
		const stripped = trimmed
			.replace( /\p{Extended_Pictographic}/gu, '' )
			.replace( /\p{Regional_Indicator}/gu, '' )
			.replace( /[\u{1F3FB}-\u{1F3FF}\uFE0F\u200D]/gu, '' )
			.replace( /[0-9#*]\uFE0F?\u20E3/gu, '' )
			.replace( /:[a-z][a-z0-9_+-]*:/gi, '' )

		return stripped.trim().length === 0
	}

	/**
	 * Whether a human other than the assistant already answered `focusEntry`
	 * shortly after it was sent, which makes a reply from Mao redundant.
	 * @param {object[]} entries - from `buildTranscript`
	 * @param {number} focusIndex
	 * @param {{ window?: number }} [options]
	 * @returns {boolean}
	 */
	hasCompetingReply( entries, focusIndex, options = {} ){
		const window = options.window ?? 15e3
		const focus = entries[focusIndex]

		if( !focus )
			return false

		return entries.some( entry => (
			!entry.isSelf
			&& !entry.isBot
			&& entry.index !== focusIndex
			&& entry.replyToId === focus.id
			&& entry.createdTimestamp - focus.createdTimestamp <= window
		) )
	}

	/**
	 * How many messages the assistant sent in a row at the end of the
	 * transcript. Used to make Mao yield the floor instead of monologuing.
	 * @param {object[]} entries - from `buildTranscript`
	 * @returns {number}
	 */
	countTrailingSelfMessages( entries ){
		let count = 0

		for( let i = entries.length - 1; i >= 0; i-- ){
			if( !entries[i].isSelf )
				break

			count++
		}

		return count
	}

	/**
	 * Removes transcript furniture the model may have copied into its own
	 * reply: a leading `[29] 11:44:42 speaker_1 (aoki) → [27]:` prefix,
	 * a stray `>>>`, or a leading `assistant (mao):`.
	 * Applied to outgoing replies only; the transcript itself is untouched.
	 * @param {string} text
	 * @returns {string}
	 */
	stripTranscriptFurniture( text ){
		if( typeof text !== 'string' || !text )
			return ''

		return text
			.replace( /^\s*>>>\s*/g, '' )
			// "[29] 11:44:42 assistant (mao) → [27]: " and the dated form
			// "[29] Sat 21 Nov 23:40:00 speaker_1 (aoki) → [27]: "
			.replace( /^\s*\[\d+\]\s*(?:\w{3}\s+\d{1,2}\s+\w{3}\s+\d{4}\s+)?\d{1,2}:\d{2}(?::\d{2})?\s*[^\n:]{0,80}?:\s*/g, '' )
			// bare "[29] " or "11:44:42 assistant (mao): "
			.replace( /^\s*\[\d+\]\s*/g, '' )
			.replace( /^\s*(?:\w{3}\s+\d{1,2}\s+\w{3}\s+\d{4}\s+)?\d{1,2}:\d{2}(?::\d{2})?\s+[^\n:]{0,80}?:\s*/g, '' )
			// leading "assistant (mao): "
			.replace( /^\s*assistant\s*\(\s*mao\s*\)\s*:\s*/gi, '' )
			.trim()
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

	/**
	 * @deprecated Use `buildTranscript` + `formatTranscript`. Kept for callers
	 * that only need the flat text and build their own speaker labels.
	 * @param {import('discord.js').Message[]} discordMessages
	 * @param {Map<string, string>} [speakerLabels]
	 */
	formatChatLog( discordMessages, speakerLabels = null ){
		const entries = this.buildTranscript(
			discordMessages,
			speakerLabels ?? this.buildSpeakerLabels( discordMessages ),
		)

		return this.formatTranscript( entries )
	}

	/**
	 * Renders the transcript as a real message sequence: each Discord message
	 * becomes one `user` turn (or `assistant` for Mao's own), the turn under
	 * discussion is last and marked, and the instruction to answer it is the
	 * final user message. The model reads a conversation, not a document.
	 *
	 * @param {object} params
	 * @param {object[]} params.entries - from `buildTranscript`
	 * @param {number} [params.focusIndex] - transcript index of the message to answer
	 * @param {string} [params.systemPrompt]
	 * @param {string} [params.task] - instruction appended after the transcript
	 * @param {string} [params.memoryContext]
	 * @param {string} [params.scratchpad] - per-channel running notes
	 * @param {string} [params.styleProfile] - how this channel types
	 * @param {number} [params.maxContextMessages=30] - older turns folded into `earlierContext`
	 * @param {string} [params.earlierContext] - summary of what scrolled off
	 * @returns {Array<{role: string, content: string}>}
	 */
	composeConversationPrompt({
		entries,
		focusIndex = null,
		systemPrompt,
		task,
		memoryContext = '',
		scratchpad = '',
		styleProfile = '',
		maxContextMessages = 30,
		earlierContext = '',
	}){
		const messages = []
		const sysPrompt = systemPrompt != null ? systemPrompt : this.getSystemPrompt()

		const preamble = []

		if( memoryContext )
			preamble.push( `[WHAT YOU REMEMBER]\n${memoryContext}` )

		if( earlierContext )
			preamble.push( `[EARLIER IN THIS CHANNEL]\n${earlierContext}` )

		if( scratchpad )
			preamble.push( `[WHERE THIS CONVERSATION IS AT]\n${scratchpad}` )

		if( styleProfile )
			preamble.push( `[HOW THIS CHANNEL TYPES]\n${styleProfile}` )

		if( preamble.length ){
			messages.push({
				role: 'system',
				content: `${sysPrompt ? `${sysPrompt}\n\n` : ''}${preamble.join( '\n\n' )}`,
			})
		} else if( sysPrompt ){
			messages.push({ role: 'system', content: sysPrompt })
		}

		const hasWindow = Number.isFinite( maxContextMessages ) && maxContextMessages > 0

		let usable = hasWindow ? entries.slice( -maxContextMessages ) : entries

		// The message being answered must never be sliced away.
		if( focusIndex != null && entries[focusIndex] && !usable.includes( entries[focusIndex] ) )
			usable = [...usable, entries[focusIndex]]

		const time = focusIndex != null
			? entries[focusIndex]?.createdTimestamp
			: usable.at( -1 )?.createdTimestamp

		if( time )
			messages.push({
				role: 'system',
				content: [
					`It is now ${this.formatTimestamp( time )} on ${this.formatDate( time )} in this chat.`,
					'Below is the recent conversation, oldest first. Lines you see that start with `[number] time name:` are other people\'s messages; `→ [n]` marks a reply. Your own messages appear as plain text. A line that carries a date instead of just a clock time is from an earlier day.',
					'Never write message numbers, timestamps, speaker labels or the `>>>` marker in your replies. Those are only for you to read. Write only the words you would actually send.',
				].join( ' ' ),
			})

		for( const entry of usable ){
			const isFocus = focusIndex != null && entry.index === focusIndex

			messages.push({
				role: entry.isSelf ? 'assistant' : 'user',
				// The assistant's own turns are bare text: whatever it sees on its
				// own messages is what it will reproduce in the next reply.
				content: this.formatTranscriptLine( entry, isFocus ? focusIndex : null, {
					decorateSelf: false,
					referenceTimestamp: time,
				}),
			})
		}

		const instructions = []

		if( task )
			instructions.push( task )

		if( focusIndex != null && entries[focusIndex] )
			instructions.push( `Answer the message marked with >>>.` )

		if( instructions.length )
			messages.push({ role: 'user', content: instructions.join( '\n' ) })

		return messages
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
