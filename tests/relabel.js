const fs = require( 'fs' )
const p = 'temp/provider-check.js'
let t = fs.readFileSync( p, 'utf8' )

const map = [
	[ 'canonical names map per engine; contextWindow and repeatPenalty dropped for openai', 'AC3' ],
	[ 'legacy num_predict translated on both engines', 'AC3' ],
	[ 'legacy bag reads back canonically', 'AC3' ],
	[ 'canonical value wins over its legacy twin', 'AC3' ],
	[ 'setOption leaves the bag fully canonical, legacy keys removed', 'AC3' ],
	[ 'deleting a canonical name leaves no legacy twin behind', 'AC3' ],
	[ 'bad engine -> bad_engine, no fallback to ollama', 'AC1' ],
	[ 'unknown provider key -> bad_engine', 'AC10' ],
	[ 'missing apiKey -> no_api_key, no request and no client', 'AC10' ],
	[ 'cloud entry without host -> no_host', 'AC10' ],
	[ 'typo in jsonMode/reasoning -> bad_flag', 'AC10' ],
	[ 'fault order: engine before host before flag', 'AC10' ],
	[ 'ps on a cloud entry -> unsupported, no request; unsupported and no_host win their order', 'AC10' ],
	[ 'getProviders()/getCurrentProvider() carry apiKeySet only', 'AC5' ],
	[ 'a successful and a failing request log no key', 'AC5' ],
	[ 'no model / no apiKey -> coded error, nothing sent to Ollama', 'AC10' ],
	[ 'non-stream reply mapped to the Ollama shape, arguments parsed to an object', 'AC2' ],
	[ 'request body: Authorization header, option names, response_format, images stripped', 'AC2' ],
	[ 'think false/low/medium/true/undefined -> none/low/medium/medium/absent', 'AC6' ],
	[ 'reasoning: false omits reasoning_effort even for think: false', 'AC6' ],
	[ 'jsonMode: json_object downgrades a schema', 'AC7' ],
	[ 'absent reasoning -> thinking "", absent finish_reason -> stop, no calls -> []', 'AC2' ],
	[ 'planToolCall resolves a call whose arguments arrived as a JSON string', 'AC2' ],
	[ 'planToolCall resolves the same call when arguments arrive as an object', 'AC2' ],
	[ 'unparseable arguments -> null and a warning, not a throw', 'AC2' ],
	[ 'planToolCall returns null when the model calls no tool', 'AC2' ],
	[ 'stream parts accumulate content/thinking; last part done:true with reassembled tool calls', 'AC2' ],
	[ 'abort() ends iteration quietly after the parts already received', 'AC2' ],
	[ 'unparseable arguments pass through as a string; done reason fallback', 'AC2' ],
	[ 'ollama keeps its wire names, think and format; no cloud fields added', 'AC11' ],
	[ 'ollama ignores the entry model field', 'AC11' ],
	[ 'cloud show() is the gate-shaped static record', 'AC9' ],
	[ 'cloud show() resolves a model outside the models: list', 'AC9' ],
	[ 'cloud list() reads models:, then model, then [] - record fields present', 'AC9' ],
	[ 'keyless cloud entry -> show() throws no_api_key and sends nothing', 'AC10' ],
]

let n = 0

for( const [ msg, ac ] of map ){
	const needle = `console.log( '${msg}' )`
	if( !t.includes( needle ) ){
		console.log( 'MISS:', msg )
		continue
	}

	t = t.replace( needle, `pass( '${ac}', '${msg}' )` )
	n += 1
}

fs.writeFileSync( p, t )
console.log( 'replaced', n, 'of', map.length )
