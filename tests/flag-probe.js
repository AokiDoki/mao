const { Command, ArgumentParser } = require( '../src/libs/command-manager' )

const chatCommand = new Command({
	aliases: 'ai chat',
	flags: [
		[ 'model', '<model_name>', 'model' ],
		[ 'think', '<level>', 'think' ],
		[ 'temperature', '<val>', 'temperature' ],
		[[ 'topP', 'top_p' ], '<val>', 'top_p' ],
		[[ 'repeatPenalty', 'repeat_penalty' ], '<val>', 'repeat_penalty' ],
		[[ 'maxTokens', 'num_predict' ], '<val>', 'max_tokens' ],
		[[ 'contextWindow', 'num_ctx' ], '<val>', 'ctx' ],
		[ 'provider', '<key>', 'provider' ],
	],
	cm: {},
})

for( const text of [
	'--num_predict 10 --maxTokens 20',
	'--maxTokens 20 --num_predict 10',
	'--maxTokens 20',
	'--num_predict 10',
] )
	console.log( text, '->', JSON.stringify( ArgumentParser.new( text, chatCommand ).flags.maxtokens ) )
