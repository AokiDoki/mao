// eslint-disable-next-line no-global-assign
require = global.alias( require )

module.exports = {
	init({ addCommand }){
		const LLMao = require( '@/libs/llmao' )
		const formatModelList = require( './model-list' )
		const Embed = require( '@/utils/Embed' )
		const processing = require( '@/utils/processing' )
		const formatBytes = require( '@/utils/formatBytes' )
		const {
			THINK_LEVELS,
			THINKING_MESSAGE_OPTIONS,
			RESPONDING_MESSAGE_OPTIONS,
			ENGINE_OPENAI,
		} = require( '@/constants/ai' )

		function parseThink( val ){
			if( !val )
				return undefined

			val = val.toLowerCase()

			if( val === 'true' || val === '1' )
				return true

			if( val === 'false' || val === '0' )
				return false

			const thinkLevel = THINK_LEVELS.find( lvl => lvl.startsWith( val ) )

			return thinkLevel
		}

		const root = addCommand({
			aliases: 'ai',
			description: 'AI helper commands powered by LLMao & Ollama',
		})

		// --- CHAT COMMAND (NO SYSTEM PROMPT) ---
		root.addSubcommand({
			aliases: 'chat',
			description: {
				single: 'chats with AI model with no system prompt and parameter customization',
				usages: [
					['<prompt...>', 'sends prompt to AI model without system prompt'],
				],
			},
			flags: [
				[`model`, `<model_name>`, `model to use for chat`],
				[`think`, `<level>`, `thinking level ('high', 'medium', 'low', true, false)`],
				[`temperature`, `<val>`, `temperature parameter for generation`],
				[[`topP`, `top_p`], `<val>`, `top_p parameter`],
				[[`repeatPenalty`, `repeat_penalty`], `<val>`, `repeat penalty parameter`],
				[[`maxTokens`, `num_predict`], `<val>`, `max tokens to predict`],
				[[`contextWindow`, `num_ctx`], `<val>`, `context window size`],
				[`provider`, `<key>`, `provider key to use`],
			],
			async callback({ args, session }){
				const prompt = args.join( ' ' ).trim()

				if( !prompt )
					return session.update( this.help )

				const model = args.flags.model?.specified
					? args.flags.model[0]
					: undefined

				const providerKey = args.flags.provider?.specified
					? args.flags.provider[0]
					: undefined

				const think = args.flags.think?.specified
					? parseThink( args.flags.think[0] )
					: undefined

				const customOptions = {}

				if( args.flags.temperature?.specified ){
					const temp = parseFloat( args.flags.temperature[0] )
					if( !isNaN( temp ) )
						customOptions.temperature = temp
				}

				// Flag ids are lowercased by CommandFlag, so `args.flags` is keyed
				// `topp`, not `topP`. The option names stay canonical.
				if( args.flags.topp?.specified ){
					const topP = parseFloat( args.flags.topp[0] )
					if( !isNaN( topP ) )
						customOptions.topP = topP
				}

				if( args.flags.repeatpenalty?.specified ){
					const rp = parseFloat( args.flags.repeatpenalty[0] )
					if( !isNaN( rp ) )
						customOptions.repeatPenalty = rp
				}

				if( args.flags.maxtokens?.specified ){
					const np = parseInt( args.flags.maxtokens[0] )
					if( !isNaN( np ) )
						customOptions.maxTokens = np
				}

				if( args.flags.contextwindow?.specified ){
					const nc = parseInt( args.flags.contextwindow[0] )
					if( !isNaN( nc ) )
						customOptions.contextWindow = nc
				}

				session.update( processing( `-# thinking...` ) )

				try {
					const response = await LLMao.chat({
						model,
						messages: [{ role: 'user', content: prompt }],
						stream: true,
						think,
						options: customOptions,
						providerKey,
					})

					let responseText = ''
					let thinkingText = ''
					let lastUpdatePromise = null

					for await ( const part of response ){
						if( part.message.content )
							responseText += part.message.content

						if( part.message.thinking )
							thinkingText += part.message.thinking

						if( responseText )
							lastUpdatePromise = session.update( responseText, RESPONDING_MESSAGE_OPTIONS )
						else if( thinkingText )
							lastUpdatePromise = session.update( thinkingText, THINKING_MESSAGE_OPTIONS )
					}

					return responseText
						? lastUpdatePromise
						: session.update( 'No response received.' )
				} catch( error ){
					return session.update( `Error chatting with model \`${model || 'the provider model'}\`: ${error.message || error}` )
				}
			},
		})

		// --- PROVIDERS COMMAND ---
		const providerCmd = root.addSubcommand({
			aliases: 'provider providers',
			description: 'manages statically defined providers from completion-providers.yml',
		})

		providerCmd.addSubcommand({
			aliases: 'list ls',
			description: {
				single: 'lists all statically defined providers',
				usages: [
					['lists providers from completion-providers.yml'],
				],
			},
			async callback({ session }){
				const providers = LLMao.getProviders()
				const currentKey = LLMao.getCurrentProviderKey()
				const keys = Object.keys( providers )

				if( keys.length === 0 )
					return session.update( 'No providers defined in `completion-providers.yml`.' )

				const list = keys.map( key => {
					const p = providers[key]
					const isCurrent = key === currentKey ? ' ⭐ (current)' : ''

					if( p.error )
						return `• \`${key}\` - **${p.name}** ⚠️ ${p.error}${isCurrent}`

					const keyState = p.engine === ENGINE_OPENAI ? ( p.apiKeySet ? ' · apiKey set' : ' · apiKey missing' ) : ''
					return `• \`${key}\` - **${p.name}** [${p.engine}] (${p.host})${keyState}${isCurrent}`
				}).join( '\n' )

				return session.update( Embed()
					.setTitle( 'LLM Providers' )
					.setDescription( list )
				)
			},
		})

		providerCmd.addSubcommand({
			aliases: 'set switch use',
			description: {
				single: 'changes current active provider',
				usages: [
					['<key>', 'sets active provider to $1'],
				],
			},
			async callback({ args, session }){
				const key = args[0]

				if( !key )
					return session.update( 'Please specify a provider key.' )

				try {
					const provider = LLMao.setProvider( key )
					return session.update( `Switched active provider to: \`${key}\` (${provider.name || key} - ${provider.engine} - ${provider.host})` )
				} catch( error ){
					return session.update( `Failed to set provider: ${error.message || error}` )
				}
			},
		})

		providerCmd.addSubcommand({
			aliases: 'current info',
			description: {
				single: 'shows info about current active provider',
				usages: [
					['shows current provider'],
				],
			},
			async callback({ session }){
				const key = LLMao.getCurrentProviderKey()

				try {
					const provider = LLMao.getProviderConfig( key )
					const defaultModel = ( () => {
						try { return LLMao.getDefaultModel( key ) } catch { return null }
					} )()

					return session.update( Embed()
						.setTitle( `Current Provider: ${key}` )
						.addFields(
							{ name: 'Name', value: provider.name, inline: true },
							{ name: 'Engine', value: provider.engine, inline: true },
							{ name: 'Host', value: provider.host, inline: true },
							{ name: 'Model', value: defaultModel ? `\`${defaultModel}\`${provider.engine === ENGINE_OPENAI ? '' : ' (default)'}` : 'not set', inline: true },
							{ name: 'API Key', value: provider.engine === ENGINE_OPENAI ? ( provider.apiKeySet ? 'set' : 'missing' ) : 'not required', inline: true },
						)
					)
				} catch( error ){
					return session.update( `Provider \`${key}\` is misconfigured: ${error.message || error}` )
				}
			},
		})

		// --- PROVIDER MODELS: get / set / list / fav ---
		const modelCmd = providerCmd.addSubcommand({
			aliases: 'model models',
			description: 'reads and changes the models of a provider, on either engine',
		})

		/** The provider a model subcommand acts on: its `--provider`, else the current one. */
		const modelProviderKey = args => ( args.flags.provider?.specified ? args.flags.provider[0] : LLMao.getCurrentProviderKey() )

		modelCmd.addSubcommand({
			aliases: 'get show',
			description: {
				single: 'shows the model a provider uses',
				usages: [
					['shows this provider\'s default model'],
					['--provider', '<key>', 'shows the default model of $2'],
				],
			},
			flags: [
				[`provider`, `<key>`, `provider key`],
			],
			async callback({ args, session }){
				const key = modelProviderKey( args )

				try {
					const model = LLMao.getDefaultModel( key )
					return session.update( `Default model for \`${key}\`: \`${model}\`` )
				} catch( error ){
					return session.update( `Provider \`${key}\` has no default model: ${error.message || error}` )
				}
			},
		})

		modelCmd.addSubcommand({
			aliases: 'set use',
			description: {
				single: 'sets the model a provider uses, checked against the provider\'s list',
				usages: [
					['<model>', 'sets this provider\'s model to $1'],
					['<model> --force', 'sets $1 even though the provider does not list it'],
					['reset', 'clears the override, so the yml default-model applies again'],
				],
			},
			flags: [
				[`provider`, `<key>`, `provider key`],
				[ 'force', 'set the model even when the provider does not list it' ],
			],
			async callback({ args, session }){
				const key = modelProviderKey( args )
				const model = ( args[0] || '' ).trim()
				const force = args.flags.force.specified

				try {
					if( model === 'reset' ){
						const current = await LLMao.setDefaultModel( key, undefined )
						return session.update( `Cleared the model for \`${key}\`, now \`${current}\`` )
					}

					if( !model )
						return session.update( 'Which model? Use `ai provider model set <model>`.' )

					const current = await LLMao.setDefaultModel( key, model, { force } )
					return session.update( `Model for \`${key}\` set to: \`${current}\`` )
				} catch( error ){
					return session.update( `Failed to set the model: ${error.message || error}` )
				}
			},
		})

		modelCmd.addSubcommand({
			aliases: 'list ls all',
			description: {
				single: 'lists the models of a provider, favourites first, on either engine',
				usages: [
					['lists this provider\'s favourites'],
					['--all', 'shows every model the provider has'],
					['--provider', '<key>', 'lists the models of $2'],
				],
			},
			flags: [
				[`provider`, `<key>`, `provider key`],
				[ 'all', 'show every available model, not only favourites' ],
			],
			async callback({ args, session }){
				// A bare `--all` on the group is read as the listing.
				const providerKey = args.flags.provider.specified ? args.flags.provider[0] : undefined
				const all = args.flags.all.specified

				try {
					await session.update( processing( 'Fetching models...' ) )

					const { models, source, fault } = await LLMao.list( providerKey )
					const key = providerKey || LLMao.getCurrentProviderKey()
					const favorites = LLMao.getFavorites( key )

					let defaultModel = null
					try { defaultModel = LLMao.getDefaultModel( key ) } catch { /* no default: nothing is starred */ }

					const { title, body, footer } = formatModelList({
						key, models, favorites, defaultModel, source, fault, all,
					})

					const embed = Embed().setTitle( title ).setDescription( body )
					if( footer ) embed.setFooter({ text: footer })

					return session.update( embed )
				} catch( error ){
					return session.update( `Failed to list models: ${error.message || error}` )
				}
			},
		})

		modelCmd.addSubcommand({
			aliases: 'fav favorite favourite',
			description: {
				single: "adds or removes models from this provider's favourites, one or many at once",
				usages: [
					['<model...>', 'toggles each of $1 in the favourites of this provider'],
					['--provider', '<key>', 'changes the favourites of $2'],
				],
			},
			flags: [
				[`provider`, `<key>`, `provider key`],
			],
			async callback({ args, session }){
				const key = modelProviderKey( args )
				const ids = args.map( arg => arg.trim() ).filter( Boolean )

				if( ids.length === 0 )
					return session.update( 'Which model? Use `ai provider model fav <model> [<model>...]`.' )

				try {
					const { added, removed, favorites } = LLMao.toggleFavorites( key, ids )

					const parts = [
						added.length && `Added ${added.map( id => `\`${id}\`` ).join( ', ' )}`,
						removed.length && `Removed ${removed.map( id => `\`${id}\`` ).join( ', ' )}`,
					].filter( Boolean )

					return session.update( `${parts.join( '; ' )} — \`${key}\` has ${favorites.length} favourite${favorites.length === 1 ? '' : 's'}` )
				} catch( error ){
					return session.update( `Failed to change the favourites: ${error.message || error}` )
				}
			},
		})

		// --- LLMAO SETTINGS COMMAND ---
		const settingsCmd = root.addSubcommand({
			aliases: 'settings config cfg',
			description: 'manages LLMao persisted settings and default model parameters',
		})

		settingsCmd.addSubcommand({
			aliases: 'list show info',
			description: {
				single: 'shows current LLMao settings',
				usages: [
					['displays LLMao settings'],
				],
			},
			async callback({ session }){
				const providerKey = LLMao.getCurrentProviderKey()
				const defaultModel = ( () => {
					try { return LLMao.getDefaultModel( providerKey ) } catch { return null }
				} )()
				const options = LLMao.getOptions()
				const systemPrompt = LLMao.getSystemPrompt() || ''

				let provider

				try {
					provider = LLMao.getProviderConfig( providerKey )
				} catch( error ){
					provider = { name: providerKey, engine: 'invalid', host: '-', defaultModel: '', apiKeySet: false, error: error.message }
				}

				const providerValue = provider.error
					? `\`${providerKey}\` ⚠️ ${provider.error}`
					: `\`${providerKey}\` [${provider.engine}] (${provider.host})`

				const optionsStr = Object.entries( options )
					.map( ([k, v]) => `• \`${k}\`: ${Array.isArray(v) ? JSON.stringify(v) : v}` )
					.join( '\n' )

				const promptPreview = systemPrompt.length > 200
					? systemPrompt.slice( 0, 200 ) + '...'
					: systemPrompt

				const embed = Embed()
					.setTitle( 'LLMao Persisted Settings' )
					.addFields(
						{ name: 'Active Provider', value: providerValue, inline: true },
						{ name: 'Engine Model', value: provider.error ? '-' : ( provider.engine === ENGINE_OPENAI ? ( provider.defaultModel ? `\`${provider.defaultModel}\`` : 'not set' ) : 'n/a (uses Default Model)' ), inline: true },
						{ name: 'Default Model', value: defaultModel ? `\`${defaultModel}\`` : 'not set', inline: true },
						{ name: 'Generation Options', value: optionsStr || 'Default' },
						{ name: 'System Prompt', value: '```\n' + promptPreview + '\n```' },
					)

				return session.update( embed )
			},
		})

		settingsCmd.addSubcommand({
			aliases: 'model default-model',
			description: {
				single: 'gets or sets the default model of a provider',
				usages: [
					['gets this provider\'s default model'],
					['<model>', 'sets this provider\'s default model to $1'],
					['reset', 'clears the override, so the yml default-model applies again'],
				],
			},
			flags: [
				[`provider`, `<key>`, `provider key`],
			],
			async callback({ args, session }){
				const key = args.flags.provider.specified ? args.flags.provider[0] : LLMao.getCurrentProviderKey()
				const model = args[0]

				try {
					if( model === 'reset' ){
						const current = await LLMao.setDefaultModel( key, undefined )
						return session.update( `Cleared the default for \`${key}\`, now \`${current}\`` )
					}

					if( model ){
						const current = await LLMao.setDefaultModel( key, model )
						return session.update( `Default model for \`${key}\` set to: \`${current}\`` )
					}

					return session.update( `Current default model for \`${key}\`: \`${LLMao.getDefaultModel( key )}\`` )
				} catch( error ){
					return session.update( `Failed to read or set the default model: ${error.message || error}` )
				}
			},
		})

		settingsCmd.addSubcommand({
			aliases: 'system-prompt system prompt',
			description: {
				single: 'gets or sets master system prompt for chat',
				usages: [
					['gets master system prompt'],
					['<prompt...>', 'sets master system prompt to $1'],
				],
			},
			async callback({ args, session }){
				const prompt = args.join( ' ' ).trim()

				if( prompt ){
					LLMao.setSystemPrompt( prompt )
					return session.update( `Master system prompt updated.` )
				}

				const currentPrompt = LLMao.getSystemPrompt()
				return session.update( Embed()
					.setTitle( 'Master System Prompt' )
					.setDescription( '```\n' + currentPrompt + '\n```' )
				)
			},
		})

		settingsCmd.addSubcommand({
			aliases: 'option opt',
			description: {
				single: 'gets or sets individual generation option in LLMao',
				usages: [
					['<key> <val>', 'sets option parameter (e.g. temperature 0.8)'],
					['<key> reset', 'resets option parameter to default'],
				],
			},
			async callback({ args, session }){
				const key = args[0]
				const valRaw = args[1]

				if( !key )
					return session.update( 'Please specify an option key (e.g. `temperature`, `maxTokens`, `repeatPenalty`).' )

				if( valRaw === undefined ){
					const opts = LLMao.getOptions()
					return session.update( `Option \`${key}\`: \`${opts[key]}\`` )
				}

				if( valRaw === 'reset' || valRaw === 'default' ){
					LLMao.setOption( key, undefined )
					return session.update( `Reset option \`${key}\` to default.` )
				}

				let parsedVal = valRaw
				if( !isNaN( Number( valRaw ) ) )
					parsedVal = Number( valRaw )
				else if( valRaw.toLowerCase() === 'true' )
					parsedVal = true
				else if( valRaw.toLowerCase() === 'false' )
					parsedVal = false

				LLMao.setOption( key, parsedVal )
				return session.update( `Updated option \`${key}\` to \`${parsedVal}\`` )
			},
		})

		// --- IN-PROVIDER OLLAMA MANAGEMENT COMMANDS ---
		const ollamaCmd = root.addSubcommand({
			aliases: 'ollama',
			description: 'manages in-provider Ollama models and tasks',
		})

		ollamaCmd.addSubcommand({
			aliases: 'ps',
			description: {
				single: 'lists currently running Ollama models',
				usages: [
					['lists running models'],
				],
			},
			flags: [
				[`provider`, `<key>`, `provider key`],
			],
			async callback({ args, session }){
				const providerKey = args.flags.provider?.specified ? args.flags.provider[0] : undefined

				try {
					const { models } = await LLMao.ps( providerKey )

					if( !models || models.length === 0 )
						return session.update( 'No models currently running.' )

					const list = models.map( m => {
						const vram = m.size_vram ? ` (VRAM: ${formatBytes( m.size_vram )})` : ''
						const size = formatBytes( m.size )

						return `• \`${m.name}\` - ${size}${vram}`
					}).join( '\n' )

					return session.update( Embed()
						.setTitle( 'Running Ollama Models' )
						.setDescription( list )
					)
				} catch( error ){
					return session.update( `Failed to list running models: ${error.message || error}` )
				}
			},
		})

		ollamaCmd.addSubcommand({
			aliases: 'stop unload',
			description: {
				single: 'unloads a running Ollama model from memory',
				usages: [
					['[<model>]', 'stops/unloads $1 model (unloads all running models if unspecified)'],
				],
			},
			flags: [
				[`provider`, `<key>`, `provider key`],
			],
			async callback({ args, session }){
				const targetModel = args[0]
				const providerKey = args.flags.provider?.specified ? args.flags.provider[0] : undefined

				try {
					const { models } = await LLMao.ps( providerKey )

					if( !models || models.length === 0 )
						return session.update( 'No models currently running.' )

					const modelsToStop = targetModel
						? models.filter( m => m.name === targetModel || m.model === targetModel )
						: models

					if( modelsToStop.length === 0 )
						return session.update( `Model \`${targetModel}\` is not currently running.` )

					await Promise.all( modelsToStop.map( m =>
						LLMao.generate({ model: m.name, keep_alive: 0, providerKey })
					) )

					const stoppedNames = modelsToStop.map( m => `\`${m.name}\`` ).join( ', ' )
					return session.update( `Successfully stopped: ${stoppedNames}` )
				} catch( error ){
					return session.update( `Failed to stop model: ${error.message || error}` )
				}
			},
		})

		ollamaCmd.addSubcommand({
			aliases: 'show info',
			description: {
				single: 'shows detailed info about a model',
				usages: [
					['[<model>]', 'shows details for model (defaults to current default model)'],
				],
			},
			flags: [
				[`provider`, `<key>`, `provider key`],
			],
			async callback({ args, session }){
				const providerKey = args.flags.provider?.specified ? args.flags.provider[0] : undefined

				let modelName = args[0]
				if( !modelName ){
					try { modelName = LLMao.getDefaultModel( providerKey ) } catch { modelName = null }
				}

				if( !modelName )
					return session.update( this.help )

				try {
					const info = await LLMao.show({ model: modelName }, providerKey )
					const embed = Embed().setTitle( `Model Info: ${modelName}` )

					if( info.details ){
						const detailsStr = [
							info.details.family && `**Family:** ${info.details.family}`,
							info.details.parameter_size && `**Parameters:** ${info.details.parameter_size}`,
							info.details.quantization_level && `**Quantization:** ${info.details.quantization_level}`,
							info.details.format && `**Format:** ${info.details.format}`,
						].filter( Boolean ).join( '\n' )

						if( detailsStr )
							embed.addFields({ name: 'Details', value: detailsStr })
					}

					if( info.system ){
						const sys = info.system.length > 1000 ? info.system.slice( 0, 1000 ) + '...' : info.system
						embed.addFields({ name: 'System Prompt', value: sys })
					}

					if( info.template ){
						const tpl = info.template.length > 1000 ? info.template.slice( 0, 1000 ) + '...' : info.template
						embed.addFields({ name: 'Template', value: '```\n' + tpl + '\n```' })
					}

					return session.update( embed )
				} catch( error ){
					return session.update( `Failed to show model \`${modelName}\`: ${error.message || error}` )
				}
			},
		})

		ollamaCmd.addSubcommand({
			aliases: 'pull download',
			description: {
				single: 'pulls a model from Ollama library',
				usages: [
					['<model>', 'pulls $1 model from registry'],
				],
			},
			flags: [
				[`provider`, `<key>`, `provider key`],
			],
			async callback({ args, session }){
				const model = args[0]
				const providerKey = args.flags.provider?.specified ? args.flags.provider[0] : undefined

				if( !model )
					return session.update( 'Please specify a model to pull.' )

				await session.update( processing( `Pulling \`${model}\`...` ) )

				try {
					const stream = await LLMao.pull({ model, stream: true }, providerKey )
					let lastUpdate = 0
					let lastStatus = ''

					for await ( const part of stream ){
						let statusMsg = part.status || 'Pulling...'

						if( part.total && part.completed ){
							const percent = Math.round( ( part.completed / part.total ) * 100 )
							statusMsg += ` (${percent}%)`
						}

						const now = Date.now()

						if( statusMsg !== lastStatus && now - lastUpdate > 1500 ){
							lastUpdate = now
							lastStatus = statusMsg
							await session.update( processing( statusMsg ) )
						}
					}

					return session.update( `Successfully pulled model \`${model}\`` )
				} catch( error ){
					return session.update( `Failed to pull model \`${model}\`: ${error.message || error}` )
				}
			},
		})

		ollamaCmd.addSubcommand({
			aliases: 'delete rm remove',
			description: {
				single: 'deletes a local Ollama model',
				usages: [
					['<model>', 'deletes $1 model'],
				],
			},
			flags: [
				[`provider`, `<key>`, `provider key`],
			],
			async callback({ args, session }){
				const model = args[0]
				const providerKey = args.flags.provider?.specified ? args.flags.provider[0] : undefined

				if( !model )
					return session.update( 'Please specify a model to delete.' )

				try {
					await LLMao.delete({ model }, providerKey )
					return session.update( `Successfully deleted model \`${model}\`` )
				} catch( error ){
					return session.update( `Failed to delete model \`${model}\`: ${error.message || error}` )
				}
			},
		})

		ollamaCmd.addSubcommand({
			aliases: 'default set-default model',
			description: {
				single: 'gets or sets the default model of a provider',
				usages: [
					['gets this provider\'s default model'],
					['<model>', 'sets this provider\'s default model to $1'],
					['reset', 'clears the override, so the yml default-model applies again'],
				],
			},
			flags: [
				[`provider`, `<key>`, `provider key`],
			],
			async callback({ args, session }){
				const key = args.flags.provider.specified ? args.flags.provider[0] : LLMao.getCurrentProviderKey()
				const model = args[0]

				try {
					if( model === 'reset' ){
						const current = await LLMao.setDefaultModel( key, undefined )
						return session.update( `Cleared the default for \`${key}\`, now \`${current}\`` )
					}

					if( model ){
						const current = await LLMao.setDefaultModel( key, model )
						return session.update( `Default model for \`${key}\` set to: \`${current}\`` )
					}

					return session.update( `Current default model for \`${key}\`: \`${LLMao.getDefaultModel( key )}\`` )
				} catch( error ){
					return session.update( `Failed to read or set the default model: ${error.message || error}` )
				}
			},
		})
	}, // init
}
