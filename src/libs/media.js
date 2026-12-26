// eslint-disable-next-line no-global-assign
require = global.alias( require )

// One analysis per file, ever: whatever a model said about an attachment is
// stored under its digest key and read from there on every later turn, so a
// repeated file costs no download, no ffmpeg run and no model call.

const { createHash, randomUUID } = require( 'crypto' )
const cp = require( 'child_process' )
const fs = require( 'fs' )
const path = require( 'path' )
const bakadb = require( '@/instances/bakadb' )
const BakaCache = require( '@/libs/bakadb/cache' )
const downloadURL = require( '@/utils/download-url' )
const { DB_PATH, MEDIA } = require( '@/constants/ai' )
const tempFolder = require( '@/constants/temp-folder' )

/** The bundled binary's path, or null on a platform it does not ship for (R7). */
const ffmpegPath = require( 'ffmpeg-static' )

/** keyed by digestKey(): one record per file, for the life of the process. */
const digests = new BakaCache( bakadb, DB_PATH.MEDIA_DIGESTS, { segmentSize: 50 } )

/** 'image' | 'audio' | 'video' | null, from the content type alone (E6). */
function kindOf( attachment ){
	const type = typeof attachment?.contentType === 'string' ? attachment.contentType.toLowerCase() : ''
	if( type.startsWith( 'image/' ) ) return 'image'
	if( type.startsWith( 'audio/' ) ) return 'audio'
	if( type.startsWith( 'video/' ) ) return 'video'
	return null
}

/** sha256 hex of `name|size|contentType|url without query` (D2). */
function digestKey( attachment ){
	const url = typeof attachment?.url === 'string' ? attachment.url.split( '?' )[0] : ''
	return createHash( 'sha256' )
		.update( `${attachment?.name || ''}|${attachment?.size || 0}|${attachment?.contentType || ''}|${url}` )
		.digest( 'hex' )
}

/** { text, seconds } or null; reads the cache only, never the network. */
function readDigest( attachment ){
	if( !kindOf( attachment ) ) return null
	const value = digests.get( digestKey( attachment ) )
	return value && typeof value.text === 'string' && value.text ? value : null
}

/**
 * Stores a digest, or returns `null` when the model's own answer is under the
 * floor (E10, T1.29). `value` is `{ text, seconds, prefix? }`: the floor and the
 * trim apply to `text` before `prefix` is put in front, so a duration prefix can
 * never lift a near-empty answer over the floor. The stored record is always
 * `{ text, seconds }` with `seconds` a finite number or `null` (T1.30).
 */
function writeDigest( attachment, value ){
	const body = String( value?.text || '' ).trim().slice( 0, MEDIA.DIGEST_MAX_CHARS )
	if( body.length < MEDIA.MIN_DIGEST_CHARS ) return null
	const prefix = typeof value?.prefix === 'string' ? value.prefix : ''
	const record = {
		text: `${prefix}${body}`.slice( 0, MEDIA.DIGEST_MAX_CHARS + prefix.length ),
		seconds: Number.isFinite( value?.seconds ) ? value.seconds : null,
	}
	digests.set( digestKey( attachment ), record, MEDIA.DIGEST_TTL_MS )
	return record
}

/** Runs ffmpeg with a timeout; resolves `{ ok, stderr }` and never rejects. */
function runFfmpeg( args, timeout = MEDIA.FFMPEG_TIMEOUT_MS ){
	if( !ffmpegPath )
		return Promise.resolve({ ok: false, stderr: 'ffmpeg-static is not available on this platform' })

	return new Promise( resolve => {
		let settled = false
		const finish = result => {
			if( settled ) return
			settled = true
			resolve( result )
		}

		let child

		try {
			child = cp.spawn( ffmpegPath, [ '-hide_banner', ...args ], { timeout } )
		} catch( error ){
			finish({ ok: false, stderr: error.message })
			return
		}

		let stderr = ''
		child.stderr.on( 'data', chunk => { stderr += chunk.toString() } )
		child.once( 'error', error => finish({ ok: false, stderr: error.message }) )
		child.once( 'close', code => finish({ ok: code === 0, stderr }) )
	})
}

/** The source's length in seconds from ffmpeg's `Duration: 00:03:00.00`, or null. */
async function probeSeconds( file ){
	// ffmpeg with no output writes the header and exits non-zero, so `ok` is
	// ignored here: the Duration line is the whole point.
	const { stderr } = await runFfmpeg( [ '-i', file ] )
	const match = /Duration:\s*(\d{2}):(\d{2}):(\d{2}(?:\.\d+)?)/.exec( stderr )
	if( !match ) return null
	return Number( match[1] ) * 3600 + Number( match[2] ) * 60 + Number( match[3] )
}

