// Probe: load src/instances/assistant offline by stubbing the modules it pulls at load time.
const path = require( 'path' )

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

const stub = ( rel, exports ) => {
	for( const p of [ rel, rel.replace( /\.js$/, '' ) ] ){
		const id = path.resolve( __dirname, '..', p )
		require.cache[id] = { id, filename: id, loaded: true, exports }
	}
}

stub( 'src/index.js', { root: __dirname, flags: { dev: false } } )

const backend = new Map()
stub( 'src/instances/bakadb/index.js', { get: k => backend.get( k ), set(){}, save(){} } )
stub( 'src/instances/client.js', { user: { id: 'bot' } } )
stub( 'src/instances/meta-data-store.js', { add(){}, resolve(){ return false } } )
stub( 'src/ai-tools/index.js', { webSearch: { run: async () => null } } )
stub( 'src/libs/printify.js', s => s )
stub( 'src/libs/message-manager/response.js', { splitMessageMarkdown: s => [ s ] } )

try {
	const assistant = require( '../src/instances/assistant/index.js' )
	console.log( 'LOADED', typeof assistant, typeof assistant.planToolCall, typeof assistant.parseToolArguments )
	console.log( 'object ->', assistant.parseToolArguments({ a: 1 }) )
	console.log( 'string ->', assistant.parseToolArguments('{"a":1}') )
	console.log( 'junk ->', assistant.parseToolArguments('nope') )
} catch( error ){
	console.log( 'FAILED:', error.message )
	console.log( ( error.stack || '' ).split( '\n' ).slice( 0, 5 ).join( '\n' ) )
}
