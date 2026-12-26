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
const MAX_SIZE = 20 * 1024 * 1024 // beim Hochladen braucht Obsidian etwa das 30-fache an Arbeitsspeicher
const BIG = 3 * 1024 * 1024 // ab hier einzeln statt gleichzeitig
const MAX_SILENT_DELETES = 10 // ab hier wird vor dem Löschen gefragt
const TOO_BIG = 'zu-gross-'
const EMPTY_SHA = 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391' // Prüfsumme einer leeren Datei
const TIMEOUT = { small: 60000, big: 300000 } // iOS kann eine Anfrage beim Wechseln der App verschlucken
const SKIP = new Set(['.git', '.trash', '.ds_store'])
const REPO = /^[\w.-]+\/[\w.-]+$/

// wie Obsidian selbst: geschützte Leerzeichen werden normale, Umlaute einheitlich
const nfc = s => s.replace(/[\u00A0\u202F]/g, ' ').normalize('NFC')
/** Vergleichsform eines Namens, damit `.Obsidian` oder unsichtbare Zeichen keine Sperre umgehen. */
const fold = s => s.normalize('NFKC').toLowerCase().replace(/[\p{Cc}\p{Cf}]/gu, '').replace(/[. ]+$/, '')
const join = (...parts) => parts.filter(Boolean).join('/')
const parent = path => path.slice(0, Math.max(0, path.lastIndexOf('/')))
const splitName = key => {
	const name = key.slice(key.lastIndexOf('/') + 1)
	const dot = name.lastIndexOf('.')
	return dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, '']
}
/** Kürzt den Namen, wenn er mit dem Zusatz länger wäre, als ein Dateisystem erlaubt (255 Bytes). */
const fitName = (stem, rest) => {
	const letters = [...stem]
	while (letters.length > 1 && new TextEncoder().encode(letters.join('') + rest).length > 250) letters.pop()
	return letters.join('') + rest
}
const count = (n, one, many) => `${n} ${n === 1 ? one : many}`
const sleep = ms => new Promise(done => setTimeout(done, ms))

/** Fehler mit einer Meldung, die direkt angezeigt werden kann. */
class Problem extends Error {
	constructor(message, info = {}) { super(message); Object.assign(this, info) }
}

/** Gibt nach `ms` auf, damit eine verschluckte Antwort nicht alles blockiert. */
async function withTimeout(promise, ms) {
	let timer
	try {
		return await Promise.race([promise, new Promise((_, fail) => { timer = setTimeout(() => fail(new Error('Zeitüberschreitung')), ms) })])
	} finally { clearTimeout(timer) }
}

