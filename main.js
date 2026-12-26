/*
 * Handy-Sync: gleicht einen Ordner des Vaults ohne Git mit einem GitHub-Repo ab.
 *
 * Beim Öffnen wird automatisch geholt, hochgeladen wird nur per Knopf. Für jede Datei werden drei
 * Stände verglichen: der letzte gemeinsame (base), der auf diesem Gerät (local) und der auf GitHub
 * (remote). Verglichen wird über die Prüfsumme, die auch Git verwendet.
 */
const { Modal, Notice, Plugin, PluginSettingTab, Setting, TFolder, arrayBufferToBase64, requestUrl, setIcon } = require('obsidian')

const API = 'https://api.github.com'
const TOKEN_ID = 'handy-sync-token'
const SORT_DIR = '.sortierung'
const MAX_SIZE = 40 * 1024 * 1024 // größere Dateien schafft die GitHub-Schnittstelle nicht zuverlässig
const MAX_SILENT_DELETES = 10 // ab hier wird vor dem Löschen gefragt
const TOO_BIG = 'zu-gross-'
const SKIP = new Set(['.obsidian', '.git', '.trash', '.DS_Store'])

const nfc = s => s.normalize('NFC')
const join = (...parts) => parts.filter(Boolean).join('/')
const parent = path => path.slice(0, Math.max(0, path.lastIndexOf('/')))
const count = (n, one, many) => `${n} ${n === 1 ? one : many}`
const sleep = ms => new Promise(done => setTimeout(done, ms))

/** Fehler mit einer Meldung, die direkt angezeigt werden kann. */
class Problem extends Error {
	constructor(message, info = {}) { super(message); Object.assign(this, info) }
}

/** Prüfsumme, wie Git sie für einen Dateiinhalt berechnet. */
async function gitSha(buffer) {
	const head = new TextEncoder().encode(`blob ${buffer.byteLength}\0`)
	const all = new Uint8Array(head.length + buffer.byteLength)
	all.set(head)
	all.set(new Uint8Array(buffer), head.length)
	const hash = new Uint8Array(await crypto.subtle.digest('SHA-1', all))
	return [...hash].map(b => b.toString(16).padStart(2, '0')).join('')
}

/** Einstellungen, Papierkorb und Git-Daten gehören jedem Gerät selbst. */
function isSkipped(key, configDir) {
	return key.split('/').some(part => SKIP.has(part) || part === configDir)
}

const isUnsafe = path => path.includes('\\') || path.split('/').some(part => part === '' || part === '.' || part === '..')

/** Vergleicht die drei Stände je Pfad und ordnet jede Datei genau einem Fall zu. */
function compare(base, local, remote) {
	const plan = { same: [], get: [], remove: [], mine: [], restore: [], orphan: [], conflict: [] }
	for (const key of new Set([...Object.keys(base), ...local.keys(), ...remote.keys()])) {
		const b = base[key]
		const l = local.get(key)
		const r = remote.get(key)
		if (l === r) plan.same.push(key)
		else if (l === b) plan[r ? 'get' : 'remove'].push(key) // nur auf GitHub geändert
		else if (r === b) plan.mine.push(key) // nur hier geändert
		else if (!l) plan.restore.push(key) // hier gelöscht, dort geändert: wiederholen
		else if (!r) plan.orphan.push(key) // dort gelöscht, hier geändert: behalten
		else plan.conflict.push(key)
	}
	return plan
}

/** Löschungen, die vor dem Schreiben nötig sind: gleicher Name in anderer Schreibweise, Datei <-> Ordner. */
function splitDeletes(remove, write) {
	const lower = new Set(write.map(k => k.toLowerCase()))
	const folders = new Set()
	for (const key of write) for (let p = parent(key); p; p = parent(p)) folders.add(p)
	const first = []
	const last = []
	for (const key of remove) {
		let early = lower.has(key.toLowerCase()) || folders.has(key)
		for (let p = parent(key); p && !early; p = parent(p)) early = write.includes(p)
		;(early ? first : last).push(key)
	}
	return { first, last }
}

function isPrefix(part, whole) {
	if (part.byteLength >= whole.byteLength) return false
	const a = new Uint8Array(part)
	const b = new Uint8Array(whole)
	return a.every((byte, i) => byte === b[i])
}

/** Führt `job` für alle Einträge aus, höchstens `size` gleichzeitig; nach einem Fehler beginnt nichts Neues mehr. */
async function pool(items, size, job) {
	const queue = [...items]
	const errors = []
	// immer auf alle warten, sonst schriebe ein Nachzügler noch in den nächsten Abgleich hinein
	await Promise.all(Array.from({ length: Math.min(size, queue.length) }, async () => {
		while (queue.length && !errors.length) {
			try { await job(queue.shift()) } catch (e) { errors.push(e) }
		}
	}))
	if (errors.length) throw errors[0]
}