/** `0:14` / `1:02:03`, or '' when the length is unknown. */
function formatDuration( seconds ){
	if( !Number.isFinite( seconds ) || seconds < 0 ) return ''
	const total = Math.round( seconds )
	const hours = Math.floor( total / 3600 )
	const minutes = Math.floor( ( total % 3600 ) / 60 )
	const rest = String( total % 60 ).padStart( 2, '0' )
	return hours ? `${hours}:${String( minutes ).padStart( 2, '0' )}:${rest}` : `${minutes}:${rest}`
}

/** '[image]' | '[audio 0:14]' | '[audio]' | '[video 0:32]' | '[video — not watched]' | null (R5, D10). */
function tagFor( attachment ){
	const kind = kindOf( attachment )
	if( !kind ) return null
	const cached = readDigest( attachment )

	if( kind === 'image' ) return '[image]'

	if( kind === 'audio' ){
		// D10: audio's own duration only; a probed fallback stays in the digest record,
		// so the tag a transcript shows always comes from the attachment metadata.
		const length = formatDuration( attachment.duration )
		return length ? `[audio ${length}]` : '[audio]'
	}

	if( !cached ) return '[video — not watched]'
	const length = formatDuration( cached.seconds )
	return length ? `[video ${length}]` : '[video]'
}

/** A fresh path under the temp folder; the caller deletes it. */
function tempFile( attachment, suffix ){
	const name = String( attachment?.name || 'file' ).replace( /[^\w.-]+/g, '_' ).slice( -60 )
	return path.join( tempFolder, `media-${randomUUID()}-${name}${suffix}` )
}

/** The one analysis call: `parts` is the part array for this file. */
async function analyzeParts({ parts, provider, prompt }){
	// Lazy, because llmao.js requires this lib for tagFor at load (D13).
	const LLMao = require( '@/libs/llmao' )

	const controller = new AbortController()
	const timer = setTimeout( () => controller.abort(), MEDIA.ANALYZE_TIMEOUT_MS )

	try {
		const response = await LLMao.chat({
			model: provider.model,
			providerKey: provider.providerKey,
			messages: [
				{ role: 'system', content: prompt },
				{ role: 'user', content: parts },
			],
			stream: false,
			think: false,
			options: { temperature: 0 },
			signal: controller.signal,
		})

		// An empty answer is not a failure (E10); a thrown call is (R7).
		const text = String( response?.message?.content || '' ).trim()
		return text ? { text } : null
	} finally {
		clearTimeout( timer )
	}
}

/** Keys whose analysis failed in this process: warned once, never cached (D12). */
const failed = new Set()

/** Warns once per file for the life of the process (R7, D12). */
function markFailed( key, logPrefix, reason ){
	if( failed.has( key ) ) return
	failed.add( key )
	console.warn( `${logPrefix} Media left as text: ${reason}` )
}

/** True when this attachment already failed in this process (T11 shows it on the line). */
function isFailed( attachment ){
	return kindOf( attachment ) ? failed.has( digestKey( attachment ) ) : false
}

/** Test seam: forget every failure, so harness sections do not leak into each other. */
function resetFailures(){
	failed.clear()
}

const IMAGE_PROMPT = 'Describe this image for someone who cannot see it: what it shows, any text in it verbatim, and anything that would change the meaning of a joke or a question about it. At most 300 characters, plain text, no preamble.'

/**
 * One image as one `image_url` data-URL part (R1, T31).
 * Resolves `{ text }` or `null` when the model answered nothing (E10); throws on
 * a refusal or a failed download so `analyze` owns the one warning (R7).
 */
async function analyzeImage({ attachment, provider }){
	const type = String( attachment?.contentType || '' ).toLowerCase()
	if( !MEDIA.IMAGE_MIMES.includes( type ) )
		throw new Error( `${type || 'a file with no type'} is not one of the accepted image types` )

	const file = tempFile( attachment, '' )

	try {
		if( !( await downloadURL( attachment.url, file ) ) )
			throw new Error( 'the image could not be downloaded' )

		const data = await fs.promises.readFile( file, { encoding: 'base64' } )
		return await analyzeParts({
			provider,
			prompt: IMAGE_PROMPT,
			parts: [
				{ type: 'text', text: IMAGE_PROMPT },
				{ type: 'image_url', image_url: { url: `data:${type};base64,${data}` } },
			],
		})
	} finally {
		await fs.promises.unlink( file ).catch( () => {} )
	}
}

