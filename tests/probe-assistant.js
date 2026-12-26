// Probe: can src/instances/assistant load offline with the same stubs provider-check.js uses?
const path = require( 'path' )

global.alias = function( originalRequire ){
	const root = path.resolve( __dirname, '..', 'src' )
	const resolve = p => p.startsWith( '@/' ) ? path.join( root, p.substring( 1 ) ) : p

	function aliased( p ){ return originalRequire( resolve( p ) ) }

	for( const k in originalRequire )
		aliased[k] = originalRequire[k]

	return aliased
}

const rootStub = { root: __dirname, flags: { dev: false } }
for( const key of ['index', 'index.js'] ){
	const id = path.resolve( __dirname, '..', 'src', key )
	require.cache[id] = { id, filename: id, loaded: true, exports: rootStub }
}

const backend = new Map()
const dbStub = { get: key => backend.get( key ), set(){}, save(){} }
for( const p of [ 'src/instances/bakadb/index.js', 'src/instances/bakadb' ] ){
	const id = path.resolve( __dirname, '..', p )
	require.cache[id] = { id, filename: id, loaded: true, exports: dbStub }
}

// assistant requires the Discord client and the metadata store at load time.
const clientStub = { user: { id: 'bot' } }
for( const p of [ 'src/instances/client.js', 'src/instances/client' ] ){
	const id = path.resolve( __dirname, '..', p )
	require.cache[id] = { id, filename: id, loaded: true, exports: clientStub }
}

const metaStub = { add(){}, resolve(){ return false } }
for( const p of [ 'src/instances/meta-data-store.js', 'src/instances/meta-data-store' ] ){
	const id = path.resolve( __dirname, '..', p )
	require.cache[id] = { id, filename: id, loaded: true, exports: metaStub }
}

try {
	const assistant = require( '../src/instances/assistant/index.js' )
	console.log( 'LOADED', typeof assistant, typeof assistant.planToolCall, typeof assistant.parseToolArguments )
	console.log( 'parse object ->', assistant.parseToolArguments({ a: 1 }) )
	console.log( 'parse string ->', assistant.parseToolArguments('{"a":1}') )
	console.log( 'parse junk ->', assistant.parseToolArguments('nope') )
} catch( error ){
	console.log( 'FAILED:', error.message )
	console.log( ( error.stack || '' ).split( '\n' ).slice( 0, 6 ).join( '\n' ) )
}