class GitHub {
	constructor(repo, token, api = API) {
		this.repo = repo
		this.token = token
		this.api = api
	}

	async call(path, { method = 'GET', body, raw = false } = {}) {
		for (let attempt = 1; ; attempt++) {
			let res
			try {
				res = await requestUrl({
					url: `${this.api}/repos/${this.repo}${path}`,
					method,
					headers: {
						Authorization: `Bearer ${this.token}`,
						Accept: raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
						'X-GitHub-Api-Version': '2022-11-28',
						'Cache-Control': 'no-cache',
					},
					...(body && { body: JSON.stringify(body), contentType: 'application/json' }),
					throw: false,
				})
			} catch {
				// direkt nach dem Öffnen der App ist die Verbindung manchmal noch nicht da
				if (method === 'GET' && attempt < 3) { await sleep(1000 * attempt); continue }
				throw new Problem('Keine Verbindung zu GitHub.', { offline: true })
			}
			if (res.status >= 200 && res.status < 300) return raw ? res.arrayBuffer : res.json

			const header = name => Object.entries(res.headers ?? {}).find(([k]) => k.toLowerCase() === name)?.[1]
			const text = String(res.text ?? '')
			const wait = Number(header('retry-after')) || (/secondary rate limit/i.test(text) ? 20 : 0)
			if ((res.status === 403 || res.status === 429) && wait && wait <= 60 && attempt < 4) { await sleep(wait * 1000); continue }
			if (res.status >= 500 && method === 'GET' && attempt < 3) { await sleep(1000 * attempt); continue }
			throw this.explain(res.status, header, text)
		}
	}

	explain(status, header, text) {
		if (status === 401) return new Problem('Das Zugriffstoken ist ungültig oder abgelaufen.')
		if (status === 429 || (status === 403 && (header('x-ratelimit-remaining') === '0' || /rate limit/i.test(text)))) {
			const reset = Number(header('x-ratelimit-reset'))
			const at = reset ? ` Es geht wieder ab ${new Date(reset * 1000).toTimeString().slice(0, 5)} Uhr.` : ''
			return new Problem(`GitHub lässt gerade keine weiteren Anfragen zu.${at}`)
		}
		if (status === 403) return new Problem('Dem Zugriffstoken fehlt die Berechtigung „Contents: Read and write“.')
		if (status === 404) return new Problem('Repo nicht gefunden, oder das Zugriffstoken gilt nicht dafür.')
		if (status === 409) return new Problem('Das Repo auf GitHub ist noch leer.')
		return new Problem(`GitHub meldet einen Fehler (${status}).`, { status })
	}

	async defaultBranch() { return (await this.call('')).default_branch }

	/** Neuester Stand; der Zusatz verhindert, dass iOS eine alte Antwort aus dem Zwischenspeicher liefert. */
	async head(branch) { return (await this.call(`/git/ref/heads/${branch.split('/').map(encodeURIComponent).join('/')}?t=${Date.now()}`)).object.sha }

	async treeOf(commit) { return (await this.call(`/git/commits/${commit}`)).tree.sha }

	async tree(sha) {
		const { tree, truncated } = await this.call(`/git/trees/${sha}?recursive=1`)
		if (truncated) throw new Problem('Das Repo hat zu viele Dateien für diesen Abgleich.')
		return tree.filter(e => e.type !== 'tree')
	}

	async blob(sha) {
		const data = await this.call(`/git/blobs/${sha}`, { raw: true })
		if (await gitSha(data) !== sha) throw new Problem('Eine Datei kam beschädigt an. Bitte noch einmal versuchen.')
		return data
	}

	async addBlob(data) { return (await this.call('/git/blobs', { method: 'POST', body: { content: arrayBufferToBase64(data), encoding: 'base64' } })).sha }
	async addTree(base, entries) { return (await this.call('/git/trees', { method: 'POST', body: { base_tree: base, tree: entries } })).sha }
	async addCommit(message, tree, head) { return (await this.call('/git/commits', { method: 'POST', body: { message, tree, parents: [head] } })).sha }

	/** Verschiebt den Stand auf GitHub nur vorwärts; false, wenn dort inzwischen etwas Neueres liegt. */
	async advance(branch, sha) {
		try {
			await this.call(`/git/refs/heads/${branch.split('/').map(encodeURIComponent).join('/')}`, { method: 'PATCH', body: { sha, force: false } })
			return true
		} catch (e) {
			if (e.status === 422) return false
			throw e
		}
	}
}

/** Dateien des abgeglichenen Ordners. Schlüssel sind Pfade relativ zu diesem Ordner. */
class Files {
	constructor(app, folder, cache) {
		this.app = app
		this.adapter = app.vault.adapter
		this.folder = folder
		this.cache = cache // Schlüssel -> { m, s, h, at }, damit nur geänderte Dateien gelesen werden
		this.paths = new Map() // Schlüssel -> tatsächlicher Pfad im Vault
		this.stopped = false
	}

