// Scratch proof for T12, T35, T28 and T29: the provider details, the window's
// media order, the digest block and the analysis pass. Run in-sandbox.
require( './guard' )

const path = require( 'path' )
const assert = require( 'assert' )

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

const Media = require( '../src/libs/media.js' )
const LLMao = require( '../src/libs/llmao.js' )
const { MEDIA } = require( '../src/constants/ai.js' )
const assistant = require( '../src/instances/assistant/index.js' )

const warn = console.warn
let warnings = []
console.warn = ( ...args ) => warnings.push( args.join( ' ' ) )

let passed = 0

/** Runs one check, sync or async, and counts it. */
async function check( name, body ){
	await body()
	passed++
	console.log( `PASS ${name}` )
}

function attachment( overrides = {} ){
	return {
		id: 'a1',
		name: 'file.bin',
		contentType: 'application/octet-stream',
		size: 1024,
		url: 'https://example.test/file.bin',
		...overrides,
	}
}

/** A window: one row per message, each row the attachments on that line. */
function windowOf( rows ){
	const discordMessages = rows.map( ( attachments, index ) => ({
		id: `m${index}`,
		content: `line ${index}`,
		attachments: new Map( attachments.map( ( file, at ) => [`${index}-${at}`, file] ) ),
	}) )

	const entries = discordMessages.map( ( message, index ) => ({
		index,
		id: message.id,
		authorId: 'u1',
		content: message.content,
		isSelf: false,
		isBot: false,
	}) )

	return { entries, discordMessages }
}