/** Inhalt als Text, oder null, wenn er sich nicht verlustfrei als Text schreiben lässt. */
function asText(data) {
	try {
		const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data)
		return text.startsWith('\uFEFF') ? null : text
	} catch { return null }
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
	return /^file:/i.test(key) || key.split('/').some(part => {
		const p = fold(part)
		return SKIP.has(p) || p.startsWith('.obsidian') || p === fold(configDir)
	})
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
	constructor(repo, token) {
		this.repo = repo
		this.token = token
	}

	async call(path, { method = 'GET', body, raw = false } = {}) {
		for (let attempt = 1; ; attempt++) {
			let res
			try {
				res = await withTimeout(requestUrl({
					url: `${API}/repos/${this.repo}${path}`,
					method,
					headers: {
						Authorization: `Bearer ${this.token}`,
						Accept: raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
						'X-GitHub-Api-Version': '2022-11-28',
						'Cache-Control': 'no-cache',
					},
					...(body && { body: JSON.stringify(body), contentType: 'application/json' }),
					throw: false,
				}), raw || path === '/git/blobs' ? TIMEOUT.big : TIMEOUT.small)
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
		if (status === 404) return new Problem('Repo nicht gefunden, oder das Zugriffstoken gilt nicht dafür.', { missing: true })
		if (status === 409) return new Problem('Das Repo auf GitHub ist noch leer.')
		return new Problem(`GitHub meldet einen Fehler (${status}).`, { status })
	}

	async defaultBranch() {
		const info = await this.call('')
		if (info.private === false) throw new Problem('Dieses Repo ist öffentlich, deine Notizen wären für alle sichtbar. Handy-Sync gleicht nur private Repos ab.')
		return info.default_branch
	}

	/** Neuester Stand; der Zusatz verhindert, dass iOS eine alte Antwort aus dem Zwischenspeicher liefert. */
	async head(branch) { return (await this.call(`/git/ref/heads/${branch.split('/').map(encodeURIComponent).join('/')}?t=${Date.now()}`)).object.sha }

	/** true, wenn GitHub einen älteren Stand meldet als den, den wir schon kennen (verzögerte Antwort). */
	async isOlder(head, known) {
		try { return (await this.call(`/compare/${known}...${head}?per_page=1&page=2`)).status === 'behind' } catch (e) {
			if (!e.missing) throw e
		}
		// kein Vergleich möglich: Gibt es unseren Stand noch, kennt ihn nur dieser Server noch nicht
		return this.treeOf(known).then(() => true, e => { if (e.missing) return false; throw e })
	}

	/** true, wenn `commit` im Stand `head` schon enthalten ist. */
	async contains(head, commit) {
		if (head === commit) return true
		try { return (await this.call(`/compare/${commit}...${head}?per_page=1&page=2`)).status === 'ahead' } catch (e) {
			if (e.missing) return false
			throw e
		}
	}

	async treeOf(commit) { return (await this.call(`/git/commits/${commit}`)).tree.sha }

	async tree(sha) {
		const { tree, truncated } = await this.call(`/git/trees/${sha}?recursive=1`)
		if (truncated) throw new Problem('Das Repo hat zu viele Dateien für diesen Abgleich.')
		return tree.filter(e => e.type !== 'tree')
	}

	async blob(sha) {
		if (sha === EMPTY_SHA) return new ArrayBuffer(0) // leere Antworten kommen am iPhone nicht zuverlässig an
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
		this.reserved = new Set()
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
			for (const path of files) {
				if (/(^|\/)\.[^/]+\.icloud$/.test(path)) throw new Problem('Einige Dateien liegen nur in iCloud und nicht auf diesem Gerät. Bitte den Ordner zuerst in der App „Dateien“ laden.')
				if (!this.skips(this.key(path))) found.push(path)
			}
			for (const path of folders) if (!this.skips(this.key(path))) await walk(path)
		}
		await walk(this.folder)
		this.assertActive()
		this.paths = new Map(found.map(path => [this.key(path), path]))
		const result = new Map()
		await pool(this.paths.keys(), 16, async key => {
			const sha = await this.shaOrGone(key)
			if (sha) result.set(key, sha)
		})
		this.assertActive()
		for (const key of Object.keys(this.cache)) if (!result.has(key)) delete this.cache[key]
		return result
	}

	/** Wie sha(), aber eine unlesbare Datei gilt nie als gelöscht. */
	async shaOrGone(key) {
		const sha = await this.sha(key)
		if (sha) return sha
		const path = this.path(key)
		const { files } = await this.adapter.list(parent(path)).catch(async e => { if (await this.adapter.exists(parent(path))) throw e; return { files: [] } })
		if (files.includes(path)) throw new Problem(`„${key}“ lässt sich nicht lesen. Zur Sicherheit wurde nichts abgeglichen.`)
		return undefined
	}

	/** Prüfsumme des jetzigen Inhalts; undefined, wenn es die Datei nicht gibt. */
	async sha(key) {
		const stat = await this.adapter.stat(this.path(key)).catch(() => null)
		if (stat?.type !== 'file') return undefined
		if (stat.size > MAX_SIZE) return `${TOO_BIG}${stat.size}-${stat.mtime}` // bleibt nur hier
		const known = this.cache[key]
		// kurz nach dem Schreiben kann sich der Inhalt ohne neuen Zeitstempel noch ändern
		if (known && known.m === stat.mtime && known.s === stat.size && known.at - stat.mtime > 3000) return known.h
		const data = await this.read(key)
		if (!data) return undefined
		const h = await gitSha(data)
		this.cache[key] = { m: stat.mtime, s: stat.size, h, at: Date.now() }
		return h
	}

	/**
	 * Liest eine Datei nur vollständig: Größe und Zeitstempel müssen vorher und nachher passen. Zum
	 * Hochladen muss sie außerdem kurz geruht haben, Obsidian schreibt große Dateien stückweise.
	 */
	async read(key, settled = false) {
		const path = this.path(key)
		for (let attempt = 0; attempt < 8; attempt++) {
			const before = await this.adapter.stat(path)
			if (before?.type !== 'file') return null
			const age = Date.now() - before.mtime
			if (!settled || age > 1000 || age < 0) {
				const data = before.size ? await this.adapter.readBinary(path) : new ArrayBuffer(0)
				const after = await this.adapter.stat(path)
				if (data.byteLength === before.size && after?.size === before.size && after.mtime === before.mtime) return data
			}
			await sleep(400)
		}
		throw new Problem(`„${key}“ ändert sich gerade oder lässt sich nicht vollständig lesen. Bitte gleich noch einmal versuchen.`)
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
		const before = await this.stamp(key)
		// der Zeitstempel zuletzt: danach folgt sofort das Schreiben
		return await this.sha(key) === expected && await this.stamp(key) === before
	}

	async stamp(key) {
		const stat = await this.adapter.stat(this.path(key)).catch(() => null)
		return stat?.type === 'file' ? `${stat.mtime}/${stat.size}` : undefined
	}

	async write(key, data) {
		await this.makeFolders(key)
		this.assertActive()
		await this.adapter.writeBinary(this.path(key), data)
	}

	async makeFolders(key) {
		const missing = []
		for (let dir = parent(this.path(key)); dir; dir = parent(dir)) {
			const stat = await this.adapter.stat(dir).catch(() => null)
			if (stat?.type === 'file') throw new Problem(`„${dir}“ ist hier eine Datei, auf GitHub aber ein Ordner. Bitte benenne die Datei hier um.`)
			if (stat || await this.adapter.exists(dir)) break
			missing.unshift(dir)
		}
		for (const dir of missing) if (!(await this.adapter.exists(dir))) await this.adapter.mkdir(dir)
	}

	/** Liegt an der Stelle einer neuen Datei ein leerer Ordner, kommt er weg. */
	async clearFolder(key) {
		const path = this.path(key)
		if ((await this.adapter.stat(path).catch(() => null))?.type !== 'folder') return
		const { files, folders } = await this.adapter.list(path)
		if (files.length || folders.length) throw new Problem(`„${path}“ ist hier ein Ordner, auf GitHub aber eine Datei. Bitte benenne den Ordner hier um.`)
		this.assertActive()
		await this.adapter.rmdir(path, false)
	}

	/**
	 * Schreibt nur, wenn hier noch genau der verglichene Inhalt liegt. Text wird in einem Schritt
	 * geprüft und ersetzt, sonst ginge verloren, was in genau diesem Moment getippt wird.
	 */
	async replace(key, expected, data) {
		await this.makeFolders(key)
		if (!expected) await this.clearFolder(key)
		const readable = expected && !expected.startsWith(TOO_BIG) // zu große prüft isStill an Größe und Zeitstempel
		const old = readable && await this.read(key)
		if (readable && (!old || await gitSha(old) !== expected)) return false
		const [before, after] = [old && asText(old), asText(data)]
		if (typeof before === 'string' && after !== null) {
			await this.saveOpenNotes(key)
			this.assertActive()
			let done = false
			await this.adapter.process(this.path(key), now => { done = now === before; return done ? after : now })
			if (done) return true
		}
		if (!(await this.isStill(key, expected))) return false
		this.assertActive()
		await this.adapter.writeBinary(this.path(key), data)
		return true
	}

	/** Legt den jetzigen Inhalt in den Papierkorb, die Datei selbst bleibt an ihrem Platz in der Sortierung. */
	async copyToTrash(key) {
		if (!(await this.adapter.exists('.trash'))) await this.adapter.mkdir('.trash')
		const [stem, ext] = splitName(key)
		const target = await this.freeName('.trash', n => fitName(stem, `${n > 1 ? ` ${n}` : ''}${ext}`))
		this.assertActive()
		await this.adapter.copy(this.path(key), target) // scheitert das, wird auch nichts ersetzt
	}

	/** Freier Pfad laut Ordnerliste. `exists` meldet auch bei einem Lesefehler „gibt es nicht“ und taugt hier nicht. */
	async freeName(dir, name, taken = () => false) {
		const { files, folders } = await this.adapter.list(dir)
		const used = new Set([...files, ...folders].map(p => nfc(p).toLowerCase()))
		for (let n = 1; ; n++) {
			const path = join(dir, name(n))
			if (used.has(path.toLowerCase()) || this.reserved.has(path) || taken(path)) continue
			this.reserved.add(path) // andere Kopien können gleichzeitig unterwegs sein
			return path
		}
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

	/** Freier Name für die zweite Fassung, zum Beispiel „Notiz (GitHub 2026-12-26 17.30).md“. */
	async copyKey(key, taken, source = 'GitHub') {
		const now = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString()
		const stamp = `${source} ${now.slice(0, 10)} ${now.slice(11, 16).replace(':', '.')}`
		const [stem, ext] = splitName(key)
		// auch ein anderes Gerät kann in derselben Minute eine Kopie angelegt haben
		return this.key(await this.freeName(
			parent(this.path(key)),
			n => fitName(stem, ` (${stamp}${n > 1 ? ` ${n}` : ''})${ext}`),
			path => taken.has(this.key(path)),
		))
	}
}

const table = entries => Object.assign(Object.create(null), entries) // ohne geerbte Namen wie `constructor`
const EMPTY_STATE = () => ({ commit: null, ready: false, base: table(), cache: table(), tooBig: [], writing: null, copying: null, removing: [], sending: [], replace: table(), keepOld: false })

class HandySync extends Plugin {
	async onload() {
		const saved = await this.loadData().catch(() => undefined) // null = noch nie eingerichtet, undefined = beschädigt
		if (saved === undefined) new Notice('Die Einstellungen von Handy-Sync sind beschädigt. Bitte trage das Repo neu ein, deine Notizen sind nicht betroffen.', 15000)
		this.settings = { repo: '', folder: null, auto: true, ...saved?.settings }
		this.state = { ...EMPTY_STATE(), ...saved?.state }
		for (const k of ['base', 'cache', 'replace']) this.state[k] = table(this.state[k])
		delete this.settings.api
		if (saved?.state && !saved.state.sending) this.state.writing ??= {} // Stand einer älteren Version einmal ganz vergleichen
		this.pending = []
		this.running = null
		this.lastPull = 0
		this.status = 'Noch nicht abgeglichen.'
		this.touched = new Set()
		this.tooBigHere = []
		this.complete = false

		this.pill = document.body.createDiv({ cls: 'handy-sync-pill', attr: { role: 'button', 'aria-label': 'Änderungen hochladen' } })
		this.pill.hidden = true
		this.register(() => { this.pill.remove(); this.unloaded = true; if (this.files) this.files.stopped = true })
		this.registerDomEvent(this.pill, 'click', () => void this.upload())

		this.addRibbonIcon('cloud-upload', 'Handy-Sync: Änderungen hochladen', () => void this.upload())
		this.addCommand({ id: 'hochladen', name: 'Änderungen hochladen', callback: () => void this.upload() })
		this.addCommand({ id: 'holen', name: 'Neues von GitHub holen', callback: () => void this.fetchNews(true) })
		this.addSettingTab(new HandySettingTab(this.app, this))

		this.app.workspace.onLayoutReady(async () => {
			const touch = path => { this.touched.add(path); window.clearTimeout(this.touchTimer); this.touchTimer = window.setTimeout(() => void this.recount(), 1500) }
			for (const event of ['create', 'modify', 'delete']) this.registerEvent(this.app.vault.on(event, f => touch(f.path)))
			this.registerEvent(this.app.vault.on('rename', (f, old) => { touch(old); touch(f.path) }))
			// Reihenfolge und Icons liegen in versteckten Dateien, dafür meldet Obsidian nur „raw“
			this.registerEvent(this.app.vault.on('raw', path => { if (path.split('/').includes(SORT_DIR)) touch(path) }))
			this.register(() => window.clearTimeout(this.touchTimer))
			this.registerDomEvent(document, 'visibilitychange', () => {
				if (!document.hidden && this.settings.auto && Date.now() - this.lastPull > 20000) void this.fetchNews(false)
			})
			await this.countOffline()
			if (this.settings.auto) await this.fetchNews(false)
			if (this.pending.length) new Notice(`${count(this.pending.length, 'Änderung ist', 'Änderungen sind')} noch nicht hochgeladen.`)
		})
	}

	async save() { if (!this.unloaded) await this.saveData({ settings: this.settings, state: this.state }) }

	/** Obsidian verschweigt, wenn das Speichern scheitert. Ohne Vermerk wäre ein Abbruch später nicht erkennbar. */
	async saveSurely() {
		this.files.assertActive()
		await this.save()
		const saved = await this.loadData().catch(() => null)
		if (JSON.stringify(saved?.state) !== JSON.stringify(this.state)) throw new Problem('Der Stand lässt sich nicht speichern. Ist auf dem Gerät noch Speicherplatz frei?')
	}

	async changeSettings(change) {
		if (Object.entries(change).every(([name, value]) => this.settings[name] === value)) return
		const before = `${this.settings.repo}|${this.settings.folder}`
		Object.assign(this.settings, change)
		if (`${this.settings.repo}|${this.settings.folder}` !== before) {
			// anderes Repo oder anderer Ordner: der bisherige gemeinsame Stand gilt nicht mehr
			if (this.files) this.files.stopped = true
			this.state = EMPTY_STATE()
			this.local = null
			this.setPending([])
		}
		await this.save()
	}

	get token() { return this.app.secretStorage?.getSecret(TOKEN_ID) ?? '' }
	set token(value) { this.app.secretStorage.setSecret(TOKEN_ID, value.trim()) }

	/**
	 * Vor dem ersten Abgleich: Welcher Ordner entspricht dem Repo? Dafür wird eine Stichprobe der
	 * Dateien von GitHub in jedem Ordner gesucht. Ein falscher Ordner würde alles doppelt anlegen.
	 */
	async findFolder() {
		const { settings } = this
		const paths = (await this.github.tree(await this.github.head(this.branch))).map(e => nfc(e.path)).filter(p => !isSkipped(p, this.app.vault.configDir) && !isUnsafe(p))
		const sample = paths.filter((_, i) => i % Math.ceil(paths.length / 60) === 0)
		const hits = new Map()
		for (const folder of ['', ...this.app.vault.getRoot().children.filter(c => c instanceof TFolder).map(c => c.path)]) {
			let n = 0
			await pool(sample, 16, async p => { if (await this.app.vault.adapter.exists(join(folder, p))) n++ })
			hits.set(folder, n)
		}
		const best = [...hits.keys()].reduce((a, b) => (hits.get(b) > hits.get(a) ? b : a))
		if (settings.folder === null) {
			if (!hits.get(best) && hits.size > 1) throw new Problem('In keinem Ordner liegen schon Dateien aus dem Repo. Bitte wähle in den Einstellungen von Handy-Sync den Ordner selbst aus.')
			settings.folder = best
			await this.save()
		} else if (hits.get(best) > (hits.get(settings.folder) ?? 0)) {
			throw new Problem(`Der gewählte Ordner passt nicht zum Repo. Bitte in den Einstellungen von Handy-Sync ${best ? `„${best}“` : '„Ganzer Vault“'} wählen.`)
		}
	}

	async connect() {
		const { state } = this
		if (this.app.plugins?.enabledPlugins?.has('obsidian-git')) {
			throw new Problem('Auf diesem Gerät ist Obsidian Git eingeschaltet. Bitte nur eines von beiden benutzen.')
		}
		if (!REPO.test(this.settings.repo)) throw new Problem('In den Einstellungen von Handy-Sync fehlt das Repo.')
		if (!this.token) await sleep(1500) // nach dem Entsperren lädt Obsidian den Schlüsselbund erst nach
		if (!this.token) throw new Problem('Das Zugriffstoken fehlt, oder der Schlüsselbund ist noch gesperrt.')
		const { repo } = this.settings
		if (this.github?.repo !== repo || this.github.token !== this.token) {
			this.github = new GitHub(repo, this.token)
			this.branch = null
		}
		this.branch ??= await this.github.defaultBranch()
		if (!state.ready) await this.findFolder()
		if (this.state !== state) throw new Problem('Die Einstellungen wurden gerade geändert. Bitte noch einmal starten.')
		this.openFiles()
	}

	openFiles() {
		if (this.files?.folder !== this.settings.folder || this.files.cache !== this.state.cache) {
			this.files = new Files(this.app, this.settings.folder, this.state.cache)
		}
		this.files.stopped = !!this.unloaded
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
			const news = await this.pull(loud)
			if (loud && news !== null && !this.complete) new Notice('Eine Notiz ändert sich gerade noch. Bitte gleich noch einmal versuchen.')
			else if (loud && news === 0) new Notice('Alles ist auf dem neuesten Stand.')
		})
	}

	/** Bringt den Stand von GitHub hierher. Liefert die Zahl der Neuigkeiten, null bei Abbruch durch den Nutzer. */
	async pull(loud = false) {
		const { state, github, files } = this
		await files.saveOpenNotes()
		this.complete = false
		let head = await github.head(this.branch)
		let older = false
		if (state.commit && head !== state.commit && await github.isOlder(head, state.commit) && !(await this.askOlder(loud))) {
			if (loud) return null
			head = state.commit
			older = true
		}
		if (head === state.commit && !state.writing) {
			await this.rescan()
			this.finishPull()
			if (older) this.status = 'GitHub meldet einen älteren Stand. Bleibt das so, fragt „Jetzt holen“, ob er gelten soll.'
			return 0
		}
		if (head !== state.commit) {
			for (const { commit, changes } of state.sending) {
				if (await github.contains(head, commit)) for (const [key, sha] of changes) { if (sha) state.base[key] = sha; else delete state.base[key] }
			}
			state.sending = []
		}
		const { remote } = await this.remoteFiles(head)
		const local = await this.scanLocal()

		const shas = new Map([...remote].map(([key, e]) => [key, e.sha]))
		await this.repairJournal(local, shas)
		const plan = compare(state.base, local, shas)
		if (!state.ready) {
			const answer = await this.askFirstTime(plan, local, shas)
			if (!answer) return null
			// die Wahl gilt auch noch, wenn der erste Abgleich unterbrochen und später fortgesetzt wird
			state.replace = table(Object.fromEntries(plan.conflict.map(key => [key, local.get(key)])))
			state.keepOld = answer === 'both'
			state.ready = true
		} else {
			const emptied = plan.get.filter(key => local.has(key) && shas.get(key) === EMPTY_SHA)
			const there = new Set(shas.values())
			const removed = plan.remove.filter(key => !there.has(local.get(key))) // Verschobenes gibt es dort noch
			const lost = removed.length + emptied.length
			if (lost > MAX_SILENT_DELETES || (lost && !shas.size)) {
				const ok = await ask(this.app, {
					title: 'Viele Dateien löschen?',
					text: `Auf GitHub wurden ${count(lost, 'Datei', 'Dateien')} gelöscht oder geleert. Soll das auch hier passieren? Gelöschte Dateien kommen in den Papierkorb.`,
					items: [...removed.map(key => ({ kind: 'gelöscht', key })), ...emptied.map(key => ({ kind: 'geleert', key }))],
					buttons: [{ label: 'Abbrechen', value: null }, { label: 'Auch hier löschen', value: 'yes', warning: true }],
				})
				if (!ok) {
					this.status = 'Nichts geholt. Beim nächsten Abgleich wird wieder gefragt.'
					new Notice(`Handy-Sync: ${this.status}`, 8000)
					return null
				}
			}
		}
		return this.apply(head, plan, local, remote)
	}

	/** Meist nur eine verzögerte Antwort. Bleibt es dabei, wurde der Verlauf auf GitHub zurückgesetzt. */
	async askOlder(loud) {
		if (!loud) return false
		await sleep(3000)
		const head = await this.github.head(this.branch)
		if (head === this.state.commit || !(await this.github.isOlder(head, this.state.commit))) throw new Problem('GitHub war gerade noch nicht auf dem neuesten Stand. Bitte noch einmal versuchen.')
		return ask(this.app, {
			title: 'Älteren Stand übernehmen?',
			text: 'Auf GitHub liegt ein älterer Stand als beim letzten Abgleich. Wurde dort absichtlich etwas zurückgesetzt, übernimm ihn. Sonst brich ab und versuche es später noch einmal.',
			buttons: [{ label: 'Abbrechen', value: null }, { label: 'Übernehmen', value: 'yes', warning: true }],
		})
	}

	async remoteFiles(commit) {
		const remote = new Map()
		const dirs = new Map() // Ordnername hier -> Schreibweise auf GitHub
		const tooBig = []
		const twins = new Set()
		for (const e of await this.github.tree(commit)) {
			const key = nfc(e.path)
			if (this.files.skips(key) || isUnsafe(e.path)) continue
			for (let dir = parent(e.path); dir && !dirs.has(nfc(dir)); dir = parent(dir)) dirs.set(nfc(dir), dir)
			if (e.size > MAX_SIZE || !e.mode.startsWith('100')) tooBig.push(key) // auch Verknüpfungen und Untermodule
			else if (remote.has(key)) twins.add(key)
			else remote.set(key, { path: e.path, sha: e.sha, mode: e.mode, size: e.size })
		}
		// zwei Dateien, deren Namen das Handy nicht unterscheiden kann: auf beiden Seiten in Ruhe lassen
		for (const key of twins) { remote.delete(key); tooBig.push(key) }
		if (twins.size && !this.toldTwins) {
			this.toldTwins = true
			new Notice(`Handy-Sync: Auf GitHub gibt es zwei Dateien, die hier gleich heißen würden. Sie werden nicht abgeglichen:\n${[...twins].join('\n')}`, 15000)
		}
		this.state.tooBig = tooBig
		return { remote, dirs }
	}

	/**
	 * Wurde die App beim Schreiben beendet, liegt hier vielleicht nur der Anfang einer Datei. Das ist
	 * keine Änderung des Nutzers und darf nicht hochgeladen werden.
	 */
	async repairJournal(local, remote) {
		const { files, state } = this
		const { base } = state
		const isHalf = async (key, wanted) => {
			const here = await files.read(key)
			if (!here) throw new Problem(`„${key}“ lässt sich nicht lesen. Zur Sicherheit wurde nichts abgeglichen.`)
			const whole = await this.github.blob(wanted).catch(e => { if (e.missing) return null; throw e }) // Repo neu angelegt
			return !!whole && isPrefix(here, whole)
		}
		const drop = async key => { await files.trash(key); local.delete(key) }
		// das Löschen oder ein gescheitertes Schreiben war das Plugin, nicht der Nutzer
		for (const key of [...state.removing, ...Object.keys(state.writing ?? {})]) if (!local.has(key)) delete base[key]
		for (const [key, wanted] of Object.entries(state.writing ?? {})) {
			const l = local.get(key)
			if (l === wanted) base[key] = wanted // war fertig, nur noch nicht vermerkt
			else if (l && l !== base[key] && base[key] !== wanted && l !== state.replace[key] && !l.startsWith(TOO_BIG) && await isHalf(key, wanted)) {
				// als Stand des Plugins vermerken: So wird sie ersetzt, egal wie oft der Abgleich noch scheitert
				if (base[key] || remote.has(key)) base[key] = l
				else await drop(key)
			}
		}
		for (const [copy, { key, sha }] of Object.entries(state.copying ?? {})) {
			const l = local.get(copy)
			if (l === sha) base[key] = sha // die Kopie ist fertig, keine zweite anlegen
			else if (l && !remote.has(copy) && await isHalf(copy, sha)) await drop(copy)
		}
	}

	askFirstTime(plan, local, remote) {
		const same = plan.same.length
		const { folder } = this.settings
		const lines = [
			folder ? `Ordner: „${folder}“.` : 'Ordner: ganzer Vault.',
			`${count(same, 'Datei ist', 'Dateien sind')} schon gleich.`,
			`${count(plan.get.length, 'Datei wird', 'Dateien werden')} von GitHub geholt.`,
		]
		if (plan.mine.length) lines.push(`${count(plan.mine.length, 'Datei gibt', 'Dateien gibt')} es nur hier. Sie bleiben und erscheinen beim Hochladen in der Liste. Hast du sie auf einem anderen Gerät gelöscht oder umbenannt, lösche sie danach auch hier.`)
		if (this.state.tooBig.length) lines.push(`${count(this.state.tooBig.length, 'Datei bleibt', 'Dateien bleiben')} nur auf GitHub, weil sie zu groß, doppelt oder keine gewöhnlichen Dateien sind.`)
		if (plan.conflict.length) lines.push(`${count(plan.conflict.length, 'Datei ist', 'Dateien sind')} hier anders als auf GitHub.`)
		const buttons = [{ label: 'Abbrechen', value: null }]
		if (plan.conflict.length) {
			lines.push('Es gilt die Fassung von GitHub. Bei „Beide behalten“ bleibt die von hier als Kopie daneben. Bei „GitHub nehmen“ kommt sie in den Papierkorb, den das iPhone nicht anzeigt.')
			buttons.push({ label: 'GitHub nehmen', value: 'github' }, { label: 'Beide behalten', value: 'both', cta: true })
		} else buttons.push({ label: 'Abgleich starten', value: 'both', cta: true })
		return ask(this.app, {
			title: 'Erster Abgleich',
			text: lines.join(' '),
			warning: same * 2 < local.size ? `${same ? 'Nur wenige Dateien stimmen' : 'Keine einzige Datei stimmt'} überein. Ist in den Einstellungen der richtige Ordner gewählt?` : '',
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
		const begun = new Set() // gerade in Arbeit, nach einem Fehler vielleicht nur halb geschrieben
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
			state.writing = Object.fromEntries(write.map(key => [key, remote.get(key).sha]))
			state.copying = Object.fromEntries([...copyOf].map(([key, copy]) => [copy, { key, sha: remote.get(key).sha }]))
			state.removing = plan.remove
			if (total) await this.saveSurely()
			for (const key of first) await trash(key)
			const isBig = key => remote.get(key).size > BIG
			const fetchOne = async key => {
				const { sha } = remote.get(key)
				const data = await github.blob(sha)
				const expected = local.get(key)
				begun.add(key)
				let ok = await files.isStill(key, expected)
				if (ok && expected && state.replace[key] === expected) await this.putAside(key, local, remote, copies)
				ok = ok && await files.replace(key, expected, data)
				if (ok) setBase(key, sha)
				else complete = false // gerade geändert: beim nächsten Mal neu vergleichen
				begun.delete(key)
				await step()
			}
			await pool(write.filter(key => !isBig(key)), 4, fetchOne)
			await pool(write.filter(isBig), 1, fetchOne)
			for (const key of both) {
				const { sha } = remote.get(key)
				const copy = copyOf.get(key)
				await files.write(copy, await github.blob(sha))
				setBase(key, sha) // die eigene Fassung gilt ab jetzt als Änderung gegenüber GitHub
				await this.save()
				copies.push(copy)
				await step()
			}
			for (const key of last) await trash(key)
			state.writing = state.copying = null
			state.removing = []
			if (complete) { state.commit = head; state.replace = table() }
		} finally {
			if (state.writing) state.writing = Object.fromEntries(Object.entries(state.writing).filter(([key]) => begun.has(key)))
			progress?.hide()
			await this.save()
		}

		await this.rescan()
		if (complete) this.finishPull()
		if (plan.restore.length) new Notice(`${count(plan.restore.length, 'gelöschte Datei wurde', 'gelöschte Dateien wurden')} zurückgeholt, weil sie woanders geändert wurde${plan.restore.length === 1 ? '' : 'n'}.`, 8000)
		if (copies.length) new Notice(`${count(copies.length, 'Notiz wurde', 'Notizen wurden')} hier und woanders geändert. Beide Fassungen sind da:\n${copies.slice(0, 5).join('\n')}`, 15000)
		const news = total - both.length - plan.restore.length
		if (news && complete) new Notice(`${count(news, 'Neuigkeit', 'Neuigkeiten')} von GitHub geholt.`)
		return total
	}

	/**
	 * Beim ersten Abgleich ist die Fassung von hier oft nur veraltet. GitHub behält deshalb den Namen,
	 * die von hier kommt vorher in den Papierkorb oder als Kopie daneben.
	 */
	async putAside(key, local, remote, copies) {
		const { files, state } = this
		if (key.startsWith(SORT_DIR + '/')) return
		if (!state.keepOld) { await files.copyToTrash(key); return }
		// wurde die App nach dem Kopieren beendet, gibt es die Kopie schon
		const like = join(parent(key), `${splitName(key)[0]} (dieses Gerät `)
		if ([...local].some(([k, sha]) => sha === local.get(key) && k.startsWith(like))) return
		const copy = await files.copyKey(key, remote, 'dieses Gerät')
		files.assertActive()
		await files.adapter.copy(files.path(key), files.path(copy))
		copies.push(copy)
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
			const confirmed = new Set()
			const confirm = async () => {
				if (this.pending.every(p => confirmed.has(`${p.kind} ${p.key}`))) return true
				const shown = this.pending
				if (!(await this.askUpload())) return false
				for (const p of shown) confirmed.add(`${p.kind} ${p.key}`)
				return true
			}
			const sent = new Set() // Inhalte, die GitHub schon hat, falls ein zweiter Anlauf nötig ist
			for (let attempt = 0; attempt < 5; attempt++) {
				if (!(await confirm())) return // auch wenn inzwischen etwas dazugekommen ist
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
			if (await this.pull(true) === null) return false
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
			items: [...this.pending.filter(p => p.kind === 'gelöscht'), ...this.pending.filter(p => p.kind !== 'gelöscht')],
			buttons: [{ label: 'Abbrechen', value: null }, { label: many ? `Hochladen und ${deletes} löschen` : 'Hochladen', value: 'yes', cta: !many, warning: many }],
		})
	}

	/** Lädt alle Änderungen als eine Speicherung hoch. Liefert die Anzahl oder null, wenn GitHub neuer ist. */
	async push(sent) {
		const { state, files, github } = this
		const { remote, dirs } = await this.remoteFiles(state.commit)
		const dirOn = dir => (dir ? dirs.get(dir) ?? join(dirOn(parent(dir)), dir.slice(dir.lastIndexOf('/') + 1)) : '')
		const pathOn = key => remote.get(key)?.path ?? join(dirOn(parent(key)), key.slice(key.lastIndexOf('/') + 1))
		const changes = new Map() // Schlüssel -> neue Prüfsumme, null = gelöscht
		const isBig = p => files.cache[p.key]?.s > BIG
		const send = async ({ key, kind }) => {
			if (kind === 'gelöscht') {
				const path = files.path(key)
				const listed = await files.adapter.list(parent(path)).catch(() => ({ files: [] }))
				if (listed.files.includes(path)) throw new Problem(`„${key}“ ist doch noch da. Es wurde nichts gelöscht.`)
				if (remote.has(key)) changes.set(key, null)
				return
			}
			const data = await files.read(key, true)
			if (!data) throw new Problem(`„${key}“ ist gerade verschwunden. Bitte noch einmal versuchen.`)
			const sha = await gitSha(data)
			if (!sent.has(sha)) {
				if (await github.addBlob(data) !== sha) throw new Problem('Eine Datei kam beschädigt bei GitHub an. Es wurde nichts geändert.')
				sent.add(sha)
			}
			changes.set(key, sha)
		}
		await pool(this.pending.filter(p => !isBig(p)), 3, send)
		await pool(this.pending.filter(isBig), 1, send)
		if (!changes.size) return 0

		const tree = await github.addTree(await github.treeOf(state.commit), [...changes].map(([key, sha]) => ({
			path: pathOn(key), mode: remote.get(key)?.mode ?? '100644', type: 'blob', sha,
		})))
		// vor dem Umschalten prüfen, dass sich genau diese Dateien ändern und keine andere
		const expected = new Map([...remote].map(([key, e]) => [key, e.sha]))
		for (const [key, sha] of changes) { if (sha) expected.set(key, sha); else expected.delete(key) }
		const { remote: result } = await this.remoteFiles(tree)
		if (result.size !== expected.size || [...expected].some(([key, sha]) => result.get(key)?.sha !== sha)) {
			throw new Problem('Die Prüfung vor dem Hochladen ist fehlgeschlagen. Auf GitHub wurde nichts geändert.')
		}
		const commit = await github.addCommit(`Handy-Sync: ${count(changes.size, 'Änderung', 'Änderungen')}`, tree, state.commit)
		// geht die Antwort verloren, zeigt dieser Vermerk beim nächsten Mal, dass der Stand schon angekommen ist
		state.sending = [...state.sending, { commit, changes: [...changes] }].slice(-5)
		await this.save()
		files.assertActive()
		if (!(await github.advance(this.branch, commit))) return null

		for (const [key, sha] of changes) { if (sha) state.base[key] = sha; else delete state.base[key] }
		state.commit = commit
		state.sending = []
		await this.save()
		await this.rescan()
		return changes.size
	}

	// ---------- Offene Änderungen ----------

	/** Vergleicht alle Dateien mit dem letzten gemeinsamen Stand. */
	async rescan() {
		// auch, was währenddessen umbenannt oder geändert wird: sonst stünde nur die halbe Änderung in der Liste
		for (let attempt = 0; attempt < 5 && (!attempt || this.touched.size); attempt++) {
			const paths = [...this.touched]
			this.touched.clear()
			try { if (attempt) await this.recheck(paths); else this.local = await this.scanLocal() } catch (e) {
				for (const path of paths) this.touched.add(path)
				throw e
			}
		}
		this.updatePending()
	}

	/** Was auf GitHub zu groß oder keine gewöhnliche Datei ist, bleibt auf beiden Seiten unberührt. */
	isIgnored(key) { return this.state.tooBig.some(k => key === k || key.startsWith(k + '/')) }

	/** Offene Änderungen anzeigen, auch wenn es gerade kein Netz gibt. */
	async countOffline() {
		const { ready, writing, copying } = this.state
		if (!ready || Object.keys({ ...writing, ...copying }).length) return // erst nach dem nächsten Holen verlässlich
		await this.exclusive('Zähle …', false, async () => { this.openFiles(); await this.rescan() })
	}

	async scanLocal() {
		const local = await this.files.scan()
		for (const key of local.keys()) if (this.isIgnored(key)) local.delete(key)
		if (!local.size && Object.keys(this.state.base).length) throw new Problem('Der Ordner ist auf diesem Gerät leer. Zur Sicherheit wurde nichts abgeglichen.')
		return local
	}

	/** Prüft nur die Dateien, die sich laut Obsidian gerade geändert haben. */
	async recount() {
		if (this.running || !this.local || !this.files) return
		const paths = [...this.touched]
		this.touched.clear()
		try { await this.recheck(paths) } catch {
			for (const path of paths) this.touched.add(path)
			window.clearTimeout(this.touchTimer)
			if (!this.unloaded) this.touchTimer = window.setTimeout(() => void this.recount(), 20000)
			return
		}
		if (paths.length && !this.running) this.updatePending()
	}

	async recheck(paths) {
		for (const path of paths) {
			const key = this.files.key(path)
			if (key === null || this.files.skips(key) || this.isIgnored(key)) continue
			for (const k of [key, ...[...this.local.keys()].filter(k => k.startsWith(key + '/'))]) {
				const sha = await this.files.shaOrGone(k)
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
		let done = false
		modal.titleEl.setText(title)
		if (text) modal.contentEl.createEl('p', { text })
		if (warning) modal.contentEl.createEl('p', { text: warning, cls: 'handy-sync-warning' })
		if (items.length) {
			const list = modal.contentEl.createDiv({ cls: 'handy-sync-list' })
			for (const { kind, key } of items) {
				const row = list.createDiv()
				row.createSpan({ text: kind, cls: `handy-sync-kind${kind === 'gelöscht' ? ' is-delete' : ''}` })
				row.createSpan({ text: /^\.sortierung\/[^/]+\.json$/.test(key) ? 'Reihenfolge und Icons' : key })
			}
		}
		const bar = modal.contentEl.createDiv({ cls: 'handy-sync-buttons' })
		for (const b of buttons) {
			const el = bar.createEl('button', { text: b.label, cls: b.cta ? 'mod-cta' : b.warning ? 'mod-warning' : '' })
			el.addEventListener('click', () => {
				if (done) return // beim Schließen bleiben die Knöpfe noch kurz antippbar
				done = true
				answer = b.value
				modal.close()
			})
		}
		modal.onClose = () => resolve(answer)
		modal.open()
	})
}