	/** Nach dem Ausschalten des Plugins darf ein laufender Abgleich nichts mehr schreiben. */
	assertActive() { if (this.stopped) throw new Problem('Der Abgleich wurde abgebrochen.', { offline: true }) }

	key(path) {
		if (!this.folder) return nfc(path)
		return path.startsWith(this.folder + '/') ? nfc(path.slice(this.folder.length + 1)) : null
	}

	path(key) { return this.paths.get(key) ?? join(this.folder, key) }
	skips(key) { return isSkipped(key, this.app.vault.configDir) }

	async scan() {
		if (this.folder && !(await this.adapter.exists(this.folder))) throw new Problem(`Der Ordner „${this.folder}“ fehlt.`)
		const found = []
		const walk = async dir => {
			const { files, folders } = await this.adapter.list(dir)
			for (const path of files) if (!this.skips(this.key(path))) found.push(path)
			for (const path of folders) if (!this.skips(this.key(path))) await walk(path)
		}
		await walk(this.folder)
		this.paths = new Map(found.map(path => [this.key(path), path]))
		const result = new Map()
		await pool(this.paths.keys(), 16, async key => {
			const sha = await this.sha(key)
			if (sha) result.set(key, sha)
		})
		for (const key of Object.keys(this.cache)) if (!result.has(key)) delete this.cache[key]
		return result
	}

	/** Prüfsumme des jetzigen Inhalts; undefined, wenn es die Datei nicht gibt. */
	async sha(key) {
		const stat = await this.adapter.stat(this.path(key)).catch(() => null)
		if (stat?.type !== 'file') return undefined
		if (stat.size > MAX_SIZE) return `${TOO_BIG}${stat.size}-${stat.mtime}` // bleibt nur hier
		const known = this.cache[key]
		// kurz nach dem Schreiben kann sich der Inhalt ohne neuen Zeitstempel noch ändern
		if (known && known.m === stat.mtime && known.s === stat.size && known.at - stat.mtime > 3000) return known.h
		const h = await gitSha(await this.adapter.readBinary(this.path(key)))
		this.cache[key] = { m: stat.mtime, s: stat.size, h, at: Date.now() }
		return h
	}

	/** Ungespeichertes aus geöffneten Notizen zuerst sichern. */
	async saveOpenNotes(key) {
		const views = []
		this.app.workspace.iterateAllLeaves(leaf => {
			const { view } = leaf
			if (view?.file && typeof view.save === 'function' && (!key || this.key(view.file.path) === key)) views.push(view)
		})
		for (const view of views) await view.save()
	}

	/** true, wenn hier noch genau der Inhalt liegt, mit dem verglichen wurde. */
	async isStill(key, expected) {
		await this.saveOpenNotes(key)
		return await this.sha(key) === expected
	}

	async write(key, data) {
		this.assertActive()
		const path = this.path(key)
		const missing = []
		for (let dir = parent(path); dir && !(await this.adapter.exists(dir)); dir = parent(dir)) missing.unshift(dir)
		for (const dir of missing) if (!(await this.adapter.exists(dir))) await this.adapter.mkdir(dir)
		await this.adapter.writeBinary(path, data)
	}

	/** Verschiebt eine Datei in den Papierkorb des Vaults und räumt leer gewordene Ordner weg. */
	async trash(key) {
		this.assertActive()
		const path = this.path(key)
		await this.adapter.trashLocal(path)
		this.paths.delete(key)
		delete this.cache[key]
		for (let dir = parent(path); dir && dir !== this.folder; dir = parent(dir)) {
			// rmdir löscht am Handy immer samt Inhalt, deshalb nur nach dieser Prüfung
			const { files, folders } = await this.adapter.list(dir)
			if (files.length || folders.length) break
			await this.adapter.rmdir(dir, false)
		}
	}

	/** Freier Name für die Fassung von GitHub, zum Beispiel „Notiz (GitHub 2026-12-26 17.30).md“. */
	async copyKey(key, taken) {
		const now = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString()
		const stamp = `GitHub ${now.slice(0, 10)} ${now.slice(11, 16).replace(':', '.')}`
		const name = key.slice(parent(key).length ? parent(key).length + 1 : 0)
		const dot = name.lastIndexOf('.')
		const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, '']
		for (let n = 1; ; n++) {
			const copy = join(parent(key), `${stem} (${stamp}${n > 1 ? ` ${n}` : ''})${ext}`)
			// auch ein anderes Gerät kann in derselben Minute eine Kopie angelegt haben
			if (!taken.has(copy) && !(await this.adapter.exists(join(this.folder, copy)))) return copy
		}
	}
}

const EMPTY_STATE = () => ({ commit: null, ready: false, base: {}, cache: {}, tooBig: [], writing: null, replace: {} })

