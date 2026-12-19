// Offline checks for per-provider default models, live model lists and favourites.
//
// Nothing here reaches the network or the real database: providers are set in
// memory, bakadb is a Map double, and every cloud host is a local stub server.
// Run one block by name, or all of them in order:
//
//   node tests/provider-check.js defaults
//   node tests/provider-check.js
//
const path = require( 'path' )
const assert = require( 'assert' )
const http = require( 'http' )
const fs = require( 'fs' )
const os = require( 'os' )

// Must come first: llmao reads `@/index`, whose file body would start the bot.
require( './guard' )

const ROOT = path.resolve( __dirname, '..' )

// --- The '@/' alias ---------------------------------------------------------

global.alias = function( originalRequire ){
	const root = path.resolve( __dirname, '..', 'src' )
	const resolve = p => p.startsWith( '@/' ) ? path.join( root, p.substring( 1 ) ) : p

	function aliased( p, dropCache ){
		if( dropCache && originalRequire.cache[originalRequire.resolve( resolve( p ) )] )
			delete originalRequire.cache[originalRequire.resolve( resolve( p ) )]

		return originalRequire( resolve( p ) )
	}

	for( const k in originalRequire )
		aliased[k] = originalRequire[k]

	return aliased
}

// --- Stub servers -----------------------------------------------------------

/** A local HTTP host; every request is recorded, and `server.handler` answers it. */
// eslint-disable-next-line no-unused-vars -- used by the lists and secrets blocks
function startStub(){
	const received = []

	const server = http.createServer( ( req, res ) => {
		let body = ''

		req.on( 'data', chunk => { body += chunk } )
		req.on( 'end', () => {
			let parsed = null
			try { parsed = body ? JSON.parse( body ) : null } catch { parsed = body }

			const record = { method: req.method, url: req.url, headers: req.headers, body: parsed }
			received.push( record )

			const handler = server.handler
			if( handler ) return handler( record, res )

			res.writeHead( 404, { 'content-type': 'application/json' } )
			res.end( JSON.stringify({ error: 'no handler' }) )
		})
	})

	return new Promise( resolve => server.listen( 0, '127.0.0.1', () => {
		server.port = server.address().port
		server.received = received
		server.origin = `http://127.0.0.1:${server.port}`
		resolve( server )
	}) )
}

// eslint-disable-next-line no-unused-vars -- used by the lists and secrets blocks
function json( res, payload ){
	res.writeHead( 200, { 'content-type': 'application/json' } )
	res.end( JSON.stringify( payload ) )
}

// --- Doubles ----------------------------------------------------------------

const tmpDir = fs.mkdtempSync( path.join( os.tmpdir(), 'mao-providers-' ) )

/** A nested Map that behaves like the real bakadb's path accessors. */
const backend = new Map()
const dbPath = args => args.join( '/' ).split( /[/.]+/ ).filter( Boolean ).join( '/' )

const dbStub = {
	get( ...args ){ return backend.get( dbPath( args ) ) },
	set( ...args ){ const value = args.pop(); backend.set( dbPath( args ), value ) },
	// setDefaultModel clears an override with this, so reset() needs it.
	delete( ...args ){ backend.delete( dbPath( args ) ) },
	save(){},
}

function seedModule( rel, exports ){
	for( const p of [ rel, `${rel}.js`, rel.replace( /\.js$/, '' ) ] ){
		const id = path.resolve( ROOT, p )
		require.cache[id] = { id, filename: id, loaded: true, exports }
	}
}

// Point the module at a throwaway root and at the Map double before it loads.
const rootStub = { root: tmpDir, flags: { dev: false } }
seedModule( 'src/index.js', rootStub )
seedModule( 'src/instances/bakadb/index.js', dbStub )
seedModule( 'src/instances/bakadb', dbStub )

// The dev commands build Discord embeds; a plain double renders them to data so
// the embeds' fields and description can be read back.
seedModule( 'src/utils/Embed', function Embed(){
	const data = {}
	const embed = {
		data,
		setColor( c ){ data.color = c; return this },
		setTitle( t ){ data.title = t; return this },
		setDescription( d ){ data.description = d; return this },
		setFooter( f ){ data.footer = f; return this },
		addFields( ...fields ){ data.fields = [ ...( data.fields || [] ), ...fields ]; return this },
	}
	return embed
} )
seedModule( 'src/utils/processing', () => '' )
seedModule( 'src/utils/emojis', { get: () => null } )

const LLMao = require( '../src/libs/llmao.js' )
const { Command, ArgumentParser } = require( '../src/libs/command-manager.js' )

// --- Harness ----------------------------------------------------------------

let checks = 0
let block = ''
const pass = what => {
	checks += 1
	console.log( `PASS ${block} ${what}` )
}

/** Providers in memory only, so the real completion-providers.yml is never read. */
const setProviders = providers => {
	LLMao.providers = providers
	LLMao.loadProviders = function(){ this.providers = providers; return providers }
	LLMao.clearClients()
}

// The old global value: a write onto a nested path must never land on it, and no
// read may return it (D1).
backend.set( 'ai/defaultModel', 'llama3.2:3b' )

/** The command tree, as a double: every spec is reachable under its path. */
function buildCommands(){
	const node = name => ({
		name,
		subcommands: {},
		addSubcommand( spec ){
			const child = node( spec.aliases.split( ' ' )[0] )
			child.spec = spec
			this.subcommands[child.name] = child
			return child
		},
	})

	const root = node( 'ai' )
	const commandModule = require( '../src/commands/dev/ai/index.js' )
	commandModule.init({ addCommand: () => root })

	return root
}

/** Every registered spec, keyed by its alias path, e.g. `settings model`. */
function collect( root ){
	const found = {}

	const walk = ( node, prefix ) => {
		for( const [ name, child ] of Object.entries( node.subcommands ) ){
			const key = prefix ? `${prefix} ${name}` : name
			found[key] = child.spec
			walk( child, key )
		}
	}

	walk( root, '' )
	return found
}

