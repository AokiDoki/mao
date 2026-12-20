// Offline checks for the key-participants module and the scheduler wiring.
//
// Nothing here reaches the network, the database or Discord: the module is
// required by path, and the wire block reads the two source files as text.
// Run one block by name, or all of them in order:
//
//   node tests/key-participants-check.js set
//   node tests/key-participants-check.js
//
const path = require( 'path' )
const assert = require( 'assert' )
const fs = require( 'fs' )

const ROOT = path.resolve( __dirname, '..' )

// The module carries the repo's aliased-require header, so teach the loader the
// '@/' alias before requiring it. Nothing else of the service tree is loaded.
global.alias = function( originalRequire ){
	const root = path.join( ROOT, 'src' )
	const resolve = p => p.startsWith( '@/' ) ? path.join( root, p.substring( 1 ) ) : p

	function aliased( p ){
		return originalRequire( resolve( p ) )
	}

	for( const k in originalRequire )
		aliased[k] = originalRequire[k]

	return aliased
}

const KeyParticipants = require( path.join( ROOT, 'src/libs/key-participants.js' ) )

let block = null
let checks = 0

/** Print one PASS line for a check that did not throw. */
function pass( what ){
	checks += 1
	console.log( `PASS ${block} ${what}` )
}

/** A fresh module per case, so no case can see another's sets. */
function fresh(){
	return new KeyParticipants()
}

const blocks = {}

// --- Membership -------------------------------------------------------------

blocks['set'] = () => {
	const map = fresh()
	const CHANNEL = 'c1'

	assert.strictEqual( map.has( CHANNEL, 'a' ), false, 'an unknown channel has no members' )
	pass( 'an empty module holds nobody' )

	map.touch( CHANNEL, 'a' )
	assert.strictEqual( map.has( CHANNEL, 'a' ), true, 'a touched member is a participant' )
	map.touch( CHANNEL, 'a' )
	pass( 'touching twice keeps one member' )

	map.touch( CHANNEL, 'b' )
	assert.deepStrictEqual( [...map._channels.get( CHANNEL )].sort(), [ 'a', 'b' ], 'both members are held' )
	assert.strictEqual( map.has( 'c2', 'a' ), false, 'members are per channel' )
	pass( 'members are per channel' )

	map.drop( CHANNEL )
	assert.strictEqual( map.has( CHANNEL, 'a' ), false, 'a dropped channel holds nobody' )
	pass( 'drop forgets the whole channel' )

	map.touch( CHANNEL, 'a' )
	map.touch( 'c2', 'b' )
	map.clear()
	assert.strictEqual( map.has( CHANNEL, 'a' ), false, 'clear forgets every channel' )
	assert.strictEqual( map.has( 'c2', 'b' ), false, 'clear forgets every channel' )
	pass( 'clear forgets every channel' )

	// No member ever leaves on its own: membership is not time based (R1, D6).
	map.touch( CHANNEL, 'a' )
	assert.strictEqual( map.has( CHANNEL, 'a' ), true, 'a member stays without further events' )
	pass( 'membership does not expire on its own' )

	assert.strictEqual( map.touch( CHANNEL, '' ), map, 'an empty member id is ignored' )
	assert.deepStrictEqual( [...map._channels.get( CHANNEL )], [ 'a' ], 'an empty member id is not stored' )
	pass( 'an empty member id is ignored' )
}

// --- The judge's set --------------------------------------------------------

blocks['judge'] = () => {
	const map = fresh()
	const CHANNEL = 'c1'

	map.touch( CHANNEL, 'old' )
	map.replace( CHANNEL, [ 'a', 'b' ] )
	assert.strictEqual( map.has( CHANNEL, 'old' ), false, 'replace drops a previous member' )
	assert.strictEqual( map.has( CHANNEL, 'a' ), true, 'replace adds the named member' )
	assert.strictEqual( map.has( CHANNEL, 'b' ), true, 'replace adds the named member' )
	pass( 'replace makes the judged set the whole set' )

	map.replace( CHANNEL, [] )
	assert.strictEqual( map.has( CHANNEL, 'a' ), true, 'an empty list leaves the set alone' )
	map.replace( CHANNEL, null )
	map.replace( CHANNEL, 'a' )
	map.replace( CHANNEL, [ 42 ] )
	assert.deepStrictEqual( [...map._channels.get( CHANNEL )].sort(), [ 'a', 'b' ], 'a list with nothing usable leaves the set alone' )
	pass( 'an empty or malformed list leaves the set alone' )

	map.replace( CHANNEL, [ 'b', null, 42, '' ] )
	assert.deepStrictEqual( [...map._channels.get( CHANNEL )], [ 'b' ], 'only the string ids are stored' )
	pass( 'a partly usable list keeps its string ids' )
}

// --- Messages ---------------------------------------------------------------

