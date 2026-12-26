// Throwaway checks for the Tavily web search tool and the reply path.
// Run from the repo root: node tests/tavily-check.js

const path = require( 'path' )
const { resolvePath } = require( '../src/alias.js' )

// Must come first: assistant loads llmao, which reads `@/index`, whose file body
// would start the bot. This harness replaces `global.alias` below, so it cannot
// rely on the stubs the other harnesses install.
require( './guard' )

// alias takes the module-local require and returns a resolver that keeps
// require's own statics (resolve, cache).
function makeAlias( originalRequire ){
	const aliased = p => {
		const target = resolvePath( p )

		if( target.endsWith( '.yml' ) || target.endsWith( '.yaml' ) ){
			const resolved = originalRequire.resolve( target )
			originalRequire.cache[resolved] ??= { exports: {} }
			return originalRequire.cache[resolved].exports
		}

		return originalRequire( target )
	}

	aliased.resolve = p => originalRequire.resolve( resolvePath( p ) )
	aliased.cache = originalRequire.cache

	return aliased
}

global.alias = originalRequire => makeAlias( originalRequire )

const root = path.resolve( __dirname, '..' )

// Loaded before the alias is replaced below, so these are plain module paths.
const CONSTANTS = path.join( root, 'src/constants/ai.js' )
const TOKENS = path.join( root, 'src/tokens.yml' )
const AXIOS = require.resolve( 'axios', { paths: [root] } )
const LLMAO = path.join( root, 'src/libs/llmao.js' )
const TAVILY = path.join( root, 'src/ai-tools/tavily.js' )
const TAVILY_REGISTRY = path.join( root, 'src/ai-tools/index.js' )
/** A fresh copy of the Assistant class: the module exports the one instance. */
const ASSISTANT_FILE = path.join( root, 'src/instances/assistant.js' )
/** The real client.js logs in to Discord (src/instances/client.js:84): stub it out. */
const CLIENT = path.join( root, 'src/instances/client.js' )
const META_DATA_STORE = path.join( root, 'src/instances/meta-data-store.js' )
const PRINTIFY = path.join( root, 'src/libs/printify.js' )
const RESPONSE = path.join( root, 'src/libs/message-manager/response.js' )

let passed = 0

function check( name, fn ){
	let result

	try {
		result = fn()
	} catch( error ){
		console.error( `  FAIL ${name}\n       ${error.message}` )
		process.exitCode = 1
		throw error
	}

	return Promise.resolve( result ).then(
		() => {
			passed++
			console.log( `  ok   ${name}` )
		},
		error => {
			console.error( `  FAIL ${name}\n       ${error.message}` )
			process.exitCode = 1
			throw error
		},
	)
}

function assert( condition, message ){
	if( !condition )
		throw new Error( message )
}

function load( file ){
	delete require.cache[file]
	return require( file )
}

function loadAssistant(){
	const cached = require.cache[ASSISTANT_FILE]

	// Import-time side effects of assistant.js that must not run in a check.
	const saved = {}
	for( const file of [ CLIENT, META_DATA_STORE, PRINTIFY, RESPONSE ] )
		saved[file] = require.cache[file]

	const fakeClient = { on: () => {}, once: () => {} }
	seed( CLIENT, fakeClient )
	seed( META_DATA_STORE, { get: () => null, set: () => {}, delete: () => {} })
	seed( PRINTIFY, { log: () => {}, error: () => {}, warn: () => {} })

	let instance
	try {
		delete require.cache[ASSISTANT_FILE]
		require( ASSISTANT_FILE )
		instance = require.cache[ASSISTANT_FILE].exports
	} finally {
		for( const file of [ CLIENT, META_DATA_STORE, PRINTIFY, RESPONSE ] ){
			if( saved[file] )
				require.cache[file] = saved[file]
			else
				delete require.cache[file]
		}
	}

	delete require.cache[ASSISTANT_FILE]

	if( cached )
		require.cache[ASSISTANT_FILE] = cached

	return new instance.constructor( { client: fakeClient, metaDataStore: {} } )
}

function seed( file, exports ){
	require.cache[file] = { id: file, filename: file, loaded: true, exports }
}

