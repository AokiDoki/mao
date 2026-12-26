// Throwaway harness: long-term memory storage and the rolling channel summary.
// Run with: node tests/memory-check.js
//
// Uses a stub bakadb so nothing touches ./bdb, and stubs the Discord client so
// the assistant module loads without a gateway connection.
const path = require( 'path' )
const assert = require( 'assert' )

// Must come first: llmao reads `@/index`, whose file body would start the bot.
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

// --- stubs ---------------------------------------------------------------

// An in-memory stand-in for BakaDB, with the same get/set/delete/save shape.
function makeStubDb(){
	const store = {}

	function pathParts( parts ){
		return parts.map( p => String( p ) ).join( '/' ).split( '/' ).filter( Boolean )
	}

	return {
		get( ...args ){
			const parts = pathParts( args )
			let node = store

			for( const part of parts ){
				if( node == null || typeof node !== 'object' )
					return undefined

				node = node[part]
			}

			return node
		},
		set( ...args ){
			const value = args.pop()
			const parts = pathParts( args )
			let node = store

			for( const part of parts.slice( 0, -1 ) ){
				node[part] ??= {}
				node = node[part]
			}

			node[parts.at( -1 )] = value
		},
		delete( ...args ){
			const parts = pathParts( args )
			let node = store

			for( const part of parts.slice( 0, -1 ) ){
				if( node == null || typeof node !== 'object' )
					return false
				node = node[part]
			}

			if( node && typeof node === 'object' )
				delete node[parts.at( -1 )]

			return true
		},
		save(){},
	}
}

const stubDb = makeStubDb()

function stub( key, exports ){
	const id = path.resolve( __dirname, '..', 'src', key )
	require.cache[id] = { id, filename: id, loaded: true, exports }
}

const clientStub = { user: { id: '999' }, on: () => {}, once: () => {} }

// `global.alias` resolves `@/instances/client` without the extension, and
// `@/instances/bakadb` is a directory, so both forms are registered.
stub( 'instances/client', clientStub )
stub( 'instances/client.js', clientStub )
stub( 'instances/bakadb', stubDb )
stub( 'instances/bakadb/index.js', stubDb )
stub( 'instances/bakadb/index', stubDb )

const LLMao = require( '../src/libs/llmao.js' )
const assistant = require( '../src/instances/assistant/index.js' )
const { MAX_FACTS_PER_USER, MAX_PINNED_FACTS_PER_USER, MAX_FACT_LENGTH, MAX_CHANNEL_SUMMARY_LENGTH, MAX_MEMORY_NOTICE_LENGTH, MEMORY_NOTICE, MEMORY_NOTICE_SCHEMA, MEMORY_CURATION_SCHEMA, MEMORY_FACT_SCHEMA } = require( '../src/constants/ai.js' )

// Build fake transcript entries, one minute apart.
function makeEntries( count, startMinutesAgo = 0 ){
	return Array.from({ length: count }, (_, i) => ({
		index: i,
		id: `m${i}`,
		authorId: 'u1',
		isSelf: false,
		isBot: false,
		speaker: 'speaker_1',
		name: 'aoki',
		createdTimestamp: 1_000_000 + ( startMinutesAgo + i ) * 60e3,
		replyToIndex: null,
		content: `message ${i}`,
		text: `message ${i}`,
	}) )
}

