// Throwaway check: a missing providers file is generated with the documented header.
// Run with: node tests/file-template-check.js
const path = require( 'path' )
const fs = require( 'fs' )
const os = require( 'os' )
const assert = require( 'assert' )

// Must come first: llmao reads `@/index`, whose file body would start the bot.
require( './guard' )

global.alias = function( originalRequire ){
	const srcRoot = path.resolve( __dirname, '..', 'src' )
	const resolve = p => p.startsWith( '@/' ) ? path.join( srcRoot, p.substring( 1 ) ) : p

	function aliased( p, dropCache ){
		if( dropCache && originalRequire.cache[originalRequire.resolve( resolve( p ) )] )
			delete originalRequire.cache[originalRequire.resolve( resolve( p ) )]

		return originalRequire( resolve( p ) )
	}

	for( const k in originalRequire )
		aliased[k] = originalRequire[k]

	return aliased
}

const dir = fs.mkdtempSync( path.join( os.tmpdir(), 'mao-template-' ) )

for( const key of [ 'index', 'index.js' ] ){
	const id = path.resolve( __dirname, '..', 'src', key )
	require.cache[id] = { id, filename: id, loaded: true, exports: { root: dir, flags: { dev: false } } }
}

// bakadb and the Discord/client instances are not needed for loadProviders.
for( const rel of [ 'src/instances/bakadb', 'src/instances/bakadb/index.js', 'src/instances/client', 'src/instances/client.js' ] ){
	const id = path.resolve( __dirname, '..', rel )
	require.cache[id] = { id, filename: id, loaded: true, exports: { get(){}, set(){}, save(){}, user: { id: 'bot' } } }
}

const file = path.join( dir, 'completion-providers.yml' )
assert.ok( !fs.existsSync( file ), 'no file before the module loads' )

const YAML = require( 'yaml' )
// The module itself constructs the one LLMao, whose constructor loads the providers.
require( '../src/libs/llmao.js' )

assert.ok( fs.existsSync( file ), 'a missing file is generated' )

const text = fs.readFileSync( file, 'utf8' )

for( const field of [ 'engine', 'host', 'apiKey', 'model', 'models', 'reasoning', 'jsonMode' ] )
	assert.ok( text.includes( field ), `the header documents ${field}` )

assert.ok( text.startsWith( '# Completion providers' ), 'the header is first' )

const parsed = YAML.parse( text )
assert.deepStrictEqual( Object.keys( parsed ), [ 'default' ], 'only the local entry is live' )
assert.strictEqual( parsed.default.engine, 'ollama' )
assert.strictEqual( parsed.default.host, 'http://localhost:11434' )

console.log( 'OK generated file: header documents every field, one live ollama entry' )
