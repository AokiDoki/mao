// Throwaway harness: exercises the transcript builder with fake Discord messages.
// Run with: node tests/transcript-check.js
const path = require( 'path' )
const assert = require( 'assert' )

// Must come first: llmao reads `@/index`, whose file body would start the bot.
require( './guard' )

// Minimal alias shim so `@/` requires resolve from the project root.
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

const LLMao = require( '../src/libs/llmao.js' )

const SELF_ID = '999'

function fakeMessage({ id, author, content, minutesAgo, replyTo, bot = false }){
	return {
		id,
		content,
		author: { id: author.id, username: author.name, displayName: author.name, bot },
		client: { user: { id: SELF_ID } },
		createdTimestamp: Date.UTC( 2026, 10, 22, 18, 0, 0 ) - minutesAgo * 60e3,
		embeds: [],
		attachments: new Map(),
		reference: replyTo ? { messageId: replyTo } : null,
		guild: {
			members: { cache: new Map() },
			channels: { cache: new Map() },
			roles: { cache: new Map() },
		},
		mentions: { has: () => false },
	}
}

const messages = [
	fakeMessage({ id: 'a1', author: { id: 'u1', name: 'aoki' }, content: 'yo', minutesAgo: 10 }),
	fakeMessage({ id: 'a2', author: { id: SELF_ID, name: 'mao' }, content: 'whats up', minutesAgo: 9, bot: true }),
	fakeMessage({ id: 'a3', author: { id: 'u2', name: 'kat' }, content: 'wait mao explain that again', minutesAgo: 8, replyTo: 'a2' }),
	fakeMessage({ id: 'a4', author: { id: 'u9', name: 'somebot' }, content: 'beep boop', minutesAgo: 7, bot: true }),
	fakeMessage({ id: 'a5', author: { id: 'u2', name: 'kat' }, content: 'and shorten it', minutesAgo: 1, replyTo: 'a2' }),
]

const speakerLabels = LLMao.buildSpeakerLabels( messages )

console.log( '=== speaker labels ===' )
console.log( [...speakerLabels] )

const entries = LLMao.buildTranscript( messages, speakerLabels )
const focusIndex = entries.reduce( ( f, e ) => ( !e.isSelf && !e.isBot ? e.index : f ), null )

console.log( '\n=== transcript ===' )
console.log( LLMao.formatTranscript( entries, { focusIndex } ) )

console.log( '\n=== composed conversation prompt ===' )
const prompt = LLMao.composeConversationPrompt({
	entries,
	focusIndex,
	systemPrompt: '[persona]',
	task: 'Tone: playful — light tease',
	memoryContext: 'aoki is a Rust dev',
	scratchpad: 'kat is confused about the build',
	styleProfile: 'short, lowercase, no trailing punctuation',
	earlierContext: 'they were talking about rust builds',
})

for( const m of prompt )
	console.log( `--- ${m.role} ---\n${m.content}\n` )

console.log( '=== assertions ===' )
assert.strictEqual( speakerLabels.get( 'u1' ), 'speaker_1' )
assert.strictEqual( speakerLabels.get( 'u2' ), 'speaker_2' )
assert.strictEqual( speakerLabels.has( 'u9' ), false, 'other bots must not get speaker labels' )
assert.strictEqual( entries[2].replyToIndex, 1, 'reply to mao resolves to index 1' )
assert.strictEqual( entries[4].replyToIndex, 1, 'second reply also resolves' )
assert.strictEqual( entries[3].isBot, true )
assert.strictEqual( prompt.filter( m => m.role === 'assistant' ).length, 1, 'mao appears once as assistant' )
assert.strictEqual( prompt.filter( m => m.role === 'user' ).length, 5, '4 humans + instruction turn' )
assert.ok( prompt.at( -1 ).content.includes( 'Answer the message marked with >>>.' ) )
assert.ok(
	prompt.some( m => m.content.includes( '[HOW THIS CHANNEL TYPES]' ) ),
	'style profile reaches the system preamble',
)
assert.ok(
	!prompt.filter( m => m.role === 'assistant' ).some( m => /^\[\d+\]/.test( m.content ) ),
	'own turns are rendered without a transcript prefix',
)

console.log( '\n=== style profile ===' )
const typing = [
	'yo',
	'whats up',
	'wait mao explain that again',
	'and shorten it',
	'lol',
	'that build is cooked',
	'ok',
	'fr',
	'i think its the linker',
].map( ( content, i ) => fakeMessage({
	id: `s${i}`,
	author: { id: `s${i % 3}`, name: `human${i % 3}` },
	content,
	minutesAgo: 20 - i,
}) )

const typingEntries = LLMao.buildTranscript( typing, LLMao.buildSpeakerLabels( typing ) )
const profile = LLMao.buildStyleProfile( typingEntries )

console.log( profile )
assert.ok( profile.includes( 'short messages' ), 'short channel detected' )
assert.ok( profile.includes( 'mostly lowercase' ), 'lowercase detected' )
assert.ok( profile.includes( 'no emoji' ), 'no emoji detected' )
assert.ok( profile.length <= 200, 'profile is capped' )
assert.strictEqual(
	LLMao.buildStyleProfile( typingEntries.slice( 0, 4 ) ),
	'',
	'too few messages yields no profile',
)
assert.strictEqual(
	LLMao.buildStyleProfile( [] ),
	'',
	'empty transcript yields no profile',
)

