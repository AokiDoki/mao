// Loaded first by every harness in tests/: it makes it impossible for a run to
// start the bot.
//
// `src/libs/llmao.js` reads `@/index` (`:25`) and `@/instances/bakadb` (`:26`),
// and the real `src/index.js` runs `main()` at module load (`:71`), which reaches
// `services.init()` and `client.login( tokens.discord[...] )`
// (`src/instances/client.js:84`). A harness that forgets a stub would therefore
// boot a second mao against the owner's token and open the real `./bdb`.
//
// So this file seeds `require.cache` in front of those modules before anything
// else is required: the index double points `root` at a throwaway temp folder
// (nothing is written into the repo), the client double has no `login`, and the
// bakadb double is a plain in-memory Map. A harness that wants its own doubles
// simply overwrites the same cache keys afterwards, which is what they already do.
//
// The client double's `login` throws, so any future harness that reassembles a
// login path fails loudly instead of messaging Discord.
const fs = require( 'fs' )
const os = require( 'os' )
const path = require( 'path' )
const YAML = require( 'yaml' )

const ROOT = path.resolve( __dirname, '..' )

// `src/alias.js` gives a yml require its parsed object. The index double above
// keeps that file from loading, and a harness installs its own plain alias, so
// teach the loader itself: every harness can then read `@/config.yml` and
// `@/tokens.yml` as data.
for( const ext of [ '.yml', '.yaml' ] )
	require.extensions[ext] = ( module, filename ) => {
		module.exports = YAML.parse( fs.readFileSync( filename, 'utf8' ) )
	}

/** A fresh directory per run, so generated files never land in the repo. */
const TMP_ROOT = fs.mkdtempSync( path.join( os.tmpdir(), 'mao-test-' ) )

/** Registers `exports` for every spelling a require could resolve to. */
function seed( rel, exports ){
	const file = path.resolve( ROOT, rel )
	for( const id of new Set( [ file, file.endsWith( '.js' ) ? file : `${file}.js`, file.replace( /\.js$/, '' ), `${file}/index.js` ] ) ){
		require.cache[ id ] = { id, filename: id, loaded: true, exports }
	}
}

// --- The bot's entry point ---------------------------------------------------

const indexStub = {
	iom: 'mao',
	flags: { dev: false },
	verbose: { SM: false },
	startedAt: Date.now(),
	initializedIn: -1,
	initializedAt: -1,
	isLoggedIn: false,
	loggedIn: -1,
	root: TMP_ROOT,
}

// --- Discord -----------------------------------------------------------------

const neverReady = new Promise( () => {} )

const clientStub = {
	user: { id: 'bot', tag: 'bot#0000' },
	whenReady: neverReady,
	on(){ return this },
	once(){ return this },
	off(){ return this },
	emit(){ return false },
	login(){
		throw new Error( 'tests/guard.js: a harness tried to log in to Discord' )
	},
	destroy(){},
}

// --- The database ------------------------------------------------------------

/** One nested store behind bakadb's variadic path accessors. */
function makeDbStub(){
	const store = {}
	const parts = args => args.join( '/' ).split( /[/.]+/ ).filter( Boolean )

	return {
		store,
		get( ...args ){
			let node = store
			for( const part of parts( args ) ){
				if( node == null || typeof node !== 'object' ) return undefined
				node = node[part]
			}
			return node
		},
		set( ...args ){
			const value = args.pop()
			const keys = parts( args )
			let node = store
			for( const part of keys.slice( 0, -1 ) ){
				if( node[part] == null || typeof node[part] !== 'object' ) node[part] = {}
				node = node[part]
			}
			node[keys.at( -1 )] = value
		},
		delete( ...args ){
			const keys = parts( args )
			let node = store
			for( const part of keys.slice( 0, -1 ) ){
				if( node == null || typeof node !== 'object' ) return false
				node = node[part]
			}
			if( node && typeof node === 'object' ) delete node[keys.at( -1 )]
			return true
		},
		save(){},
		load(){ return Promise.resolve( true ) },
	}
}

const dbStub = makeDbStub()

seed( 'src/index.js', indexStub )
seed( 'src/instances/client.js', clientStub )
seed( 'src/instances/bakadb/index.js', dbStub )

/** True once something has loaded the real entry point or client despite the guard. */
function botWasLoaded(){
	const real = [ path.resolve( ROOT, 'src/index.js' ), path.resolve( ROOT, 'src/instances/client.js' ) ]
	return real.some( file => {
		const cached = require.cache[file]
		return cached && cached.exports !== indexStub && cached.exports !== clientStub
	} )
}

module.exports = { ROOT, TMP_ROOT, index: indexStub, client: clientStub, db: dbStub, botWasLoaded }