class HandySettingTab extends PluginSettingTab {
	constructor(app, plugin) { super(app, plugin); this.plugin = plugin }

	/** Übernimmt auch, was beim Tippen auf einen Knopf oder beim Schließen noch im Feld steht. */
	async commit() { for (const save of this.commits ?? []) await save() }
	hide() { void this.commit(); super.hide?.() }

	display() {
		const { containerEl, plugin } = this
		const { settings, state } = plugin
		containerEl.empty()
		this.commits = []
		const onCommit = (text, save) => { this.commits.push(save); text.inputEl.addEventListener('change', () => void save()) }

		new Setting(containerEl)
			.setName('Status')
			.setDesc(`${plugin.status} ${plugin.pending.length ? `${count(plugin.pending.length, 'Änderung ist', 'Änderungen sind')} noch nicht hochgeladen.` : ''}`)

		new Setting(containerEl)
			.setName('Repo auf GitHub')
			.setDesc('Zum Beispiel name/notizen')
			.addText(text => {
				text.setPlaceholder('name/repo').setValue(settings.repo)
				onCommit(text, async () => {
					const repo = text.getValue().trim().replace(/^https?:\/\/([^@/]*@)?(www\.)?github\.com\//i, '').replace(/(\.git)?\/?$/, '')
					const ok = !repo || REPO.test(repo)
					text.setValue(ok ? repo : settings.repo) // ein versehentlich eingefügtes Token wird nie gespeichert
					if (ok) await plugin.changeSettings({ repo }); else new Notice('Bitte das Repo als name/repo eingeben.')
				})
			})

		new Setting(containerEl)
			.setName('Zugriffstoken')
			.setDesc(plugin.token ? 'Ist im Schlüsselbund von Obsidian gespeichert. Zum Ersetzen ein neues einfügen.' : 'Fein abgestimmtes Token nur für dieses Repo, mit „Contents: Read and write“.')
			.addText(text => {
				text.inputEl.type = 'password'
				text.setPlaceholder(plugin.token ? '••••••••' : 'github_pat_…')
				onCommit(text, async () => {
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
				if (settings.folder === null) drop.addOption('?', 'Automatisch erkennen')
				drop.addOption('', 'Ganzer Vault')
				for (const c of this.app.vault.getRoot().children) if (c instanceof TFolder) drop.addOption(c.path, c.path)
				drop.setValue(settings.folder ?? '?').onChange(folder => plugin.changeSettings({ folder: folder === '?' ? null : folder }))
			})

		new Setting(containerEl)
			.setName('Beim Öffnen automatisch holen')
			.addToggle(toggle => toggle.setValue(settings.auto).onChange(auto => plugin.changeSettings({ auto })))

		const actions = new Setting(containerEl).setName('Abgleich')
		const button = (label, job, cta) => actions.addButton(b => {
			b.setButtonText(label).onClick(async () => { b.setDisabled(true); await this.commit(); await job(); this.display() })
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
module.exports.logic = { compare, splitDeletes, gitSha, isSkipped, isPrefix, GitHub, Files, TIMEOUT }
