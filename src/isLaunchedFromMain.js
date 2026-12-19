const path = require( 'path' )

/** The file the bot is actually started on; `src/mao.js:83` forks exactly this. */
const MAIN_FILE = path.resolve( __dirname, 'index.js' )

/**
 * True only when this process was started on `src/index.js` itself - by
 * `node src/index.js`, or by the wrapper's `cp.fork( __dirname + '/index.js' )`.
 *
 * False when a test merely `require`s the entry point: that keeps the run from
 * logging in to Discord, opening `./bdb` for writing and booting the services,
 * which are the load-time effects of `src/index.js`, `src/instances/client.js`,
 * `src/instances/bakadb/index.js` and `src/services/index.js`.
 *
 * `require.main` answers exactly this question, where `process.argv[1]`'s
 * basename would say yes to any unrelated `index.js` and throws when argv holds
 * no script at all (`node -e`, a REPL).
 */
module.exports = Boolean( require.main ) && require.main.filename === MAIN_FILE