/** Parse `text` against a spec's declared flags, as the runtime does. */
function parseFor( spec, text ){
	const command = new Command({ aliases: 'check', flags: spec.flags, cm: { propChecker(){} } })
	return ArgumentParser.new( text, command )
}

/** A session that records what each reply was, keeping the raw value. */
function recordingSession(){
	const session = { shown: [], async update( value ){ session.shown.push( value ); return value } }
	return session
}

// eslint-disable-next-line no-unused-vars -- used by the listing-replies block
const asText = value => typeof value === 'string' ? value : JSON.stringify( value?.data ?? value )

// --- Blocks -----------------------------------------------------------------

const blocks = {}

blocks.defaults = async () => {
	setProviders({
		a: { name: 'Local', host: 'http://127.0.0.1:1', 'default-model': 'a-model' },
		b: { name: 'Cloud', engine: 'openai', host: 'http://127.0.0.1:1/v1', apiKey: 'sk-b', 'default-model': 'm1' },
	})

	assert.strictEqual( LLMao.getDefaultModel( 'a' ), 'a-model', 'a uses its own yml default' )
	assert.strictEqual( LLMao.getDefaultModel( 'b' ), 'm1', 'b uses its own yml default' )
	assert.notStrictEqual( LLMao.getDefaultModel( 'a' ), LLMao.getDefaultModel( 'b' ), 'two providers have two defaults' )
	pass( 'two defaults, each its own yml value' )

	await LLMao.setDefaultModel( 'a', 'x' )
	assert.strictEqual( LLMao.getDefaultModel( 'a' ), 'x', 'the override applies to a' )
	assert.strictEqual( LLMao.getDefaultModel( 'b' ), 'm1', 'and leaves b alone' )
	pass( 'an override changes only its own provider' )

	await LLMao.setDefaultModel( 'a', undefined )
	assert.strictEqual( LLMao.getDefaultModel( 'a' ), 'a-model', 'reset returns the yml value' )
	pass( 'reset restores the yml default' )

	// The seeded global value is never returned, while a and b are still set.
	for( const key of [ 'a', 'b' ] )
		assert.notStrictEqual( LLMao.getDefaultModel( key ), 'llama3.2:3b', 'the old global value is never read' )
	pass( 'the seeded ai/defaultModel value is never returned' )

	setProviders({
		cloud: { name: 'Cloud', engine: 'openai', host: 'http://127.0.0.1:1/v1', apiKey: 'sk-c' },
		local: { name: 'Local', host: 'http://127.0.0.1:1' },
	})

	for( const key of [ 'cloud', 'local' ] ){
		let error = null
		try { LLMao.getDefaultModel( key ) } catch( e ){ error = e }

		assert.ok( error, `${key} throws` )
		assert.strictEqual( error.code, 'no_model', `${key} reports no_model` )
		assert.ok( !String( error.message ).includes( 'llama3.2:3b' ), `${key}'s message has no hard-coded tag` )
	}
	pass( 'a cloud and an ollama entry with no default both report no_model' )

	const config = LLMao.getProviderConfig( 'cloud' )
	await LLMao.setDefaultModel( 'cloud', 'override' )
	assert.strictEqual( LLMao.resolveModel( 'm', config ), 'm', "a call's own model wins" )
	assert.strictEqual( LLMao.resolveModel( undefined, config ), 'override', 'and a stored override applies when it names none' )
	pass( 'a named model wins, and the override applies when the call names none' )

	// No engine branch keeps a tag: resolveModel asks the provider, so a bare
	// entry reports no_model on either engine rather than a local fallback.
	backend.delete( 'ai/providerDefaultModel/cloud' )

	for( const key of [ 'cloud', 'local' ] ){
		const bare = LLMao.getProviderConfig( key )
		let bareError = null
		try { LLMao.resolveModel( undefined, bare ) } catch( e ){ bareError = e }
		assert.strictEqual( bareError?.code, 'no_model', `${key}'s bare call reports no_model` )
	}
	pass( 'resolveModel keys on the provider, not the engine' )
}

blocks['defaults-commands'] = async () => {
	setProviders({
		a: { name: 'Local', host: 'http://127.0.0.1:1', 'default-model': 'a-model' },
		b: { name: 'Cloud', engine: 'openai', host: 'http://127.0.0.1:1/v1', apiKey: 'sk-b', 'default-model': 'm1' },
	})
	backend.delete( 'ai/providerDefaultModel/a' )
	backend.delete( 'ai/providerDefaultModel/b' )
	backend.delete( 'ai/provider' )

	const specs = collect( buildCommands() )

	const settingsModel = specs['settings model']
	assert.ok( settingsModel, 'settings model is registered' )

	// settings model x --provider a
	let session = recordingSession()
	await settingsModel.callback({ args: parseFor( settingsModel, 'x --provider a' ), session })
	assert.strictEqual( session.shown[0], 'Default model for `a` set to: `x`', 'the set reply is literal' )
	assert.strictEqual( LLMao.getDefaultModel( 'a' ), 'x', 'and a now uses x' )
	assert.strictEqual( LLMao.getDefaultModel( 'b' ), 'm1', "while b keeps its own yml value" )
	pass( 'settings model writes for one provider only' )

	// settings model reset --provider b, after an override so the reset has something to clear
	await LLMao.setDefaultModel( 'b', 'temp' )
	session = recordingSession()
	await settingsModel.callback({ args: parseFor( settingsModel, 'reset --provider b' ), session })
	assert.strictEqual( session.shown[0], 'Cleared the default for `b`, now `m1`', 'the reset reply is literal' )
	pass( 'settings model reset restores the yml default' )

	// The embeds read the same override.
	const settingsList = specs['settings list']
	assert.ok( settingsList, 'settings list is registered' )
	backend.set( 'ai/provider', 'a' )
	session = recordingSession()
	await settingsList.callback({ args: parseFor( settingsList, '' ), session })

	const fields = session.shown[0].data.fields
	const defaultField = fields.find( f => f.name === 'Default Model' )
	assert.ok( defaultField, 'the settings list embed carries a Default Model field' )
	assert.strictEqual( defaultField.value, '`x`', "it shows a's override" )
	pass( 'settings list shows the resolved default' )

	const current = specs['provider current']
	assert.ok( current, 'provider current is registered' )
	session = recordingSession()
	await current.callback({ args: parseFor( current, '' ), session })

	const currentFields = session.shown[0].data.fields
	const modelField = currentFields.find( f => f.name === 'Model' )
	assert.ok( modelField, 'the provider current embed carries a Model field' )
	assert.ok( String( modelField.value ).includes( 'x' ), `it shows the override: ${modelField.value}` )
	pass( 'provider current shows the resolved default' )

	backend.delete( 'ai/providerDefaultModel/a' )
	backend.delete( 'ai/providerDefaultModel/b' )
	backend.delete( 'ai/provider' )
}