class HandySync extends Plugin {
	async onload() {
		const saved = await this.loadData()
		this.settings = { repo: '', folder: null, auto: true, ...saved?.settings }
		this.state = { ...EMPTY_STATE(), ...saved?.state }
		this.pending = []
		this.running = null
		this.lastPull = 0
		this.status = 'Noch nicht abgeglichen.'
		this.touched = new Set()
		this.tooBigHere = []
		this.complete = false

		this.pill = document.body.createDiv({ cls: 'handy-sync-pill', attr: { role: 'button', 'aria-label': 'Änderungen hochladen' } })
		this.pill.hidden = true
		this.register(() => { this.pill.remove(); if (this.files) this.files.stopped = true })
		this.registerDomEvent(this.pill, 'click', () => void this.upload())

		this.addRibbonIcon('cloud-upload', 'Handy-Sync: Änderungen hochladen', () => void this.upload())
		this.addCommand({ id: 'hochladen', name: 'Änderungen hochladen', callback: () => void this.upload() })
		this.addCommand({ id: 'holen', name: 'Neues von GitHub holen', callback: () => void this.fetchNews(true) })
		this.addSettingTab(new HandySettingTab(this.app, this))

		this.app.workspace.onLayoutReady(async () => {
			const touch = path => { this.touched.add(path); window.clearTimeout(this.touchTimer); this.touchTimer = window.setTimeout(() => void this.recount(), 1500) }
			for (const event of ['create', 'modify', 'delete']) this.registerEvent(this.app.vault.on(event, f => touch(f.path)))
			this.registerEvent(this.app.vault.on('rename', (f, old) => { touch(old); touch(f.path) }))
			this.register(() => window.clearTimeout(this.touchTimer))
			this.registerDomEvent(document, 'visibilitychange', () => {
				if (!document.hidden && this.settings.auto && Date.now() - this.lastPull > 20000) void this.fetchNews(false)
			})
			if (this.settings.auto) await this.fetchNews(false)
			if (this.pending.length) new Notice(`${count(this.pending.length, 'Änderung ist', 'Änderungen sind')} noch nicht hochgeladen.`)
		})
	}

	save() { return this.saveData({ settings: this.settings, state: this.state }) }

	async changeSettings(change) {
		const before = `${this.settings.repo}|${this.settings.folder}`
		Object.assign(this.settings, change)
		if (`${this.settings.repo}|${this.settings.folder}` !== before) {
			// anderes Repo oder anderer Ordner: der bisherige gemeinsame Stand gilt nicht mehr
			this.state = EMPTY_STATE()
			this.setPending([])
		}
		await this.save()
	}

	get token() { return this.app.secretStorage?.getSecret(TOKEN_ID) ?? '' }
	set token(value) { this.app.secretStorage.setSecret(TOKEN_ID, value.trim()) }

	/** Ordner mit der Datei von Sortier-Sync ist fast sicher der richtige. */
	async guessFolder() {
		const folders = ['', ...this.app.vault.getRoot().children.filter(c => c instanceof TFolder).map(c => c.path)]
		for (const folder of folders) if (await this.app.vault.adapter.exists(join(folder, SORT_DIR))) return folder
		return ''
	}

	async connect() {
		if (this.app.plugins?.enabledPlugins?.has('obsidian-git')) {
			throw new Problem('Auf diesem Gerät ist Obsidian Git eingeschaltet. Bitte nur eines von beiden benutzen.')
		}
		if (!/^[\w.-]+\/[\w.-]+$/.test(this.settings.repo)) throw new Problem('In den Einstellungen von Handy-Sync fehlt das Repo.')
		if (!this.token) throw new Problem('In den Einstellungen von Handy-Sync fehlt das Zugriffstoken.')
		if (this.settings.folder === null) { this.settings.folder = await this.guessFolder(); await this.save() }
		const { repo } = this.settings
		if (this.github?.repo !== repo || this.github.token !== this.token) {
			this.github = new GitHub(repo, this.token, this.settings.api)
			this.branch = null
		}
		this.branch ??= await this.github.defaultBranch()
		if (this.files?.folder !== this.settings.folder || this.files.cache !== this.state.cache) {
			this.files = new Files(this.app, this.settings.folder, this.state.cache)
		}
	}

	/** Lässt immer nur einen Vorgang laufen und zeigt Fehler verständlich an. */
	async exclusive(label, loud, job) {
		if (this.running) { if (loud) new Notice('Handy-Sync arbeitet noch.'); return false }
		this.running = label
		this.showPill()
		try {
			await job()
			return true
		} catch (e) {
			const known = e instanceof Problem
			if (!known) console.error('Handy-Sync', e)
			this.status = known ? e.message : `Unerwarteter Fehler: ${e.message}`
			if (loud || !e.offline) new Notice(`Handy-Sync: ${this.status}`, 8000)
			return false
		} finally {
			this.running = null
			this.showPill()
			void this.recount()
		}
	}

	// ---------- Holen ----------