/** Mono 16 kHz 32 kbps mp3 (D6). Resolves the output path, or null. */
async function transcodeAudio( input, output ){
	const { ok } = await runFfmpeg([
		'-y', '-i', input, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '32k',
		'-f', 'mp3', output,
	])
	return ok ? output : null
}

/**
 * The first `MEDIA.MAX_VIDEO_SECONDS` of a clip as mp4, picture and sound kept.
 * Requires a video stream (`-map 0:v:0`), maps audio only when there is one
 * (`-map 0:a:0?`, the first audio stream), and skips subtitles and data, so an audio-only file fails
 * instead of producing a clip the native endpoint cannot watch (R3, T4).
 */
async function trimVideo( input, output ){
	const { ok } = await runFfmpeg([
		'-y', '-i', input, '-map', '0:v:0', '-map', '0:a:0?', '-sn', '-dn',
		'-t', String( MEDIA.MAX_VIDEO_SECONDS ),
		'-c:v', 'libx264', '-preset', 'veryfast', '-crf', '30',
		'-c:a', 'aac', '-b:a', '64k', '-movflags', '+faststart',
		'-f', 'mp4', output,
	])
	return ok ? output : null
}

const AUDIO_PROMPT = 'Transcribe what is said in this recording, keeping the speakers apart when there are several, then add one short line about non-speech sound if there is any. At most 400 characters, plain text, no preamble. If nothing is said, say that and describe the sound.'

/**
 * One audio clip as one `input_audio` part (R2, T6).
 * `seconds` is Discord's `attachment.duration` when present, else the probe of
 * the transcoded mp3, else `null`. Throws on a failed download or transcode so
 * `analyze` owns the one warning (R7); an empty answer is `null`, not a throw (E10).
 */
async function analyzeAudio({ attachment, provider }){
	const source = tempFile( attachment, '-src' )
	const output = tempFile( attachment, '.mp3' )

	try {
		if( !( await downloadURL( attachment.url, source ) ) )
			throw new Error( 'the audio could not be downloaded' )

		const transcoded = await transcodeAudio( source, output )
		if( !transcoded )
			throw new Error( 'ffmpeg could not transcode the audio' )

		const data = await fs.promises.readFile( transcoded, { encoding: 'base64' } )
		// Called through `module.exports` so the harness can swap the probe seam.
		const seconds = Number.isFinite( attachment.duration )
			? attachment.duration
			: await module.exports.probeSeconds( transcoded )

		const result = await analyzeParts({
			provider,
			prompt: AUDIO_PROMPT,
			parts: [
				{ type: 'text', text: AUDIO_PROMPT },
				{ type: 'input_audio', input_audio: { data, format: 'mp3' } },
			],
		})

		// Short or empty answers stay uncached and retryable (E10).
		return result ? { ...result, seconds: Number.isFinite( seconds ) ? seconds : null } : null
	} finally {
		await Promise.all( [source, output].map( file => fs.promises.unlink( file ).catch( () => {} ) ) )
	}
}

/** What the native call is asked for; one sentence of instruction per line. */
const VIDEO_PROMPT = 'Describe what happens in this clip for someone who cannot watch it: what is shown, what is said and by whom, and how it ends. At most 500 characters, plain text, no preamble.'

/**
 * Sends one trimmed mp4 to the native endpoint and returns its text, or `null`
 * when the model answered nothing (E10). Throws when the endpoint or the key is
 * missing or the call is refused, so `analyze` owns the one warning (R7, E9).
 * The one place in the media path that speaks the native wire (D5).
 */
async function nativeVideoText({ file, provider }){
	const url = nativeEndpoint( provider )
	if( !url || !provider?.apiKey )
		throw new Error( 'the native video endpoint or its key is missing' )

	const data = await fs.promises.readFile( file, { encoding: 'base64' } )
	const controller = new AbortController()
	const timer = setTimeout( () => controller.abort(), MEDIA.ANALYZE_TIMEOUT_MS )

	try {
		const response = await fetch( url, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', 'x-goog-api-key': provider.apiKey },
			signal: controller.signal,
			body: JSON.stringify({
				contents: [{ role: 'user', parts: [
					{ text: VIDEO_PROMPT },
					{ inline_data: { mime_type: 'video/mp4', data } },
				] }],
				generationConfig: { temperature: 0 },
			}),
		})

		if( !response.ok )
			throw new Error( `native call answered ${response.status}` )

		const body = await response.json()
		return ( body?.candidates?.[0]?.content?.parts || [] )
			.map( part => part?.text || '' )
			.join( ' ' )
			.trim() || null
	} finally {
		clearTimeout( timer )
	}
}

