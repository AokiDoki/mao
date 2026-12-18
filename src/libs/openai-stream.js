// eslint-disable-next-line no-global-assign
require = global.alias( require )

const { RESPONSE_FORMAT_NAME, THINK_LEVELS } = require( '@/constants/ai' )

/** Keep role and content only: cloud endpoints reject tool roles without their ids. */
function mapMessages( messages ){
	return ( messages || [] ).map( message => ({ role: message.role, content: message.content }) )
}

/** `think` as the wire's reasoning_effort; nothing when the entry turns reasoning off. */
function toReasoningEffort( think, config ){
	if( !config.reasoning ) return undefined
	if( think === false ) return 'none'
	if( think === true ) return 'medium'
	if( THINK_LEVELS.includes( think ) ) return think
	return undefined
}

/** `format` as the wire's response_format; the entry's jsonMode can downgrade a schema. */
function toResponseFormat( format, config ){
	if( config.jsonMode === 'json_object' ) return { type: 'json_object' }
	if( format === 'json' ) return { type: 'json_object' }
	if( format && typeof format === 'object' )
		return { type: 'json_schema', json_schema: { name: RESPONSE_FORMAT_NAME, schema: format, strict: false } }
	return undefined
}

/** The finish reason in Ollama's vocabulary; `stop` when the endpoint sent none. */
function toDoneReason( finish ){
	if( finish === 'length' ) return 'length'
	if( finish === 'tool_calls' ) return 'tool_calls'
	return finish || 'stop'
}

/** A JSON string of arguments as an object; a string that is not JSON is passed through. */
function parseArguments( text ){
	try { return JSON.parse( text ) }
	catch { return text }
}

/** Tool calls in Ollama's shape: `arguments` is an object whenever it can be parsed. */
function mapToolCalls( calls ){
	if( !Array.isArray( calls ) ) return []

	return calls.map( call => ({
		function: {
			name: call?.function?.name || '',
			arguments: typeof call?.function?.arguments === 'string'
				? parseArguments( call.function.arguments )
				: ( call?.function?.arguments || {} ),
		},
	}) )
}

/** An abort is the caller ending the call, so it is passed through untouched. */
function isAbort( error ){
	return error?.name === 'AbortError' || error?.name === 'APIUserAbortError'
}

/**
 * One message shape for a failed cloud call, whether `create()` threw or the stream
 * broke mid-iteration. The cause is kept on `cause`; no header or key is in the text.
 */
function wrapRequestError( error, config ){
	if( isAbort( error ) ) return error

	const status = error?.status ? `HTTP ${error.status}: ` : ''
	const wrapped = new Error( `Provider "${config.key}" request failed: ${status}${error?.message || error}` )

	wrapped.cause = error

	return wrapped
}

/**
 * An OpenAI stream in Ollama's part shape: `{ done, message: { content, thinking,
 * tool_calls } }`, the last part carrying `done: true`, `done_reason` and the
 * reassembled tool calls. `abort()` ends the iteration instead of throwing.
 */
class OpenAIStreamAdapter {
	constructor( stream, config ){
		this.stream = stream
		this.config = config
		this.controller = new AbortController()
		this.aborted = false
		this.toolCalls = new Map()
	}

	/** Stop the stream; the iteration then ends quietly. */
	abort(){
		this.aborted = true
		this.controller.abort()
		// The SDK exposes the underlying request's controller; abort that too.
		this.stream?.controller?.abort?.()
	}

	/** Accumulate one `delta.tool_calls` entry by index. */
	collect( deltas ){
		for( const delta of deltas || [] ){
			const index = delta?.index ?? this.toolCalls.size
			const current = this.toolCalls.get( index ) || { function: { name: '', arguments: '' } }

			if( delta?.function?.name ) current.function.name = delta.function.name
			if( typeof delta?.function?.arguments === 'string' ) current.function.arguments += delta.function.arguments

			this.toolCalls.set( index, current )
		}
	}

	async *[Symbol.asyncIterator](){
		let doneReason

		try {
			for await ( const chunk of this.stream ){
				if( this.aborted ) return

				const choice = chunk?.choices?.[0]
				const delta = choice?.delta || {}

				if( choice?.finish_reason ) doneReason = choice.finish_reason
				if( Array.isArray( delta.tool_calls ) ) this.collect( delta.tool_calls )

				const content = delta.content ?? ''
				const thinking = delta.reasoning ?? ''

				if( content || thinking )
					yield { done: false, message: { content, thinking, tool_calls: [] } }
			}
		} catch( error ){
			// An abort is the caller ending the stream, not a failure to report.
			if( this.aborted || isAbort( error ) ) return
			// Same wrapper as the call itself, so a mid-stream drop reads like any
			// other failed request (T3).
			throw wrapRequestError( error, this.config )
		}

		// An aborted stream ends here: no final part, nothing to report.
		if( this.aborted ) return

		const calls = [ ...this.toolCalls.entries() ].sort( ( a, b ) => a[0] - b[0] ).map( entry => entry[1] )

		yield {
			done: true,
			done_reason: toDoneReason( doneReason ),
			message: { content: '', thinking: '', tool_calls: mapToolCalls( calls ) },
		}
	}
}

module.exports = {
	OpenAIStreamAdapter,
	mapMessages,
	toReasoningEffort,
	toResponseFormat,
	toDoneReason,
	parseArguments,
	mapToolCalls,
	wrapRequestError,
	isAbort,
}