blocks['message'] = () => {
	const map = fresh()
	const CHANNEL = 'c1'

	assert.strictEqual(
		map.observeMessage( CHANNEL, 'a', { addressesMao: true, isWatched: false } ),
		true,
		'an addressing message counts in an unwatched channel'
	)
	assert.strictEqual( map.has( CHANNEL, 'a' ), true, 'an addressing message adds its author' )
	pass( 'a mention adds its author outside a watched channel' )

	map.touch( CHANNEL, 'stale' )
	map.observeMessage( CHANNEL, 'b', { addressesMao: true, isWatched: false } )
	assert.deepStrictEqual( [...map._channels.get( CHANNEL )], [ 'b' ], 'an unwatched channel restarts from that author alone' )
	pass( 'an unwatched channel restarts from the addressing author' )

	assert.strictEqual(
		map.observeMessage( CHANNEL, 'a', { addressesMao: false, isWatched: true } ),
		false,
		'a stranger in a watched channel does not count'
	)
	assert.strictEqual( map.has( CHANNEL, 'a' ), false, 'a stranger is not added' )
	pass( 'a stranger is neither added nor counted' )

	map.touch( CHANNEL, 'a' )
	assert.strictEqual(
		map.observeMessage( CHANNEL, 'a', { addressesMao: false, isWatched: true } ),
		true,
		'a member in a watched channel counts'
	)
	pass( 'a member counts in a watched channel' )

	const before = [...map._channels.keys()]
	assert.strictEqual(
		map.observeMessage( CHANNEL, 'a', { addressesMao: true, isBot: true, isWatched: true } ),
		false,
		'a bot never counts'
	)
	assert.deepStrictEqual( [...map._channels.keys()], before, 'a bot adds nobody' )
	pass( 'a bot never counts' )

	assert.strictEqual(
		map.observeMessage( CHANNEL, 'a', { addressesMao: false, isWatched: false } ),
		false,
		'a plain message in an unwatched channel does not count'
	)
	assert.strictEqual( map.has( CHANNEL, 'a' ), false, 'an unwatched channel keeps nothing' )
	pass( 'a plain message in an unwatched channel clears it' )
}

// --- Typing -----------------------------------------------------------------

blocks['typing'] = () => {
	const map = fresh()
	const CHANNEL = 'c1'

	map.touch( CHANNEL, 'a' )

	assert.strictEqual( map.observeTyping( CHANNEL, 'a', { isWatched: true } ), true, 'a member typing counts' )
	assert.strictEqual( map.observeTyping( CHANNEL, 'stranger', { isWatched: true } ), false, 'a stranger typing is ignored' )
	assert.strictEqual( map.has( CHANNEL, 'stranger' ), false, 'a stranger is not added by typing' )
	pass( 'only a member typing counts' )

	assert.strictEqual( map.observeTyping( CHANNEL, 'a', { isBot: true, isWatched: true } ), false, 'a bot typing is ignored' )
	assert.strictEqual( map.observeTyping( CHANNEL, 'a', { isWatched: false } ), false, 'typing in an unwatched channel does not count' )
	assert.strictEqual( map.has( CHANNEL, 'a' ), false, 'an unwatched channel keeps nothing' )
	pass( 'a bot or an unwatched channel does not count' )
}

// --- Postponement arithmetic ------------------------------------------------

blocks['postpone'] = () => {
	const map = fresh()
	const CHANNEL = 'c1'
	const FIRST = 1_000_000
	const EXPIRES = FIRST + 5e3

	map.touch( CHANNEL, 'a' )

	const target = map.postpone( CHANNEL, {
		now: EXPIRES - 1e3,
		step: 5e3,
		expiresAt: EXPIRES,
		firstScheduledAt: FIRST,
	} )
	assert.strictEqual( target, EXPIRES - 1e3 + 5e3, 'the target is now + step' )
	pass( 'an event pushes the deadline to now + 5s' )

	assert.strictEqual(
		map.postpone( CHANNEL, { now: EXPIRES + 1e3, step: 5e3, expiresAt: EXPIRES, firstScheduledAt: FIRST, hasBeenPinged: true } ),
		null,
		'a ping entry is never postponed'
	)
	pass( 'a ping entry keeps its delay' )

	assert.strictEqual(
		map.postpone( CHANNEL, { now: FIRST + 1e3, step: 5e3, expiresAt: EXPIRES + 20e3, firstScheduledAt: FIRST } ),
		null,
		'never earlier than the deadline in force'
	)
	pass( 'a deadline is never pulled forward' )

	assert.strictEqual(
		map.postpone( CHANNEL, { now: FIRST + 40e3, step: 5e3, expiresAt: FIRST + 31e3, firstScheduledAt: FIRST } ),
		null,
		'a deadline already past the ceiling is left alone'
	)
	pass( 'a deadline past the ceiling is left alone' )

	assert.strictEqual(
		map.postpone( CHANNEL, { now: FIRST + 29e3, step: 5e3, expiresAt: FIRST + 30e3, firstScheduledAt: FIRST } ),
		null,
		'a target equal to the deadline changes nothing'
	)
	assert.strictEqual(
		map.postpone( CHANNEL, { now: FIRST + 28e3, step: 5e3, expiresAt: FIRST + 29e3, firstScheduledAt: FIRST } ),
		FIRST + 30e3,
		'the ceiling clamps the target'
	)
	pass( 'the ceiling is 30s from the first schedule' )

	assert.strictEqual( KeyParticipants.MAX_POSTPONE_DELAY, 30e3, 'the exported cap is 30s' )
	pass( 'the module exports the 30s cap' )
}