blocks.rename = async () => {
	// The old spellings are simply not read (D3).
	setProviders({
		old: { name: 'Old', host: 'http://127.0.0.1:1', model: 'legacy', models: [ 'a', 'b' ] },
	})

	const old = LLMao.getProviderConfig( 'old' )
	assert.strictEqual( old.defaultModel, '', 'an entry spelling model: reads as empty' )
	assert.deepStrictEqual( old.defaultModelList, [], 'an entry spelling models: reads as empty' )
	assert.ok( !( 'model' in old ), 'the old result key model is gone' )
	assert.ok( !( 'models' in old ), 'the old result key models is gone' )
	pass( 'the old spellings read as empty and leave no old keys' )

	setProviders({
		fresh: { name: 'Fresh', host: 'http://127.0.0.1:1', 'default-model': ' a ', 'default-model-list': [ ' a ', '', ' b ', 7 ] },
	})

	const fresh = LLMao.getProviderConfig( 'fresh' )
	assert.strictEqual( fresh.defaultModel, 'a', 'the new default-model is trimmed' )
	assert.deepStrictEqual( fresh.defaultModelList, [ 'a', 'b' ], 'the new default-model-list is trimmed and filtered' )
	pass( 'the new spellings read trimmed and filtered' )

	// No reader of a provider config keeps an old name.
	const files = [
		'src/libs/llmao.js',
		'src/commands/dev/ai/index.js',
		'src/services/ai-chat.js',
		'src/instances/assistant.js',
	]

	// A read of a provider config's field: `<config-like>.model` / `.models`, or the
	// same destructured out of a provider config. The SDK's models.list(), a call's
	// own `model` parameter and `{ models }` reply objects are not config reads.
	const OBJECTS = '(?:config|cfg|entry|provider|current|record|conf)'
	const READ = new RegExp( `\\b${OBJECTS}\\.(?:model|models)\\b` )
	const DESTRUCTURE = /\b(?:const|let)\s*\{[^}]*\bmodels?\b[^}]*\}\s*=\s*(?:this\.)?getProviderConfig\(/

	for( const rel of files ){
		const lines = fs.readFileSync( path.resolve( ROOT, rel ), 'utf8' ).split( '\n' )

		lines.forEach( ( line, index ) => {
			if( !READ.test( line ) && !DESTRUCTURE.test( line ) ) return
			// The one place the entry is read is the reader itself, by its new name.
			if( /\[['"]default-model(?:-list)?['"]\]/.test( line ) ) return
			assert.fail( `${rel}:${index + 1} still reads a provider config by an old name: ${line.trim()}` )
		})
	}
	pass( 'no source file reads a provider config by an old name' )

	const yml = fs.readFileSync( path.resolve( ROOT, 'src/completion-providers.yml' ), 'utf8' )
	assert.ok( yml.includes( 'default-model' ), 'the sample yml mentions default-model' )
	assert.ok( yml.includes( 'default-model-list' ), 'and default-model-list' )
	assert.ok( !/^\s*models?:/m.test( yml ), 'and carries no old field line' )

	const lib = fs.readFileSync( path.resolve( ROOT, 'src/libs/llmao.js' ), 'utf8' )
	assert.ok( /'# {3}default-model {2}/.test( lib ), 'the generated header documents default-model' )
	assert.ok( /'# {3}default-model-list {2}/.test( lib ), 'and default-model-list' )
	pass( 'the sample yml and the generated header use the new names' )
}

blocks.lists = async () => {
	const stub = await startStub()

	const cloud = ( extra = {} ) => ({
		cloud: { name: 'Cloud', engine: 'openai', host: `${stub.origin}/v1`, apiKey: 'sk-test-key', ...extra },
	})

	/** Run one case: set the entry, answer with `handler`, list it. */
	const withStub = async ( { entry, handler, key = 'cloud' } ) => {
		stub.received.length = 0
		stub.handler = handler
		setProviders( entry )
		return LLMao.list( key )
	}

	const names = reply => ( reply.models || [] ).map( m => m.name )

	// The provider answers: its ids in its order.
	let reply = await withStub({
		entry: cloud(),
		handler: ( record, res ) => json( res, { data: [ { id: 'm1' }, { id: 'm2' } ] } ),
	})
	assert.deepStrictEqual( names( reply ), [ 'm1', 'm2' ], 'the provider ids are used in order' )
	assert.strictEqual( reply.source, 'provider', 'the source is the provider' )
	assert.strictEqual( reply.fault, undefined, 'and there is no fault' )
	pass( 'the provider ids are used, in order, with no fault' )

	reply = await withStub({
		entry: cloud(),
		handler: ( record, res ) => json( res, { data: [ { id: ' m1 ' }, { id: 'm1' }, { id: 'm2' } ] } ),
	})
	assert.deepStrictEqual( names( reply ), [ 'm1', 'm2' ], 'ids are trimmed and de-duplicated' )
	pass( 'ids are trimmed and de-duplicated' )

	reply = await withStub({
		entry: cloud(),
		handler: ( record, res ) => json( res, { data: [ { id: 'models/g1' } ] } ),
	})
	assert.deepStrictEqual( names( reply ), [ 'models/g1' ], 'a prefixed id stays verbatim' )
	pass( 'a prefixed id is never rewritten' )

	// The fallback chain: the list, then the single model, then nothing.
	reply = await withStub({
		entry: cloud({ 'default-model-list': [ 'm1' ] }),
		handler: ( record, res ) => { res.writeHead( 500 ); res.end( 'down' ) },
	})
	assert.deepStrictEqual( names( reply ), [ 'm1' ], 'the configured list is the fallback' )
	assert.strictEqual( reply.source, 'config', 'its source is the config' )
	assert.strictEqual( reply.fault, 'http 500', 'and the fault is the status class' )
	pass( 'a 500 falls back to the configured list with http 500' )

	const fallbackOnly = async ( entry, expected ) => {
		const answer = await withStub({
			entry: cloud( entry ),
			handler: ( record, res ) => { res.writeHead( 500 ); res.end( 'down' ) },
		})
		assert.deepStrictEqual( names( answer ), expected, `the fallback is ${JSON.stringify( expected )}` )
		assert.strictEqual( answer.source, 'config', 'from the config' )
	}

	await fallbackOnly({ 'default-model': 'm' }, [ 'm' ])
	await fallbackOnly({}, [])
	pass( 'the fallback is the single default-model, then nothing at all' )

	// A keyless entry makes no request.
	reply = await withStub({
		entry: { cloud: { name: 'Cloud', engine: 'openai', host: `${stub.origin}/v1`, 'default-model-list': [ 'm1' ] } },
		handler: ( record, res ) => json( res, { data: [ { id: 'nope' } ] } ),
	})
	assert.deepStrictEqual( names( reply ), [ 'm1' ], 'a keyless entry uses its configured list' )
	assert.strictEqual( reply.fault, 'no key', 'and reports no key' )
	assert.strictEqual( stub.received.length, 0, 'without sending a request' )
	pass( 'a keyless entry makes no request and reports no key' )

	// An empty or shapeless page falls back silently.
	for( const page of [ { data: [] }, { data: [ {}, { id: 7 } ] } ] ){
		reply = await withStub({
			entry: cloud({ 'default-model-list': [ 'm1' ] }),
			handler: ( record, res ) => json( res, page ),
		})
		assert.deepStrictEqual( names( reply ), [ 'm1' ], 'a page with no usable ids falls back' )
		assert.strictEqual( reply.source, 'config', 'from the config' )
		assert.strictEqual( reply.fault, undefined, 'with no fault' )
	}
	pass( 'an empty or shapeless page falls back silently' )

	// A closed port is unreachable.
	reply = await withStub({
		entry: { cloud: { name: 'Dead', engine: 'openai', host: 'http://127.0.0.1:1/v1', apiKey: 'sk-test-key', 'default-model-list': [ 'm1' ] } },
		handler: null,
	})
	assert.deepStrictEqual( names( reply ), [ 'm1' ] )
	assert.strictEqual( reply.fault, 'unreachable', 'a closed port is unreachable' )
	pass( 'a closed port reports unreachable' )

	// A body that is not JSON: the SDK throws, and it is not a timeout or a status.
	reply = await withStub({
		entry: cloud({ 'default-model-list': [ 'm1' ] }),
		handler: ( record, res ) => {
			res.writeHead( 200, { 'content-type': 'application/json' } )
			res.end( 'not json at all' )
		},
	})
	assert.strictEqual( reply.fault, 'unreachable', 'a non-JSON body is unreachable' )
	pass( 'a body that is not JSON reports unreachable' )

	// A provider that never answers times out inside the bound.
	const slow = http.createServer( () => {} )
	await new Promise( resolve => slow.listen( 0, '127.0.0.1', resolve ) )

	const started = Date.now()
	reply = await withStub({
		entry: { cloud: { name: 'Slow', engine: 'openai', host: `http://127.0.0.1:${slow.address().port}/v1`, apiKey: 'sk-test-key', 'default-model-list': [ 'm1' ] } },
		handler: null,
	})
	const elapsed = Date.now() - started

	assert.strictEqual( reply.fault, 'timeout', 'a host that never answers reports timeout' )
	assert.ok( elapsed < 6000, `it settles within the bound, took ${elapsed}ms` )
	slow.closeAllConnections?.()
	slow.close()
	pass( `a host that never answers reports timeout in ${elapsed}ms` )

	// An unknown key produces no reply at all.
	setProviders( cloud() )
	let unknown = null
	try { await LLMao.list( 'nope' ) } catch( e ){ unknown = e }
	assert.strictEqual( unknown?.name, 'ProviderConfigError', 'an unknown key throws its config fault' )
	pass( 'a broken entry throws and makes no reply' )

	// An ollama entry is passed through untouched.
	stub.received.length = 0
	stub.handler = ( record, res ) => json( res, { models: [ { name: 'l1' } ] } )
	setProviders({ local: { name: 'Local', host: stub.origin } })

	const local = await LLMao.list( 'local' )
	assert.deepStrictEqual( local.models.map( m => m.name ), [ 'l1' ], 'the ollama reply passes through' )
	assert.strictEqual( local.source, undefined, 'with no source' )
	assert.strictEqual( local.fault, undefined, 'and no fault' )
	assert.strictEqual( stub.received.length, 1, 'and the live endpoint was reached' )
	pass( 'an ollama reply passes through and reaches its endpoint' )

	stub.close()
}

blocks.favorites = async () => {
	const stub = await startStub()
	stub.handler = ( record, res ) => json( res, { data: [ { id: 'm1' } ] } )

	const entry = { name: 'Cloud', engine: 'openai', host: `${stub.origin}/v1`, apiKey: 'sk-test-key' }
	setProviders({ a: entry, b: entry })
	backend.delete( 'ai/modelFavorites/a' )
	backend.delete( 'ai/modelFavorites/b' )

	// The first toggle, then another provider's set read before anything else, so
	// one shared set would show here (D4).
	assert.deepStrictEqual( LLMao.toggleFavorite( 'a', 'm1' ), { added: true, favorites: [ 'm1' ] }, 'the first toggle adds' )
	assert.deepStrictEqual( LLMao.getFavorites( 'b' ), [], 'another provider keeps its own set' )
	pass( 'a toggle adds for one provider and leaves the other empty' )

	assert.deepStrictEqual( LLMao.toggleFavorite( 'a', 'm1' ), { added: false, favorites: [] }, 'the same call removes' )
	assert.deepStrictEqual( LLMao.getFavorites( 'a' ), [], 'and the set is empty again' )
	pass( 'the same call removes' )

	let refused = null
	try { LLMao.toggleFavorite( 'nope', 'm1' ) } catch( error ){ refused = error }
	assert.strictEqual( refused?.name, 'ProviderConfigError', 'an unknown key throws its config fault' )
	assert.strictEqual( backend.get( 'ai/modelFavorites/nope' ), undefined, 'and stores nothing' )
	pass( 'an unknown key throws and stores nothing' )

	LLMao.toggleFavorite( 'a', 'm1' )
	refused = null
	try { LLMao.toggleFavorite( 'a', '  ' ) } catch( error ){ refused = error }
	assert.strictEqual( refused?.code, 'no_model_id', 'a blank id throws its own code' )
	assert.deepStrictEqual( LLMao.getFavorites( 'a' ), [ 'm1' ], 'and leaves the set unchanged' )
	pass( 'a blank id throws no_model_id and leaves the set unchanged' )

	// A favourite the provider no longer returns is kept, not rewritten (E3).
	LLMao.toggleFavorite( 'a', 'gone' )
	assert.deepStrictEqual( LLMao.getFavorites( 'a' ), [ 'm1', 'gone' ], 'the stale id is stored' )
	stub.received.length = 0
	await LLMao.list( 'a' )
	assert.deepStrictEqual( LLMao.getFavorites( 'a' ), [ 'm1', 'gone' ], 'a listing never rewrites the set' )
	pass( 'a request leaves a stale favourite stored' )

	backend.set( 'ai/modelFavorites/a', 'not-an-array' )
	assert.deepStrictEqual( LLMao.getFavorites( 'a' ), [], 'a stored non-array reads as empty' )
	pass( 'a stored non-array reads as empty' )

	stub.close()
}

blocks['listing-text'] = async () => {
	const formatModelList = require( '../src/commands/dev/ai/model-list.js' )
	const model = name => ({ name })
	const models = [ 'm1', 'm2', 'm3' ].map( model )

	// The hint, character for character (D5), and its footer.
	let text = formatModelList({ key: 'a', models, favorites: [], defaultModel: 'm1', source: 'provider' })
	assert.strictEqual( text.title, 'Models (a)', 'the title names the provider' )
	assert.strictEqual(
		text.body,
		'No favourites for `a`. Use `--all` to see every model, or `ai provider model fav <model>` to add one.',
		'the hint names --all and the favorite command'
	)
	assert.strictEqual( text.footer, 'From the provider', 'and the footer names the provider' )
	pass( 'an empty set prints the hint, under the provider footer' )

	// Favourites only: the non-favourite is absent.
	text = formatModelList({ key: 'a', models, favorites: [ 'm2' ], defaultModel: 'm1', source: 'provider' })
	assert.strictEqual( text.body, '👍 `m2`', 'only the favourite, marked' )
	pass( 'the favourites view shows only favourites' )

	// Both markers on one model: heart first, then the star.
	text = formatModelList({ key: 'a', models, favorites: [ 'm1', 'm2' ], defaultModel: 'm1', source: 'provider' })
	assert.strictEqual( text.body, '👍 `m1` ⭐ (default)\n👍 `m2`', 'a favourite that is the default carries both' )
	pass( 'both markers land on one model, heart first' )

	// --all widens to every model, and still never hints.
	text = formatModelList({ key: 'a', models, favorites: [ 'm2' ], defaultModel: 'm1', source: 'provider', all: true })
	assert.strictEqual( text.body, '`m1` ⭐ (default)\n👍 `m2`\n`m3`', '--all shows everything, marked' )
	pass( '--all shows every model with the markers it earns' )

	text = formatModelList({ key: 'a', models, favorites: [], defaultModel: 'm1', source: 'provider', all: true })
	assert.strictEqual( text.body, '`m1` ⭐ (default)\n`m2`\n`m3`', '--all with no favourites is every model, no hint' )
	pass( '--all with an empty set never hints' )

	// No default: no star anywhere.
	text = formatModelList({ key: 'a', models, favorites: [ 'm1' ], defaultModel: null, source: 'provider' })
	assert.strictEqual( text.body, '👍 `m1`', 'a null default stars nothing' )
	assert.ok( !text.body.includes( '⭐' ), 'and no star appears' )
	pass( 'no default model means no star' )

	// A favourite the list lacks: a stale line after the model lines, favourites view only.
	text = formatModelList({ key: 'a', models, favorites: [ 'm2', 'gone' ], defaultModel: 'm1', source: 'provider' })
	assert.strictEqual( text.body, '👍 `m2`\n`gone` — stale', 'the stale favourite is appended' )

	const all = formatModelList({ key: 'a', models, favorites: [ 'm2', 'gone' ], defaultModel: 'm1', source: 'provider', all: true })
	assert.ok( !all.body.includes( 'stale' ), 'and never under --all' )
	pass( 'a stale favourite is appended in the favourites view only' )

	// An empty list beats the hint, under both views (E1).
	for( const view of [ false, true ] ){
		text = formatModelList({ key: 'a', models: [], favorites: [], defaultModel: 'm1', source: 'config', all: view })
		assert.strictEqual( text.body, 'No models found.', 'an empty list says so' )
		assert.strictEqual( text.footer, null, 'with no footer' )
	}
	pass( 'an empty list prints No models found. under both views' )

	// The three footers, and none for an ollama reply.
	assert.strictEqual( formatModelList({ key: 'a', models, favorites: [], defaultModel: null, source: 'provider' }).footer, 'From the provider' )
	assert.strictEqual( formatModelList({ key: 'a', models, favorites: [], defaultModel: null, source: 'config' }).footer, 'From the configured list' )
	assert.strictEqual( formatModelList({ key: 'a', models, favorites: [], defaultModel: null, source: 'config', fault: 'http 500' }).footer, 'From the configured list (http 500)' )
	assert.strictEqual( formatModelList({ key: 'a', models, favorites: [], defaultModel: null }).footer, null, 'an ollama reply has no footer' )
	pass( 'the footer names the source, and an ollama reply has none' )
}

blocks['listing-replies'] = async () => {
	const stub = await startStub()
	stub.handler = ( record, res ) => json( res, { data: [ { id: 'm1' } ] } )

	setProviders({
		a: { name: 'Local', host: 'http://127.0.0.1:1', 'default-model': 'a-model' },
		b: { name: 'Cloud', engine: 'openai', host: `${stub.origin}/v1`, apiKey: 'sk-test-key', 'default-model': 'm1' },
		empty: { name: 'Bare', engine: 'openai', host: `${stub.origin}/v1`, apiKey: 'sk-test-key' },
	})
	for( const key of [ 'a', 'b', 'empty' ] ) backend.delete( 'ai/modelFavorites', key )
	backend.set( 'ai/provider', 'a' )

	const specs = collect( buildCommands() )

	// The model group holds the listing and the favourites; ollama no longer does.
	assert.ok( specs['provider model'], 'provider model is registered' )
	assert.strictEqual( specs['ollama list'], undefined, 'ollama list is gone' )
	assert.strictEqual( specs['ollama favorite'], undefined, 'ollama favorite is gone' )

	const favorite = specs['provider model fav']
	assert.ok( favorite, 'provider model fav is registered' )

	// Add, then remove: both replies are literal.
	let session = recordingSession()
	await favorite.callback({ args: parseFor( favorite, 'm1 --provider a' ), session })
	assert.strictEqual( session.shown[0], 'Added `m1` — `a` has 1 favourite', 'the add reply is literal' )

	session = recordingSession()
	await favorite.callback({ args: parseFor( favorite, 'm1 --provider a' ), session })
	assert.strictEqual( session.shown[0], 'Removed `m1` — `a` has 0 favourites', 'the remove reply is literal' )
	pass( 'the favourite command adds then removes with its two literal replies' )

	// Several ids in one call: both are added, in the order given.
	session = recordingSession()
	await favorite.callback({ args: parseFor( favorite, 'm2 m3 --provider a' ), session })
	assert.strictEqual( session.shown[0], 'Added `m2`, `m3` — `a` has 2 favourites', 'a batch replies as one list' )
	assert.deepStrictEqual( LLMao.getFavorites( 'a' ), [ 'm2', 'm3' ], 'in the order given' )
	pass( 'one call adds several ids at once' )

	// --provider acts on that provider only.
	session = recordingSession()
	await favorite.callback({ args: parseFor( favorite, 'm2 --provider b' ), session })
	assert.strictEqual( session.shown[0], 'Added `m2` — `b` has 1 favourite', 'b gains it' )
	assert.deepStrictEqual( LLMao.getFavorites( 'a' ), [ 'm2', 'm3' ], "and a's set is unchanged" )
	pass( '--provider acts on that provider only' )

	// A blank argument asks for a model instead of toggling.
	session = recordingSession()
	await favorite.callback({ args: parseFor( favorite, '--provider a' ), session })
	assert.strictEqual( session.shown[0], 'Which model? Use `ai provider model fav <model> [<model>...]`.', 'the blank reply is literal' )
	pass( 'a blank argument asks for a model' )

	// A listing on an entry with no default renders with no star and no throw.
	const list = specs['provider model list']
	assert.ok( list, 'provider model list is registered' )

	backend.set( 'ai/provider', 'empty' )
	session = recordingSession()
	await list.callback({ args: parseFor( list, '--provider empty' ), session })

	const rendered = String( asText( session.shown[ session.shown.length - 1 ] ) )
	assert.ok( !rendered.includes( '⭐' ), 'an entry with no default renders no star' )
	assert.ok( rendered.includes( 'Models (empty)' ), `and still renders: ${rendered.slice( 0, 80 )}` )
	pass( 'a listing on an entry with no default renders with no star' )

	backend.delete( 'ai/provider' )
	backend.delete( 'ai/modelFavorites', 'a' )
	backend.delete( 'ai/modelFavorites', 'b' )
	stub.close()
}

blocks['model-commands'] = async () => {
	const stub = await startStub()
	stub.handler = ( record, res ) => json( res, { data: [ { id: 'm1' }, { id: 'm2' } ] } )

	setProviders({
		a: { name: 'Local', host: 'http://127.0.0.1:1', 'default-model': 'a-model' },
		b: { name: 'Cloud', engine: 'openai', host: `${stub.origin}/v1`, apiKey: 'sk-test-key', 'default-model': 'm1' },
		dead: { name: 'Dead', engine: 'openai', host: 'http://127.0.0.1:1/v1', apiKey: 'sk-test-key', 'default-model': 'd1' },
	})
	for( const key of [ 'a', 'b', 'dead' ] ){
		backend.delete( 'ai/providerDefaultModel', key )
		backend.delete( 'ai/modelFavorites', key )
	}
	backend.set( 'ai/provider', 'b' )

	const specs = collect( buildCommands() )
	const get = specs['provider model get']
	const set = specs['provider model set']
	const list = specs['provider model list']
	const fav = specs['provider model fav']

	for( const [ name, spec ] of Object.entries({ get, set, list, fav }) )
		assert.ok( spec, `provider model ${name} is registered` )
	pass( 'the model group registers get, set, list and fav' )

	// get: the resolved default, with and without --provider.
	let session = recordingSession()
	await get.callback({ args: parseFor( get, '' ), session })
	assert.strictEqual( session.shown[0], 'Default model for `b`: `m1`', 'get reads the current provider' )

	session = recordingSession()
	await get.callback({ args: parseFor( get, '--provider a' ), session })
	assert.strictEqual( session.shown[0], 'Default model for `a`: `a-model`', 'and --provider picks another' )
	pass( 'get shows the resolved default for the current and a named provider' )

	// set: an id the provider lists is accepted.
	session = recordingSession()
	await set.callback({ args: parseFor( set, 'm2 --provider b' ), session })
	assert.strictEqual( session.shown[0], 'Model for `b` set to: `m2`', 'the set reply is literal' )
	assert.strictEqual( LLMao.getDefaultModel( 'b' ), 'm2', 'and it applies' )
	pass( 'set accepts an id the provider lists' )

	// set: an id it does not list is refused and changes nothing.
	session = recordingSession()
	await set.callback({ args: parseFor( set, 'typo --provider b' ), session })
	assert.strictEqual(
		session.shown[0],
		'Failed to set the model: Provider "b" does not list "typo"; use `--force` to set it anyway',
		'the refusal is literal'
	)
	assert.strictEqual( LLMao.getDefaultModel( 'b' ), 'm2', 'and the stored model is unchanged' )
	pass( 'set refuses an unlisted id and stores nothing' )

	// set --force stores it anyway.
	session = recordingSession()
	await set.callback({ args: parseFor( set, 'typo --force --provider b' ), session })
	assert.strictEqual( session.shown[0], 'Model for `b` set to: `typo`', 'the forced reply is literal' )
	assert.strictEqual( LLMao.getDefaultModel( 'b' ), 'typo', 'and the forced id is stored' )
	pass( 'set --force stores an unlisted id' )

	// An unreachable provider cannot be checked, so it never blocks the write.
	stub.received.length = 0
	session = recordingSession()
	await set.callback({ args: parseFor( set, 'anything --provider dead' ), session })
	assert.strictEqual( session.shown[0], 'Model for `dead` set to: `anything`', 'an unchecked id is accepted' )
	assert.strictEqual( LLMao.getDefaultModel( 'dead' ), 'anything', 'and stored' )
	pass( 'an unreachable provider never blocks a set' )

	// set reset clears the override.
	session = recordingSession()
	await set.callback({ args: parseFor( set, 'reset --provider dead' ), session })
	assert.strictEqual( session.shown[0], 'Cleared the model for `dead`, now `d1`', 'the reset reply is literal' )
	assert.strictEqual( LLMao.getDefaultModel( 'dead' ), 'd1', 'and the yml default applies again' )
	pass( 'set reset restores the yml default' )

	// set with no model asks for one.
	session = recordingSession()
	await set.callback({ args: parseFor( set, '--provider b' ), session })
	assert.strictEqual( session.shown[0], 'Which model? Use `ai provider model set <model>`.', 'the blank reply is literal' )
	pass( 'set with no model asks for one' )

	// list: --all shows every model the provider reports.
	backend.set( 'ai/providerDefaultModel/b', 'm1' )
	session = recordingSession()
	await list.callback({ args: parseFor( list, '--all --provider b' ), session })

	const allText = String( asText( session.shown[ session.shown.length - 1 ] ) )
	assert.ok( allText.includes( 'Models (b)' ), `the list names the provider: ${allText.slice( 0, 80 )}` )
	assert.ok( allText.includes( 'm1' ) && allText.includes( 'm2' ), 'and carries every reported id' )
	pass( 'list --all shows every reported model' )

	// fav: one call adds two ids and reports the total, from an empty set.
	backend.delete( 'ai/modelFavorites/b' )
	assert.deepStrictEqual( LLMao.getFavorites( 'b' ), [], 'b starts with no favourites' )

	session = recordingSession()
	await fav.callback({ args: parseFor( fav, 'm1 m2 --provider b' ), session })
	assert.strictEqual( session.shown[0], 'Added `m1`, `m2` — `b` has 2 favourites', `the batch reply is literal: ${session.shown[0]}` )
	assert.deepStrictEqual( LLMao.getFavorites( 'b' ), [ 'm1', 'm2' ], 'both are stored in order' )
	pass( 'fav adds several ids in one call' )

	for( const key of [ 'a', 'b', 'dead' ] ) backend.delete( 'ai/providerDefaultModel', key )
	backend.delete( 'ai/modelFavorites', 'b' )
	backend.delete( 'ai/provider' )
	stub.close()
}

blocks.secrets = async () => {
	const formatModelList = require( '../src/commands/dev/ai/model-list.js' )
	const stub = await startStub()
	const KEY = 'sk-secret-key-123'
	const BODY_MARK = 'provider-body-marker'

	const cases = []

	// Success: a key and a real body, which must not surface as text.
	stub.handler = ( record, res ) => json( res, { data: [ { id: 'm1', object: BODY_MARK } ] } )
	cases.push( { label: 'success', key: 'ok', entry: { name: 'Cloud', engine: 'openai', host: `${stub.origin}/v1`, apiKey: KEY } } )

	// Fallback to the configured list, with each of the four fault classes.
	stub.handler = ( record, res ) => { res.writeHead( 500 ); res.end( BODY_MARK ) }
	cases.push( { label: 'http 500', key: 'status', entry: { name: 'Cloud', engine: 'openai', host: `${stub.origin}/v1`, apiKey: KEY, 'default-model-list': [ 'm1' ] } } )

	stub.handler = ( record, res ) => json( res, { data: [ { id: 'm1' } ] } )
	cases.push( { label: 'no key', key: 'keyless', entry: { name: 'Cloud', engine: 'openai', host: `${stub.origin}/v1`, 'default-model-list': [ 'm1' ] } } )

	cases.push( { label: 'unreachable', key: 'dead', entry: { name: 'Dead', engine: 'openai', host: 'http://127.0.0.1:1/v1', apiKey: KEY, 'default-model-list': [ 'm1' ] } } )

	stub.handler = ( record, res ) => {
		res.writeHead( 200, { 'content-type': 'application/json' } )
		res.end( `${BODY_MARK} not json` )
	}
	cases.push( { label: 'unreachable body', key: 'garbled', entry: { name: 'Cloud', engine: 'openai', host: `${stub.origin}/v1`, apiKey: KEY, 'default-model-list': [ 'm1' ] } } )

	// A host that never answers; closed at the end of the block.
	const slow = http.createServer( () => {} )
	await new Promise( resolve => slow.listen( 0, '127.0.0.1', resolve ) )
	cases.push( { label: 'timeout', key: 'slow', entry: { name: 'Slow', engine: 'openai', host: `http://127.0.0.1:${slow.address().port}/v1`, apiKey: KEY, 'default-model-list': [ 'm1' ] }, slow: true } )

	for( const item of cases ){
		setProviders({ [item.key]: item.entry })
		stub.received.length = 0

		const reply = await LLMao.list( item.key )
		const text = formatModelList({ key: item.key, models: reply.models, favorites: [ 'm1' ], defaultModel: 'm1', source: reply.source, fault: reply.fault })

		assert.ok(
			reply.fault === undefined || /^(no key|timeout|unreachable|http \d{3})$/.test( reply.fault ),
			`${item.label}: the fault is one of D2's classes, got ${reply.fault}`
		)

		for( const [ field, value ] of Object.entries( text ) ){
			const shown = String( value ?? '' )
			assert.ok( !shown.includes( KEY ), `${item.label}: ${field} carries no apiKey` )
			assert.ok( !shown.includes( item.entry.host ), `${item.label}: ${field} carries no host` )
			assert.ok( !shown.includes( BODY_MARK ), `${item.label}: ${field} carries no response body` )
		}

		pass( `${item.label} renders with no key, host or body` )
	}

	slow.closeAllConnections?.()
	slow.close()
	stub.close()
}

blocks['cloud-wire'] = async () => {
	const stub = await startStub()

	// Gemini's OpenAI-compatible endpoint rejects a body carrying `frequency_penalty`
	// with HTTP 400 "Unknown name ... Cannot find field". Reproduce that rule, so the
	// check fails if the cloud row ever maps the name again.
	const GOOGLE_LIKE = name => ({
		error: { code: 400, message: `Invalid JSON payload received. Unknown name "${name}": Cannot find field.`, status: 'INVALID_ARGUMENT' },
	})

	stub.handler = ( record, res ) => {
		if( record.body && 'frequency_penalty' in record.body ){
			res.writeHead( 400, { 'content-type': 'application/json' } )
			return res.end( JSON.stringify( GOOGLE_LIKE( 'frequency_penalty' ) ) )
		}

		json( res, { choices: [ { message: { content: 'ok' }, finish_reason: 'stop' } ] } )
	}

	setProviders({
		cloud: { name: 'Cloud', engine: 'openai', host: `${stub.origin}/v1`, apiKey: 'sk-test-key', 'default-model': 'm1' },
	})

	// A stored bag holding every canonical name, as a real install has.
	backend.set( 'ai/options', { frequencyPenalty: 0, repeatPenalty: 1.05, temperature: 0, topP: 0.9, maxTokens: 64, contextWindow: 4096, stop: [ '<|eot_id|>' ] } )

	stub.received.length = 0
	const reply = await LLMao.chat({ messages: [ { role: 'user', content: 'hi' } ], stream: false })

	assert.strictEqual( reply.message.content, 'ok', 'the call answers' )
	const wire = stub.received.at( -1 ).body
	assert.ok( !( 'frequency_penalty' in wire ), 'the cloud wire bag carries no frequency_penalty' )
	assert.ok( !( 'repeat_penalty' in wire ) && !( 'num_ctx' in wire ), 'nor any ollama-only name' )
	assert.strictEqual( wire.max_tokens, 64, 'the stored maxTokens reaches the wire as max_tokens' )
	assert.strictEqual( wire.temperature, 0, 'so does temperature' )
	pass( 'a stored bag sends no frequency_penalty to a cloud host' )

	// The local engine still gets its frequency and repeat penalties.
	assert.deepStrictEqual(
		LLMao.mapOptions( { frequencyPenalty: 0.4, repeatPenalty: 1.2 }, 'ollama' ),
		{ frequency_penalty: 0.4, repeat_penalty: 1.2 },
		'ollama keeps both penalties'
	)
	pass( 'the ollama row still maps both penalties' )

	backend.delete( 'ai/options' )
	stub.close()
}

// --- Runner -----------------------------------------------------------------

const ORDER = [ 'defaults', 'defaults-commands', 'rename', 'lists', 'favorites', 'listing-text', 'listing-replies', 'model-commands', 'secrets', 'cloud-wire' ]

;( async () => {
	const requested = process.argv[2]

	if( requested && !ORDER.includes( requested ) ){
		console.error( `Unknown block: ${requested}` )
		console.error( `Blocks: ${ORDER.join( ', ' )}` )
		process.exit( 2 )
	}

	for( const name of requested ? [ requested ] : ORDER ){
		if( !blocks[name] ){
			console.log( `SKIP ${name} (not written yet)` )
			continue
		}

		block = name
		await blocks[name]()
	}

	console.log( `\nOK ${checks} checks` )
})().catch( error => {
	console.error( `\nFAILED in ${block || 'setup'}:`, error.message )
	console.error( error.stack )
	process.exit( 1 )
})