	async fetchNews(loud) {
		if (!loud && (!this.state.ready || !this.settings.repo)) return false
		return this.exclusive('Hole …', loud, async () => {
			await this.connect()
			const news = await this.pull()
			if (loud && news === 0) new Notice('Alles ist auf dem neuesten Stand.')
		})
	}

	/** Bringt den Stand von GitHub hierher. Liefert die Zahl der Neuigkeiten, null bei Abbruch durch den Nutzer. */
	async pull() {
		await this.files.saveOpenNotes()
		const { state, github, files } = this
		this.complete = false
		const head = await github.head(this.branch)
		if (head === state.commit && !state.writing) {
			await this.rescan()
			this.finishPull()
			return 0
		}
		const { remote } = await this.remoteFiles(head)
		const local = await this.scanLocal()

		const shas = new Map([...remote].map(([key, e]) => [key, e.sha]))
		const assumed = await this.withoutBrokenWrites(local, shas)
		const plan = compare(state.base, assumed, shas)
		if (!state.ready) {
			const answer = await this.askFirstTime(plan, local, shas)
			if (!answer) return null
			// die Wahl gilt auch noch, wenn der erste Abgleich unterbrochen und später fortgesetzt wird
			state.replace = answer === 'github' ? Object.fromEntries(plan.conflict.map(key => [key, local.get(key)])) : {}
			state.ready = true
		} else if (plan.remove.length > MAX_SILENT_DELETES) {
			const ok = await ask(this.app, {
				title: 'Viele Dateien löschen?',
				text: `Auf GitHub wurden ${plan.remove.length} Dateien gelöscht. Sollen sie auch hier in den Papierkorb?`,
				items: plan.remove.map(key => ({ kind: 'gelöscht', key })),
				buttons: [{ label: 'Abbrechen', value: null }, { label: 'In den Papierkorb', value: 'yes', warning: true }],
			})
			if (!ok) return null
		}
		return this.apply(head, plan, local, remote)
	}

	async remoteFiles(commit) {
		const remote = new Map()
		const tooBig = []
		for (const e of await this.github.tree(commit)) {
			const key = nfc(e.path)
			if (this.files.skips(key) || isUnsafe(e.path) || !e.mode.startsWith('100')) continue
			if (e.size > MAX_SIZE) tooBig.push(key)
			else remote.set(key, { path: e.path, sha: e.sha, mode: e.mode })
		}
		this.state.tooBig = tooBig
		return { remote }
	}

	/**
	 * Wurde die App beim Schreiben beendet, liegt hier vielleicht nur der Anfang einer Datei. Das ist
	 * keine Änderung des Nutzers und darf nicht hochgeladen werden.
	 */
	async withoutBrokenWrites(local, remote) {
		const result = new Map(local)
		for (const [key, wanted] of Object.entries(this.state.writing ?? {})) {
			const l = local.get(key)
			if (!l || l === wanted || l === this.state.base[key]) continue
			const here = await this.files.adapter.readBinary(this.files.path(key))
			if (!isPrefix(here, await this.github.blob(wanted))) continue
			if (this.state.base[key]) result.set(key, this.state.base[key])
			else {
				result.delete(key)
				if (!remote.has(key)) { await this.files.trash(key); local.delete(key) } // halbe Kopie, sie entsteht neu
			}
		}
		return result
	}

	askFirstTime(plan, local, remote) {
		const same = plan.same.length
		const lines = [
			`${count(same, 'Datei ist', 'Dateien sind')} schon gleich.`,
			`${count(plan.get.length, 'Datei wird', 'Dateien werden')} von GitHub geholt.`,
		]
		if (plan.mine.length) lines.push(`${count(plan.mine.length, 'Datei gibt', 'Dateien gibt')} es nur hier. Sie bleiben und erscheinen beim Hochladen in der Liste.`)
		if (plan.conflict.length) lines.push(`${count(plan.conflict.length, 'Datei ist', 'Dateien sind')} hier anders als auf GitHub.`)
		const buttons = [{ label: 'Abbrechen', value: null }]
		if (plan.conflict.length) {
			lines.push('Bei „GitHub nehmen“ kommt die Fassung von hier in den Papierkorb.')
			buttons.push({ label: 'Beide behalten', value: 'both' }, { label: 'GitHub nehmen', value: 'github', cta: true })
		} else buttons.push({ label: 'Abgleich starten', value: 'both', cta: true })
		return ask(this.app, {
			title: 'Erster Abgleich',
			text: lines.join(' '),
			warning: local.size && !same ? 'Keine einzige Datei stimmt überein. Ist in den Einstellungen der richtige Ordner gewählt?' : '',
			items: [...plan.conflict.map(key => ({ kind: 'anders', key })), ...plan.mine.map(key => ({ kind: 'nur hier', key }))],
			buttons,
		})
	}

