// Throwaway harness: reaction-mode resolution and reply-target resolution.
// Run with: node tests/reaction-check.js
const path = require( 'path' )
const assert = require( 'assert' )

// Must come first: assistant loads llmao, which reads `@/index`, whose file body
// would start the bot.
require( './guard' )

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

// The assistant module pulls in the Discord client at load time; stub it so the
// harness runs without tokens or a gateway connection. `global.alias` resolves
// `@/instances/client` without the extension, so both keys are registered.
const clientStub = { user: { id: '999' }, on: () => {}, once: () => {} }
for( const key of ['instances/client', 'instances/client.js'] ){
	const id = path.resolve( __dirname, '..', 'src', key )
	require.cache[id] = { id, filename: id, loaded: true, exports: clientStub }
}

const assistant = require( '../src/instances/assistant/index.js' )
const { REACTION_FALLBACK_BY_VIBE } = require( '../src/constants/ai.js' )

// Reactions are unicode only, so the client stub needs no emoji cache.
assistant.client = { user: { id: '999' } }

console.log( '=== normalizeReactionEmoji ===' )
const emojiCases = [
	[ '👍', '👍' ],
	[ '  👍  ', '👍' ],
	[ '❤️', '❤️' ],
	[ '😂😂', null ],
	[ '👍 (thumbs up)', null ],
	[ 'ok', null ],
	[ '', null ],
	[ undefined, null ],
	[ null, null ],
	[ 42, null ],
	[ '🏳️‍🌈', '🏳️‍🌈' ],
	[ '👨‍👩‍👧‍👦', '👨‍👩‍👧‍👦' ],
	[ '🇯🇵', '🇯🇵' ],
	[ '1️⃣', '1️⃣' ],
	[ '👍🏽', '👍🏽' ],

	// Custom emoji are refused outright, in every form discord.js would accept.
	[ 'kekw:111111111111111111', null ],
	[ 'a:spin:333333333333333333', null ],
	[ '<:kekw:111111111111111111>', null ],
	[ '<a:spin:333333333333333333>', null ],
	[ ':kekw:', null ],
	[ ':Kekw:', null ],
	[ ':rejuicer:', null ],
]
for( const [ input, expected ] of emojiCases ){
	const actual = assistant.normalizeReactionEmoji( input )
	console.log( `${JSON.stringify( input )} -> ${JSON.stringify( actual )}` )
	assert.strictEqual( actual, expected, `normalizeReactionEmoji(${JSON.stringify( input )})` )
}

console.log( '\n=== resolveReactionEmoji (the reported bug) ===' )
// Exactly the shape in the log: react mode, no reactionEmoji at all.
const fromLog = { responseMode: 'react', vibe: 'casual', reactionEmoji: undefined }
assert.strictEqual(
	assistant.resolveReactionEmoji( fromLog ),
	REACTION_FALLBACK_BY_VIBE.casual,
	'react with no emoji still reacts',
)
assert.strictEqual(
	assistant.resolveReactionEmoji({ responseMode: 'react', vibe: 'playful', reactionEmoji: '' }),
	REACTION_FALLBACK_BY_VIBE.playful,
	'empty emoji falls back by vibe',
)
assert.strictEqual(
	assistant.resolveReactionEmoji({ responseMode: 'react', vibe: 'playful', reactionEmoji: '😂' }),
	'😂',
	"the judge's own emoji wins",
)
assert.strictEqual(
	assistant.resolveReactionEmoji({ responseMode: 'react', vibe: 'nonsense', reactionEmoji: 'not an emoji' }),
	REACTION_FALLBACK_BY_VIBE.casual,
	'unknown vibe falls back to the default',
)
assert.strictEqual(
	assistant.resolveReactionEmoji({ responseMode: 'react' }),
	REACTION_FALLBACK_BY_VIBE.casual,
	'missing vibe still yields an emoji',
)

