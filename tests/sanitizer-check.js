// Verifies stripTranscriptFurniture against the reported leak and variants.
const path = require( 'path' )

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

const LLMao = require( '../src/libs/llmao.js' )

const cases = [
	// the exact reported leak
	'[29] 11:44:42 assistant (mao) → [27]: zhang fangyi from arknights i think she looks super fierce in it',
	'[29] Sat 21 Nov 2026 23:40:00 assistant (mao) → [27]: zhang fangyi from arknights',
	'[29] 11:44:42 speaker_2 (kat) → [27]: oh that one',
	'>>> [29] 11:44:42 assistant (mao): yeah she does',
	'>>> yeah she does',
	'[29] yeah she does',
	'11:44:42 assistant (mao): yeah she does',
	'assistant (mao): yeah she does',
	// must be left alone
	'zhang fangyi from arknights i think she looks super fierce in it',
	'i think [29] is wrong though',
	'at 11:44 i was asleep',
	'',
]

for( const input of cases ){
	console.log( `${JSON.stringify( input )}\n  -> ${JSON.stringify( LLMao.stripTranscriptFurniture( input ) )}` )
}

const assert = require( 'assert' )

assert.strictEqual(
	LLMao.stripTranscriptFurniture( cases[0] ),
	'zhang fangyi from arknights i think she looks super fierce in it',
	'reported leak is stripped',
)
assert.strictEqual(
	LLMao.stripTranscriptFurniture( cases[1] ),
	'zhang fangyi from arknights',
	'dated transcript prefix is stripped',
)
assert.strictEqual(
	LLMao.stripTranscriptFurniture( 'zhang fangyi from arknights i think she looks super fierce in it' ),
	'zhang fangyi from arknights i think she looks super fierce in it',
	'clean text untouched',
)
assert.strictEqual(
	LLMao.stripTranscriptFurniture( 'i think [29] is wrong though' ),
	'i think [29] is wrong though',
	'mid-text bracket preserved',
)
assert.strictEqual(
	LLMao.stripTranscriptFurniture( 'at 11:44 i was asleep' ),
	'at 11:44 i was asleep',
	'mid-text time preserved',
)
console.log( '\nall sanitizer assertions passed' )