	async apply(head, plan, local, remote) {
		const { state, files, github } = this
		const own = `${SORT_DIR}/${this.app.loadLocalStorage('sortier-sync-device')}.json`
		let complete = true
		let done = 0
		const copies = []
		const setBase = (key, sha) => { if (sha) state.base[key] = sha; else delete state.base[key] }

		for (const key of plan.same) setBase(key, remote.get(key)?.sha)
		for (const key of plan.orphan) setBase(key, undefined)

		// Dateien der Sortierung gehören je einem Gerät, eine Kopie daneben würde als weiteres Gerät gelten
		const take = []
		const both = []
		for (const key of plan.conflict) {
			if (key === own) setBase(key, remote.get(key).sha)
			else if (key.startsWith(SORT_DIR + '/') || state.replace[key] === local.get(key)) take.push(key)
			else both.push(key)
		}
		const write = [...plan.get, ...plan.restore, ...take]
		const { first, last } = splitDeletes(plan.remove, write)
		const total = write.length + both.length + plan.remove.length
		const progress = total > 20 ? new Notice('Hole von GitHub …', 0) : null
		const step = async () => {
			done++
			progress?.setMessage(`Hole von GitHub: ${done} von ${total}`)
			if (done % 25 === 0) await this.save()
		}

		const trash = async key => {
			if (await files.isStill(key, local.get(key))) { await files.trash(key); setBase(key, undefined) } else complete = false
			await step()
		}
		try {
			const copyOf = new Map()
			for (const key of both) copyOf.set(key, await files.copyKey(key, remote))
			state.writing = Object.fromEntries([...write.map(key => [key, key]), ...copyOf].map(([key, target]) => [target, remote.get(key).sha]))
			await this.save()
			for (const key of first) await trash(key)
			await pool(write, 4, async key => {
				const { sha } = remote.get(key)
				const data = await github.blob(sha)
				if (await files.isStill(key, local.get(key))) {
					if (state.replace[key]) await files.trash(key)
					await files.write(key, data)
					setBase(key, sha)
				} else complete = false // gerade geändert: beim nächsten Mal neu vergleichen
				await step()
			})
			for (const key of both) {
				const { sha } = remote.get(key)
				const copy = copyOf.get(key)
				await files.write(copy, await github.blob(sha))
				setBase(key, sha) // die eigene Fassung gilt ab jetzt als Änderung gegenüber GitHub
				copies.push(copy)
				await step()
			}
			for (const key of last) await trash(key)
			state.writing = null
			if (complete) { state.commit = head; state.replace = {} }
		} finally {
			progress?.hide()
			await this.save()
		}

		await this.rescan()
		if (complete) this.finishPull()
		if (plan.restore.length) new Notice(`${count(plan.restore.length, 'gelöschte Datei wurde', 'gelöschte Dateien wurden')} zurückgeholt, weil sie woanders geändert wurde${plan.restore.length === 1 ? '' : 'n'}.`, 8000)
		if (copies.length) new Notice(`${count(copies.length, 'Notiz wurde', 'Notizen wurden')} hier und woanders geändert. Beide Fassungen sind da:\n${copies.slice(0, 5).join('\n')}`, 15000)
		const news = total - copies.length - plan.restore.length
		if (news) new Notice(`${count(news, 'Neuigkeit', 'Neuigkeiten')} von GitHub geholt.`)
		return total
	}

	finishPull() {
		this.complete = true
		this.lastPull = Date.now()
		this.status = `Zuletzt geholt um ${new Date().toTimeString().slice(0, 5)} Uhr.`
	}

	// ---------- Hochladen ----------

	async upload() {
		if (!this.state.ready) { new Notice('Bitte zuerst in den Einstellungen von Handy-Sync den ersten Abgleich starten.'); return false }
		return this.exclusive('Lade hoch …', true, async () => {
			await this.connect()
			if (!(await this.pullUntilComplete())) return
			if (!this.pending.length) { new Notice('Alles ist schon hochgeladen.'); return }
			if (!(await this.askUpload())) return

			const sent = new Set() // Inhalte, die GitHub schon hat, falls ein zweiter Anlauf nötig ist
			for (let attempt = 0; attempt < 4; attempt++) {
				const n = await this.push(sent)
				if (n !== null) {
					this.status = `Zuletzt hochgeladen um ${new Date().toTimeString().slice(0, 5)} Uhr.`
					new Notice(`${count(n, 'Änderung', 'Änderungen')} hochgeladen.`)
					return
				}
				if (!(await this.pullUntilComplete())) return // GitHub war inzwischen neuer
			}
			throw new Problem('Auf GitHub ändert sich gerade ständig etwas. Bitte gleich noch einmal versuchen.')
		})
	}

	/** Hochgeladen wird nur auf einen vollständig geholten Stand, sonst ginge dort etwas verloren. */
	async pullUntilComplete() {
		for (let attempt = 0; attempt < 3; attempt++) {
			if (await this.pull() === null) return false
			if (this.complete) return true
		}
		throw new Problem('Eine Notiz ändert sich gerade noch. Bitte gleich noch einmal versuchen.')
	}