console.log( '\n=== local time in the prompt ===' )
const timeBlock = prompt.find( m => m.role === 'system' && m.content.includes( 'It is now' ) )
console.log( timeBlock.content.split( '.' )[0] )
assert.ok( /It is now \d{2}:\d{2}:\d{2} on \w{3} \d{1,2} \w{3} \d{4}/.test( timeBlock.content ), 'prompt carries date and time' )

console.log( '\n=== multi-day transcript stamps ===' )
// Built from local dates so the test does not depend on the machine's zone.
const dayA = new Date( 2026, 10, 21, 23, 40, 0 ).getTime()
const dayB = new Date( 2026, 10, 22, 18, 5, 0 ).getTime()
console.log( LLMao.formatEntryTimestamp( dayA, dayB ) )
console.log( LLMao.formatEntryTimestamp( dayB, dayB ) )
assert.strictEqual(
	LLMao.formatEntryTimestamp( dayB, dayB ),
	'18:05:00',
	'same day stays short',
)
assert.strictEqual(
	LLMao.formatEntryTimestamp( dayA, dayB ),
	'Sat 21 Nov 2026 23:40:00',
	'earlier day carries its date, year included (llmao.js:911 formatDate)',
)

const acrossDays = [
	fakeMessage({ id: 'd1', author: { id: 'u1', name: 'aoki' }, content: 'old line', minutesAgo: 60 * 26 }),
	fakeMessage({ id: 'd2', author: { id: 'u1', name: 'aoki' }, content: 'tonight line', minutesAgo: 1 }),
]
const acrossEntries = LLMao.buildTranscript( acrossDays, LLMao.buildSpeakerLabels( acrossDays ) )
console.log( LLMao.formatTranscript( acrossEntries ) )
assert.ok(
	/\[\d+\] \w{3} \d{1,2} \w{3} \d{4} \d{2}:\d{2}:\d{2}/.test( LLMao.formatTranscript( acrossEntries ).split( '\n' )[0] ),
	'26 hours apart always lands on another day, dated with its year',
)

console.log( '\n=== bare emoji detection ===' )
const emojiCases = [
	[ '👍', true ],
	[ '😂😂', true ],
	[ ':kekw:', true ],
	[ '🇯🇵', true ],
	[ '1️⃣', true ],
	[ '🔥 fr', false ],
	[ 'ok', false ],
	[ '', false ],
	[ '11:44', false ],
	[ '123', false ],
	[ '3', false ],
	[ '👍 2', false ],
]
for( const [ text, expected ] of emojiCases ){
	console.log( `${JSON.stringify( text )} -> ${LLMao.isBareEmoji( text )}` )
	assert.strictEqual( LLMao.isBareEmoji( text ), expected, `isBareEmoji(${JSON.stringify( text )})` )
}

console.log( '\n=== competing reply ===' )
const competing = [
	fakeMessage({ id: 'c1', author: { id: 'u1', name: 'aoki' }, content: 'anyone know the build cmd', minutesAgo: 2 }),
	fakeMessage({ id: 'c2', author: { id: 'u2', name: 'kat' }, content: 'npm run build', minutesAgo: 1.9, replyTo: 'c1' }),
	fakeMessage({ id: 'c3', author: { id: 'u1', name: 'aoki' }, content: 'thanks', minutesAgo: 1 }),
]
const competingEntries = LLMao.buildTranscript( competing, LLMao.buildSpeakerLabels( competing ) )
assert.strictEqual( LLMao.hasCompetingReply( competingEntries, 0 ), true, 'human answered within the window' )
assert.strictEqual( LLMao.hasCompetingReply( competingEntries, 0, { window: 1e3 } ), false, 'window is respected' )
assert.strictEqual( LLMao.hasCompetingReply( competingEntries, 2 ), false, 'unanswered message has no competitor' )

const selfReply = [
	fakeMessage({ id: 'e1', author: { id: 'u1', name: 'aoki' }, content: 'hmm', minutesAgo: 2 }),
	fakeMessage({ id: 'e2', author: { id: SELF_ID, name: 'mao' }, content: 'yeah', minutesAgo: 1.9, replyTo: 'e1', bot: true }),
]
const selfReplyEntries = LLMao.buildTranscript( selfReply, LLMao.buildSpeakerLabels( selfReply ) )
assert.strictEqual( LLMao.hasCompetingReply( selfReplyEntries, 0 ), false, 'our own reply is not a competitor' )

console.log( '\n=== consecutive self messages ===' )
const mono = [
	fakeMessage({ id: 'm1', author: { id: 'u1', name: 'aoki' }, content: 'yo', minutesAgo: 5 }),
	fakeMessage({ id: 'm2', author: { id: SELF_ID, name: 'mao' }, content: 'hey', minutesAgo: 4, bot: true }),
	fakeMessage({ id: 'm3', author: { id: SELF_ID, name: 'mao' }, content: 'also this', minutesAgo: 3, bot: true }),
]
const monoEntries = LLMao.buildTranscript( mono, LLMao.buildSpeakerLabels( mono ) )
assert.strictEqual( LLMao.countTrailingSelfMessages( monoEntries ), 2 )
assert.strictEqual( LLMao.countTrailingSelfMessages( competingEntries ), 0 )
assert.strictEqual( LLMao.countTrailingSelfMessages( [] ), 0 )

console.log( '\nall assertions passed' )
