// Probe: load the dev ai command module offline by stubbing config.yml and
// the Discord embed/emoji helpers, then run the provider subcommands.
const path = require( 'path' )
global.alias = function( originalRequire ){
	const root = path.resolve( __dirname, '..', 'src' )
	const resolve = p => p.startsWith( '@/' ) ? path.join( root, p.substring( 1 ) ) : p
	function aliased( p ){ return originalRequire( resolve( p ) ) }
	for( const k in originalRequire ) aliased[k] = originalRequire[k]
	return aliased
}

const rootStub = { root: path.resolve( __dirname, '..' ), flags: { dev: false } }
for( const key of [ 'index', 'index.js' ] ){
	const id = path.resolve( __dirname, '..', 'src', key )
	require.cache[id] = { id, filename: id, loaded: true, exports: rootStub }
}

const stub = ( rel, exports ) => {
	for( const p of [ rel, rel.replace( /\.js$/, '' ) ] ){
		const id = path.resolve( __dirname, '..', p )
		require.cache[id] = { id, filename: id, loaded: true, exports }
	}
}

stub( 'src/config.yml', { maoclr: 0 } )
stub( 'src/instances/client.js', { user: { id: 'bot' } } )
stub( 'src/instances/bakadb/index.js', { get(){ return undefined }, set(){}, save(){} } )
stub( 'src/instances/bakadb', { get(){ return undefined }, set(){}, save(){} } )
stub( 'src/instances/meta-data-store.js', { add(){}, resolve(){ return false } } )
stub( 'src/ai-tools/index.js', { webSearch: { run: async () => null } } )
stub( 'src/libs/printify.js', s => s )
stub( 'src/libs/message-manager/response.js', { splitMessageMarkdown: s => [ s ] } )

// A tiny Embed double: enough for .setTitle/.setDescription/.addFields/.data.
function Embed(){
	const data = { title: null, description: null, fields: [] }
	return {
		data,
		setTitle( t ){ data.title = t; return this },
		setDescription( d ){ data.description = d; return this },
		addFields( ...f ){ data.fields.push( ...f ); return this },
	}
}
stub( 'src/utils/Embed', Embed )
stub( 'src/utils/processing', () => '...' )
stub( 'src/utils/emojis', { get: () => null } )

const LLMao = require( '../src/libs/llmao.js' )
const command = require( '../src/commands/dev/ai/index.js' )

const cmds = {}
function makeCmd( name ){
	const node = {
		name,
		subcommands: {},
		addSubcommand( spec ){
			const c = makeCmd( spec.aliases.split( ' ' )[0] )
			c.spec = spec
			this.subcommands[c.name] = c
			return c
		},
	}
	cmds[name] = node
	return node
}

const root = makeCmd( 'ai' )
command.init({ addCommand: () => root })

LLMao.providers = { cloud: { engine: 'openai', host: 'http://127.0.0.1/v1', apiKey: 'sk-test-key', model: 'test-model' } }
LLMao.loadProviders = function(){ return this.providers }

const session = { update: value => value }
;( async () => {
	const list = await root.subcommands.provider.subcommands.list.spec.callback({ session })
	console.log( 'LIST:', JSON.stringify( list.data, null, 2 ) )
	const current = await root.subcommands.provider.subcommands.current.spec.callback({ session })
	console.log( 'CURRENT:', JSON.stringify( current.data, null, 2 ) )
})().catch( e => { console.error( 'FAILED', e ); process.exit( 1 ) } )