/**
 * One clip to `{ text, seconds, prefix }`: download once, probe, trim, then one
 * native call (R3, T25). `prefix` is empty unless the source was longer than the
 * trim and its length is known (E4, E7); the digest floor applies to `text`
 * alone (E10, T1.29). Throws on download or trim failure so the caller warns once.
 */
async function analyzeVideo({ attachment, provider }){
	const source = tempFile( attachment, '-src' )
	const output = tempFile( attachment, '.mp4' )

	try {
		if( !( await downloadURL( attachment.url, source ) ) )
			throw new Error( 'the video could not be downloaded' )

		// Called through `module.exports` so the harness can swap the probe seam.
		const seconds = await module.exports.probeSeconds( source )
		if( !( await trimVideo( source, output ) ) )
			throw new Error( 'ffmpeg could not trim the video' )

		const text = await nativeVideoText({ file: output, provider })
		if( !text ) return null

		const total = formatDuration( seconds )
		const prefix = total && seconds > MEDIA.MAX_VIDEO_SECONDS
			? `[first ${MEDIA.MAX_VIDEO_SECONDS}s of ${total}] `
			: ''

		return { text, seconds: Number.isFinite( seconds ) ? seconds : null, prefix }
	} finally {
		await Promise.all( [source, output].map( file => fs.promises.unlink( file ).catch( () => {} ) ) )
	}
}

/** `.../v1beta/openai/` -> `.../v1beta/models/<model>:generateContent` (RS1, D5). */
function nativeEndpoint( provider ){
	const base = String( provider?.host || '' ).replace( /\/openai\/?$/, '' ).replace( /\/$/, '' )
	if( !base || !provider?.model ) return null
	return `${base}/models/${encodeURIComponent( provider.model )}:generateContent`
}

/** Per kind: the call and the size it is refused over. */
const KINDS = {
	image: { analyze: analyzeImage, maxBytes: MEDIA.MAX_IMAGE_BYTES },
	audio: { analyze: analyzeAudio, maxBytes: MEDIA.MAX_AUDIO_BYTES },
	video: { analyze: analyzeVideo, maxBytes: MEDIA.MAX_VIDEO_BYTES },
}

/** One job per key while it runs, so two turns never analyze the same file twice (R8, T27). */
const inFlight = new Map()

/** True when a call for this attachment is already running (T29 does not charge it twice). */
function isAnalyzing( attachment ){
	return kindOf( attachment ) ? inFlight.has( digestKey( attachment ) ) : false
}

/**
 * One file to a digest, or null. Never throws (R7).
 * Already cached: returns the record without a call (R4). A second caller for
 * the same key while the first is still running shares its promise.
 */
async function analyze({ attachment, kind, provider, logPrefix = '[AI]' }){
	const entry = KINDS[kind]

	if( !entry || !attachment?.url ) return null

	const cached = readDigest( attachment )
	if( cached ) return cached

	const key = digestKey( attachment )
	if( failed.has( key ) ) return null
	if( inFlight.has( key ) ) return inFlight.get( key )

	const job = analyzeOnce({ attachment, kind, entry, provider, logPrefix, key })
	inFlight.set( key, job )

	try {
		return await job
	} finally {
		inFlight.delete( key )
	}
}

/** The one attempt behind `analyze`, shared by concurrent callers of the same key. */
async function analyzeOnce({ attachment, kind, entry, provider, logPrefix, key }){
	if( Number( attachment.size ) > entry.maxBytes ){
		markFailed( key, logPrefix, `${attachment.name || 'a file'} is over the ${kind} size bound` )
		return null
	}

	// An engine that cannot carry a part never gets a request (R7, G5).
	if( provider?.engine !== 'openai' ){
		markFailed( key, logPrefix, `the ${provider?.engine || 'configured'} engine cannot take ${kind} parts` )
		return null
	}

	try {
		const result = await entry.analyze({ attachment, provider, logPrefix })

		// An empty, short or below-floor answer is not a failure (E10): nothing is
		// cached and the key stays out of the failure set, so a later turn retries.
		if( !result ) return null

		const stored = writeDigest( attachment, result )
		return stored
	} catch( error ){
		markFailed( key, logPrefix, `${kind} analysis failed: ${error?.message ?? error}` )
		return null
	}
}

module.exports = { digests, kindOf, digestKey, readDigest, writeDigest, ffmpegPath, runFfmpeg, probeSeconds, formatDuration, tagFor, tempFile, analyzeParts, analyzeImage, IMAGE_PROMPT, transcodeAudio, analyzeAudio, AUDIO_PROMPT, trimVideo, nativeEndpoint, nativeVideoText, analyzeVideo, KINDS, analyze, markFailed, isFailed, resetFailures, isAnalyzing }
