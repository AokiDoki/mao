// eslint-disable-next-line no-global-assign
require = global.alias( require )

// A tool is { name, description, run( query, options ) }. Mao chooses one in
// her planning pass (S4); the reply path runs it. Keys must match the `name`
// in the tool schema she is given (WEB_SEARCH_TOOL in @/constants/ai).
const tavily = require( './tavily' )

module.exports = {
	webSearch: tavily,
}