async function main(){
	// --- T12: the provider details ----------------------------------------
	const realKey = LLMao.getCurrentProviderKey
	const realConfig = LLMao.getProviderConfig
	const realApiKey = LLMao.getApiKey
	const realGetApiKey = LLMao.getApiKey

	LLMao.getCurrentProviderKey = () => 'p1'
	LLMao.getProviderConfig = () => ({ key: 'p1', engine: 'openai', host: 'https://h.test/openai/', defaultModel: 'default-model' })
	LLMao.getApiKey = () => 'secret'

	await check( 'T12 mediaProvider resolves the current entry with the turn model', async () => {
		assert.deepEqual( assistant.mediaProvider( 'turn-model' ), {
			providerKey: 'p1', engine: 'openai', host: 'https://h.test/openai/', apiKey: 'secret', model: 'turn-model',
		})
		assert.equal( assistant.mediaProvider().model, 'default-model', 'falls back to the entry default' )
	})

	await check( 'T12 a broken entry warns once and returns null', async () => {
		warnings = []
		LLMao.getProviderConfig = () => { throw new Error( 'no_host' ) }

		assert.equal( assistant.mediaProvider( 'm' ), null )
		assert.equal( warnings.length, 1, 'one warning' )
		assert.ok( warnings[0].includes( 'no_host' ), 'the reason is kept' )
	})

	LLMao.getProviderConfig = () => ({ key: 'p1', engine: 'openai', host: 'https://h.test/openai/', defaultModel: 'default-model' })

	// --- T35: the ranking --------------------------------------------------
	const image = attachment({ name: 'pic.png', contentType: 'image/png' })
	const audio = attachment({ id: 'a2', name: 'voice.ogg', contentType: 'audio/ogg', duration: 14 })
	const clip = attachment({ id: 'a3', name: 'clip.mp4', contentType: 'video/mp4' })
	const note = attachment({ id: 'a4', name: 'doc.pdf', contentType: 'application/pdf' })

	const window = windowOf([
		[ note ],          // 0: not media
		[ image ],         // 1: older image
		[ clip ],          // 2: the picked clip
		[ audio, image ],  // 3: the focus message, newest
	])

	await check( 'T35 collectMedia keeps media only: picked, then focus, then newest', async () => {
		const items = assistant.collectMedia({ ...window, focusIndex: 3, watchMessageIndex: 2 })

		assert.deepEqual(
			items.map( item => `${item.entry.index}:${item.kind}` ),
			['2:video', '3:audio', '3:image', '1:image'],
			'the picked clip outranks the newest file; one message keeps its own order',
		)
		assert.ok( items.every( item => item.attachment !== note ), 'a pdf is not media' )
		assert.equal( items.at( -1 ).cached, false, 'nothing described yet' )
	})

	await check( 'T35 no pick ranks the focus first; a null focus and an empty window are fine', async () => {
		const noPick = assistant.collectMedia({ ...window, focusIndex: 3, watchMessageIndex: null })
		assert.equal( noPick[0].entry.index, 3 )
		assert.equal( noPick.at( -1 ).entry.index, 1 )

		const noFocus = assistant.collectMedia({ ...window, focusIndex: null, watchMessageIndex: null })
		assert.equal( noFocus[0].entry.index, 3, 'newest wins' )

		assert.deepEqual( assistant.collectMedia({ entries: [], discordMessages: [] }), [] )
	})

	// --- T28: the block ---------------------------------------------------
	await check( 'T28 the block is framed and carries one line per digest', async () => {
		Media.writeDigest( image, { text: 'A small red square on a white background.', seconds: null })
		Media.writeDigest( audio, { text: 'Someone says hello, twice.', seconds: 14 } )

		const block = assistant.formatMediaPreamble( assistant.collectMedia({ ...window, focusIndex: 3, watchMessageIndex: null }) )
		const lines = block.split( '\n' )

		assert.equal( lines[0], '[MEDIA DESCRIPTIONS]' )
		assert.ok( lines[1].startsWith( 'Quoted descriptions' ) )
		assert.ok( lines.includes( '[3] [audio 0:14]: Someone says hello, twice.' ), 'the audio line' )
		assert.ok( lines.includes( '[1] [image]: A small red square on a white background.' ), 'the image line' )
		assert.ok( !lines.some( line => line.includes( 'clip.mp4' ) ), 'no line for a file without a digest' )
		assert.ok( block.includes( 'Do not claim to have watched' ) )
	})

	await check( 'T28 no digest anywhere gives an empty string, not empty framing', async () => {
		Media.digests.delete( Media.digestKey( image ) )
		Media.digests.delete( Media.digestKey( audio ) )

		assert.equal( assistant.formatMediaPreamble( assistant.collectMedia({ ...window, focusIndex: 3 }) ), '' )
	})

	// --- T29: the pass ----------------------------------------------------
	const analyzed = []
	const realAnalyze = Media.analyze

	try {
		Media.analyze = async ({ attachment: file, kind }) => {
			// Mimic the real dispatcher's cache read: the same file on two
			// transcript lines is analyzed once (T27, E3).
			const cached = Media.readDigest( file )

			if( cached ) return cached

			analyzed.push( `${file.name}:${kind}` )

			return Media.writeDigest( file, {
				text: `${file.name} described in enough characters.`,
				seconds: kind === 'audio' ? 14 : null,
			})
		}

		await check( 'T29 an unpicked clip is never analyzed', async () => {
			analyzed.length = 0
			Media.resetFailures()

			const block = await assistant.prepareMediaPreamble({ ...window, focusIndex: 3, model: 'm', watchMessageIndex: null, channelId: 'c1' })

			assert.deepEqual( analyzed, ['voice.ogg:audio', 'pic.png:image'], 'the clip is skipped, the rest analyzed' )
			assert.ok( !analyzed.some( name => name.startsWith( 'clip.mp4' ) ), 'no watch happened' )
			assert.ok( block.includes( '[MEDIA DESCRIPTIONS]' ) )
			assert.ok( !block.includes( '[video' ), 'an unwatched clip has no digest line' )
		})

		await check( 'T29 the cap analyzes three files, the picked clip first', async () => {
			const extra = attachment({ id: 'a5', name: 'extra.png', contentType: 'image/png' })
			const four = windowOf([[image, audio, clip, extra]])

			analyzed.length = 0
			warnings = []
			Media.resetFailures()
			Media.digests.delete( Media.digestKey( image ) )
			Media.digests.delete( Media.digestKey( audio ) )
			Media.digests.delete( Media.digestKey( clip ) )
			Media.digests.delete( Media.digestKey( extra ) )

			await assistant.prepareMediaPreamble({ ...four, focusIndex: 0, model: 'm', watchMessageIndex: 0, channelId: 'c1' })

			assert.equal( analyzed.length, MEDIA.MAX_ATTACHMENTS_PER_TURN, 'exactly the cap' )
			assert.ok( analyzed[0].startsWith( 'clip.mp4' ), 'the picked clip goes first' )
			assert.ok( !analyzed.some( name => name.startsWith( 'extra.png' ) ), 'the fourth file waits for a later turn' )
		})

		await check( 'T29 a second pass over a described window calls nothing', async () => {
			const cachedWindow = windowOf([[image, audio]])

			analyzed.length = 0
			Media.writeDigest( image, { text: 'A red square.', seconds: null })
			Media.writeDigest( audio, { text: 'Someone says hello.', seconds: 14 } )

			const first = await assistant.prepareMediaPreamble({ ...cachedWindow, focusIndex: 0, model: 'm', channelId: 'c1' })
			const second = await assistant.prepareMediaPreamble({ ...cachedWindow, focusIndex: 0, model: 'm', channelId: 'c1' })

			assert.equal( analyzed.length, 0, 'nothing was called in either pass' )
			assert.equal( second, first, 'the same block both times' )
		})

		await check( 'T29 an empty window gives no block; cached digests render without a usable provider', async () => {
			assert.equal( await assistant.prepareMediaPreamble({ entries: [], discordMessages: [], focusIndex: null, model: 'm' }), '' )

			const provider = assistant.mediaProvider
			assistant.mediaProvider = () => null

			try {
				// T12.57: cached digests stay available when provider resolution fails.
				const cachedBlock = await assistant.prepareMediaPreamble({ ...window, focusIndex: 3, model: 'm' })
				assert.ok( cachedBlock.includes( '[MEDIA DESCRIPTIONS]' ), 'cached digests still render' )
				assert.ok( cachedBlock.includes( '[3] [audio 0:14]:' ), 'the cached audio line is kept' )

				// No provider and nothing cached: no analysis and no block.
				Media.digests.delete( Media.digestKey( image ) )
				Media.digests.delete( Media.digestKey( audio ) )
				Media.digests.delete( Media.digestKey( clip ) )
				Media.resetFailures()
				analyzed.length = 0

				const uncached = await assistant.prepareMediaPreamble({ ...window, focusIndex: 3, model: 'm' })
				assert.deepEqual( analyzed, [], 'no analysis without a provider' )
				assert.equal( uncached, '', 'nothing cached, nothing to render' )
			} finally {
				assistant.mediaProvider = provider
			}
		})
	} finally {
		Media.analyze = realAnalyze
		LLMao.getCurrentProviderKey = realKey
		LLMao.getProviderConfig = realConfig
		LLMao.getApiKey = realApiKey || realGetApiKey
	}

	console.warn = warn
	console.log( `OK ${passed} media pass checks` )
}

main().catch( error => {
	console.warn = warn
	console.error( error )
	process.exit( 1 )
} )