// A custom emoji the judge picks is refused, so the vibe fallback takes over:
// reactions are plain unicode only.
assert.strictEqual(
	assistant.resolveReactionEmoji({ responseMode: 'react', vibe: 'playful', reactionEmoji: ':kekw:' }),
	REACTION_FALLBACK_BY_VIBE.playful,
	'a custom emoji falls back to the vibe emoji',
)
assert.strictEqual(
	assistant.resolveReactionEmoji({ responseMode: 'react', vibe: 'playful', reactionEmoji: 'kekw:111111111111111111' }),
	REACTION_FALLBACK_BY_VIBE.playful,
	'a name:id custom emoji falls back too',
)
for( const [ vibe, emoji ] of Object.entries( REACTION_FALLBACK_BY_VIBE ) ){
	assert.ok( assistant.normalizeReactionEmoji( emoji ), `${vibe} fallback must be a valid reaction` )
}

console.log( '\n=== resolveSpeakerLabel (decorated labels) ===' )
const speakerLabels = new Map([['u1', 'speaker_1'], ['u2', 'speaker_2']])
const labelCases = [
	[ 'speaker_1', 'speaker_1' ],
	[ 'speaker_1 (Aoki)', 'speaker_1' ],
	[ 'speaker_2 (kat)', 'speaker_2' ],
	[ ' speaker_2 ', 'speaker_2' ],
	[ 'speaker_9', null ],
	[ 'Aoki', null ],
	[ '', null ],
	[ null, null ],
	[ 7, null ],
]
for( const [ input, expected ] of labelCases ){
	const actual = assistant.resolveSpeakerLabel( input, speakerLabels )
	console.log( `${JSON.stringify( input )} -> ${JSON.stringify( actual )}` )
	assert.strictEqual( actual, expected, `resolveSpeakerLabel(${JSON.stringify( input )})` )
}

console.log( '\n=== countGraphemes ===' )
assert.strictEqual( assistant.countGraphemes( '👍' ), 1 )
assert.strictEqual( assistant.countGraphemes( '👍👍' ), 2 )
assert.strictEqual( assistant.countGraphemes( '👨‍👩‍👧‍👦' ), 1, 'family emoji is one grapheme' )
assert.strictEqual( assistant.countGraphemes( '🇯🇵' ), 1, 'flag is one grapheme' )
assert.strictEqual( assistant.countGraphemes( '❤️' ), 1, 'variation selector does not split' )
assert.strictEqual( assistant.countGraphemes( '👍🏽' ), 1, 'skin tone does not split' )

console.log( '\n=== the reported decision (react, emoji in the wrong field) ===' )
// The decision from the log, verbatim: react mode, no reactionEmoji, the emoji
// written into responseGuidance instead. Custom emoji are unsupported now, so
// the reaction falls back to the vibe emoji rather than becoming a text reply.
const reportedDecision = {
	shouldRespond: true,
	shouldWatch: true,
	reason: 'direct_address',
	conversationGoal: "Fulfill speaker_1's specific instruction to react using a particular emoji.",
	conversationState: "The conversation is focused on testing the assistant's ability to follow precise reaction instructions from speaker_1.",
	keyParticipants: ['speaker_1', 'assistant'],
	vibe: 'casual',
	responseMode: 'react',
	responseGuidance: ':rejuicer:',
}
assert.strictEqual(
	assistant.resolveReactionEmoji( reportedDecision ),
	REACTION_FALLBACK_BY_VIBE.casual,
	'a missing reactionEmoji still reacts instead of falling back to text',
)

// The same shape with a plain unicode emoji in reactionEmoji: the judge's own
// choice is used as-is.
assert.strictEqual(
	assistant.resolveReactionEmoji({ ...reportedDecision, reactionEmoji: '👀' }),
	'👀',
	'a unicode reactionEmoji is used as the judge wrote it',
)

console.log( '\nall assertions passed' )
