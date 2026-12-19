/**
 * The listing's text, from the data the command already holds.
 *
 * Pure on purpose: no Discord, no db, no network, so the same inputs always
 * give the same text and the harness can assert it without a client.
 *
 * `models` is the array of records `LLMao.list()` returns - `{ name, model,
 * modified_at, size, digest, details }` - and `favorites` is the array of id
 * strings `LLMao.getFavorites()` returns. Every read of a record is `.name`.
 *
 * @param {object} params
 * @param {string} params.key the provider key the listing is for
 * @param {Array<{ name: string }>} params.models
 * @param {string[]} params.favorites
 * @param {string|null} [params.defaultModel] the model a call uses, or null
 * @param {'provider'|'config'} [params.source] where the list came from
 * @param {string} [params.fault] one of D2's classes, when the list is the fallback
 * @param {boolean} [params.all] show every model instead of only favourites
 * @returns {{ title: string, body: string, footer: string|null }}
 */
module.exports = function formatModelList({ key, models, favorites, defaultModel, source, fault, all }){
	const names = models.map( model => model.name )
	const title = `Models (${key})`

	if( names.length === 0 )
		return { title, body: 'No models found.', footer: null }

	const shown = all ? models : models.filter( model => favorites.includes( model.name ) )
	const stale = all ? [] : favorites.filter( id => !names.includes( id ) )

	const lines = shown.map( model => {
		const heart = favorites.includes( model.name ) ? '👍 ' : ''
		const star = model.name === defaultModel ? ' ⭐ (default)' : ''
		return `${heart}\`${model.name}\`${star}`
	})

	lines.push( ...stale.map( id => `\`${id}\` — stale` ) )

	if( lines.length === 0 )
		lines.push( `No favourites for \`${key}\`. Use \`--all\` to see every model, or \`ai provider model fav <model>\` to add one.` )

	let footer = null
	if( source === 'provider' ) footer = 'From the provider'
	else if( source === 'config' ) footer = fault ? `From the configured list (${fault})` : 'From the configured list'

	return { title, body: lines.join( '\n' ), footer }
}