/** Loads tavily.js with a stubbed axios and an optional tokens.yml. */
function withTool( { token, handler } ){
	const calls = []

	seed( TOKENS, token ? { tavily: token } : {} )
	requiresAxios = true
	seed( AXIOS, {
		post: async( ...args ) => {
			calls.push( args )
			return handler( ...args )
		},
	})

	let tool
	try {
		tool = load( TAVILY )
	} finally {
		requiresAxios = false
	}

	return { tool, calls }
}

let requiresAxios = false

const OK_BODY = {
	results: [
		{ title: 'First', url: 'https://a.example/1', content: 'one' },
		{ title: 'Second', url: 'https://b.example/2', content: 'two' },
		{ title: 'Third', url: 'https://c.example/3', content: 'three' },
		{ title: 'Fourth', url: 'https://d.example/4', content: 'four' },
	],
}

function httpError( status, data, headers = {} ){
	const error = new Error( `Request failed with status code ${status}` )
	error.response = { status, data, headers }
	return error
}

async function toolCases(){
	console.log( 'tool:' )

	await check( 'no Authorization without a token', async() => {
		const { tool, calls } = withTool({ handler: async() => ({ data: OK_BODY }) })
		await tool.run( 'latest node release' )
		assert( !( 'Authorization' in calls[0][2].headers ), 'Authorization was sent without a key' )
	})

	await check( 'Bearer with a token', async() => {
		const { tool, calls } = withTool( { token: 'tvly-test', handler: async() => ({ data: OK_BODY }) } )
		await tool.run( 'latest node release' )
		assert( calls[0][2].headers.Authorization === 'Bearer tvly-test', 'Bearer header missing' )
	})

	await check( 'keyless header, D4 body and 8000 ms timeout', async() => {
		const { tool, calls } = withTool({ handler: async() => ({ data: OK_BODY }) })
		await tool.run( 'typescript 5 release date' )
		const [ url, body, config ] = calls[0]
		assert( url === 'https://api.tavily.com/search', `wrong url ${url}` )
		assert( config.headers['X-Tavily-Access-Mode'] === 'keyless', 'keyless header missing' )
		assert( body.max_results === 3 && body.search_depth === 'basic' && body.include_answer === false, 'wrong body' )
		assert( body.query === 'typescript 5 release date', 'query not sent' )
		assert( config.timeout === 8000, `wrong timeout ${config.timeout}` )
	})

	await check( 'three rows mapped, trimmed, deduplicated', async() => {
		const body = {
			results: [
				{ title: 'A  \n b', url: 'https://a.example/1', content: 'x'.repeat( 900 ) },
				{ title: 'A again', url: 'https://a.example/1', content: 'dupe' },
				{ title: null, url: 'https://b.example/2', content: 42 },
				{ title: 'C', url: 'https://c.example/3', content: 'three' },
				{ title: 'D', url: 'https://d.example/4', content: 'four' },
			],
		}
		const { tool } = withTool({ handler: async() => ({ data: body }) })
		const result = await tool.run( 'query three' )
		assert( result.available === true, 'not available' )
		assert( result.results.length === 3, `got ${result.results.length} rows` )
		assert( result.results[0].title === 'A b', `title not collapsed: ${result.results[0].title}` )
		assert( result.results[0].content.length === 400, 'snippet not cut to 400' )
		assert( !result.results[0].content.includes( '…' ), 'snippet carries an ellipsis' )
		assert( JSON.stringify( result.results.map( row => row.title ) ) === JSON.stringify([ 'A b', '', 'C' ]), `rows wrong: ${JSON.stringify( result.results.map( row => row.title ) )}` )
		assert( result.results[1].title === '', `null title not emptied: ${JSON.stringify( result.results[1] )}` )
		assert( result.results[1].content === '42', `non-string content not stringified: ${JSON.stringify( result.results[1] )}` )
		assert( result.results.every( row => typeof row.content === 'string' ), 'content is not always a string' )
	})

	await check( 'rows without a url dropped', async() => {
		const { tool } = withTool({ handler: async() => ({ data: { results: [{ title: 'x' }, { url: 'ftp://x' }] } }) })
		const result = await tool.run( 'query three' )
		assert( result.reason === 'empty', `expected empty, got ${result.reason}` )
	})

	await check( '429 with a wait -> rate_limited and the next call skips', async() => {
		const { tool, calls } = withTool({
			handler: async() => {
				throw httpError( 429, { error: { code: 'daily_cap_reached' }, retry_after_seconds: 1083 }, { 'retry-after': '1083' })
			},
		})
		const first = await tool.run( 'query one' )
		assert( first.reason === 'rate_limited' && first.status === 429, 'first 429 mistyped' )
		const second = await tool.run( 'query two' )
		assert( second.reason === 'rate_limited' && second.skipped === true, 'cooldown did not skip' )
		assert( calls.length === 1, `made ${calls.length} requests during cooldown` )
	})

	await check( '429 with only the Retry-After header still cools down', async() => {
		const { tool, calls } = withTool({
			handler: async() => {
				if( calls.length === 2 )
					throw httpError( 429, {}, { 'retry-after': '120' } )
				return { data: OK_BODY }
			},
		})
		// A fresh module per case, so the cooldown above did not leak in.
		assert( ( await tool.run( 'query one' ) ).available === true, 'first call should pass' )
		assert( ( await tool.run( 'query two' ) ).reason === 'rate_limited', 'header 429 mistyped' )
		assert( ( await tool.run( 'query three' ) ).skipped === true, 'header cooldown did not skip' )
	})

	await check( '429 without a wait falls back to the default cooldown', async() => {
		const { tool } = withTool({ handler: async() => { throw httpError( 429, {} ) } })
		const result = await tool.run( 'query one' )
		assert( result.reason === 'rate_limited', 'not rate_limited' )
		assert( ( await tool.run( 'query two' ) ).skipped === true, 'no fallback cooldown' )
	})

	await check( 'thrown error without response -> error', async() => {
		const { tool } = withTool({ handler: async() => { throw new Error( 'socket hang up' ) } })
		const result = await tool.run( 'query one' )
		assert( result.reason === 'error' && result.status === undefined, 'network error mistyped' )
	})

	await check( '500 -> error', async() => {
		const { tool } = withTool({ handler: async() => { throw httpError( 500, { detail: 'boom' } ) } })
		assert( ( await tool.run( 'query one' ) ).reason === 'error', 'not error' )
	})

	await check( 'timeout error -> error', async() => {
		const { tool } = withTool({ handler: async() => { throw Object.assign( new Error( 'timeout of 8000ms exceeded' ), { code: 'ECONNABORTED' }) } })
		assert( ( await tool.run( 'query one' ) ).reason === 'error', 'not error' )
	})

	await check( '401 -> unauthorized, never retried keyless', async() => {
		const { tool, calls } = withTool( { token: 'tvly-bad', handler: async() => { throw httpError( 401, { detail: 'invalid api key' }) } } )
		const result = await tool.run( 'query one' )
		assert( result.reason === 'unauthorized', 'not unauthorized' )
		assert( calls.length === 1, 'a keyless retry was made' )
	})

	await check( 'malformed body -> error', async() => {
		const { tool } = withTool({ handler: async() => ({ data: { oops: true } }) })
		assert( ( await tool.run( 'query one' ) ).reason === 'error', 'not error' )
	})

	await check( "results: [] -> empty", async() => {
		const { tool } = withTool({ handler: async() => ({ data: { results: [] } }) })
		assert( ( await tool.run( 'query one' ) ).reason === 'empty', 'not empty' )
	})

	await check( "' ab ' -> no_query with no request", async() => {
		const { tool, calls } = withTool({ handler: async() => ({ data: OK_BODY }) })
		const result = await tool.run( ' ab ' )
		assert( result.reason === 'no_query', 'not no_query' )
		assert( calls.length === 0, 'a request was made' )
	})

	await check( 'non-string query -> no_query with an empty query', async() => {
		const { tool, calls } = withTool({ handler: async() => ({ data: OK_BODY }) })
		const result = await tool.run( null )
		assert( result.reason === 'no_query' && result.query === '', 'wrong shape' )
		assert( calls.length === 0, 'a request was made' )
	})

	await check( 'long query cut to 160 on a word boundary without an ellipsis', async() => {
		const { tool, calls } = withTool({ handler: async() => ({ data: OK_BODY }) })
		const long = `${'word '.repeat( 60 )}tail`
		await tool.run( long )
		const sent = calls[0][1].query
		assert( sent.length <= 160, `query is ${sent.length} long` )
		assert( !sent.includes( '…' ), 'query carries an ellipsis' )
		assert( !sent.endsWith( ' ' ), 'query ends with a space' )
	})

	await check( 'over-long URL dropped instead of cut', async() => {
		const longUrl = `https://a.example/${'x'.repeat( 400 )}`
		const { tool } = withTool({ handler: async() => ({ data: { results: [{ title: 'long', url: longUrl, content: 'x' }, { title: 'ok', url: 'https://b.example/2', content: 'y' }] } }) })
		const result = await tool.run( 'query one' )
		assert( result.results.length === 1 && result.results[0].url === 'https://b.example/2', 'long url not dropped' )
	})

	await check( 'registry export follows S1', () => {
		const registry = load( TAVILY_REGISTRY )
		assert( typeof registry.webSearch.name === 'string', 'name is not a string' )
		assert( typeof registry.webSearch.description === 'string', 'description is not a string' )
		assert( typeof registry.webSearch.run === 'function', 'run is not a function' )
	})
}