// --- The wiring, as source text --------------------------------------------

/** Read a project file, failing with its path when it is missing. */
function read( rel ){
	return fs.readFileSync( path.join( ROOT, rel ), 'utf8' )
}

blocks['wire'] = () => {
	const client = read( 'src/instances/client.js' )
	const intents = client.slice( client.indexOf( 'intents: [' ), client.indexOf( ']', client.indexOf( 'intents: [' ) ) )
	assert.ok(
		/GuildMessageTyping/.test( intents ),
		'GuildMessageTyping is inside the intents array of src/instances/client.js'
	)
	pass( 'the client requests the typing intent' )

	const service = read( 'src/services/ai-chat.js' )

	assert.ok(
		/Events\.TypingStart/.test( service ),
		'src/services/ai-chat.js listens for Events.TypingStart'
	)
	assert.ok(
		/keyParticipants\.observeTyping\(/.test( service ) || /keyParticipants\?\.observeTyping\(/.test( service ),
		'src/services/ai-chat.js notes typing through the module'
	)
	pass( 'the service listens for typing and notes it' )

	// A note is only worth making if it reaches the queue: both handlers call
	// the one postpone helper, and the message one calls it before the guards.
	assert.ok(
		/if\( deferred \) postpone\( channelId \)/.test( service ),
		'the message handler postpones on a deferred note'
	)
	assert.ok(
		/if\( keyParticipants\.observeTyping\([^)]*\) \)\s*\n\s*postpone\( channelId \)/.test( service ),
		'the typing handler postpones on a deferred note'
	)

	const helper = service.indexOf( 'function postpone( channelId )' )
	assert.ok( helper !== -1, 'the service has one postpone helper' )
	assert.ok(
		service.indexOf( 'channelQueue.scheduleFor( channelId, target )', helper ) !== -1,
		'the helper moves the pending entry with scheduleFor'
	)
	pass( 'both handlers postpone through the one helper' )

	// The message that matters most is the one the state guards return on, so
	// the postponement sits in front of both of them.
	const defer = service.indexOf( 'if( deferred ) postpone( channelId )' )
	const guardPing = service.indexOf( 'if( entry && entry.hasBeenPinged ) return', defer )
	assert.ok( defer !== -1 && guardPing > defer, 'the message postponement sits before the state guards' )
	pass( 'the message postponement sits before the state guards' )

	assert.ok(
		/assistant\.resolveSpeakerLabel\( label, speakerLabels \)/.test( service ),
		'the judge update resolves the label to a member id'
	)
	assert.ok(
		/if\( ids\.length \)\s*\n\s*keyParticipants\?\.replace\( channel\.id, ids \)/.test( service ),
		'the judge update replaces the set only with a non-empty list'
	)
	pass( 'the judge updates the set' )

	const stop = service.indexOf( 'watchChannelCache?.delete( channel.id )' )
	assert.ok( stop !== -1, 'the watch-stop branch still deletes the watch' )
	const drop = service.indexOf( 'keyParticipants?.drop( channel.id )', stop )
	assert.ok( drop !== -1 && drop - stop < 200, 'a watch stop drops the channel\'s participants' )
	pass( 'a watch stop drops the set' )
}

// --- Runner -----------------------------------------------------------------

const ORDER = [ 'set', 'judge', 'message', 'typing', 'postpone', 'wire' ]

;( async () => {
	const requested = process.argv[2]

	if( requested && !ORDER.includes( requested ) ){
		console.error( `Unknown block: ${requested}` )
		console.error( `Blocks: ${ORDER.join( ', ' )}` )
		process.exit( 2 )
	}

	for( const name of requested ? [ requested ] : ORDER ){
		if( !blocks[name] ){
			console.log( `SKIP ${name} (not written yet)` )
			continue
		}

		block = name
		blocks[name]()
	}

	console.log( `\nOK ${checks} checks` )
} )().catch( error => {
	console.error( `\nFAILED in ${block || 'setup'}:`, error.message )
	process.exit( 1 )
} )