	askUpload() {
		const deletes = this.pending.filter(p => p.kind === 'gelöscht').length
		const many = deletes > MAX_SILENT_DELETES
		return ask(this.app, {
			title: `${count(this.pending.length, 'Änderung', 'Änderungen')} hochladen?`,
			text: this.tooBigHere.length ? `Zu groß für GitHub, bleibt nur hier: ${this.tooBigHere.join(', ')}` : '',
			warning: deletes ? `${count(deletes, 'Datei wird', 'Dateien werden')} auf GitHub gelöscht, also auch auf deinen anderen Geräten.` : '',
			items: this.pending,
			buttons: [{ label: 'Abbrechen', value: null }, { label: many ? `Hochladen und ${deletes} löschen` : 'Hochladen', value: 'yes', cta: !many, warning: many }],
		})
	}

	/** Lädt alle Änderungen als eine Speicherung hoch. Liefert die Anzahl oder null, wenn GitHub neuer ist. */
	async push(sent) {
		const { state, files, github } = this
		const { remote } = await this.remoteFiles(state.commit)
		const changes = new Map() // Schlüssel -> neue Prüfsumme, null = gelöscht
		await pool(this.pending, 3, async ({ key, kind }) => {
			if (kind === 'gelöscht') { if (remote.has(key)) changes.set(key, null); return }
			const data = await files.adapter.readBinary(files.path(key))
			const sha = await gitSha(data)
			if (!sent.has(sha)) {
				if (await github.addBlob(data) !== sha) throw new Problem('Eine Datei kam beschädigt bei GitHub an. Es wurde nichts geändert.')
				sent.add(sha)
			}
			changes.set(key, sha)
		})
		if (!changes.size) return 0

		const tree = await github.addTree(await github.treeOf(state.commit), [...changes].map(([key, sha]) => ({
			path: remote.get(key)?.path ?? key, mode: remote.get(key)?.mode ?? '100644', type: 'blob', sha,
		})))
		// vor dem Umschalten prüfen, dass sich genau diese Dateien ändern und keine andere
		const expected = new Map([...remote].map(([key, e]) => [key, e.sha]))
		for (const [key, sha] of changes) { if (sha) expected.set(key, sha); else expected.delete(key) }
		const { remote: result } = await this.remoteFiles(tree)
		if (result.size !== expected.size || [...expected].some(([key, sha]) => result.get(key)?.sha !== sha)) {
			throw new Problem('Die Prüfung vor dem Hochladen ist fehlgeschlagen. Auf GitHub wurde nichts geändert.')
		}
		const commit = await github.addCommit(`Handy-Sync: ${count(changes.size, 'Änderung', 'Änderungen')}`, tree, state.commit)
		if (!(await github.advance(this.branch, commit))) return null

		for (const [key, sha] of changes) { if (sha) state.base[key] = sha; else delete state.base[key] }
		state.commit = commit
		await this.save()
		await this.rescan()
		return changes.size
	}

	// ---------- Offene Änderungen ----------

	/** Vergleicht alle Dateien mit dem letzten gemeinsamen Stand. */
	async rescan() {
		this.local = await this.scanLocal()
		this.updatePending()
	}

	async scanLocal() {
		const local = await this.files.scan()
		for (const key of this.state.tooBig) local.delete(key)
		if (!local.size && Object.keys(this.state.base).length) throw new Problem('Der Ordner ist auf diesem Gerät leer. Zur Sicherheit wurde nichts abgeglichen.')
		return local
	}

	/** Prüft nur die Dateien, die sich laut Obsidian gerade geändert haben. */
	async recount() {
		if (this.running || !this.local || !this.files) return
		const paths = [...this.touched]
		this.touched.clear()
		try { await this.recheck(paths) } catch { return } // Datei gerade verschwunden: der nächste Abgleich zählt neu
		if (paths.length && !this.running) this.updatePending()
	}

	async recheck(paths) {
		for (const path of paths) {
			const key = this.files.key(path)
			if (key === null || this.files.skips(key) || this.state.tooBig.includes(key)) continue
			for (const k of [key, ...[...this.local.keys()].filter(k => k.startsWith(key + '/'))]) {
				const sha = await this.files.sha(k)
				if (sha) this.local.set(k, sha); else this.local.delete(k)
			}
		}
	}

	updatePending() {
		const { base } = this.state
		const list = []
		this.tooBigHere = []
		for (const [key, sha] of this.local) {
			if (sha.startsWith(TOO_BIG)) this.tooBigHere.push(key)
			else if (!base[key]) list.push({ kind: 'neu', key })
			else if (base[key] !== sha) list.push({ kind: 'geändert', key })
		}
		for (const key of Object.keys(base)) if (!this.local.has(key)) list.push({ kind: 'gelöscht', key })
		this.setPending(list.sort((a, b) => a.key.localeCompare(b.key)))
	}

	setPending(list) { this.pending = list; this.showPill() }

