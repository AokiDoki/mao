// eslint-disable-next-line no-global-assign
require = global.alias( require )

const axios = require( 'axios' )
const Logger = require( '@/utils/logger' )
const { WEB_SEARCH } = require( '@/constants/ai' )

const logger = new Logger( 'ai-tools/tavily' )

const SEARCH_URL = 'https://api.tavily.com/search'
/** How long a wait may be before it is clamped: one day is already far too long. */
const MAX_WAIT_MS = 24 * 3600e3
/** A cap this small is not worth its own warning line. */
const MIN_QUERY_LENGTH = 3

/** When the next request may go out, after a 429. Module state: one process, one budget. */
let blockedUntil = 0
/** Whether the "you could add a key" line was already printed for this cooldown. */
let warnedAboutKey = false
/** The `tavily` key from tokens.yml: `null` until read, `false` when there is none. */
let cachedApiKey = null

/** Collapses any whitespace to single spaces, so a title full of newlines stays one line. */
function collapse( value ){
	return String( value ?? '' ).replace( /\s+/g, ' ' ).trim()
}

/** A hard cut with no ellipsis, for values with a fixed length limit. */
function cut( value, max ){
	return collapse( value ).slice( 0, max )
}

/**
 * The query as it is sent: collapsed, cut to MAX_QUERY on a word boundary when
 * one is late enough to keep the query meaningful, otherwise at the hard limit.
 */
function cutQuery( text ){
	if( text.length <= WEB_SEARCH.MAX_QUERY )
		return text

	const head = text.slice( 0, WEB_SEARCH.MAX_QUERY )
	const lastSpace = head.lastIndexOf( ' ' )

	return lastSpace > 60 ? head.slice( 0, lastSpace ) : head
}

/**
 * The optional API key. Read once and cached, because the alias require caches
 * the parsed YAML for the life of the process (src/alias.js:19).
 * @returns {string|null}
 */
function getApiKey(){
	if( cachedApiKey !== null )
		return cachedApiKey || null

	let key = null

	try {
		const { tavily } = require( '@/tokens.yml' )
		key = typeof tavily === 'string' && tavily.trim() ? tavily.trim() : null
	} catch {
		key = null
	}

	cachedApiKey = key || false

	return key
}

/** A positive number of seconds, or `null` for anything else. */
function toMs( value ){
	const seconds = typeof value === 'string' ? Number( value ) : value

	return Number.isFinite( seconds ) && seconds > 0
		? Math.min( seconds * 1e3, MAX_WAIT_MS )
		: null
}

/**
 * Everything the catch block needs, read defensively: a network error has no
 * response at all, and a 429 carries its delay in the body here, not in a header.
 * @param {unknown} error
 * @returns {{ status?: number, code?: string, waitMs: number|null }}
 */
function readError( error ){
	const response = error?.response
	const data = response?.data
	const header = response?.headers?.['retry-after']
	const headerDate = typeof header === 'string' && !Number.isFinite( Number( header ) )
		? Date.parse( header )
		: NaN

	return {
		status: typeof response?.status === 'number' ? response.status : undefined,
		code: data?.error?.code ?? data?.detail?.error ?? data?.code ?? data?.detail ?? undefined,
		waitMs: toMs( data?.retry_after_seconds )
			?? toMs( header )
			?? ( Number.isFinite( headerDate ) ? Math.min( Math.max( headerDate - Date.now(), 0 ), MAX_WAIT_MS ) : null ),
	}
}

/** The rows Tavily returned, mapped and deduplicated, or `null` when the body has none. */
function mapResults( data, limit ){
	if( !Array.isArray( data?.results ) )
		return null

	const seen = new Set()
	const results = []

	for( const row of data.results ){
		if( typeof row?.url !== 'string' )
			continue

		const url = collapse( row.url )

		// A URL too long for the Sources block would be cut into a broken link
		// there, so it is dropped here instead (S3).
		if( !url.startsWith( 'http' ) || url.length > WEB_SEARCH.MAX_URL || seen.has( url ) )
			continue

		seen.add( url )
		results.push({
			title: cut( row.title, WEB_SEARCH.MAX_TITLE ),
			url,
			content: cut( row.content, WEB_SEARCH.MAX_SNIPPET ),
		})

		if( results.length >= limit )
			break
	}

	return results
}

module.exports = {
	name: 'webSearch',
	description: 'Search the live web with Tavily and return ranked results.',
	/**
	 * Searches the web for one query. Never throws: every failure comes back as
	 * `available: false` with a fixed reason code (S1).
	 * @param {unknown} query
	 * @param {{ maxResults?: number, timeout?: number }} [options]
	 * @returns {Promise<object>}
	 */
	async run( query, { maxResults = WEB_SEARCH.MAX_RESULTS, timeout = WEB_SEARCH.TIMEOUT_MS } = {} ){
		if( typeof query !== 'string' )
			return { available: false, query: '', reason: 'no_query' }

		const text = cutQuery( collapse( query ) )

		if( text.length < MIN_QUERY_LENGTH )
			return { available: false, query: text, reason: 'no_query' }

		const limit = Math.min( maxResults, WEB_SEARCH.MAX_RESULTS )
		const ms = Math.min( timeout, WEB_SEARCH.TIMEOUT_MS )

		if( Date.now() < blockedUntil ){
			if( !warnedAboutKey && !getApiKey() ){
				warnedAboutKey = true
				logger.warn( 'Web search is cooling down; a tavily key in tokens.yml would use the account quota instead.' )
			}

			return { available: false, query: text, reason: 'rate_limited', skipped: true }
		}

		const key = getApiKey()

		const headers = {
			'Content-Type': 'application/json',
			'X-Tavily-Access-Mode': 'keyless',
		}
		if( key )
			headers.Authorization = `Bearer ${key}`

		let data

		try {
			const response = await axios.post( SEARCH_URL, {
				query: text,
				max_results: limit,
				search_depth: 'basic',
				include_answer: false,
			}, { headers, timeout: ms })

			data = response?.data
		} catch( error ){
			const { status, code, waitMs } = readError( error )

			if( status === 429 ){
				blockedUntil = Date.now() + ( waitMs ?? WEB_SEARCH.COOLDOWN_MS )
				warnedAboutKey = false
				logger.warn( 'Rate limited', { status, code, waitMs } )

				return { available: false, query: text, reason: 'rate_limited', status }
			}

			if( status === 401 || status === 432 || status === 433 ){
				logger.warn( 'Search key refused', { status, code } )

				return { available: false, query: text, reason: 'unauthorized', status }
			}

			logger.warn( 'Search failed', { status, code, message: error.message } )

			return { available: false, query: text, reason: 'error', status }
		}

		const results = mapResults( data, limit )

		if( !results )
			return { available: false, query: text, reason: 'error' }

		if( !results.length )
			return { available: false, query: text, reason: 'empty' }

		logger.log( 'Searched', { queryLength: text.length, results: results.length } )

		return { available: true, query: text, results }
	},
}