async function replyCases(){
	console.log( 'reply path:' )

	const constants = load( CONSTANTS )
	assert( requiresAxios === false, 'axios stub left behind' )

	function withAssistant( { plan, search } ){
		const calls = []
		const posted = []

		seed( LLMAO, {
			chat: async params => {
				calls.push( params )

				if( params.stream )
					return ( async function*(){
						yield { message: { content: 'A reply.' } }
					})()
				if( typeof plan === 'function' )
					return plan( params )
				if( !plan )
					return { message: { content: 'NONE' }, done_reason: 'stop' }

				// The shape Ollama returns for a tool call: arguments as a JSON string.
				return {
					message: {
						content: '',
						tool_calls: [{ function: { name: 'webSearch', arguments: JSON.stringify( plan ) } }],
					},
					done_reason: 'stop',
				}
			},
			buildTranscript: () => [],
			stripTranscriptFurniture: text => text,
			isBareEmoji: () => false,
			hasCompetingReply: () => false,
			countTrailingSelfMessages: () => 0,
			buildStyleProfile: () => '',
			composeConversationPrompt: params => [
				{ role: 'system', content: 'persona' },
				{ role: 'user', content: 'speaker_1: hello' },
				{ role: 'user', content: `${params.task}\nAnswer the message marked with >>>.` },
			],
			formatMemoryContext: () => '',
			getChannelMemory: () => ({ summary: '' }),
			getDefaultModel: () => 'test-model',
		})

		const assistant = loadAssistant()

		// The instance methods that are not under test, so nothing touches
		// Discord, the memory store or the background jobs.
		assistant.applyMemoryRequest = async() => ({ notice: null })
		assistant.runBackgroundJobs = async() => {}
		assistant.markAsAIResponse = () => {}
		assistant.resolveSpeakerLabel = label => label

		const { webSearch } = require( TAVILY_REGISTRY )
		webSearch.run = async( query ) => {
			posted.push( query )
			return search
		}

		const channel = {
			id: 'test-channel',
			sendTyping: async() => {},
			send: async text => { posted.push( text ); return {} },
		}
		const replyTarget = {
			react: async() => {},
			reply: async text => { posted.push( text ); return {} },
		}

		return { assistant, calls, posted, channel, replyTarget, webSearch }
	}

	const decision = { vibe: 'casual', conversationGoal: 'answer', conversationState: 'n/a', keyParticipants: ['speaker_1'], responseGuidance: 'short', responseMode: 'text' }

	async function respond( { assistant, channel, replyTarget, checkActive } ){
		await assistant.respond({
			channel,
			replyTarget,
			decision,
			speakerLabels: new Map([[ '1', 'speaker_1' ]]),
			discordMessages: [{ author: { id: '1', bot: false }, content: 'hello', createdTimestamp: Date.now() }],
			checkActive: checkActive || ( () => true ),
		})
	}

	await check( 'the planning pass is given both tools and the time limit', async() => {
		const context = withAssistant({
			plan: { query: 'latest node release' },
			search: { available: true, query: 'latest node release', results: [] },
		})
		await respond( context )

		const planCall = context.calls.find( call => call.stream === false )
		assert( Array.isArray( planCall?.tools ) && planCall.tools.length === 2, 'no tools passed' )
		assert( planCall.tools[0].function.name === 'webSearch', `wrong tool ${JSON.stringify( planCall.tools[0] )}` )
		assert( planCall.tools[0].function.parameters.required.includes( 'query' ), 'query is not required' )
		assert( planCall.tools[1].function.name === 'watchVideo', `wrong second tool ${JSON.stringify( planCall.tools[1] )}` )
		assert( planCall.tools[1].function.parameters.required.includes( 'messageIndex' ), 'messageIndex is not required' )
		assert( /Use it when the message under discussion is about that clip/.test( planCall.tools[1].function.description ), 'the tool description leaves the decision to the model' )
		assert( planCall.think === false && planCall.signal, 'planning think or abort signal missing' )
		assert( planCall.messages.at( -1 ).content === constants.PLANNING_TOOL_PROMPT, 'tool prompt not last' )
	})

	await check( 'a tool call leads to one search, the preamble and the Sources block', async() => {
		const context = withAssistant({
			plan: { query: 'latest node release' },
			search: { available: true, query: 'latest node release', results: [
				{ title: 'Node 22', url: 'https://nodejs.org/22', content: 'LTS' },
				{ title: 'Node 22 again', url: 'https://nodejs.org/22', content: 'dupe' },
				{ title: 'News', url: 'https://example.com/news', content: 'n' },
			] },
		})
		await respond( context )

		const searches = context.posted.filter( v => v === 'latest node release' )
		assert( searches.length === 1, `searched ${searches.length} times` )

		const posted = context.posted.at( -1 )
		assert( posted.startsWith( 'A reply.' ), `reply text changed: ${posted}` )
		assert( /Sources:\n- Node 22 — <https:\/\/nodejs\.org\/22>/.test( posted ), `Sources block wrong: ${posted}` )
		assert( posted.split( 'nodejs.org/22' ).length === 2, 'duplicate URL kept' )

		// The preamble sits right before the final user turn.
		const replyCall = context.calls.find( call => call.stream === true )
		const messages = replyCall.messages
		assert( messages.at( -1 ).role === 'user', 'final turn is not the instruction turn' )
		assert( messages.at( -2 ).role === 'system' && messages.at( -2 ).content.includes( '[WEB SEARCH RESULTS]' ), 'preamble not placed before the final turn' )

		// The reply itself must stream unencumbered: no tools on the reply call.
		assert( replyCall.tools === undefined, 'tools were passed to the streaming reply' )
	})

	await check( 'no tool call means no search and no preamble', async() => {
		const context = withAssistant({ plan: null, search: null })
		await respond( context )
		const replyCall = context.calls.find( call => call.stream === true )
		assert( !replyCall.messages.some( m => String( m.content ).includes( '[WEB SEARCH RESULTS]' ) ), 'preamble added' )
		assert( context.posted.at( -1 ) === 'A reply.', 'reply text changed' )
	})

	await check( 'a model that answers "NONE" text means no search', async() => {
		const context = withAssistant({
			plan: () => ({ message: { content: 'NONE' }, done_reason: 'stop' }),
			search: null,
		})
		await respond( context )
		assert( context.posted.at( -1 ) === 'A reply.', 'reply text changed or something searched' )
	})

	await check( 'an unknown tool name is refused, never searched', async() => {
		const context = withAssistant({
			plan: () => ({ message: { content: '', tool_calls: [{ function: { name: 'deleteEverything', arguments: '{}' } }] } }),
			search: null,
		})
		await respond( context )
		assert( context.posted.at( -1 ) === 'A reply.', 'reply text changed or something searched' )
	})

	await check( 'tool arguments that are not JSON mean no search', async() => {
		const context = withAssistant({
			plan: () => ({ message: { content: '', tool_calls: [{ function: { name: 'webSearch', arguments: '{query:' } }] } }),
			search: null,
		})
		await respond( context )
		assert( context.posted.at( -1 ) === 'A reply.', 'reply text changed or something searched' )
	})

	await check( 'a planning pass that throws means no search and still a reply', async() => {
		const context = withAssistant({ plan: () => { throw new Error( 'boom' ) }, search: null })
		await respond( context )
		const replyCall = context.calls.find( call => call.stream === true )
		assert( !replyCall.messages.some( m => String( m.content ).includes( '[WEB SEARCH RESULTS]' ) ), 'preamble added' )
		assert( context.posted.includes( 'A reply.' ), 'no reply posted' )
	})

	await check( 'a tool call with too short a query is refused', async() => {
		const context = withAssistant({ plan: { query: ' ab ' }, search: null })
		await respond( context )
		assert( context.posted.at( -1 ) === 'A reply.', 'reply text changed or something searched' )
	})

	await check( 'a failed search still replies, with the failure preamble and no Sources block', async() => {
		const context = withAssistant({
			plan: { query: 'latest node release' },
			search: { available: false, query: 'latest node release', reason: 'rate_limited', status: 429 },
		})
		await respond( context )
		const replyCall = context.calls.find( call => call.stream === true )
		const preamble = replyCall.messages.at( -2 )
		assert( preamble.content.includes( 'rate limited' ), `failure preamble missing: ${preamble.content}` )
		assert( preamble.content.length < constants.WEB_SEARCH.MAX_PREAMBLE, 'failure preamble too long' )
		assert( !context.posted.at( -1 ).includes( 'Sources:' ), 'Sources block on a failed search' )
	})

	await check( 'an empty search says so in the preamble', async() => {
		const context = withAssistant({
			plan: { query: 'asdf qwer zxcv' },
			search: { available: false, query: 'asdf qwer zxcv', reason: 'empty' },
		})
		await respond( context )
		const replyCall = context.calls.find( call => call.stream === true )
		assert( replyCall.messages.at( -2 ).content.includes( 'found nothing' ), 'empty wording missing' )
	})

	await check( 'respond posts nothing when the turn is cancelled during the search', async() => {
		const context = withAssistant({
			plan: { query: 'latest node release' },
			search: { available: true, query: 'latest node release', results: [] },
		})
		let active = true
		context.webSearch.run = async() => {
			active = false
			return { available: true, query: 'q', results: [] }
		}
		await respond({ ...context, checkActive: () => active })
		assert( context.posted.length === 0, 'something was posted' )
	})

	await check( 'preamble stays under the cap by dropping whole rows', () => {
		const { assistant } = withAssistant({ plan: null, search: null })
		const results = [ 1, 2, 3 ].map( n => ({ title: `T${n}`, url: `https://e.example/${n}`, content: 'x'.repeat( 900 ) }) )
		const { text, results: kept } = assistant.formatSearchPreamble({ available: true, query: 'q', results })
		assert( text.length <= constants.WEB_SEARCH.MAX_PREAMBLE, `preamble is ${text.length}` )
		assert( kept.length >= 1 && kept.length < 3, `kept ${kept.length} rows` )
		assert( text.split( '\n' ).filter( line => /^\d+\. /.test( line ) ).length === kept.length, 'a row was cut in half' )
	})

	await check( 'formatSources trims titles, escapes and caps at three', () => {
		const { assistant } = withAssistant({ plan: null, search: null })
		const results = [ 1, 2, 3, 4 ].map( n => ({ title: `\`T${n}\` *bold*`, url: `https://e.example/${n}`, content: 'c' }) )
		const block = assistant.formatSources( results )
		assert( block.split( '\n' ).length === 4, `block has ${block.split( '\n' ).length} lines` )
		assert( !block.includes( '`' ) && !block.includes( '*' ), 'markdown kept in a title' )
		assert( block.includes( '<https://e.example/1>' ), 'URL not wrapped in <>' )
	})

	await check( 'appendSources keeps prose and appends a block that fits', () => {
		const { assistant } = withAssistant({ plan: null, search: null })
		const results = [{ title: 'T', url: 'https://e.example/1', content: 'c' }]
		const text = assistant.appendSources( 'prose', results )
		assert( text === 'prose\n\nSources:\n- T — <https://e.example/1>', `unexpected: ${text}` )
		assert( assistant.appendSources( 'prose', [] ) === 'prose', 'an empty block was appended' )
	})
}

void ( async() => {
	await toolCases()
	await replyCases()

	// AC6: one real keyless call, printed as a 200 with its row count or a 429
	// with its retry delay. Never part of the pass/fail count (K1).
	if( process.argv.includes( '--live' ) ){
		require.cache[TAVILY] = undefined
		delete require.cache[TAVILY]
		delete require.cache[TAVILY_REGISTRY]
		delete require.cache[TOKENS]
		delete require.cache[AXIOS]
		const { webSearch } = require( TAVILY_REGISTRY )
		const live = await webSearch.run( 'tavily keyless access mode' )
		console.log( `\nlive: ${JSON.stringify({ available: live.available, reason: live.reason, status: live.status, rows: live.results?.length ?? 0 })}` )
	}

	console.log( `\nOK ${passed} checks` )
})().catch( error => {
	console.error( '\nStopped:', error )
	process.exitCode = 1
})