	showPill() {
		const { pill } = this
		pill.hidden = !this.running && !this.pending.length
		pill.toggleClass('is-busy', !!this.running)
		pill.empty()
		setIcon(pill.createSpan(), this.running ? 'refresh-cw' : 'cloud-upload')
		pill.createSpan({ text: this.running ?? String(this.pending.length) })
	}
}

/** Fragt mit einer Liste und Knöpfen nach; Schließen zählt als Abbrechen. */
function ask(app, { title, text = '', warning = '', items = [], buttons }) {
	return new Promise(resolve => {
		const modal = new Modal(app)
		let answer = null
		modal.titleEl.setText(title)
		if (text) modal.contentEl.createEl('p', { text })
		if (warning) modal.contentEl.createEl('p', { text: warning, cls: 'handy-sync-warning' })
		if (items.length) {
			const list = modal.contentEl.createDiv({ cls: 'handy-sync-list' })
			for (const { kind, key } of items.slice(0, 200)) {
				const row = list.createDiv()
				row.createSpan({ text: kind, cls: `handy-sync-kind${kind === 'gelöscht' ? ' is-delete' : ''}` })
				row.createSpan({ text: key.startsWith(SORT_DIR + '/') ? 'Reihenfolge und Icons' : key })
			}
			if (items.length > 200) list.createDiv({ text: `… und ${items.length - 200} weitere` })
		}
		const bar = modal.contentEl.createDiv({ cls: 'handy-sync-buttons' })
		for (const b of buttons) {
			const el = bar.createEl('button', { text: b.label, cls: b.cta ? 'mod-cta' : b.warning ? 'mod-warning' : '' })
			el.addEventListener('click', () => { answer = b.value; modal.close() })
		}
		modal.onClose = () => resolve(answer)
		modal.open()
	})
}

class HandySettingTab extends PluginSettingTab {
	constructor(app, plugin) { super(app, plugin); this.plugin = plugin }

	async display() {
		const { containerEl, plugin } = this
		const { settings, state } = plugin
		const suggested = settings.folder ?? await plugin.guessFolder()
		containerEl.empty()

		new Setting(containerEl)
			.setName('Status')
			.setDesc(`${plugin.status} ${plugin.pending.length ? `${count(plugin.pending.length, 'Änderung ist', 'Änderungen sind')} noch nicht hochgeladen.` : ''}`)

		new Setting(containerEl)
			.setName('Repo auf GitHub')
			.setDesc('Zum Beispiel name/notizen')
			.addText(text => {
				text.setPlaceholder('name/repo').setValue(settings.repo)
				text.inputEl.addEventListener('change', () => plugin.changeSettings({ repo: text.getValue().trim().replace(/^https:\/\/github\.com\//, '').replace(/(\.git)?\/?$/, '') }))
			})

		new Setting(containerEl)
			.setName('Zugriffstoken')
			.setDesc(plugin.token ? 'Ist im Schlüsselbund von Obsidian gespeichert. Zum Ersetzen ein neues einfügen.' : 'Fein abgestimmtes Token nur für dieses Repo, mit „Contents: Read and write“.')
			.addText(text => {
				text.inputEl.type = 'password'
				text.setPlaceholder(plugin.token ? '••••••••' : 'github_pat_…')
				text.inputEl.addEventListener('change', () => {
					if (!text.getValue().trim()) return
					plugin.token = text.getValue()
					text.setValue('').setPlaceholder('••••••••')
					new Notice('Zugriffstoken gespeichert.')
				})
			})

		new Setting(containerEl)
			.setName('Ordner im Vault')
			.setDesc('Der Ordner, der dem Repo entspricht.')
			.addDropdown(drop => {
				drop.addOption('', 'Ganzer Vault')
				for (const c of this.app.vault.getRoot().children) if (c instanceof TFolder) drop.addOption(c.path, c.path)
				drop.setValue(suggested).onChange(folder => plugin.changeSettings({ folder }))
			})

		new Setting(containerEl)
			.setName('Beim Öffnen automatisch holen')
			.addToggle(toggle => toggle.setValue(settings.auto).onChange(auto => plugin.changeSettings({ auto })))

		const actions = new Setting(containerEl).setName('Abgleich')
		const button = (label, job, cta) => actions.addButton(b => {
			b.setButtonText(label).onClick(async () => { b.setDisabled(true); await job(); await this.display() })
			if (cta) b.setCta()
		})
		if (state.ready) {
			button('Jetzt holen', () => plugin.fetchNews(true))
			button('Hochladen', () => plugin.upload(), true)
		} else {
			actions.setDesc('Vorher siehst du, was passieren wird. Hochgeladen wird dabei nichts.')
			button('Ersten Abgleich starten', () => plugin.fetchNews(true), true)
		}
	}
}

module.exports = HandySync
module.exports.logic = { compare, splitDeletes, gitSha, isSkipped, isPrefix, GitHub, Files }
