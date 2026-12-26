// Scratch proof for T27's dispatcher, run in-sandbox. Loads the guard first so
// nothing can boot the bot, then stubs the analyzer seam.
require( './guard' )

const path = require( 'path' )
const assert = require( 'assert' )

// The same alias shim tests/transcript-check.js installs: src files call
// `require = global.alias( require )` at load, so it must exist first.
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
const { MEDIA } = require( '../src/constants/ai.js' )

const warn = console.warn
let warnings = []
console.warn = ( ...args ) => warnings.push( args.join( ' ' ) )

function attachment( overrides = {} ){
	return {
		id: 'a1',
		duration: null,
		name: 'clip.mp3',
		contentType: 'audio/mpeg',
		size: 1024,
		url: 'https://example.test/clip.mp3?ex=abc&is=def&hm=ghi',
		...overrides,
	}
}

const provider = { providerKey: 'p1', engine: 'openai', host: 'api.example.test', apiKey: 'k', model: 'test-model' }

const run = async () => {
	let calls = []
	const realImage = Media.KINDS.image.analyze
	const realAudio = Media.KINDS.audio.analyze

	const swap = ( kind, answer ) => {
		Media.KINDS[kind].analyze = async ({ attachment: file }) => {
			calls.push( file )
			return answer
		}
	}

	// 1. Kind missing (no KINDS row): null, no warning, no call (E2).
	Media.resetFailures()
	calls = []
	const doc = attachment({ name: 'notes.pdf', contentType: 'application/pdf' })
	assert.equal( await Media.analyze({ attachment: doc, kind: 'document', provider, logPrefix: '[t]' }), null )
	assert.equal( calls.length, 0, 'no call for a kind without a row' )
	assert.equal( warnings.length, 0, 'no warning for a kind without a row' )
	const video = attachment({ name: 'clip.mp4', contentType: 'video/mp4' })
	assert.ok( Media.tagFor( video ) === '[video — not watched]' )

	// 2. One call, one write, correct seconds.
	Media.resetFailures()
	calls = []
	warnings = []
	swap( 'audio', { text: 'A voice says hello, twice.', seconds: 14.4 } )
	const clip = attachment()
	const first = await Media.analyze({ attachment: clip, kind: 'audio', provider, logPrefix: '[t]' } )
	assert.equal( calls.length, 1, 'one analysis call' )
	assert.equal( first.text, 'A voice says hello, twice.' )
	assert.equal( first.seconds, 14.4 )
	assert.ok( Media.readDigest( clip ), 'stored in the cache' )
	assert.equal( Media.tagFor( clip ), '[audio]', 'D10: no attachment.duration, so the tag carries none' )
	assert.equal( Media.tagFor({ ...clip, duration: 14.4 }), '[audio 0:14]' )

	// 3. A second pass reads the cache: no call, same record (R4).
	const second = await Media.analyze({ attachment: attachment(), kind: 'audio', provider, logPrefix: '[t]' } )
	assert.equal( calls.length, 1, 'no second call' )
	assert.deepEqual( second, first )

	// 4. Over the size bound: refused before any call, warned once, not cached (R7).
	Media.resetFailures()
	calls = []
	warnings = []
	const big = attachment({ name: 'huge.mp3', size: MEDIA.MAX_AUDIO_BYTES + 1 })
	assert.equal( await Media.analyze({ attachment: big, kind: 'audio', provider, logPrefix: '[t]' }), null )
	assert.equal( calls.length, 0, 'no call over the bound' )
	assert.equal( warnings.length, 1, 'one warning' )
	assert.equal( Media.readDigest( big ), null, 'nothing cached' )
	assert.ok( Media.isFailed( big ) )

	// 5. The failure memory stops a retry, silently (D12).
	warnings = []
	assert.equal( await Media.analyze({ attachment: big, kind: 'audio', provider, logPrefix: '[t]' }), null )
	assert.equal( warnings.length, 0, 'warned only once per file' )

	// 6. An engine that cannot carry a part never downloads (E7).
	Media.resetFailures()
	calls = []
	warnings = []
	const ollama = attachment({ id: 'a9', name: 'other.mp3' })
	assert.equal( await Media.analyze({ attachment: ollama, kind: 'audio', provider: { ...provider, engine: 'ollama' }, logPrefix: '[t]' }), null )
	assert.equal( calls.length, 0, 'no call on ollama' )
	assert.equal( warnings.length, 1 )
	assert.ok( Media.isFailed( ollama ) )

	// 7. A blank or below-floor answer is not a failure (E10): nothing cached,
	// no warning, key stays out of the failure set so a later turn retries.
	Media.resetFailures()
	calls = []
	warnings = []
	swap( 'audio', { text: '   ', seconds: 3 } )
	const blank = attachment({ id: 'a10', name: 'blank.mp3' })
	assert.equal( await Media.analyze({ attachment: blank, kind: 'audio', provider, logPrefix: '[t]' }), null )
	assert.equal( Media.readDigest( blank ), null, 'nothing cached' )
	assert.equal( warnings.length, 0, 'an empty answer is not warned about' )
	assert.equal( Media.isFailed( blank ), false, 'and not remembered as a failure' )
	swap( 'audio', { text: 'short', seconds: 3 } )
	assert.equal( await Media.analyze({ attachment: blank, kind: 'audio', provider, logPrefix: '[t]' }), null )
	assert.equal( Media.isFailed( blank ), false, 'a below-floor answer is not a failure either' )
	assert.equal( calls.length, 2, 'the second turn analyzes again' )

	// 8. A throwing analyzer is caught, warned once, and not cached.
	Media.resetFailures()
	calls = []
	warnings = []
	Media.KINDS.audio.analyze = async () => { throw new Error( 'boom' ) }
	const thrown = attachment({ id: 'a11', name: 'throw.mp3' })
	assert.equal( await Media.analyze({ attachment: thrown, kind: 'audio', provider, logPrefix: '[t]' }), null )
	assert.equal( warnings.length, 1, 'one warning for a throw' )
	assert.ok( warnings[0].includes( 'boom' ), 'the reason is kept' )
	assert.equal( Media.readDigest( thrown ), null )
	assert.equal( Media.isFailed( thrown ), true )
	// A failure returns null but can also throw? no: a throw is caught here.
	swap( 'audio', { text: 'back to normal.' } )

	// 8b. Short model text plus a duration prefix stays under the floor: the
	// prefix must not lift a near-empty answer over MIN_DIGEST_CHARS (T1.29).
	Media.resetFailures()
	warnings = []
	const realWrite = Media.writeDigest
	const prefixed = attachment({ id: 'a12', name: 'prefixed.mp4', contentType: 'video/mp4', size: 1024, url: 'https://example.test/prefixed.mp4' })
	const shortWithPrefix = realWrite( prefixed, { text: 'a cat', seconds: 180, prefix: '[first 60s of 3:00] ' } )
	assert.equal( shortWithPrefix, null, 'a short answer under the floor is not stored, prefix or not' )
	assert.equal( Media.readDigest( prefixed ), null )
	const longWithPrefix = realWrite( prefixed, { text: 'A cat jumps onto a desk and knocks a cup over.', seconds: 180, prefix: '[first 60s of 3:00] ' } )
	assert.ok( longWithPrefix.text.startsWith( '[first 60s of 3:00] A cat jumps' ), 'the prefix is stored with the accepted text' )

	// 9. A missing url is refused outright.
	Media.resetFailures()
	warnings = []
	assert.equal( await Media.analyze({ attachment: attachment({ url: '' }), kind: 'audio', provider, logPrefix: '[t]' }), null )
	assert.equal( warnings.length, 0, 'no warning for a file with no url' )

	Media.KINDS.image.analyze = realImage
	Media.KINDS.audio.analyze = realAudio
	console.warn = warn
	console.log( 'OK dispatcher: order cache -> failure -> size -> engine -> one call -> one write' )
}

run().catch( error => {
	console.warn = warn
	console.error( error )
	process.exit( 1 )
} )
