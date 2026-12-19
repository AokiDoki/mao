// eslint-disable-next-line no-global-assign
require = global.alias(require)

const { flags } = require( '@/index' )
const { includeFiles } = require( '@/utils/includeFiles' )
const BakaDB = require( '@/libs/bakadb' )
const isLaunchedFromMain = require( '@/isLaunchedFromMain' )

const bakadb = new BakaDB({
	coders: {
		Function: {
			serialize: func => 'Function:' + String( func ),
			deserialize: str => `require = global.alias(require); ${eval( str )}`,
		},
	},
	debugMode: flags.dev,
	// Loaded but not the bot itself (a test): every read works, every mutation
	// stays in memory, and save() writes nothing.
	persist: isLaunchedFromMain,
})

includeFiles({
	text: "[BakaDB] Initializing coders",
	query: './coders/*.js',
	callback: init => {
		init( bakadb )
	},
	cwd: __dirname,
})

bakadb.init( flags.dev ? './dev/bdb' : './bdb' )

// Only the bot keeps its own file up to date; a loaded copy never writes it.
if( isLaunchedFromMain )
	bakadb.autoSave( 5 * 60 )

bakadb.on( 'missing-serializer', serializer => console.warn( `[BakaDB] [WARNING] Missing "${serializer}" serializer` ) )
bakadb.on( 'missing-deserializer', deserializer => console.warn( `[BakaDB] [WARNING] Missing "${deserializer}" deserializer` ) )
module.exports = bakadb