async function main(){
	console.log( '=== addUserFacts / getUserFacts ===' )
	assert.deepStrictEqual( LLMao.getUserFacts( 'u1' ), [], 'nothing remembered at first' )

	let facts = LLMao.addUserFacts( 'u1', ['is a Rust developer', 'is learning Japanese'] )
	assert.deepStrictEqual( facts, ['is a Rust developer', 'is learning Japanese'], 'facts are stored' )
	assert.deepStrictEqual( LLMao.getUserFacts( 'u1' ), facts, 'facts read back' )

	// Duplicates are ignored, case-insensitively, and the existing order is kept.
	facts = LLMao.addUserFacts( 'u1', ['is a Rust developer', 'IS A RUST DEVELOPER', 'has a cat named Miso'] )
	assert.deepStrictEqual(
		facts,
		['is a Rust developer', 'is learning Japanese', 'has a cat named Miso'],
		'duplicates are not stored twice',
	)

	// Whitespace is normalised and long facts are cut.
	facts = LLMao.addUserFacts( 'u2', ['  works   night   shifts  ', 'x'.repeat( 400 )] )
	assert.strictEqual( facts[0], 'works night shifts', 'whitespace is collapsed' )
	assert.strictEqual( facts[1].length, MAX_FACT_LENGTH, 'a fact is cut to the limit' )

	// Empty and non-string input is ignored rather than stored.
	assert.deepStrictEqual( LLMao.addUserFacts( 'u3', [] ), [], 'no facts, nothing stored' )
	assert.deepStrictEqual( LLMao.addUserFacts( 'u3', ['', '   ', null, 42] ), [], 'junk is dropped' )
	assert.deepStrictEqual( LLMao.addUserFacts( '', ['is a dev'] ), [], 'no user id, nothing stored' )

	// The list is capped, dropping the oldest.
	for( let i = 0; i < MAX_FACTS_PER_USER + 5; i++ )
		LLMao.addUserFacts( 'u4', [`fact number ${i}`] )

	const capped = LLMao.getUserFacts( 'u4' )
	assert.strictEqual( capped.length, MAX_FACTS_PER_USER, 'the fact list is capped' )
	assert.strictEqual( capped.at( -1 ), `fact number ${MAX_FACTS_PER_USER + 4}`, 'the newest fact is kept' )
	assert.strictEqual( capped[0], 'fact number 5', 'the oldest facts are dropped first' )

	console.log( '\n=== formatMemoryContext ===' )
	const speakerLabels = new Map([['u1', 'speaker_1'], ['u2', 'speaker_2'], ['u5', 'speaker_3']])
	const present = [
		{ index: 0, authorId: 'u1' },
		{ index: 1, authorId: 'u2' },
	]

	const context = LLMao.formatMemoryContext( speakerLabels, present )
	console.log( context )
	assert.ok( context.includes( 'speaker_1: is a Rust developer' ), 'u1 facts are listed under its label' )
	assert.ok( context.includes( 'speaker_2: works night shifts' ), 'u2 facts are listed too' )
	assert.ok( !context.includes( 'speaker_3' ), 'someone not in the transcript is left out' )
	assert.ok( !context.includes( 'u1:' ), 'raw user ids never appear in the prompt' )

	// Nobody present, nobody remembered: an empty string, so the block is skipped.
	assert.strictEqual(
		LLMao.formatMemoryContext( new Map([['u9', 'speaker_1']]), [{ index: 0, authorId: 'u9' }] ),
		'',
		'nothing remembered yields an empty string',
	)
	assert.strictEqual( LLMao.formatMemoryContext( new Map(), [] ), '', 'no labels yields an empty string' )

	console.log( '\n=== channel memory ===' )
	assert.deepStrictEqual(
		LLMao.getChannelMemory( 'c1' ),
		{ summary: '', throughId: null, throughTimestamp: null },
		'a channel with no summary reads back empty',
	)

	LLMao.setChannelMemory( 'c1', 'They are planning a trip to Kyoto.', { throughId: 'm5', throughTimestamp: 1000 } )
	assert.deepStrictEqual(
		LLMao.getChannelMemory( 'c1' ),
		{ summary: 'They are planning a trip to Kyoto.', throughId: 'm5', throughTimestamp: 1000 },
		'the summary round-trips',
	)

	// Overlong summaries are cut rather than bloating every later prompt.
	LLMao.setChannelMemory( 'c2', 'y'.repeat( 5000 ) )
	assert.strictEqual(
		LLMao.getChannelMemory( 'c2' ).summary.length,
		MAX_CHANNEL_SUMMARY_LENGTH,
		'the summary is capped',
	)

	assert.strictEqual( LLMao.getChannelMemory( '' ).summary, '', 'no channel id yields an empty summary' )

	console.log( '\n=== updateChannelSummary window maths ===' )
	// Nothing older than the window: no request, no summary.
	LLMao.setChannelMemory( 'c3', '', {} )
	assert.strictEqual(
		await assistant.updateChannelSummary({ channelId: 'c3', entries: makeEntries( 10 ), windowSize: 30, model: 'stub' }),
		'',
		'fewer messages than the window summarises nothing',
	)

	// Fewer than five old messages and no summary: still nothing, so a channel
	// that just barely overflows does not pay for a request per message.
	assert.strictEqual(
		await assistant.updateChannelSummary({ channelId: 'c4', entries: makeEntries( 33 ), windowSize: 30, model: 'stub' }),
		'',
		'a tiny overflow is not worth a request',
	)

	// The summary request needs a model; stub `LLMao.chat` to answer it.
	const originalChat = LLMao.chat
	let chatCalls = 0

	LLMao.chat = async ({ format }) => {
		chatCalls++

		const isSummary = JSON.stringify( format ).includes( 'summary' )

		return {
			done_reason: 'stop',
			message: {
				content: JSON.stringify( isSummary ? { summary: `Summary after call ${chatCalls}.` } : { facts: [] } ),
			},
		}
	}

	// Ten old messages, no summary yet: now it summarises.
	const plenty = makeEntries( 40 )
	const summary = await assistant.updateChannelSummary({ channelId: 'c5', entries: plenty, windowSize: 30, model: 'stub' })
	console.log( `summary -> ${JSON.stringify( summary )}` )
	assert.strictEqual( summary, 'Summary after call 1.', 'the summary is stored' )

	const stored = LLMao.getChannelMemory( 'c5' )
	assert.strictEqual( stored.summary, summary, 'the summary is persisted' )
	assert.strictEqual( stored.throughId, 'm9', 'it remembers the last message it covered' )
	assert.strictEqual( stored.throughTimestamp, plenty[9].createdTimestamp, "and that message's timestamp" )

	// A second call with the same messages must not re-summarise: nothing is newer.
	const callsBefore = chatCalls
	assert.strictEqual(
		await assistant.updateChannelSummary({ channelId: 'c5', entries: plenty, windowSize: 30, model: 'stub' }),
		summary,
		'the same window returns the existing summary',
	)
	assert.strictEqual( chatCalls, callsBefore, 'no request was made the second time' )

	// New messages arriving pushes more over the edge; only the new ones are
	// sent, and the summary is merged.
	const updated = await assistant.updateChannelSummary({ channelId: 'c5', entries: makeEntries( 50 ), windowSize: 30, model: 'stub' })
	assert.notStrictEqual( updated, summary, 'a new summary replaces the old one' )
	assert.strictEqual( LLMao.getChannelMemory( 'c5' ).throughId, 'm19', 'the marker moved forward' )

	// A failed model call keeps the previous summary instead of wiping it.
	LLMao.chat = async () => { throw new Error( 'model exploded' ) }
	const failed = await assistant.updateChannelSummary({ channelId: 'c5', entries: makeEntries( 60 ), windowSize: 30, model: 'stub' })
	assert.strictEqual( failed, updated, 'a failed summary keeps the previous one' )
	assert.strictEqual( LLMao.getChannelMemory( 'c5' ).summary, updated, 'and persists nothing' )

	// An empty summary from the model is rejected rather than stored.
	LLMao.chat = async () => ({ done_reason: 'stop', message: { content: '{"summary":"   "}' } })
	assert.strictEqual(
		await assistant.updateChannelSummary({ channelId: 'c5', entries: makeEntries( 70 ), windowSize: 30, model: 'stub' }),
		updated,
		'an empty summary keeps the previous one',
	)

	console.log( '\n=== writeMemory ===' )
	let lastMemoryRequest = null

	LLMao.chat = async ( params ) => {
		lastMemoryRequest = params

		return {
			done_reason: 'stop',
			message: {
				content: JSON.stringify({
					facts: [
						{ speaker: 'speaker_1', fact: 'is a Rust developer' },
						{ speaker: 'speaker_1 (aoki)', fact: 'lives in Tel Aviv' },
					],
				}),
			},
		}
	}

	const memEntries = makeEntries( 3 )
	// A fresh user, so earlier assertions about u1's facts stay valid.
	const memLabels = new Map([['uw', 'speaker_1']])
	const written = await assistant.writeMemory({ entries: memEntries, speakerLabels: memLabels, channelId: 'c6' })
	console.log( `written -> ${JSON.stringify( written )}` )
	assert.deepStrictEqual( written, ['is a Rust developer', 'lives in Tel Aviv'], 'both facts are stored' )
	assert.deepStrictEqual(
		LLMao.getUserFacts( 'uw' ),
		['is a Rust developer', 'lives in Tel Aviv'],
		'facts land under the right user, with the decorated label resolved',
	)

	// The extraction budget has to cover the reasoning `think: 'low'` spends
	// before the JSON: at 512 a real model was hitting `done_reason: length`,
	// and a truncated answer stores nothing at all. The canonical name is
	// `maxTokens`; `num_predict` is only its legacy alias (constants/ai.js:303).
	assert.strictEqual( lastMemoryRequest.options.maxTokens, 2048, 'extraction gets a full token budget' )
	assert.strictEqual( lastMemoryRequest.options.temperature, 0, 'and stays cold' )
	assert.strictEqual( lastMemoryRequest.think, 'low', 'and keeps its low reasoning' )

	// A third fact makes the list worth merging, so the write is followed by a
	// curation pass. The two calls are told apart by their schema.
	let curationCalls = 0

	LLMao.chat = async ({ format }) => {
		if( format === MEMORY_CURATION_SCHEMA ){
			curationCalls++

			return {
				done_reason: 'stop',
				message: {
					content: JSON.stringify({
						facts: [
							{ fact: 'is a Rust developer' },
							{ fact: 'lives in Tel Aviv' },
							{ fact: 'is into gaming' },
						],
					}),
				},
			}
		}

		return {
			done_reason: 'stop',
			message: { content: JSON.stringify({ facts: [{ speaker: 'speaker_1', fact: 'is interested in gaming' }] }) },
		}
	}

	await assistant.writeMemory({ entries: memEntries, speakerLabels: memLabels, channelId: 'c17' })
	assert.strictEqual( curationCalls, 1, 'a new fact on a list of three is worth a merge pass' )
	assert.deepStrictEqual(
		LLMao.getUserFacts( 'uw' ),
		['is a Rust developer', 'lives in Tel Aviv', 'is into gaming'],
		'the merged wording replaces what was there',
	)

	// Nothing new stored means nothing new to merge: no request is spent.
	LLMao.chat = async ({ format }) => {
		if( format === MEMORY_CURATION_SCHEMA ){
			curationCalls++

			return { done_reason: 'stop', message: { content: '{"facts":[]}' } }
		}

		return {
			done_reason: 'stop',
			message: { content: JSON.stringify({ facts: [{ speaker: 'speaker_1', fact: 'lives in Tel Aviv' }] }) },
		}
	}

	await assistant.writeMemory({ entries: memEntries, speakerLabels: memLabels, channelId: 'c18' })
	assert.strictEqual( curationCalls, 1, 'a fact already known costs no curation' )

	// A fact about a speaker label that is not in the transcript is a
	// hallucination and must not be stored.
	LLMao.chat = async () => ({
		done_reason: 'stop',
		message: { content: JSON.stringify({ facts: [{ speaker: 'speaker_9', fact: 'is a pilot' }] }) },
	})
	assert.deepStrictEqual(
		await assistant.writeMemory({ entries: memEntries, speakerLabels: memLabels, channelId: 'c7' }),
		[],
		'a fact about an unknown speaker is dropped',
	)

	// A truncated or failed call stores nothing rather than partial junk.
	LLMao.chat = async () => ({ done_reason: 'length', message: { content: '{"facts": [' } })
	assert.deepStrictEqual(
		await assistant.writeMemory({ entries: memEntries, speakerLabels: memLabels, channelId: 'c8' }),
		[],
		'a truncated response stores nothing',
	)

	LLMao.chat = async () => { throw new Error( 'model exploded' ) }
	assert.deepStrictEqual(
		await assistant.writeMemory({ entries: memEntries, speakerLabels: memLabels, channelId: 'c9' }),
		[],
		'a failed call stores nothing',
	)

	// Empty facts (the normal case) is not an error.
	LLMao.chat = async () => ({ done_reason: 'stop', message: { content: '{"facts":[]}' } })
	assert.deepStrictEqual(
		await assistant.writeMemory({ entries: memEntries, speakerLabels: memLabels, channelId: 'c10' }),
		[],
		'no durable facts yields an empty list',
	)

	// A fact with no usable text is dropped.
	LLMao.chat = async () => ({
		done_reason: 'stop',
		message: { content: JSON.stringify({ facts: [{ speaker: 'speaker_1', fact: '  ' }, { speaker: 'speaker_1', fact: 'ok' }] }) },
	})
	assert.deepStrictEqual(
		await assistant.writeMemory({ entries: memEntries, speakerLabels: memLabels, channelId: 'c11' }),
		[],
		'empty and too-short facts are dropped',
	)

	// No entries or no labels: no request at all.
	LLMao.chat = async () => { throw new Error( 'should not be called' ) }
	assert.deepStrictEqual( await assistant.writeMemory({ entries: [], speakerLabels: memLabels }), [], 'no entries, no call' )
	assert.deepStrictEqual( await assistant.writeMemory({ entries: memEntries, speakerLabels: new Map() }), [], 'no labels, no call' )

	LLMao.chat = originalChat

	console.log( '\n=== curateMemory ===' )
	// The real record that started this: six lines, of which three pairs say
	// the same thing in different words. Comparing the strings cannot see
	// that, so a model is asked.
	const messy = [
		'is interested in computer science',
		'is into gaming',
		'is knowledgeable about computer architecture and algorithms',
		'is interested in gaming',
		'prefers TypeScript',
		'is interested in CPU architecture',
	]
	LLMao.addUserFacts( 'cu', messy )

	let curationRequest = null
	LLMao.chat = async params => {
		curationRequest = params

		return {
			done_reason: 'stop',
			message: {
				content: JSON.stringify({
					facts: [
						{ fact: 'is interested in computer science' },
						{ fact: 'is into gaming' },
						{ fact: 'is knowledgeable about computer architecture and algorithms' },
						{ fact: 'prefers TypeScript' },
					],
				}),
			},
		}
	}

	const curated = await assistant.curateMemory({ userId: 'cu', model: 'stub', channelId: 'c16' })
	console.log( `curated -> ${JSON.stringify( curated )}` )
	assert.strictEqual( curated.length, 4, 'the near-duplicates are merged away' )
	assert.deepStrictEqual( LLMao.getUserFacts( 'cu' ), curated, 'and the merged list is what is stored' )
	assert.ok( !curated.includes( 'is interested in gaming' ), 'the redundant wording is gone' )
	assert.ok( curated.includes( 'prefers TypeScript' ), 'a distinct fact is kept' )

	// The curation call is cold and gets the same budget as extraction, for the
	// same reason: `think: 'low'` spends tokens before the JSON.
	assert.strictEqual( curationRequest.options.temperature, 0, 'curation stays cold' )
	assert.strictEqual( curationRequest.options.maxTokens, 2048, 'and has room for its reasoning' )
	assert.strictEqual( curationRequest.think, 'low', 'and reasons before answering' )
	assert.ok( curationRequest.messages[1].content.includes( 'is interested in gaming' ), 'it is shown the current facts' )

	// A pinned fact is someone's explicit request: curation never touches that
	// list, and the extracted list may not re-add the same text.
	LLMao.addPinnedFact( 'cp', 'is a nurse' )
	LLMao.addUserFacts( 'cp', ['works nights', 'works the night shift', 'likes jazz', 'IS A NURSE'] )
	assert.deepStrictEqual(
		LLMao.getUserFacts( 'cp' ),
		['works nights', 'works the night shift', 'likes jazz'],
		'the pinned duplicate is not extracted',
	)

	LLMao.chat = async () => ({
		done_reason: 'stop',
		message: { content: JSON.stringify({ facts: [{ fact: 'works nights' }, { fact: 'likes jazz' }, { fact: 'is a nurse' }] }) },
	})
	const pinnedKept = await assistant.curateMemory({ userId: 'cp', model: 'stub' })
	assert.deepStrictEqual( pinnedKept, ['works nights', 'likes jazz'], 'the two night-shift lines become one' )
	assert.deepStrictEqual( LLMao.getPinnedFacts( 'cp' ), ['is a nurse'], 'the pinned fact is untouched' )
	assert.deepStrictEqual( LLMao.getAllUserFacts( 'cp' ), ['is a nurse', 'works nights', 'likes jazz'], 'and appears once in what the prompt sees' )

	// Too short a list cannot hold a duplicate worth a request.
	LLMao.addUserFacts( 'cs', ['is into gaming', 'prefers TypeScript'] )
	LLMao.chat = async () => { throw new Error( 'should not be called' ) }
	assert.deepStrictEqual(
		await assistant.curateMemory({ userId: 'cs', model: 'stub' }),
		['is into gaming', 'prefers TypeScript'],
		'fewer than three facts needs no curation',
	)

	// Every failure path leaves the stored list exactly as it was: a half
	// merge that loses facts is worse than a slightly redundant memory.
	const untouchedBefore = LLMao.getUserFacts( 'cu' )
	const failingChats = [
		['a failed call', async () => { throw new Error( 'model exploded' ) }],
		['a truncated answer', async () => ({ done_reason: 'length', message: { content: '{"facts":[' } })],
		['an unparseable answer', async () => ({ done_reason: 'stop', message: { content: 'done!' } })],
		['no facts field', async () => ({ done_reason: 'stop', message: { content: '{"other":[]}' } })],
		['an empty list', async () => ({ done_reason: 'stop', message: { content: '{"facts":[]}' } })],
		['a list of junk', async () => ({ done_reason: 'stop', message: { content: JSON.stringify({ facts: [{ fact: '  ' }, { fact: null }] }) } })],
		['a list that dropped most facts', async () => ({ done_reason: 'stop', message: { content: JSON.stringify({ facts: [{ fact: 'is into gaming' }] }) } })],
	]

	for( const [name, chat] of failingChats ){
		LLMao.chat = chat
		assert.deepStrictEqual(
			await assistant.curateMemory({ userId: 'cu', model: 'stub' }),
			untouchedBefore,
			`${name} keeps the facts as they were`,
		)
		assert.deepStrictEqual( LLMao.getUserFacts( 'cu' ), untouchedBefore, `${name} stores nothing` )
	}

	// A list that comes back unchanged is not written again.
	LLMao.chat = async () => ({
		done_reason: 'stop',
		message: { content: JSON.stringify({ facts: untouchedBefore.map( fact => ({ fact }) ) }) },
	})
	assert.deepStrictEqual( await assistant.curateMemory({ userId: 'cu', model: 'stub' }), untouchedBefore, 'an unchanged list is kept' )
	assert.deepStrictEqual( LLMao.getUserFacts( 'cu' ), untouchedBefore, 'and nothing is rewritten' )

	// Whitespace and repeated lines in the answer are cleaned up like any write.
	LLMao.chat = async () => ({
		done_reason: 'stop',
		message: {
			content: JSON.stringify({
				facts: [
					{ fact: '  is interested   in computer science ' },
					{ fact: 'IS INTERESTED IN COMPUTER SCIENCE' },
					{ fact: 'is knowledgeable about computer architecture and algorithms' },
					{ fact: 'is into gaming' },
					{ fact: 'prefers TypeScript' },
				],
			}),
		},
	})
	assert.deepStrictEqual(
		await assistant.curateMemory({ userId: 'cu', model: 'stub' }),
		[
			'is interested in computer science',
			'is knowledgeable about computer architecture and algorithms',
			'is into gaming',
			'prefers TypeScript',
		],
		'the answer is normalised and de-duplicated',
	)
	assert.deepStrictEqual( LLMao.getUserFacts( 'cu' ).length, 4, 'no fact is lost in the cleanup' )

	LLMao.chat = originalChat

	console.log( '\n=== pinned facts ===' )
	// A fact a user asked for is stored apart from extracted ones, so the
	// extraction cap can never evict it.
	const pinned = LLMao.addPinnedFact( 'p1', '  is   a   nurse  ' )
	assert.deepStrictEqual( pinned.stored, 'is a nurse', 'the fact is normalised and stored' )
	assert.deepStrictEqual( LLMao.getPinnedFacts( 'p1' ), ['is a nurse'], 'pinned facts read back' )
	assert.deepStrictEqual( LLMao.getAllUserFacts( 'p1' ), ['is a nurse'], 'pinned facts are part of all facts' )

	// Asking twice is not a second save.
	assert.deepStrictEqual(
		LLMao.addPinnedFact( 'p1', 'IS A NURSE' ),
		{ stored: null, facts: ['is a nurse'] },
		'an identical request is not stored twice',
	)

	// Extraction cannot duplicate a pinned fact.
	LLMao.addUserFacts( 'p1', ['is a nurse', 'works nights'] )
	assert.deepStrictEqual( LLMao.getPinnedFacts( 'p1' ), ['is a nurse'], 'the pinned fact stays pinned' )
	assert.deepStrictEqual( LLMao.getUserFacts( 'p1' ), ['works nights'], 'extraction skips what was pinned' )

	// An extracted duplicate of a later request is promoted, not copied.
	LLMao.addPinnedFact( 'p1', 'works nights' )
	assert.deepStrictEqual( LLMao.getPinnedFacts( 'p1' ), ['is a nurse', 'works nights'], 'the fact is pinned' )
	assert.deepStrictEqual( LLMao.getUserFacts( 'p1' ), [], 'and removed from the extracted list' )
	assert.deepStrictEqual(
		LLMao.getAllUserFacts( 'p1' ),
		['is a nurse', 'works nights'],
		'it appears exactly once in what the prompt sees',
	)

	// Pinned facts survive a flood of extracted facts, which the cap trims.
	for( let i = 0; i < MAX_FACTS_PER_USER + 5; i++ )
		LLMao.addUserFacts( 'p1', [`extracted fact ${i}`] )

	assert.strictEqual( LLMao.getUserFacts( 'p1' ).length, MAX_FACTS_PER_USER, 'extracted facts are capped' )
	assert.deepStrictEqual(
		LLMao.getPinnedFacts( 'p1' ),
		['is a nurse', 'works nights'],
		'a pinned fact is never evicted by extraction',
	)

	// The prompt shows pinned facts first, in one line with the rest.
	const pinnedContext = LLMao.formatMemoryContext( new Map([['p1', 'speaker_1']]), [{ authorId: 'p1' }] )
	assert.ok( pinnedContext.startsWith( 'speaker_1: is a nurse; works nights' ), 'pinned facts come first' )

	assert.deepStrictEqual( LLMao.addPinnedFact( '', 'is a nurse' ), { stored: null, facts: [] }, 'no user id, nothing stored' )
	assert.deepStrictEqual( LLMao.addPinnedFact( 'p2', '   ' ).stored, null, 'an empty fact is not stored' )
	assert.deepStrictEqual( LLMao.getPinnedFacts( 'p2' ), [], 'and nothing was written for it' )

	// Pinned facts have their own cap, so a very chatty user cannot make the
	// prompt grow without bound; the oldest requests go first.
	for( let i = 0; i < MAX_PINNED_FACTS_PER_USER + 3; i++ )
		LLMao.addPinnedFact( 'p3', `pinned fact ${i}` )

	const cappedPinned = LLMao.getPinnedFacts( 'p3' )
	assert.strictEqual( cappedPinned.length, MAX_PINNED_FACTS_PER_USER, 'the pinned list is capped' )
	assert.strictEqual( cappedPinned.at( -1 ), `pinned fact ${MAX_PINNED_FACTS_PER_USER + 2}`, 'the newest request is kept' )
	assert.strictEqual( cappedPinned[0], 'pinned fact 3', 'the oldest requests are dropped first' )

	console.log( '\n=== replacePinnedFact ===' )
	// The upgrade path for facts pinned before phrasing existed: the short
	// form is rewritten where it sits, keeping its place in the list.
	LLMao.addPinnedFact( 'r1', 'is a nurse' )
	LLMao.addPinnedFact( 'r1', 'TypeScript' )
	LLMao.addPinnedFact( 'r1', 'works nights' )
	assert.deepStrictEqual(
		LLMao.replacePinnedFact( 'r1', 'TypeScript', 'prefers TypeScript' ),
		{ changed: true, duplicate: false, facts: ['is a nurse', 'prefers TypeScript', 'works nights'] },
		'the short form is reworded in place',
	)
	assert.deepStrictEqual( LLMao.getPinnedFacts( 'r1' ), ['is a nurse', 'prefers TypeScript', 'works nights'], 'and that is what is stored' )

	// The new wording already pinned: the short copy is the duplicate, so it
	// goes, and the caller is told this was a repeat rather than a new save.
	assert.deepStrictEqual(
		LLMao.replacePinnedFact( 'r1', 'is a nurse', 'prefers TypeScript' ),
		{ changed: true, duplicate: true, facts: ['prefers TypeScript', 'works nights'] },
		'an already pinned wording means the short copy is dropped',
	)

	// Nothing pinned under the old wording: nothing to reword.
	assert.deepStrictEqual(
		LLMao.replacePinnedFact( 'r1', 'Kotlin', 'prefers Kotlin' ),
		{ changed: false, duplicate: false, facts: ['prefers TypeScript', 'works nights'] },
		'a wording that was never pinned changes nothing',
	)
	assert.deepStrictEqual(
		LLMao.replacePinnedFact( '', 'Kotlin', 'prefers Kotlin' ),
		{ changed: false, duplicate: false, facts: [] },
		'no user id changes nothing',
	)
	assert.deepStrictEqual( LLMao.replacePinnedFact( 'r1', '   ', 'prefers Kotlin' ).changed, false, 'an empty old wording changes nothing' )
	assert.deepStrictEqual( LLMao.replacePinnedFact( 'r1', 'works nights', '  ' ).changed, false, 'an empty new wording changes nothing' )

	console.log( '\n=== dropSupersededPinnedFact ===' )
	// A fragment pinned before requests were phrased says the same thing as a
	// fuller wording that reaches it by another route. Only a fragment goes;
	// a phrase is never removed on a guess.
	LLMao.addPinnedFact( 's1', 'TypeScript' )
	LLMao.addPinnedFact( 's1', 'is a nurse' )
	assert.deepStrictEqual(
		LLMao.dropSupersededPinnedFact( 's1', 'prefers TypeScript' ),
		{ removed: true, facts: ['is a nurse'] },
		'the bare fragment a phrase covers is dropped',
	)
	assert.deepStrictEqual( LLMao.getPinnedFacts( 's1' ), ['is a nurse'], 'and that is what is stored' )

	// Nothing to drop: the wording is not inside the phrase, or the line is
	// already the full phrase.
	LLMao.addPinnedFact( 's2', 'Kotlin' )
	assert.deepStrictEqual(
		LLMao.dropSupersededPinnedFact( 's2', 'prefers TypeScript' ).removed,
		false,
		'a phrase about something else drops nothing',
	)
	assert.deepStrictEqual(
		LLMao.dropSupersededPinnedFact( 's2', 'is a nurse' ).removed,
		false,
		'a phrase that does not contain the fragment drops nothing',
	)
	LLMao.addPinnedFact( 's3', 'prefers TypeScript' )
	assert.deepStrictEqual(
		LLMao.dropSupersededPinnedFact( 's3', 'prefers TypeScript' ).removed,
		false,
		'the phrase itself is not the fragment it would drop',
	)
	assert.deepStrictEqual( LLMao.getPinnedFacts( 's3' ), ['prefers TypeScript'], 'and stays pinned' )
	assert.deepStrictEqual( LLMao.dropSupersededPinnedFact( '', 'prefers TypeScript' ), { removed: false, facts: [] }, 'no user id changes nothing' )
	assert.deepStrictEqual( LLMao.dropSupersededPinnedFact( 's1', '  ' ).removed, false, 'an empty phrase changes nothing' )

	// The fragment must be a whole word of the phrase: "art" is not covered by
	// "prefers martial arts", and dropping it would delete a real fact.
	LLMao.addPinnedFact( 's4', 'art' )
	assert.deepStrictEqual(
		LLMao.dropSupersededPinnedFact( 's4', 'prefers martial arts' ).removed,
		false,
		'a fragment has to be a whole word of the phrase',
	)
	assert.deepStrictEqual( LLMao.getPinnedFacts( 's4' ), ['art'], 'and it stays pinned' )

	// The fragment only counts where the phrase is about it: "Kotlin" is not
	// covered by "prefers TypeScript over Kotlin", which is a different fact.
	LLMao.addPinnedFact( 's6', 'Kotlin' )
	assert.deepStrictEqual(
		LLMao.dropSupersededPinnedFact( 's6', 'prefers TypeScript over Kotlin' ).removed,
		false,
		'a passing mention is not the subject of the phrase',
	)
	assert.deepStrictEqual( LLMao.getPinnedFacts( 's6' ), ['Kotlin'], 'so it stays pinned' )

	// A fact stored as it was given because phrasing failed is a bare word
	// too, and must not be dropped by its own save.
	LLMao.addPinnedFact( 's5', 'TypeScript' )
	assert.deepStrictEqual(
		LLMao.dropSupersededPinnedFact( 's5', 'TypeScript' ).removed,
		false,
		'a bare fact does not cover itself',
	)
	assert.deepStrictEqual( LLMao.getPinnedFacts( 's5' ), ['TypeScript'], 'so a failed phrasing still stores something' )

	console.log( '\n=== applyMemoryRequest ===' )
	// Two humans in the transcript, plus the assistant. The fact belongs to
	// whoever sent the newest human message, so that is the one that asked.
	// Fresh ids, so nothing remembered earlier in this harness is in the way.
	const requestEntries = [
		{ index: 0, id: 'a0', authorId: 'q1', isSelf: false, isBot: false, speaker: 'speaker_1', content: 'hey', text: 'hey' },
		{ index: 1, id: 'a1', authorId: 'q2', isSelf: false, isBot: false, speaker: 'speaker_2', content: 'hi', text: 'hi' },
		{ index: 2, id: 'a2', authorId: 'q1', isSelf: false, isBot: false, speaker: 'speaker_1', content: 'remember I am a nurse', text: 'remember I am a nurse' },
	]
	const requestLabels = new Map([['q1', 'speaker_1'], ['q2', 'speaker_2']])
	const request = ( fact, speaker = 'speaker_1' ) => ({ memoryRequest: { requested: true, fact, speaker } })

	// The stored fact and the notice line are both worded by model calls,
	// stubbed here so the assertions are deterministic and no Ollama is
	// needed. The fact call turns a bare word into a real phrase ("TypeScript"
	// → "prefers TypeScript") and leaves a phrase alone; the notice call
	// rewords the stored phrase ("is a nurse" → "you're a nurse"), which is
	// what `isUsableNotice` checks for.
	const chatBeforeNotices = LLMao.chat
	let noticeCalls = 0
	let factCalls = 0
	let lastNoticeRequest = null
	let lastFactRequest = null

	const phrase = ( fact, messageLine = '' ) => {
		// The way a request is often actually worded: a noun plus a label
		// ("TypeScript as a preferred language"), which is still not a phrase
		// that follows a name. A judge that reduces the request to the bare
		// noun leaves the label only in the message, which is why the stub
		// reads it from there.
		const labelled = messageLine.match( /(?:remember|note|don'?t forget)\s+(\S+)\s+as\s+a\s+preferred\s+\w+/i )

		if( labelled )
			return `prefers ${labelled[1]}`

		if( fact === 'TypeScript' )
			return 'prefers TypeScript'

		// Any other single word becomes the generic phrase, still holding the
		// word itself, so `isUsableFact` accepts it.
		return /\s/.test( fact ) ? fact : `is interested in ${fact}`
	}

	// "is a nurse" → "you're a nurse", "has a cat named Miso" → "you have a
	// cat named Miso"; any other phrase just gets a "you" in front, which
	// keeps enough of the fact's own words for `isUsableNotice`.
	const rewordFact = fact => {
		if( fact.startsWith( 'is ' ) )
			return `you're ${fact.slice( 3 )}`

		if( fact.startsWith( 'has ' ) )
			return `you have ${fact.slice( 4 )}`

		if( fact.startsWith( 'prefers ' ) )
			return `you prefer ${fact.slice( 8 )}`

		return `you ${fact}`
	}

	const defaultChat = async ( params ) => {
		if( params.format === MEMORY_FACT_SCHEMA ){
			factCalls++
			lastFactRequest = params

			const [factLine] = params.messages.at( -1 ).content.split( '\n' )
			const given = factLine.replace( /^Fact as given: /, '' )
			// The phraser is given the message that asked as well now, so a
			// stub that only read the fact line would swallow the whole request.
			const messageLine = params.messages.at( -1 ).content.split( '\n' )[1] || ''

			return {
				done_reason: 'stop',
				message: { content: JSON.stringify({ fact: phrase( given, messageLine ) }) },
			}
		}

		noticeCalls++
		lastNoticeRequest = params

		const [factLine, statusLine] = params.messages.at( -1 ).content.split( '\n' )
		const fact = factLine.replace( /^Fact: /, '' )
		const already = statusLine === 'Status: already known'
		const opener = already ? '✅ already had that,' : '✅ got it,'

		return {
			done_reason: 'stop',
			message: { content: JSON.stringify({ notice: `${opener} ${rewordFact( fact )}` }) },
		}
	}

	LLMao.chat = defaultChat

	// No request: nothing happens, no notice, and no model call.
	assert.deepStrictEqual(
		await assistant.applyMemoryRequest({ decision: { memoryRequest: { requested: false, fact: '', speaker: '' } }, entries: requestEntries, speakerLabels: requestLabels }),
		{ notice: '', fact: null },
		'a request that was not made does nothing',
	)
	assert.strictEqual( noticeCalls, 0, 'and costs no request' )

	// The happy path: saved under the sender, reported in the model's line.
	const saved = await assistant.applyMemoryRequest({ decision: request( 'is a nurse' ), entries: requestEntries, speakerLabels: requestLabels, channelId: 'c12' })
	console.log( `notice -> ${saved.notice}` )
	assert.strictEqual( saved.notice, "✅ got it, you're a nurse", "the model's wording is used" )
	assert.strictEqual( saved.fact, 'is a nurse', 'the fact is returned' )
	assert.deepStrictEqual( LLMao.getPinnedFacts( 'q1' ), ['is a nurse'], 'it lands under the sender' )
	assert.deepStrictEqual( LLMao.getPinnedFacts( 'q2' ), [], 'and never under anyone else' )

	// The phrasing call is the cheap one: no thinking, cold-ish, and short.
	assert.strictEqual( lastNoticeRequest.think, false, 'notice phrasing does not think' )
	assert.strictEqual( lastNoticeRequest.stream, false, 'and does not stream' )
	assert.strictEqual( lastNoticeRequest.format, MEMORY_NOTICE_SCHEMA, 'it is constrained to the notice schema' )

	// A request that arrives as a bare word is stored as the fact it means,
	// not as the word: "TypeScript" alone says nothing a week later. Its own
	// requester, so the checks on the first one's list stay literal.
	const bareEntries = [
		{ index: 0, id: 'd0', authorId: 'q5', isSelf: false, isBot: false, speaker: 'speaker_5', content: 'remember TypeScript as a preferred language', text: 'remember TypeScript as a preferred language' },
	]
	const bareLabels = new Map([['q5', 'speaker_5']])
	const bare = await assistant.applyMemoryRequest({ decision: request( 'TypeScript', 'speaker_5' ), entries: bareEntries, speakerLabels: bareLabels, channelId: 'c19' })
	console.log( `notice -> ${bare.notice}` )
	assert.strictEqual( bare.fact, 'prefers TypeScript', 'a bare word is stored as a phrase' )
	assert.deepStrictEqual( LLMao.getPinnedFacts( 'q5' ), ['prefers TypeScript'], 'and that is what is pinned' )
	assert.strictEqual( lastFactRequest.think, false, 'fact phrasing does not think either' )
	assert.strictEqual( lastFactRequest.format, MEMORY_FACT_SCHEMA, 'it is constrained to the fact schema' )
	assert.strictEqual( lastFactRequest.messages.at( -1 ).content, 'Fact as given: TypeScript\nMessage the person wrote: remember TypeScript as a preferred language', 'it is given the fact and the message that asked' )
	assert.ok( factCalls > 0, 'the fact was phrased by a model call of its own' )

	// The rewritten fact is what the notice is about, so the line and the
	// stored memory agree.
	assert.ok( bare.notice.includes( 'TypeScript' ), 'the notice keeps the subject of the fact' )

	// Asking for the same thing in the weird style again is a repeat now: the
	// stored wording is what duplicates are matched against.
	assert.strictEqual(
		( await assistant.applyMemoryRequest({ decision: request( 'TypeScript', 'speaker_5' ), entries: bareEntries, speakerLabels: bareLabels }) ).fact,
		null,
		'the same word does not store a second copy',
	)

	// The wording from the report: a noun with a label stuck on it ("remember
	// Kotlin as a preferred language"). Stored verbatim that is not a fact
	// anyone can read back, so it is phrased like any other fragment.
	const labelledEntries = [
		{ index: 0, id: 'b0', authorId: 'q3', isSelf: false, isBot: false, speaker: 'speaker_3', content: 'remember Kotlin as a preferred language', text: 'remember Kotlin as a preferred language' },
	]
	const labelledLabels = new Map([['q3', 'speaker_3']])
	const labelled = await assistant.applyMemoryRequest({
		decision: request( 'Kotlin as a preferred language', 'speaker_3' ),
		entries: labelledEntries,
		speakerLabels: labelledLabels,
		channelId: 'c20',
	})
	console.log( `notice -> ${labelled.notice}` )
	assert.strictEqual( labelled.fact, 'prefers Kotlin', 'a labelled noun is stored as the fact it means' )
	assert.deepStrictEqual( LLMao.getPinnedFacts( 'q3' ), ['prefers Kotlin'], 'and that is what is pinned' )

	// A fact pinned before this wording existed sits in the short form. Asking
	// again upgrades that line in place rather than pinning a second one beside
	// it, because curation never touches the pinned list.
	LLMao.addPinnedFact( 'q6', 'TypeScript' )
	const upgradeEntries = [
		{ index: 0, id: 'e0', authorId: 'q6', isSelf: false, isBot: false, speaker: 'speaker_6', content: 'remember TypeScript', text: 'remember TypeScript' },
	]
	const upgradeLabels = new Map([['q6', 'speaker_6']])
	const upgraded = await assistant.applyMemoryRequest({ decision: request( 'TypeScript', 'speaker_6' ), entries: upgradeEntries, speakerLabels: upgradeLabels, channelId: 'c21' })
	console.log( `notice -> ${upgraded.notice}` )
	assert.strictEqual( upgraded.fact, 'prefers TypeScript', 'the short form is replaced by the phrase' )
	assert.deepStrictEqual( LLMao.getPinnedFacts( 'q6' ), ['prefers TypeScript'], 'and is not kept beside it' )

	// Once upgraded, the same request is a plain repeat: nothing to reword,
	// nothing new to store.
	const upgradedAgain = await assistant.applyMemoryRequest({ decision: request( 'TypeScript', 'speaker_6' ), entries: upgradeEntries, speakerLabels: upgradeLabels })
	assert.strictEqual( upgradedAgain.fact, null, 'a repeat after the upgrade saves nothing' )
	assert.deepStrictEqual( LLMao.getPinnedFacts( 'q6' ), ['prefers TypeScript'], 'and leaves the list alone' )

	// The fragment pinned under an older request, reached this time by a
	// wordier request: the wording to replace does not match what was asked,
	// so the fragment is dropped only once the full phrase is stored.
	LLMao.addPinnedFact( 'q7', 'TypeScript' )
	const wordierEntries = [
		{ index: 0, id: 'f0', authorId: 'q7', isSelf: false, isBot: false, speaker: 'speaker_7', content: 'remember TypeScript as a preferred language', text: 'remember TypeScript as a preferred language' },
	]
	const wordierLabels = new Map([['q7', 'speaker_7']])
	const wordier = await assistant.applyMemoryRequest({
		decision: request( 'TypeScript as a preferred language', 'speaker_7' ),
		entries: wordierEntries,
		speakerLabels: wordierLabels,
		channelId: 'c22',
	})
	console.log( `notice -> ${wordier.notice}` )
	assert.strictEqual( wordier.fact, 'prefers TypeScript', 'a wordier request is stored as the same phrase' )
	assert.deepStrictEqual( LLMao.getPinnedFacts( 'q7' ), ['prefers TypeScript'], 'and the bare fragment is not left beside it' )
	// The judge reduced that request to the bare noun, so the phraser only knows
	// what it meant from the message itself.
	assert.ok(
		lastFactRequest.messages.at( -1 ).content.includes( 'Message the person wrote: remember TypeScript as a preferred language' ),
		'the message that asked is given to the phraser',
	)

	// A phrasing call that fails, or answers with junk, stores the fact as it
	// was given rather than losing a request someone made.
	const failingFacts = [
		['a failed call', async ({ format }) => {
			// Only the fact call fails; the notice call after it must still
			// work, or the test would be about the wrong failure.
			if( format !== MEMORY_FACT_SCHEMA )
				return { done_reason: 'stop', message: { content: '{"notice":"✅ got it, you prefer Kotlin"}' } }

			throw new Error( 'model exploded' )
		}],
		['a truncated answer', async ({ format }) => (
			format === MEMORY_FACT_SCHEMA
				? { done_reason: 'length', message: { content: '{"fact":"pref' } }
				: { done_reason: 'stop', message: { content: '{"notice":"✅ got it, you prefer Kotlin"}' } }
		)],
		['a one-word answer', async ({ format }) => (
			format === MEMORY_FACT_SCHEMA
				? { done_reason: 'stop', message: { content: '{"fact":"Kotlin"}' } }
				: { done_reason: 'stop', message: { content: '{"notice":"✅ got it, you prefer Kotlin"}' } }
		)],
		['an answer about something else', async ({ format }) => (
			format === MEMORY_FACT_SCHEMA
				? { done_reason: 'stop', message: { content: '{"fact":"prefers Java"}' } }
				: { done_reason: 'stop', message: { content: '{"notice":"✅ got it, you prefer Kotlin"}' } }
		)],
	]

	for( const [index, [name, chat]] of failingFacts.entries() ){
		const fact = `Kotlin ${index}`

		LLMao.chat = chat
		assert.strictEqual(
			( await assistant.applyMemoryRequest({ decision: request( fact ), entries: requestEntries, speakerLabels: requestLabels }) ).fact,
			fact,
			`${name} stores the fact as it was given`,
		)
	}

	LLMao.chat = defaultChat

	// A fact tied to a different user is refused, whatever the judge says.
	// The sender already has facts by now, so the check is that the list is
	// exactly what it was: nothing is stored for either person.
	const q1BeforeRefusal = LLMao.getPinnedFacts( 'q1' )
	const callsBeforeRefusal = noticeCalls
	const refused = await assistant.applyMemoryRequest({
		decision: request( 'is a pilot', 'speaker_2' ),
		entries: requestEntries,
		speakerLabels: requestLabels,
		channelId: 'c12',
	})
	console.log( `notice -> ${refused.notice}` )
	assert.strictEqual( refused.notice, MEMORY_NOTICE.DIFFERENT_USER, 'a fact about someone else is refused' )
	assert.deepStrictEqual( LLMao.getPinnedFacts( 'q2' ), [], 'nothing is stored for the named user' )
	assert.deepStrictEqual( LLMao.getPinnedFacts( 'q1' ), q1BeforeRefusal, 'nothing is stored for the sender either' )
	assert.strictEqual( noticeCalls, callsBeforeRefusal, 'a refusal needs no model call' )

	// A label that names nobody in this transcript is no better than a
	// different person: there is still no one to tie the fact to.
	for( const label of ['speaker_9', 'Aoki'] ){
		assert.strictEqual(
			( await assistant.applyMemoryRequest({ decision: request( 'is a pilot', label ), entries: requestEntries, speakerLabels: requestLabels }) ).notice,
			MEMORY_NOTICE.DIFFERENT_USER,
			`a request naming ${JSON.stringify( label )} is refused`,
		)
	}

	// A request the judge left without a speaker is refused too: assuming the
	// asker would be the same guess this path exists to avoid.
	assert.strictEqual(
		( await assistant.applyMemoryRequest({ decision: request( 'is a nurse', '' ), entries: requestEntries, speakerLabels: requestLabels }) ).notice,
		MEMORY_NOTICE.NO_SPEAKER,
		'a request that names nobody is refused',
	)

	// The label naming the sender himself is fine, decorated or not.
	assert.strictEqual(
		( await assistant.applyMemoryRequest({ decision: request( 'has a cat named Miso', 'speaker_1 (aoki)' ), entries: requestEntries, speakerLabels: requestLabels }) ).notice,
		'✅ got it, you have a cat named Miso',
		'a fact about the sender is accepted',
	)

	// The owner is the newest human message, not an older one: here q2 asked,
	// so a request naming speaker_2 is saved for q2 and one naming speaker_1
	// is refused even though speaker_1 appears earlier in the transcript.
	const q2Asked = requestEntries.slice( 0, 2 )
	const q1BeforeOwnerCheck = LLMao.getPinnedFacts( 'q1' )
	assert.strictEqual(
		( await assistant.applyMemoryRequest({ decision: request( 'is a pilot', 'speaker_1' ), entries: q2Asked, speakerLabels: requestLabels }) ).notice,
		MEMORY_NOTICE.DIFFERENT_USER,
		'an older participant cannot have a fact pinned by someone else',
	)
	assert.strictEqual(
		( await assistant.applyMemoryRequest({ decision: request( 'is a pilot', 'speaker_2' ), entries: q2Asked, speakerLabels: requestLabels }) ).notice,
		"✅ got it, you're a pilot",
		'the newest human message names the owner',
	)
	assert.deepStrictEqual( LLMao.getPinnedFacts( 'q2' ), ['is a pilot'], 'it lands under the person who asked' )
	assert.deepStrictEqual( LLMao.getPinnedFacts( 'q1' ), q1BeforeOwnerCheck, 'and never under the other one' )

	// A request with no human message has nobody to belong to.
	const assistantOnly = [{ index: 0, id: 'a0', authorId: '999', isSelf: true, isBot: false, speaker: 'assistant', content: 'hi', text: 'hi' }]
	assert.strictEqual(
		( await assistant.applyMemoryRequest({ decision: request( 'is a nurse' ), entries: assistantOnly, speakerLabels: requestLabels }) ).notice,
		MEMORY_NOTICE.NO_OWNER,
		'no human message means no owner',
	)
	assert.strictEqual(
		( await assistant.applyMemoryRequest({ decision: request( 'is a nurse' ), entries: [], speakerLabels: requestLabels }) ).notice,
		MEMORY_NOTICE.NO_OWNER,
		'no transcript means no owner',
	)

	// A bare fact with no text is ignored rather than saved.
	assert.deepStrictEqual(
		await assistant.applyMemoryRequest({ decision: request( '   ' ), entries: requestEntries, speakerLabels: requestLabels }),
		{ notice: '', fact: null },
		'an empty fact is not a request',
	)

	// Asking for the same fact twice says so instead of claiming a new save.
	const again = await assistant.applyMemoryRequest({ decision: request( 'is a nurse' ), entries: requestEntries, speakerLabels: requestLabels })
	assert.strictEqual( again.notice, "✅ already had that, you're a nurse", 'a repeat is reported as already known' )
	assert.strictEqual( again.fact, null, 'and saves nothing' )

	console.log( '\n=== notice phrasing falls back to the plain line ===' )
	// The model's line is only used when it is usable; anything else falls back
	// to the template, so the reply always opens with something true.
	const fallbackFor = async ( chat, fact = 'is a nurse' ) => {
		LLMao.chat = chat

		return assistant.applyMemoryRequest({
			decision: request( fact ),
			entries: requestEntries,
			speakerLabels: requestLabels,
		})
	}

	const plainSaved = MEMORY_NOTICE.SAVED.replace( '%s', 'is a nurse' )

	// A model that cannot be reached, or answers with junk, must not cost the
	// notice: the save already happened. Each case uses its own fact, so every
	// one is a fresh save rather than a repeat of the last.
	const unusable = [
		['a failed call', async () => { throw new Error( 'model exploded' ) }],
		['a truncated answer', async () => ({ done_reason: 'length', message: { content: '{"notice":' } })],
		['an unparseable answer', async () => ({ done_reason: 'stop', message: { content: 'sure thing!' } })],
		['no notice field', async () => ({ done_reason: 'stop', message: { content: '{"other":"x"}' } })],
		['a missing ✅', async () => ({ done_reason: 'stop', message: { content: '{"notice":"Noted that is a nurse"}' } })],
		['two lines', async () => ({ done_reason: 'stop', message: { content: JSON.stringify({ notice: '✅ Noted that is a nurse\nAnything else?' }) } })],
		['a line about something else', async () => ({ done_reason: 'stop', message: { content: '{"notice":"✅ Noted that you are a pilot"}' } })],
		['an overlong line', async () => ({ done_reason: 'stop', message: { content: JSON.stringify({ notice: `✅ is a nurse ${'x'.repeat( 200 )}` }) } })],
	]

	for( const [index, [name, chat]] of unusable.entries() ){
		const fact = `is a nurse in ward ${index}`

		const result = await fallbackFor( chat, fact )
		assert.strictEqual( result.notice, MEMORY_NOTICE.SAVED.replace( '%s', fact ), `${name} falls back to the plain line` )
		assert.strictEqual( result.fact, fact, `${name} still saves the fact` )
		assert.deepStrictEqual( LLMao.getPinnedFacts( 'q1' ).at( -1 ), fact, `${name} stores it verbatim` )
	}

	// The plain line used as the fallback is the one in constants, so the
	// wording lives in one place.
	assert.strictEqual( plainSaved, '✅ noted: is a nurse', 'the fallback is the short casual line' )

	// The fact is user text, so a `$&` in it is inserted literally rather than
	// being read as a replacement pattern (which would splice in `%s`).
	const dollar = await fallbackFor( async () => { throw new Error( 'model exploded' ) }, 'is saving up $& for a car' )
	console.log( `notice -> ${dollar.notice}` )
	assert.ok( dollar.notice.includes( 'is saving up $& for a car' ), 'a $ in the fact survives' )
	assert.ok( !dollar.notice.includes( '%s' ), 'the placeholder is gone' )
	assert.strictEqual( dollar.fact, 'is saving up $& for a car', 'and is stored verbatim' )

	console.log( '\n=== isUsableFact ===' )
	// The rewrite has to be a phrase that follows a name, and about the same
	// thing. Everything else is refused, and the fact is stored as given.
	assert.strictEqual( assistant.isUsableFact( 'prefers TypeScript', 'TypeScript' ), true, 'a phrase about the word is fine' )
	assert.strictEqual( assistant.isUsableFact( 'is a nurse', 'is a nurse' ), true, 'a phrase already in shape is fine' )
	assert.strictEqual( assistant.isUsableFact( 'TypeScript', 'TypeScript' ), false, 'a single word is no improvement' )
	assert.strictEqual( assistant.isUsableFact( 'prefers coding', 'TypeScript' ), false, 'a rewrite that drops the subject is another fact' )
	assert.strictEqual( assistant.isUsableFact( 'you prefer TypeScript', 'TypeScript' ), false, 'second person would read after a name' )
	assert.strictEqual( assistant.isUsableFact( "I'm a nurse", 'nurse' ), false, 'and so would first person' )
	assert.strictEqual( assistant.isUsableFact( 'my job is nursing', 'nurse' ), false, 'a possessive is first person too' )
	assert.strictEqual( assistant.isUsableFact( 'TypeScript is preferred', 'TypeScript' ), false, 'a noun in front of the verb would read after a name' )
	assert.strictEqual( assistant.isUsableFact( 'is a nurse', 'nurse' ), true, 'the verb in front is the shape wanted' )
	assert.strictEqual( assistant.isUsableFact( `prefers ${'x'.repeat( MAX_FACT_LENGTH )}`, 'TypeScript' ), false, 'an overlong phrase is refused' )
	assert.strictEqual( assistant.isUsableFact( '', 'TypeScript' ), false, 'an empty phrase is refused' )
	assert.strictEqual( assistant.isUsableFact( null, 'TypeScript' ), false, 'a non-string is refused' )

	console.log( '\n=== isUsableNotice ===' )
	assert.strictEqual( assistant.isUsableNotice( '✅ noted: is a nurse', 'is a nurse' ), true, 'a plain line is fine' )
	assert.strictEqual( assistant.isUsableNotice( '✅ you have a cat called Miso', 'has a cat named Miso' ), true, 'rephrasing half the words is fine' )
	assert.strictEqual( assistant.isUsableNotice( '', 'is a nurse' ), false, 'an empty line is not' )
	assert.strictEqual( assistant.isUsableNotice( null, 'is a nurse' ), false, 'a non-string is not' )
	assert.strictEqual( assistant.isUsableNotice( '✅ ok', 'is a nurse' ), false, 'a line that drops the fact is not' )
	assert.strictEqual( assistant.isUsableNotice( 'is a nurse', 'is a nurse' ), false, 'a line without the ✅ is not' )
	assert.strictEqual( assistant.isUsableNotice( `✅ is a nurse ${'x'.repeat( MAX_MEMORY_NOTICE_LENGTH )}`, 'is a nurse' ), false, 'an overlong line is not' )

	LLMao.chat = chatBeforeNotices

	console.log( '\n=== normalizeMemoryRequest ===' )
	assert.strictEqual( assistant.normalizeMemoryRequest({}), null, 'a decision without the field is not a request' )
	assert.strictEqual(
		assistant.normalizeMemoryRequest({ memoryRequest: { requested: false, fact: 'is a nurse', speaker: 'speaker_1' } }),
		null,
		'requested: false is not a request',
	)
	assert.deepStrictEqual(
		assistant.normalizeMemoryRequest({ memoryRequest: { requested: true, fact: '  is   a  nurse ', speaker: ' speaker_1 ' } }),
		{ speaker: 'speaker_1', fact: 'is a nurse' },
		'the request is trimmed and normalized',
	)
	assert.strictEqual(
		assistant.normalizeMemoryRequest({ memoryRequest: { requested: true, fact: 'ok', speaker: 'speaker_1' } }),
		null,
		'a fact too short to mean anything is ignored',
	)
	assert.deepStrictEqual(
		assistant.normalizeMemoryRequest({ memoryRequest: { requested: true, fact: 'is a nurse', speaker: '' } }),
		{ speaker: '', fact: 'is a nurse' },
		'a request naming nobody is kept, so it can be refused rather than guessed at',
	)

	console.log( '\n=== evaluateIntervention promotes a memory request ===' )
	// The judge's own prompt and model call are stubbed: what matters here is
	// what the decision looks like after it comes back.
	const baseDecision = {
		shouldRespond: false,
		shouldWatch: true,
		reason: 'no_need',
		conversationGoal: 'nothing in particular',
		conversationState: 'quiet',
		keyParticipants: ['speaker_1'],
		vibe: 'casual',
		responseMode: 'react',
		reactionEmoji: '👍',
		responseGuidance: 'react only',
		memoryRequest: { requested: false, fact: '', speaker: '' },
	}
	const withRequest = fact => ({ ...baseDecision, memoryRequest: { requested: true, fact, speaker: 'speaker_1' } })

	const restoreChat = LLMao.chat
	LLMao.chat = async () => ({ done_reason: 'stop', message: { content: JSON.stringify( withRequest( 'is a nurse' ) ) } })

	const promoted = await assistant.evaluateIntervention({ chatLog: 'transcript', focusIndex: 0, model: 'stub', channelId: 'c13' })
	assert.strictEqual( promoted.responseMode, 'text', 'a memory request is never answered with a reaction' )
	assert.strictEqual( promoted.shouldRespond, true, 'a memory request always gets an answer' )

	// A decision that asks for nothing is left exactly as the judge wrote it.
	LLMao.chat = async () => ({ done_reason: 'stop', message: { content: JSON.stringify( baseDecision ) } })
	const untouched = await assistant.evaluateIntervention({ chatLog: 'transcript', focusIndex: 0, model: 'stub', channelId: 'c14' })
	assert.strictEqual( untouched.responseMode, 'react', 'a plain reaction stays a reaction' )
	assert.strictEqual( untouched.shouldRespond, false, 'and silence stays silence' )

	// A request the judge half-filled is not a request, so nothing is promoted.
	LLMao.chat = async () => ({
		done_reason: 'stop',
		message: { content: JSON.stringify({ ...baseDecision, memoryRequest: { requested: true, fact: 'ok', speaker: 'speaker_1' } }) },
	})
	const tooShort = await assistant.evaluateIntervention({ chatLog: 'transcript', focusIndex: 0, model: 'stub', channelId: 'c15' })
	assert.strictEqual( tooShort.responseMode, 'react', 'an unusable request changes nothing' )
	assert.strictEqual( tooShort.shouldRespond, false, 'and does not force a reply' )

	LLMao.chat = restoreChat

	console.log( '\nall assertions passed' )
}

main().catch( error => {
	console.error( error )
	process.exit( 1 )
})
