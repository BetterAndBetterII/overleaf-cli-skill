#!/usr/bin/env node
'use strict'

const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const process = require('node:process')
const { Blob } = require('node:buffer')
const WebSocket = require('ws')
const socketIoClient = require('socket.io-client')
const DiffMatchPatch = require('diff-match-patch')

const socketParser = socketIoClient.parser
const DEFAULT_BASE_URL = 'https://www.overleaf.com/'
const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

class CliError extends Error {
  constructor(message, code = 1, details) {
    super(message)
    this.name = 'CliError'
    this.code = code
    this.details = details
  }
}

function parseArgv(argv) {
  const options = Object.create(null)
  const positionals = []
  const booleanOptions = new Set([
    'yes', 'pretty', 'draft', 'stop-on-first-error', 'force', 'recursive',
    'include-resolved', 'stdin', 'create', 'overwrite', 'raw', 'help',
    'dry-run', 'roots-only', 'allow-unresolved', 'prune-commented',
  ])
  // A repeated repeatable option becomes an array; a single use stays a string.
  const repeatableOptions = new Set(['root', 'only'])
  const assign = (key, raw) => {
    if (repeatableOptions.has(key) && options[key] !== undefined) {
      options[key] = [].concat(options[key], raw)
    } else {
      options[key] = raw
    }
  }

  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index]
    if (value === '--') {
      positionals.push(...argv.slice(index + 1))
      break
    }
    if (!value.startsWith('--')) {
      positionals.push(value)
      continue
    }
    const equals = value.indexOf('=')
    const key = value.slice(2, equals === -1 ? undefined : equals)
    if (!key) throw new CliError('Empty option name.')
    if (equals !== -1) {
      assign(key, value.slice(equals + 1))
    } else if (booleanOptions.has(key)) {
      options[key] = true
    } else {
      const next = argv[index + 1]
      if (next === undefined || next.startsWith('--')) {
        throw new CliError(`Option --${key} requires a value.`)
      }
      assign(key, next)
      index += 1
    }
  }
  return { options, positionals }
}

function optionList(options, key) {
  const raw = options[key]
  if (raw === undefined) return []
  return [].concat(raw).map(item => parseNonEmpty(item, `--${key}`))
}

function parseNonEmpty(raw, label) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new CliError(`${label} must be a non-empty string.`)
  }
  return raw.trim()
}

function parseObjectId(raw, label) {
  const value = parseNonEmpty(raw, label)
  if (!/^[a-f0-9]{24}$/i.test(value)) {
    throw new CliError(`${label} must be a 24-character hexadecimal ID.`)
  }
  return value
}

function parseEntityId(raw, label) {
  const value = parseNonEmpty(raw, label)
  if (!/^[A-Za-z0-9_-]{6,128}$/.test(value)) {
    throw new CliError(`${label} contains invalid characters.`)
  }
  return value
}

function parseInteger(raw, label, minimum = 0) {
  if (raw === undefined || !/^-?\d+$/.test(String(raw))) {
    throw new CliError(`${label} must be an integer.`)
  }
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new CliError(`${label} must be at least ${minimum}.`)
  }
  return value
}

function parseReplacementText(raw) {
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new CliError('replacement text must not be empty.')
  }
  return raw
}

function parseProjectPath(raw) {
  const value = parseNonEmpty(raw, 'path').replaceAll('\\', '/')
  if (value.split('/').includes('..')) {
    throw new CliError('path must not contain parent-directory segments.')
  }
  const normalized = path.posix.normalize(`/${value}`).slice(1)
  if (!normalized || normalized === '.' || normalized.startsWith('../') || value.includes('\0')) {
    throw new CliError('path must identify an entity inside the project.')
  }
  return normalized
}

function parseJsonObject(raw, label) {
  const source = parseNonEmpty(raw, label)
  let value
  try {
    value = JSON.parse(source)
  } catch (error) {
    throw new CliError(`${label} is not valid JSON: ${error.message}`)
  }
  if (!value || Array.isArray(value) || typeof value !== 'object') {
    throw new CliError(`${label} must be a JSON object.`)
  }
  return value
}

function requireYes(options, action) {
  if (options.yes !== true) {
    throw new CliError(`${action} requires --yes.`)
  }
}

function readInput(options) {
  const sources = ['content', 'from', 'stdin'].filter(key => options[key] !== undefined)
  if (sources.length > 1) {
    throw new CliError('Use exactly one of --content, --from, or --stdin.')
  }
  if (options.content !== undefined) return String(options.content)
  if (options.from !== undefined) return fs.readFileSync(parseNonEmpty(options.from, '--from'), 'utf8')
  if (options.stdin === true || !process.stdin.isTTY) return fs.readFileSync(0, 'utf8')
  throw new CliError('Content is required via --content, --from, or --stdin.')
}

function readBinaryInput(options) {
  if (options.from !== undefined) return fs.readFileSync(parseNonEmpty(options.from, '--from'))
  if (options.stdin === true || !process.stdin.isTTY) return fs.readFileSync(0)
  throw new CliError('Binary content is required via --from or --stdin.')
}

function normalizeBaseUrl(raw) {
  const url = new URL(raw || DEFAULT_BASE_URL)
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new CliError('base URL must use http or https.')
  }
  url.pathname = url.pathname.replace(/\/*$/, '/')
  url.search = ''
  url.hash = ''
  return url.toString()
}

function parseSession(options) {
  let raw
  if (options['session-file'] !== undefined) {
    raw = fs.readFileSync(parseNonEmpty(options['session-file'], '--session-file'), 'utf8').trim()
  } else if (process.env.OVERLEAF_COOKIE) {
    raw = process.env.OVERLEAF_COOKIE.trim()
  } else if (process.env.OVERLEAF_SESSION2) {
    raw = process.env.OVERLEAF_SESSION2.trim()
  }
  if (!raw) {
    throw new CliError('Set OVERLEAF_SESSION2, OVERLEAF_COOKIE, or --session-file.')
  }
  if (raw.includes('=')) return raw
  const cookieName = options['cookie-name'] || 'overleaf_session2'
  return `${parseNonEmpty(cookieName, '--cookie-name')}=${raw}`
}

function mergeSetCookies(cookie, headers) {
  const cookies = new Map()
  for (const item of cookie.split(/;\s*/).filter(Boolean)) {
    const separator = item.indexOf('=')
    if (separator > 0) cookies.set(item.slice(0, separator), item.slice(separator + 1))
  }
  for (const item of headers.getSetCookie?.() || []) {
    const pair = item.split(';', 1)[0]
    const separator = pair.indexOf('=')
    if (separator > 0) cookies.set(pair.slice(0, separator), pair.slice(separator + 1))
  }
  return [...cookies].map(([key, value]) => `${key}=${value}`).join('; ')
}

function parseMeta(html, name) {
  const tags = html.match(/<meta\b[^>]*>/gi) || []
  for (const tag of tags) {
    const attributes = new Map()
    for (const match of tag.matchAll(/([:\w-]+)\s*=\s*(["'])(.*?)\2/g)) {
      attributes.set(match[1].toLowerCase(), match[3])
    }
    if (attributes.get('name') === name) return attributes.get('content') || ''
  }
  return undefined
}

async function sleep(milliseconds) {
  await new Promise(resolve => setTimeout(resolve, milliseconds))
}

class OverleafClient {
  constructor(baseUrl, cookie) {
    this.baseUrl = baseUrl
    this.origin = new URL(baseUrl).origin
    this.cookie = cookie
    this.identity = undefined
  }

  async fetchWithRetry(url, init = {}) {
    let lastError
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const response = await fetch(url, init)
        this.cookie = mergeSetCookies(this.cookie, response.headers)
        if ((response.status === 429 || response.status >= 500) && attempt < 2) {
          await response.arrayBuffer().catch(() => undefined)
          await sleep(500 * (2 ** attempt))
          continue
        }
        return response
      } catch (error) {
        lastError = error
        if (attempt < 2) await sleep(500 * (2 ** attempt))
      }
    }
    throw new CliError(`Network request failed: ${lastError?.message || 'unknown error'}`)
  }

  async bootstrap() {
    const response = await this.fetchWithRetry(new URL('project', this.baseUrl), {
      headers: { Cookie: this.cookie },
      redirect: 'manual',
    })
    const html = await response.text()
    if (response.status !== 200) {
      throw new CliError(`Session authentication failed with HTTP ${response.status}.`, 2)
    }
    const userId = parseMeta(html, 'ol-user_id')
    const csrfToken = parseMeta(html, 'ol-csrfToken')
    const userEmail = parseMeta(html, 'ol-usersEmail') || ''
    if (!userId || !csrfToken) {
      throw new CliError('Session is not authenticated or the Overleaf page format changed.', 2)
    }
    this.identity = { userId, userEmail, csrfToken }
    return this.identity
  }

  async request(method, route, { body, raw = false, headers = {} } = {}) {
    if (!this.identity) await this.bootstrap()
    const requestHeaders = { Cookie: this.cookie, ...headers }
    let requestBody
    if (body instanceof FormData || typeof body === 'string' || Buffer.isBuffer(body)) {
      requestBody = body
    } else if (body !== undefined) {
      requestHeaders['Content-Type'] = 'application/json'
      requestBody = JSON.stringify({ _csrf: this.identity.csrfToken, ...body })
    }
    if (MUTATING_METHODS.has(method)) requestHeaders['X-Csrf-Token'] = this.identity.csrfToken

    const response = await this.fetchWithRetry(new URL(route.replace(/^\//, ''), this.baseUrl), {
      method,
      headers: requestHeaders,
      body: requestBody,
      redirect: 'manual',
    })
    if (![200, 201, 204].includes(response.status)) {
      const text = await response.text()
      throw new CliError(`Overleaf ${method} ${route} failed with HTTP ${response.status}.`, 1, text.slice(0, 2000))
    }
    if (raw) return Buffer.from(await response.arrayBuffer())
    if (response.status === 204) return null
    const text = await response.text()
    if (!text) return null
    const contentType = response.headers.get('content-type') || ''
    if (contentType.includes('json') || /^[\[{]/.test(text.trim())) {
      try {
        return JSON.parse(text)
      } catch (error) {
        throw new CliError(`Overleaf returned invalid JSON: ${error.message}`)
      }
    }
    return text
  }

  get(route, options) { return this.request('GET', route, options) }
  post(route, body, options = {}) { return this.request('POST', route, { ...options, body }) }
  delete(route, options) { return this.request('DELETE', route, options) }

  async projects() {
    const data = await this.get('user/projects')
    if (!data || !Array.isArray(data.projects)) throw new CliError('Unexpected project list response.')
    return data.projects.map(project => ({ ...project, id: project._id || project.id }))
  }

  async resolveProject(selector) {
    const value = parseNonEmpty(selector, 'project')
    if (/^[a-f0-9]{24}$/i.test(value)) return value
    const matches = (await this.projects()).filter(project => project.name === value)
    if (matches.length === 0) throw new CliError(`No project has the exact name: ${value}`)
    if (matches.length > 1) throw new CliError(`Multiple projects have the exact name: ${value}; use an ID.`)
    return matches[0].id
  }
}

class SocketIo0Client {
  constructor(client, projectId) {
    this.client = client
    this.projectId = projectId
    this.ws = undefined
    this.nextAckId = 1
    this.pending = new Map()
    this.listeners = new Map()
    this.project = undefined
    this.otUpdateError = undefined
  }

  on(name, listener) {
    const items = this.listeners.get(name) || []
    items.push(listener)
    this.listeners.set(name, items)
  }

  dispatch(name, args) {
    for (const listener of this.listeners.get(name) || []) listener(...args)
  }

  async connect() {
    const scriptResponse = await this.client.fetchWithRetry(new URL('socket.io/socket.io.js', this.client.baseUrl), {
      headers: { Cookie: this.client.cookie },
      redirect: 'manual',
    })
    await scriptResponse.arrayBuffer()

    const query = `projectId=${encodeURIComponent(this.projectId)}&t=${Date.now()}`
    const handshake = await this.client.fetchWithRetry(new URL(`socket.io/1/?${query}`, this.client.baseUrl), {
      headers: { Cookie: this.client.cookie, Origin: this.client.origin },
      redirect: 'manual',
    })
    const handshakeText = await handshake.text()
    if (handshake.status !== 200 || !/^[^:]+:\d+:\d+:/.test(handshakeText)) {
      throw new CliError(`Socket.IO handshake failed with HTTP ${handshake.status}.`)
    }
    const sessionId = handshakeText.split(':', 1)[0]
    const socketUrl = new URL(this.client.baseUrl)
    socketUrl.protocol = socketUrl.protocol === 'https:' ? 'wss:' : 'ws:'
    socketUrl.pathname = `/socket.io/1/websocket/${sessionId}`
    socketUrl.search = `?projectId=${encodeURIComponent(this.projectId)}`

    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new CliError('Socket.IO connection timed out.')), 12000)
      let joined = false
      this.ws = new WebSocket(socketUrl, {
        headers: { Cookie: this.client.cookie, Origin: this.client.origin },
      })
      this.ws.on('error', error => {
        clearTimeout(timeout)
        reject(new CliError(`Socket.IO connection failed: ${error.message}`))
      })
      this.ws.on('message', data => {
        for (const packet of socketParser.decodePayload(data.toString())) this.handlePacket(packet)
      })
      this.on('joinProjectResponse', response => {
        if (joined) return
        joined = true
        this.project = response.project
        clearTimeout(timeout)
        resolve()
      })
      this.on('__connected', () => {
        setTimeout(async () => {
          if (joined) return
          try {
            const result = await this.emitAck('joinProject', [{ project_id: this.projectId }], 6000)
            this.project = result[0]
            joined = true
            clearTimeout(timeout)
            resolve()
          } catch (error) {
            clearTimeout(timeout)
            reject(error)
          }
        }, 1200)
      })
    })
    if (!this.project || !Array.isArray(this.project.rootFolder)) {
      throw new CliError('Socket.IO returned an invalid project record.')
    }
    return this.project
  }

  handlePacket(packet) {
    if (packet.type === 'heartbeat') {
      this.ws?.send(socketParser.encodePacket({ type: 'heartbeat' }))
      return
    }
    if (packet.type === 'connect') {
      this.dispatch('__connected', [])
      return
    }
    if (packet.type === 'ack') {
      const pending = this.pending.get(packet.ackId)
      if (pending) {
        this.pending.delete(packet.ackId)
        pending.resolve(packet.args || [])
      }
      return
    }
    if (packet.type === 'event') {
      if (packet.name === 'otUpdateError') {
        const [reason, details] = packet.args || []
        this.otUpdateError = new CliError(
          `Socket.IO OT update failed: ${typeof reason === 'string' ? reason : details?.error || 'unknown error'}`,
          1,
          details
        )
        for (const pending of this.pending.values()) pending.reject(this.otUpdateError)
        this.pending.clear()
      }
      this.dispatch(packet.name, packet.args || [])
      return
    }
    if (packet.type === 'error') {
      for (const pending of this.pending.values()) pending.reject(new CliError(`Socket.IO error: ${packet.reason || 'unknown'}`))
      this.pending.clear()
    }
  }

  async emitAck(name, args, timeoutMilliseconds = 8000) {
    if (this.otUpdateError) throw this.otUpdateError
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) throw new CliError('Socket.IO is not connected.')
    const id = String(this.nextAckId++)
    const result = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        if (this.pending.delete(id)) reject(new CliError(`Socket.IO ${name} timed out.`))
      }, timeoutMilliseconds)
      this.pending.set(id, {
        resolve: value => { clearTimeout(timeout); resolve(value) },
        reject: error => { clearTimeout(timeout); reject(error) },
      })
      this.ws.send(socketParser.encodePacket({ type: 'event', name, args, id, ack: 'data' }))
    })
    const [error, ...values] = result
    if (error) throw new CliError(`Socket.IO ${name} failed: ${typeof error === 'string' ? error : JSON.stringify(error)}`)
    return values
  }

  async joinDoc(docId) {
    const values = await this.emitAck('joinDoc', [docId, { encodeRanges: true, supportsHistoryOT: true }])
    const [encodedLines, version, updates, ranges, otType = 'sharejs-text-ot'] = values
    if (!Array.isArray(encodedLines) || !Number.isInteger(version)) throw new CliError('Invalid joinDoc response.')
    const lines = encodedLines.map(line => Buffer.from(line, 'latin1').toString('utf8'))
    return { lines, content: lines.join('\n'), version, updates: updates || [], ranges: ranges || {}, otType }
  }

  async applyOtUpdate(docId, update) {
    await this.emitAck('applyOtUpdate', [docId, update])
  }

  async leaveDoc(docId) {
    await this.emitAck('leaveDoc', [docId]).catch(() => undefined)
  }

  close() {
    for (const pending of this.pending.values()) pending.reject(new CliError('Socket.IO connection closed.'))
    this.pending.clear()
    this.ws?.close()
  }
}

function flattenProject(project) {
  const entities = []
  const root = project.rootFolder[0]
  const walk = (folder, parentPath) => {
    for (const child of folder.folders || []) {
      const entityPath = parentPath ? `${parentPath}/${child.name}` : child.name
      entities.push({ id: child._id, name: child.name, path: entityPath, type: 'folder', parentId: folder._id })
      walk(child, entityPath)
    }
    for (const doc of folder.docs || []) {
      const entityPath = parentPath ? `${parentPath}/${doc.name}` : doc.name
      entities.push({ id: doc._id, name: doc.name, path: entityPath, type: 'doc', parentId: folder._id })
    }
    for (const file of folder.fileRefs || []) {
      const entityPath = parentPath ? `${parentPath}/${file.name}` : file.name
      entities.push({ id: file._id, name: file.name, path: entityPath, type: 'file', parentId: folder._id, linkedFileData: file.linkedFileData })
    }
  }
  walk(root, '')
  return { rootId: root._id, entities }
}

function findEntity(tree, rawPath, expectedTypes) {
  const projectPath = parseProjectPath(rawPath)
  const entity = tree.entities.find(item => item.path === projectPath)
  if (!entity) throw new CliError(`Project path does not exist: ${projectPath}`)
  if (expectedTypes && !expectedTypes.includes(entity.type)) {
    throw new CliError(`${projectPath} is ${entity.type}, expected ${expectedTypes.join(' or ')}.`)
  }
  return entity
}

function findFolder(tree, rawPath) {
  if (rawPath === undefined || rawPath === '' || rawPath === '/') return { id: tree.rootId, path: '', type: 'folder' }
  return findEntity(tree, rawPath, ['folder'])
}

function buildTextPlan(before, after) {
  const dmp = new DiffMatchPatch()
  const diffs = dmp.diff_main(before, after)
  let currentPosition = 0
  let originalPosition = 0
  const operations = []
  const edits = []
  for (const [kind, text] of diffs) {
    if (kind === DiffMatchPatch.DIFF_EQUAL) {
      currentPosition += text.length
      originalPosition += text.length
    } else if (kind === DiffMatchPatch.DIFF_DELETE) {
      operations.push({ p: currentPosition, d: text })
      edits.push({ kind: 'delete', start: originalPosition, end: originalPosition + text.length })
      originalPosition += text.length
    } else if (kind === DiffMatchPatch.DIFF_INSERT) {
      operations.push({ p: currentPosition, i: text })
      edits.push({ kind: 'insert', position: originalPosition })
      currentPosition += text.length
    }
  }
  return { operations, edits }
}

function buildTextOperations(before, after) {
  return buildTextPlan(before, after).operations
}

function parseAttachedCommentRanges(content, rawRanges) {
  const comments = rawRanges?.comments
  if (comments === undefined) return []
  if (!Array.isArray(comments)) throw new CliError('Document comment ranges are not an array.')
  const threadIds = new Set()
  return comments.map((range, index) => {
    if (!range || typeof range !== 'object' || !range.op || typeof range.op !== 'object') {
      throw new CliError(`Comment range ${index} has an invalid shape.`)
    }
    const threadId = parseEntityId(range.op.t, `comment range ${index} thread ID`)
    if (threadIds.has(threadId)) throw new CliError(`Comment thread ${threadId} is attached more than once.`)
    threadIds.add(threadId)
    const start = parseInteger(range.op.p, `comment range ${index} position`)
    if (typeof range.op.c !== 'string') throw new CliError(`Comment range ${index} quoted text is invalid.`)
    const end = start + range.op.c.length
    if (end > content.length || content.slice(start, end) !== range.op.c) {
      throw new CliError(`Comment range ${threadId} does not match the current document text.`)
    }
    return {
      threadId,
      start,
      end,
      quotedText: range.op.c,
      resolved: Boolean(range.resolved),
    }
  })
}

function findCommentRangeConflicts(edits, commentRanges) {
  const conflicts = []
  for (const range of commentRanges) {
    for (const edit of edits) {
      const overlaps = edit.kind === 'delete'
        ? (range.start === range.end
            ? edit.start <= range.start && edit.end >= range.end
            : edit.start < range.end && edit.end > range.start)
        : edit.position > range.start && edit.position < range.end
      if (overlaps) {
        conflicts.push({
          threadId: range.threadId,
          quotedText: range.quotedText,
          range: { start: range.start, end: range.end },
          edit,
        })
        break
      }
    }
  }
  return conflicts
}

function verifyAttachedComments(before, after) {
  const afterByThread = new Map()
  for (const range of after) {
    if (afterByThread.has(range.threadId)) {
      throw new CliError(`Comment thread ${range.threadId} is attached more than once after the write.`)
    }
    afterByThread.set(range.threadId, range)
  }
  for (const expected of before) {
    const actual = afterByThread.get(expected.threadId)
    if (!actual) throw new CliError(`Comment thread ${expected.threadId} disappeared after the write.`)
    if (actual.quotedText !== expected.quotedText) {
      throw new CliError(`Comment thread ${expected.threadId} changed its quoted text after the write.`)
    }
    if (actual.resolved !== expected.resolved) {
      throw new CliError(`Comment thread ${expected.threadId} changed resolved state after the write.`)
    }
  }
}

function parseThreadSnapshot(rawThreads, threadId) {
  if (!rawThreads || Array.isArray(rawThreads) || typeof rawThreads !== 'object') {
    throw new CliError('Unexpected comment threads response.')
  }
  const thread = rawThreads[threadId]
  if (!thread || typeof thread !== 'object' || !Array.isArray(thread.messages)) {
    throw new CliError(`Comment thread does not exist: ${threadId}`)
  }
  return {
    resolved: Boolean(thread.resolved),
    messages: thread.messages.map((message, index) => {
      if (!message || typeof message !== 'object') throw new CliError(`Comment message ${index} has an invalid shape.`)
      if (typeof message.content !== 'string') throw new CliError(`Comment message ${index} content is invalid.`)
      return {
        id: parseEntityId(message.id, `comment message ${index} ID`),
        content: message.content,
        userId: parseEntityId(message.user_id, `comment message ${index} user ID`),
      }
    }),
  }
}

function parseLatestHistoryVersion(rawUpdates) {
  if (!rawUpdates || Array.isArray(rawUpdates) || typeof rawUpdates !== 'object' || !Array.isArray(rawUpdates.updates)) {
    throw new CliError('Unexpected history updates response.')
  }
  if (rawUpdates.updates.length === 0) throw new CliError('History has no version to checkpoint.')
  const versions = rawUpdates.updates.map((update, index) => {
    if (!update || typeof update !== 'object') throw new CliError(`History update ${index} has an invalid shape.`)
    return parseInteger(update.toV, `history update ${index} toV`)
  })
  if (versions.some(version => version > versions[0])) {
    throw new CliError('History updates are not ordered newest first.')
  }
  return versions[0]
}

async function currentHistoryVersion(client, projectId) {
  await client.post(`project/${projectId}/flush`, {})
  const updates = await client.get(`project/${projectId}/updates?min_count=1`)
  return parseLatestHistoryVersion(updates)
}

async function createHistoryCheckpoint(client, projectId, comment) {
  const version = await currentHistoryVersion(client, projectId)
  const label = await client.post(`project/${projectId}/labels`, {
    comment: parseNonEmpty(comment, 'checkpoint comment'),
    version,
  })
  return { version, label }
}

async function requireHistoryHead(client, projectId, expectedVersion) {
  const actualVersion = await currentHistoryVersion(client, projectId)
  if (actualVersion !== expectedVersion) {
    throw new CliError(
      'Project history advanced after the rollback checkpoint; refusing a restore without compare-and-swap protection.',
      1,
      { expectedVersion, actualVersion }
    )
  }
  return actualVersion
}

function buildDocumentHash(content) {
  return crypto.createHash('sha1').update(`blob ${content.length}\0${content}`).digest('hex')
}

function buildCommentReplacementUpdate(docId, version, before, target, replacement) {
  const content = before.slice(0, target.start) + replacement + before.slice(target.end)
  return {
    content,
    update: {
      doc: docId,
      v: version,
      hash: buildDocumentHash(content),
      op: [
        { p: target.start, d: target.quotedText },
        { p: target.start, i: replacement },
        { p: target.start, c: replacement, t: target.threadId },
      ],
    },
  }
}

function shellQuote(raw) {
  return `'${String(raw).replaceAll("'", "'\\''")}'`
}

function rollbackFileDescriptor(projectId, projectPath, version) {
  return {
    action: 'revert-file',
    projectId,
    path: projectPath,
    version,
    command: `overleaf history revert-file ${shellQuote(projectId)} ${shellQuote(projectPath)} --version ${version} --yes`,
  }
}

function rollbackProjectDescriptor(projectId, version) {
  return {
    action: 'revert-project',
    projectId,
    version,
    command: `overleaf history revert-project ${shellQuote(projectId)} --version ${version} --yes`,
  }
}

function parseCompileArtifactPlan(compile, artifactPath) {
  if (!compile || Array.isArray(compile) || typeof compile !== 'object') {
    throw new CliError('Unexpected compile response.')
  }
  if (compile.status !== 'success') {
    throw new CliError(`Compile status is ${String(compile.status)}; ${artifactPath} is unavailable.`)
  }
  if (!Array.isArray(compile.outputFiles)) throw new CliError('Compile outputFiles is not an array.')
  const outputFiles = compile.outputFiles.map((file, index) => {
    if (!file || typeof file !== 'object' || typeof file.path !== 'string' || typeof file.url !== 'string') {
      throw new CliError(`Compile output file ${index} has an invalid shape.`)
    }
    return file
  })
  const matches = outputFiles.filter(file => file.path === artifactPath)
  if (matches.length !== 1) {
    throw new CliError(`Expected one ${artifactPath} compile artifact; found ${matches.length}.`)
  }
  const artifactUrl = parseNonEmpty(matches[0].url, `${artifactPath} artifact URL`)
  if (/^https?:/i.test(artifactUrl) || artifactUrl.startsWith('//')) {
    throw new CliError(`${artifactPath} artifact URL must be relative.`)
  }

  const hasDownloadDomain = compile.pdfDownloadDomain !== undefined
  const hasClsiServerId = compile.clsiServerId !== undefined
  if (hasDownloadDomain !== hasClsiServerId) {
    throw new CliError('Compile response must provide both pdfDownloadDomain and clsiServerId for CDN downloads.')
  }
  if (!hasDownloadDomain) {
    return { mode: 'web', route: artifactUrl.replace(/^\/+/, ''), artifactPath }
  }

  let downloadDomain
  try {
    downloadDomain = new URL(parseNonEmpty(compile.pdfDownloadDomain, 'pdfDownloadDomain'))
  } catch (error) {
    throw new CliError(`pdfDownloadDomain is not a valid URL: ${error.message}`)
  }
  if (!['http:', 'https:'].includes(downloadDomain.protocol)) {
    throw new CliError('pdfDownloadDomain must use http or https.')
  }
  if (downloadDomain.username || downloadDomain.password || downloadDomain.search || downloadDomain.hash) {
    throw new CliError('pdfDownloadDomain must not contain credentials, query parameters, or a fragment.')
  }
  const compileGroup = compile.compileGroup === undefined
    ? 'standard'
    : parseNonEmpty(compile.compileGroup, 'compileGroup')
  const clsiServerId = parseNonEmpty(compile.clsiServerId, 'clsiServerId')
  const absoluteUrl = new URL(
    `${downloadDomain.toString().replace(/\/+$/, '')}/${artifactUrl.replace(/^\/+/, '')}`
  )
  absoluteUrl.searchParams.set('compileGroup', compileGroup)
  absoluteUrl.searchParams.set('clsiserverid', clsiServerId)
  absoluteUrl.searchParams.set('enable_pdf_caching', 'true')
  return { mode: 'cdn', url: absoluteUrl.toString(), artifactPath }
}

async function downloadCompileArtifact(client, compile, artifactPath, outputPath) {
  const target = parseNonEmpty(outputPath, '--output')
  const plan = parseCompileArtifactPlan(compile, artifactPath)
  let content
  if (plan.mode === 'cdn') {
    const response = await client.fetchWithRetry(plan.url, { redirect: 'manual' })
    if (![200, 206].includes(response.status)) {
      const details = (await response.text()).slice(0, 2000)
      throw new CliError(`Compile artifact download failed with HTTP ${response.status}.`, 1, details)
    }
    content = Buffer.from(await response.arrayBuffer())
  } else {
    content = await client.get(plan.route, { raw: true })
  }
  const written = writeFileOutput(content, { output: target })
  return { artifact: artifactPath, ...written }
}

function buildCompileRequest(options) {
  const body = {
    check: 'silent',
    draft: options.draft === true,
    incrementalCompilesEnabled: true,
    stopOnFirstError: options['stop-on-first-error'] === true,
  }
  // overleaf.com rejects `rootResourcePath: null`; omit it so the project's main document is used.
  if (Array.isArray(options.root)) throw new CliError('compile accepts a single --root.')
  if (options.root !== undefined) body.rootResourcePath = parseProjectPath(options.root)
  return body
}

async function runCompile(client, projectId, options) {
  return client.post(`project/${projectId}/compile?auto_compile=true`, buildCompileRequest(options))
}

function objectId() {
  const timestamp = Math.floor(Date.now() / 1000).toString(16).padStart(8, '0')
  return `${timestamp}${crypto.randomBytes(8).toString('hex')}`
}

function parseCommentRange(content, options) {
  if (options.quote !== undefined) {
    if (options.start !== undefined || options.end !== undefined) {
      throw new CliError('Use --quote or --start/--end, not both.')
    }
    const quote = parseNonEmpty(options.quote, '--quote')
    const positions = []
    let cursor = 0
    while (cursor <= content.length) {
      const found = content.indexOf(quote, cursor)
      if (found === -1) break
      positions.push(found)
      cursor = found + Math.max(quote.length, 1)
    }
    if (positions.length === 0) throw new CliError('--quote was not found in the document.')
    let index = 0
    if (positions.length > 1) {
      if (options.occurrence === undefined) {
        throw new CliError(`--quote occurs ${positions.length} times; provide a 1-based --occurrence.`)
      }
      index = parseInteger(options.occurrence, '--occurrence', 1) - 1
      if (index >= positions.length) throw new CliError(`--occurrence exceeds the ${positions.length} exact matches.`)
    } else if (options.occurrence !== undefined && parseInteger(options.occurrence, '--occurrence', 1) !== 1) {
      throw new CliError('--occurrence must be 1 when --quote has one exact match.')
    }
    const start = positions[index]
    return { start, end: start + quote.length, quotedText: quote }
  }
  const start = parseInteger(options.start, '--start')
  const end = parseInteger(options.end, '--end')
  if (end <= start) throw new CliError('--end must be greater than --start.')
  if (end > content.length) throw new CliError('--end exceeds the document length.')
  return { start, end, quotedText: content.slice(start, end) }
}

async function withProjectSocket(client, projectId, action) {
  const socket = new SocketIo0Client(client, projectId)
  try {
    const project = await socket.connect()
    return await action(socket, project, flattenProject(project))
  } finally {
    socket.close()
  }
}

async function withPostCheckpointSocket(client, projectId, staleSocket, action, socketFactory) {
  staleSocket.close()
  const socket = socketFactory
    ? socketFactory(client, projectId)
    : new SocketIo0Client(client, projectId)
  try {
    await socket.connect()
    return await action(socket)
  } finally {
    socket.close()
  }
}

function verifyDocumentSnapshot(before, after, expectedRanges) {
  if (after.content !== before.content) {
    throw new CliError('Document changed while creating the history checkpoint; rerun the edit on the latest content.')
  }
  if (after.otType !== before.otType) {
    throw new CliError(`Document OT type changed from ${before.otType} to ${after.otType}.`)
  }
  const actualRanges = parseAttachedCommentRanges(after.content, after.ranges)
  verifyAttachedComments(expectedRanges, actualRanges)
  return actualRanges
}

async function resolveCommentDocument(client, projectId, threadId, explicitDocId) {
  if (explicitDocId) return parseObjectId(explicitDocId, '--doc-id')
  const ranges = await client.get(`project/${projectId}/ranges`)
  if (!Array.isArray(ranges)) throw new CliError('Unexpected ranges response.')
  const matches = ranges.filter(item => (item.ranges?.comments || []).some(comment => comment.op?.t === threadId))
  if (matches.length === 0) throw new CliError('Comment thread is not attached to a document; provide --doc-id.')
  if (matches.length > 1) throw new CliError('Comment thread is attached to multiple documents; provide --doc-id.')
  return parseObjectId(matches[0].id, 'comment document ID')
}

function writeOutput(value, options) {
  if (Buffer.isBuffer(value)) {
    process.stdout.write(value)
    return
  }
  if (typeof value === 'string' && options.raw === true) {
    process.stdout.write(value)
    return
  }
  const spacing = options.pretty === true ? 2 : 0
  process.stdout.write(`${JSON.stringify(value, null, spacing)}\n`)
}

function writeFileOutput(content, options) {
  if (options.output) {
    const target = parseNonEmpty(options.output, '--output')
    fs.writeFileSync(target, content)
    return { output: path.resolve(target), bytes: Buffer.byteLength(content) }
  }
  return content
}

async function commandAuth(client, action) {
  if (action !== 'check') throw new CliError('Usage: overleaf auth check')
  const identity = await client.bootstrap()
  return { authenticated: true, baseUrl: client.baseUrl, userId: identity.userId, userEmail: identity.userEmail }
}

async function commandProject(client, action, args, options) {
  if (action === 'list') {
    return { projects: await client.projects() }
  }
  if (action === 'create') {
    const name = parseNonEmpty(args[0] || options.name, 'project name')
    const template = options.template || 'none'
    if (!['none', 'example'].includes(template)) throw new CliError('--template must be none or example.')
    const result = await client.post('project/new', { projectName: name, template })
    return { projectId: result.project_id, name }
  }
  const projectId = await client.resolveProject(args[0] || options.project)
  if (action === 'get') {
    const project = (await client.projects()).find(item => item.id === projectId)
    return { project }
  }
  if (action === 'clone') {
    const name = parseNonEmpty(args[1] || options.name, 'new project name')
    const result = await client.post(`project/${projectId}/clone`, { projectName: name })
    return { projectId: result.project_id, name }
  }
  if (action === 'rename') {
    const name = parseNonEmpty(args[1] || options.name, 'new project name')
    await client.post(`project/${projectId}/rename`, { newProjectName: name })
    return { projectId, name }
  }
  if (action === 'archive') {
    await client.post(`project/${projectId}/archive`, {})
    return { projectId, archived: true }
  }
  if (action === 'unarchive') {
    await client.delete(`project/${projectId}/archive`)
    return { projectId, archived: false }
  }
  if (action === 'trash') {
    requireYes(options, 'Trashing a project')
    await client.post(`project/${projectId}/trash`, {})
    return { projectId, trashed: true }
  }
  if (action === 'restore') {
    await client.delete(`project/${projectId}/trash`)
    return { projectId, trashed: false }
  }
  if (action === 'delete') {
    requireYes(options, 'Permanently deleting a project')
    await client.delete(`project/${projectId}`)
    return { projectId, deleted: true }
  }
  if (action === 'download') {
    const content = await client.get(`project/${projectId}/download/zip`, { raw: true })
    return writeFileOutput(content, options)
  }
  throw new CliError('Unknown project action.')
}

// ---------------------------------------------------------------------------
// Rename, delete, and prune
//
// The web editor's rename/move/delete routes require the same permission as
// editing content (owner or "Can edit" collaborator), so these helpers work for
// collaborators too. Every helper re-reads the project tree after mutating it
// and reports what Overleaf actually did.

function readProjectTree(client, projectId, socketFactory, attempts = 3, delayMs = 1500) {
  return readProjectSettingsWithRetry(client, projectId, socketFactory, attempts, delayMs)
    .then(({ project }) => ({ project, tree: flattenProject(project) }))
}

function parentPathOf(projectPath) {
  const parent = path.posix.dirname(projectPath)
  return parent === '.' ? '' : parent
}

function joinProjectPath(parent, name) {
  return parent ? `${parent}/${name}` : name
}

function parseEntityName(raw) {
  const name = parseNonEmpty(raw, 'new name')
  if (name === '.' || name === '..' || /[/\\*\u0000-\u001f]/.test(name)) {
    throw new CliError(`Invalid file or folder name: ${name}`)
  }
  return name
}

function restoreDescriptors(projectId, paths, version) {
  return paths.map(projectPath => rollbackFileDescriptor(projectId, projectPath, version))
}

// `rawTarget` may be a bare name or a path in the same folder.
async function renameProjectEntity(client, projectId, rawPath, rawTarget, options = {}, socketFactory) {
  const { tree } = await readProjectTree(client, projectId, socketFactory)
  const entity = findEntity(tree, rawPath)
  const parent = parentPathOf(entity.path)
  const targetText = parseNonEmpty(rawTarget, 'new name')
  let name
  if (targetText.includes('/')) {
    const targetPath = parseProjectPath(targetText)
    if (parentPathOf(targetPath) !== parent) {
      throw new CliError(
        `Rename keeps ${entity.path} in ${parent || 'the project root'}; use \`file move\` to change folders.`
      )
    }
    name = parseEntityName(path.posix.basename(targetPath))
  } else {
    name = parseEntityName(targetText)
  }
  const newPath = joinProjectPath(parent, name)
  const base = { projectId, entityId: entity.id, entityType: entity.type, oldPath: entity.path, path: newPath }
  if (name === entity.name) return { ...base, changed: false }
  if (tree.entities.some(item => item.path === newPath)) {
    throw new CliError(`Rename target already exists: ${newPath}`)
  }
  const checkpoint = options['checkpoint-comment'] !== undefined
    ? await createHistoryCheckpoint(client, projectId, options['checkpoint-comment'])
    : undefined
  await client.post(`project/${projectId}/${entity.type}/${entity.id}/rename`, { name })
  let after
  try {
    ;({ tree: after } = await readProjectTree(client, projectId, socketFactory))
  } catch (error) {
    throw new CliError(`Rename of ${entity.path} was sent but could not be verified: ${error.message} Run \`file list\` to check.`)
  }
  const renamed = after.entities.find(item => item.id === entity.id)
  if (!renamed || renamed.path !== newPath) {
    throw new CliError(`Rename was not applied: Overleaf reports ${renamed ? renamed.path : 'no entity'} for ${entity.id}.`)
  }
  return {
    ...base,
    changed: true,
    verified: true,
    ...(checkpoint ? { checkpoint } : {}),
    undo: {
      action: 'rename',
      command: `overleaf file rename ${shellQuote(projectId)} ${shellQuote(newPath)} ${shellQuote(entity.name)}`,
    },
  }
}

function planEntityDeletion(tree, rootDocId, rawPaths, options = {}) {
  if (rawPaths.length === 0) throw new CliError('Give at least one project path to delete.')
  const selected = []
  for (const rawPath of rawPaths) {
    const entity = findEntity(tree, rawPath)
    if (!selected.some(item => item.id === entity.id)) selected.push(entity)
  }
  // A folder deletion already covers everything below it.
  const entities = selected.filter(entity => !selected.some(other =>
    other.type === 'folder' && other.id !== entity.id && entity.path.startsWith(`${other.path}/`)))
  const plan = entities.map(entity => {
    const contents = entity.type === 'folder'
      ? tree.entities.filter(item => item.path.startsWith(`${entity.path}/`))
      : []
    return { ...entity, contents }
  })
  for (const entity of plan) {
    const coversRoot = entity.id === rootDocId || entity.contents.some(item => item.id === rootDocId)
    if (rootDocId && coversRoot) {
      throw new CliError(`Refusing to delete the main document (${entity.path}); change it with \`settings set-root\` first.`)
    }
    if (entity.type === 'folder' && entity.contents.length > 0 && options.recursive !== true) {
      const count = `${entity.contents.length} ${entity.contents.length === 1 ? 'entity' : 'entities'}`
      throw new CliError(`${entity.path} is a non-empty folder (${count}); add --recursive to delete it.`)
    }
  }
  return plan
}

function summarizePaths(paths, limit = 6) {
  return paths.length <= limit ? paths.join(', ') : `${paths.slice(0, limit).join(', ')} and ${paths.length - limit} more`
}

async function deleteProjectEntities(client, projectId, rawPaths, options = {}, socketFactory) {
  const { project, tree } = await readProjectTree(client, projectId, socketFactory)
  const plan = planEntityDeletion(tree, project.rootDoc_id, rawPaths, options)
  const expected = options.expectedEntityIds
  const replaced = expected ? plan.filter(entity => expected.has(entity.path) && expected.get(entity.path) !== entity.id) : []
  if (replaced.length > 0) {
    throw new CliError(`Entities changed since the plan was made: ${replaced.map(item => item.path).join(', ')}; rerun the command.`)
  }
  const describe = entity => ({
    path: entity.path,
    entityId: entity.id,
    entityType: entity.type,
    ...(entity.type === 'folder' ? { contains: entity.contents.map(item => item.path) } : {}),
  })
  if (options['dry-run'] === true) {
    return { projectId, dryRun: true, wouldDelete: plan.map(describe) }
  }
  requireYes(options, 'Deleting project entities')
  const checkpoint = await createHistoryCheckpoint(
    client,
    projectId,
    options['checkpoint-comment'] || `Before deleting ${summarizePaths(plan.map(entity => entity.path))}`
  )
  const restorable = plan.flatMap(entity => entity.type === 'folder'
    ? entity.contents.filter(item => item.type !== 'folder').map(item => item.path)
    : [entity.path])
  const deleted = []
  for (const entity of plan) {
    try {
      await client.delete(`project/${projectId}/${entity.type}/${entity.id}`)
    } catch (error) {
      throw new CliError(`Deleting ${entity.path} failed; earlier deletions were applied.`, 1, {
        cause: error.message || String(error),
        deleted: deleted.map(item => item.path),
        remaining: plan.slice(deleted.length).map(item => item.path),
        checkpoint,
        restore: restoreDescriptors(projectId, restorable, checkpoint.version),
      })
    }
    deleted.push(entity)
  }
  let after
  try {
    ;({ tree: after } = await readProjectTree(client, projectId, socketFactory))
  } catch (error) {
    throw new CliError(`Deletion was sent but could not be verified: ${error.message} Run \`file list\` to check.`, 1, { checkpoint })
  }
  const survivors = deleted.filter(entity => after.entities.some(item => item.id === entity.id))
  if (survivors.length > 0) {
    throw new CliError(`Overleaf still lists deleted entities: ${survivors.map(item => item.path).join(', ')}`, 1, { checkpoint })
  }
  return {
    projectId,
    deleted: deleted.map(describe),
    verified: true,
    checkpoint,
    restore: restoreDescriptors(projectId, restorable, checkpoint.version),
  }
}

function globToRegExp(glob) {
  let pattern = parseNonEmpty(glob, 'glob').replace(/^\.\//, '')
  if (pattern.endsWith('/')) pattern += '**'
  let source = ''
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]
    if (char === '*' && pattern[index + 1] === '*') {
      if (pattern[index + 2] === '/') {
        source += '(?:.*/)?'
        index += 2
      } else {
        source += '.*'
        index += 1
      }
    } else if (char === '*') {
      source += '[^/]*'
    } else if (char === '?') {
      source += '[^/]'
    } else {
      source += char.replace(/[.+^${}()|[\]\\]/g, '\\$&')
    }
  }
  return new RegExp(`^${source}$`)
}

function splitTexComments(content) {
  const code = []
  const comments = []
  for (const line of content.split('\n')) {
    let cut = -1
    for (let index = 0; index < line.length; index += 1) {
      if (line[index] === '\\') {
        index += 1
      } else if (line[index] === '%') {
        cut = index
        break
      }
    }
    code.push(cut === -1 ? line : line.slice(0, cut))
    comments.push(cut === -1 ? '' : line.slice(cut + 1))
  }
  return { code: code.join('\n'), comments: comments.join('\n') }
}

const TEX_REFERENCE_COMMANDS = {
  input: { kind: 'tex' },
  include: { kind: 'tex' },
  subfile: { kind: 'tex' },
  InputIfFileExists: { kind: 'tex' },
  import: { kind: 'tex', args: 2 },
  subimport: { kind: 'tex', args: 2 },
  inputfrom: { kind: 'tex', args: 2 },
  includefrom: { kind: 'tex', args: 2 },
  subinputfrom: { kind: 'tex', args: 2 },
  subincludefrom: { kind: 'tex', args: 2 },
  includegraphics: { kind: 'graphics' },
  includepdf: { kind: 'graphics' },
  includesvg: { kind: 'svg' },
  graphicspath: { kind: 'graphicspath' },
  bibliography: { kind: 'bib', list: true },
  nobibliography: { kind: 'bib', list: true },
  addbibresource: { kind: 'bibresource' },
  addglobalbib: { kind: 'bibresource' },
  bibliographystyle: { kind: 'bst' },
  usepackage: { kind: 'sty', list: true },
  RequirePackage: { kind: 'sty', list: true },
  RequirePackageWithOptions: { kind: 'sty', list: true },
  documentclass: { kind: 'cls' },
  LoadClass: { kind: 'cls' },
  LoadClassWithOptions: { kind: 'cls' },
  lstinputlisting: { kind: 'verbatim' },
  verbatiminput: { kind: 'verbatim' },
  VerbatimInput: { kind: 'verbatim' },
  inputminted: { kind: 'verbatim', args: 2, use: 1 },
}

function readBalanced(text, index, open, close) {
  if (text[index] !== open) return undefined
  let depth = 0
  for (let cursor = index; cursor < text.length; cursor += 1) {
    if (text[cursor] === '\\') {
      cursor += 1
      continue
    }
    if (text[cursor] === open) depth += 1
    else if (text[cursor] === close) {
      depth -= 1
      if (depth === 0) return { value: text.slice(index + 1, cursor), end: cursor + 1 }
    }
  }
  return undefined
}

function skipSpace(text, index) {
  while (index < text.length && /\s/.test(text[index])) index += 1
  return index
}

// Returns the file references in LaTeX source without comments.
function extractTexReferences(code) {
  const references = []
  const pattern = /\\([A-Za-z]+)\*?/g
  let match
  while ((match = pattern.exec(code)) !== null) {
    const command = match[1]
    const spec = TEX_REFERENCE_COMMANDS[command]
    if (!spec) continue
    const afterName = match.index + match[0].length
    let cursor = afterName
    const args = []
    const wanted = spec.args || 1
    while (args.length < wanted) {
      cursor = skipSpace(code, cursor)
      const optional = readBalanced(code, cursor, '[', ']')
      if (optional) {
        cursor = optional.end
        continue
      }
      const required = readBalanced(code, cursor, '{', '}')
      if (!required) break
      args.push(required.value)
      cursor = required.end
    }
    if (args.length === 0 && command === 'input') {
      const bare = /^\s+([^\s{}%\\]+)/.exec(code.slice(afterName))
      if (bare) {
        args.push(bare[1])
        cursor = afterName + bare[0].length
      }
    }
    if (args.length < wanted) continue
    pattern.lastIndex = cursor
    if (spec.kind === 'graphicspath') {
      const prefixes = [...args[0].matchAll(/\{([^{}]*)\}/g)].map(item => item[1].trim()).filter(Boolean)
      references.push({ command, kind: 'graphicspath', target: prefixes.join(','), prefixes })
      continue
    }
    if (wanted === 2 && spec.use === undefined) {
      references.push({ command, kind: spec.kind, target: args[1].trim(), directory: args[0].trim() })
      continue
    }
    const raw = args[spec.use || 0]
    const targets = spec.list ? raw.split(',') : [raw]
    for (const target of targets.map(item => item.trim()).filter(Boolean)) {
      references.push({ command, kind: spec.kind, target })
    }
  }
  return references
}

const GRAPHICS_EXTENSIONS = [
  '.pdf', '.png', '.jpg', '.jpeg', '.eps', '.ps', '.mps', '.jbig2', '.jb2', '.svg',
  '.PDF', '.PNG', '.JPG', '.JPEG', '.EPS',
]

function referenceCandidates(reference, graphicsPrefixes) {
  const target = reference.target.replace(/^"(.*)"$/, '$1')
  const join = (directory, name) => path.posix.normalize(directory ? `${directory.replace(/\/*$/, '')}/${name}` : name)
  const withExtension = (name, extensions) => [name, ...extensions.map(extension => `${name}${extension}`)]
  let names
  if (reference.kind === 'tex') names = withExtension(target, ['.tex'])
  else if (reference.kind === 'graphics') names = withExtension(target, GRAPHICS_EXTENSIONS)
  else if (reference.kind === 'svg') names = withExtension(target, ['.svg'])
  else if (reference.kind === 'bib') names = target.endsWith('.bib') ? [target] : [`${target}.bib`, target]
  else if (reference.kind === 'bst') names = [`${target}.bst`]
  else if (reference.kind === 'sty') names = [`${target}.sty`]
  else if (reference.kind === 'cls') names = [`${target}.cls`]
  else names = [target]
  const directories = reference.directory !== undefined ? [reference.directory] : ['']
  if (reference.kind === 'graphics' || reference.kind === 'svg') directories.push(...graphicsPrefixes)
  if (reference.baseDirectory) directories.push(...directories.map(directory => join(reference.baseDirectory, directory)))
  const candidates = new Set()
  for (const directory of directories) {
    for (const name of names) {
      const candidate = join(directory, name).replace(/^\.\//, '')
      if (!candidate.startsWith('../') && !candidate.startsWith('/')) candidates.add(candidate)
    }
  }
  return [...candidates]
}

const SYSTEM_REFERENCE_KINDS = new Set(['sty', 'cls', 'bst'])
const FOLLOWED_REFERENCE_KINDS = new Set(['tex', 'sty', 'cls'])

// Walks \input-style references from the roots and resolves every file reference
// against the project tree. `loadDoc(path)` returns a document's text.
async function collectTexReferences(tree, rootPaths, loadDoc) {
  const byPath = new Map(tree.entities.filter(item => item.type !== 'folder').map(item => [item.path, item]))
  const referenced = new Map()
  const commentReferenced = new Map()
  const unresolved = []
  const missing = []
  const pending = []
  const graphicsPrefixes = []
  const scanned = []
  const queue = rootPaths.map(rootPath => ({ path: rootPath, baseDirectory: '' }))
  const visited = new Set()
  const note = (map, entityPath, from) => {
    const sources = map.get(entityPath) || []
    if (!sources.includes(from)) sources.push(from)
    map.set(entityPath, sources)
  }
  while (queue.length > 0) {
    const item = queue.shift()
    if (visited.has(item.path)) continue
    visited.add(item.path)
    const entity = byPath.get(item.path)
    if (!entity || entity.type !== 'doc') continue
    scanned.push(item.path)
    const { code, comments } = splitTexComments(await loadDoc(item.path))
    for (const [text, inComment] of [[code, false], [comments, true]]) {
      for (const reference of extractTexReferences(text)) {
        if (reference.kind === 'graphicspath') {
          if (!inComment) graphicsPrefixes.push(...reference.prefixes)
          continue
        }
        const entry = { ...reference, from: item.path, inComment, baseDirectory: item.baseDirectory }
        if (/[\\#]/.test(reference.target) || /[\\#]/.test(reference.directory || '')) {
          if (!inComment) unresolved.push({ from: item.path, command: reference.command, target: reference.target })
          continue
        }
        if (!inComment && FOLLOWED_REFERENCE_KINDS.has(reference.kind)) {
          for (const candidate of referenceCandidates(entry, graphicsPrefixes)) {
            if (byPath.get(candidate)?.type === 'doc') {
              const nested = reference.directory !== undefined
                ? path.posix.normalize(joinProjectPath(item.baseDirectory, reference.directory)).replace(/\/$/, '')
                : item.baseDirectory
              queue.push({ path: candidate, baseDirectory: nested === '.' ? '' : nested })
            }
          }
        }
        pending.push(entry)
      }
    }
  }
  for (const entry of pending) {
    const matches = referenceCandidates(entry, graphicsPrefixes).filter(candidate => byPath.has(candidate))
    if (matches.length === 0) {
      if (!entry.inComment && !SYSTEM_REFERENCE_KINDS.has(entry.kind)) {
        missing.push({ from: entry.from, command: entry.command, target: entry.target })
      }
      continue
    }
    for (const match of matches) note(entry.inComment ? commentReferenced : referenced, match, entry.from)
  }
  for (const entityPath of referenced.keys()) commentReferenced.delete(entityPath)
  return { scanned, referenced, commentReferenced, unresolved, missing, graphicsPrefixes }
}

const PRUNE_PROTECTED_NAMES = new Set(['latexmkrc', '.latexmkrc'])

function isStandaloneTex(content) {
  return /\\documentclass\b/.test(splitTexComments(content).code)
}

async function buildPrunePlan(tree, rootDocId, options, loadDoc) {
  const docs = tree.entities.filter(item => item.type === 'doc')
  const mainDocument = docs.find(item => item.id === rootDocId)
  const explicitRoots = optionList(options, 'root').map(rawPath => findEntity(tree, rawPath, ['doc']).path)
  const roots = new Map(explicitRoots.map(rootPath => [rootPath, 'explicit']))
  if (mainDocument && !roots.has(mainDocument.path)) roots.set(mainDocument.path, 'main-document')
  const cache = new Map()
  const load = async docPath => {
    if (!cache.has(docPath)) cache.set(docPath, await loadDoc(docPath))
    return cache.get(docPath)
  }
  const standalone = []
  for (const doc of docs.filter(item => /\.(tex|ltx)$/i.test(item.name))) {
    if (isStandaloneTex(await load(doc.path))) standalone.push(doc.path)
  }
  if (options['roots-only'] !== true) {
    for (const docPath of standalone) if (!roots.has(docPath)) roots.set(docPath, 'standalone-document')
  }
  if (roots.size === 0) throw new CliError('No root documents: pass --root or set a main document.')
  const scan = await collectTexReferences(tree, [...roots.keys()], load)
  const onlyPatterns = optionList(options, 'only').map(globToRegExp)
  const protectedReasons = new Map()
  for (const [rootPath, reason] of roots) protectedReasons.set(rootPath, reason === 'explicit' ? 'root' : reason)
  for (const docPath of standalone) if (!protectedReasons.has(docPath)) protectedReasons.set(docPath, 'standalone-document')
  for (const item of tree.entities) if (PRUNE_PROTECTED_NAMES.has(item.name)) protectedReasons.set(item.path, 'build-config')
  const keepCommented = options['prune-commented'] !== true
  const candidates = []
  const keptByComment = []
  for (const item of tree.entities) {
    if (item.type === 'folder' || scan.referenced.has(item.path) || protectedReasons.has(item.path)) continue
    if (onlyPatterns.length > 0 && !onlyPatterns.some(pattern => pattern.test(item.path))) continue
    if (keepCommented && scan.commentReferenced.has(item.path)) {
      keptByComment.push({ path: item.path, commentedIn: scan.commentReferenced.get(item.path) })
      continue
    }
    candidates.push({ path: item.path, entityId: item.id, entityType: item.type })
  }
  return {
    roots: [...roots].map(([rootPath, reason]) => ({ path: rootPath, reason })),
    scanned: scan.scanned,
    only: optionList(options, 'only'),
    referenced: [...scan.referenced].map(([entityPath, from]) => ({ path: entityPath, from })).sort((a, b) => a.path.localeCompare(b.path)),
    keptByComment,
    protected: [...protectedReasons].map(([entityPath, reason]) => ({ path: entityPath, reason })),
    unresolved: scan.unresolved,
    missing: scan.missing,
    candidates,
  }
}

async function pruneProjectFiles(client, projectId, options = {}, socketFactory) {
  const socket = socketFactory ? socketFactory(client, projectId) : new SocketIo0Client(client, projectId)
  let plan
  try {
    const project = await socket.connect()
    const tree = flattenProject(project)
    plan = await buildPrunePlan(tree, project.rootDoc_id, options, async docPath => {
      const entity = findEntity(tree, docPath, ['doc'])
      const document = await socket.joinDoc(entity.id)
      await socket.leaveDoc(entity.id)
      return document.content
    })
  } finally {
    socket.close()
  }
  if (options.yes !== true || plan.candidates.length === 0) {
    return { projectId, dryRun: options.yes !== true, ...plan, deleted: [] }
  }
  if (plan.only.length === 0) {
    throw new CliError('Deleting with prune requires at least one --only GLOB (use --only "**" to allow every path).', 1, { candidates: plan.candidates })
  }
  if (plan.unresolved.length > 0 && options['allow-unresolved'] !== true) {
    throw new CliError('Some references use macros and cannot be resolved; review them and add --allow-unresolved to delete anyway.', 1, { unresolved: plan.unresolved })
  }
  const result = await deleteProjectEntities(
    client,
    projectId,
    plan.candidates.map(item => item.path),
    {
      yes: true,
      'checkpoint-comment': options['checkpoint-comment'] || `Before pruning ${plan.candidates.length} unreferenced files`,
      expectedEntityIds: new Map(plan.candidates.map(item => [item.path, item.entityId])),
    },
    socketFactory
  )
  return { projectId, dryRun: false, ...plan, deleted: result.deleted, verified: result.verified, checkpoint: result.checkpoint, restore: result.restore }
}

async function commandFile(client, action, args, options) {
  const projectId = await client.resolveProject(args[0] || options.project)
  if (action === 'rename') {
    return renameProjectEntity(client, projectId, args[1] || options.path, args[2] || options.name, options)
  }
  if (action === 'delete') {
    const paths = args.length > 1 ? args.slice(1) : optionList(options, 'path')
    return deleteProjectEntities(client, projectId, paths, options)
  }
  if (action === 'prune') return pruneProjectFiles(client, projectId, options)
  return withProjectSocket(client, projectId, async (socket, project, tree) => {
    if (action === 'list') return { projectId, rootId: tree.rootId, entities: tree.entities }
    if (action === 'read' || action === 'download') {
      const entity = findEntity(tree, args[1] || options.path, ['doc', 'file'])
      let content
      if (entity.type === 'doc') {
        const document = await socket.joinDoc(entity.id)
        content = document.content
        await socket.leaveDoc(entity.id)
      } else {
        content = await client.get(`project/${projectId}/file/${entity.id}`, { raw: true })
      }
      return writeFileOutput(content, options)
    }
    if (action === 'write') {
      const projectPath = parseProjectPath(args[1] || options.path)
      const entity = tree.entities.find(item => item.path === projectPath)
      const content = readInput(options)
      if (!entity) {
        if (options.create !== true) throw new CliError(`Project path does not exist: ${projectPath}; use --create.`)
        const checkpoint = await createHistoryCheckpoint(
          client,
          projectId,
          options['checkpoint-comment'] || `Before creating ${projectPath}`
        )
        const parent = findFolder(tree, path.posix.dirname(projectPath) === '.' ? '' : path.posix.dirname(projectPath))
        const form = new FormData()
        form.append('targetFolderId', parent.id)
        form.append('name', path.posix.basename(projectPath))
        form.append('type', 'text/plain')
        form.append('qqfile', new Blob([content]), path.posix.basename(projectPath))
        const result = await client.post(`project/${projectId}/upload?folder_id=${parent.id}`, form)
        return {
          projectId,
          path: projectPath,
          created: true,
          entityId: result.entity_id,
          entityType: result.entity_type,
          checkpoint,
          rollback: rollbackProjectDescriptor(projectId, checkpoint.version),
        }
      }
      if (entity.type !== 'doc') throw new CliError('OT content updates are supported only for Overleaf documents; use file upload for binary files.')
      const document = await socket.joinDoc(entity.id)
      if (document.otType !== 'sharejs-text-ot') {
        throw new CliError(`Unsupported OT type for direct writes: ${document.otType}`)
      }
      const commentRanges = parseAttachedCommentRanges(document.content, document.ranges)
      const rawThreads = commentRanges.length > 0
        ? await client.get(`project/${projectId}/threads`)
        : undefined
      const threadSnapshots = new Map(commentRanges.map(range => [
        range.threadId,
        parseThreadSnapshot(rawThreads, range.threadId),
      ]))
      const plan = buildTextPlan(document.content, content)
      const conflicts = findCommentRangeConflicts(plan.edits, commentRanges)
      if (conflicts.length > 0) {
        throw new CliError(
          'The write overlaps reviewer comment text. Use `overleaf comment replace` for the intended thread.',
          1,
          { conflicts }
        )
      }
      let checkpoint
      if (plan.operations.length > 0) {
        checkpoint = await createHistoryCheckpoint(
          client,
          projectId,
          options['checkpoint-comment'] || `Before editing ${projectPath}`
        )
        try {
          await withPostCheckpointSocket(client, projectId, socket, async writeSocket => {
            const current = await writeSocket.joinDoc(entity.id)
            verifyDocumentSnapshot(document, current, commentRanges)
            if (threadSnapshots.size > 0) {
              const currentThreads = await client.get(`project/${projectId}/threads`)
              for (const [threadId, expected] of threadSnapshots) {
                const actual = parseThreadSnapshot(currentThreads, threadId)
                if (JSON.stringify(actual) !== JSON.stringify(expected)) {
                  throw new CliError(`Comment thread ${threadId} messages or resolved state changed before the write.`)
                }
              }
            }
            const update = {
              doc: entity.id,
              v: current.version,
              hash: buildDocumentHash(content),
              op: plan.operations,
            }
            await writeSocket.applyOtUpdate(entity.id, update)
            await writeSocket.leaveDoc(entity.id)
            const verified = await writeSocket.joinDoc(entity.id)
            if (verified.content !== content) throw new CliError('Document content differs from the requested text after the write.')
            const verifiedRanges = parseAttachedCommentRanges(verified.content, verified.ranges)
            verifyAttachedComments(commentRanges, verifiedRanges)
            if (threadSnapshots.size > 0) {
              const verifiedThreads = await client.get(`project/${projectId}/threads`)
              for (const [threadId, expected] of threadSnapshots) {
                const actual = parseThreadSnapshot(verifiedThreads, threadId)
                if (JSON.stringify(actual) !== JSON.stringify(expected)) {
                  throw new CliError(`Comment thread ${threadId} messages or resolved state changed after the write.`)
                }
              }
            }
            await writeSocket.leaveDoc(entity.id)
          })
        } catch (error) {
          throw new CliError(
            'The write could not be verified. No automatic rollback was attempted.',
            1,
            {
              cause: error.message || String(error),
              checkpointVersion: checkpoint.version,
              rollback: rollbackFileDescriptor(projectId, projectPath, checkpoint.version),
            }
          )
        }
      }
      await socket.leaveDoc(entity.id)
      return {
        projectId,
        path: projectPath,
        entityId: entity.id,
        changed: plan.operations.length > 0,
        operations: plan.operations.length,
        commentsVerified: commentRanges.length,
        ...(checkpoint
          ? {
              checkpoint,
              rollback: rollbackFileDescriptor(projectId, projectPath, checkpoint.version),
            }
          : {}),
      }
    }
    if (action === 'upload') {
      const targetPath = parseProjectPath(args[1] || options.path)
      if (tree.entities.some(item => item.path === targetPath)) {
        throw new CliError('The upload target already exists. Use `file write` for text documents; binary replacement is not a safe comment-preserving edit.')
      }
      const parent = findFolder(tree, options.parent || (path.posix.dirname(targetPath) === '.' ? '' : path.posix.dirname(targetPath)))
      const name = options.name || path.posix.basename(targetPath)
      const content = readBinaryInput(options)
      const checkpoint = await createHistoryCheckpoint(
        client,
        projectId,
        options['checkpoint-comment'] || `Before uploading ${targetPath}`
      )
      const form = new FormData()
      form.append('targetFolderId', parent.id)
      form.append('name', name)
      form.append('type', options.type || 'application/octet-stream')
      form.append('qqfile', new Blob([content]), name)
      const result = await client.post(`project/${projectId}/upload?folder_id=${parent.id}`, form)
      return {
        projectId,
        entityId: result.entity_id,
        entityType: result.entity_type,
        name,
        bytes: content.length,
        checkpoint,
        rollback: rollbackProjectDescriptor(projectId, checkpoint.version),
      }
    }
    if (action === 'mkdir') {
      const folderPath = parseProjectPath(args[1] || options.path)
      const parentPath = path.posix.dirname(folderPath) === '.' ? '' : path.posix.dirname(folderPath)
      const parent = findFolder(tree, parentPath)
      const result = await client.post(`project/${projectId}/folder`, { name: path.posix.basename(folderPath), parent_folder_id: parent.id })
      return { projectId, folder: result }
    }
    if (action === 'move') {
      const entity = findEntity(tree, args[1] || options.path)
      const folder = findFolder(tree, args[2] || options.to)
      await client.post(`project/${projectId}/${entity.type}/${entity.id}/move`, { folder_id: folder.id })
      return { projectId, entityId: entity.id, path: entity.path, parentId: folder.id, parentPath: folder.path }
    }
    throw new CliError('Unknown file action.')
  })
}

async function commandComment(client, action, args, options) {
  const projectId = await client.resolveProject(args[0] || options.project)
  if (action === 'list' || action === 'threads') {
    const [threads, ranges] = await Promise.all([
      client.get(`project/${projectId}/threads`),
      client.get(`project/${projectId}/ranges`),
    ])
    if (action === 'threads') return { projectId, threads }
    return withProjectSocket(client, projectId, async (_socket, _project, tree) => {
      const docPaths = new Map(tree.entities.filter(item => item.type === 'doc').map(item => [item.id, item.path]))
      const comments = []
      for (const document of ranges) {
        for (const range of document.ranges?.comments || []) {
          const threadId = range.op?.t
          const thread = threads[threadId]
          const resolved = Boolean(range.resolved || thread?.resolved)
          if (!options['include-resolved'] && resolved) continue
          comments.push({
            threadId,
            docId: document.id,
            path: docPaths.get(document.id),
            position: range.op?.p,
            quotedText: range.op?.c,
            rangeId: range.id,
            resolved,
            messages: thread?.messages || [],
            resolvedAt: thread?.resolved_at,
            resolvedBy: thread?.resolved_by_user,
          })
        }
      }
      return { projectId, comments }
    })
  }
  if (action === 'add') {
    const projectPath = args[1] || options.path
    const content = parseNonEmpty(options.content, '--content')
    return withProjectSocket(client, projectId, async (socket, _project, tree) => {
      const entity = findEntity(tree, projectPath, ['doc'])
      const document = await socket.joinDoc(entity.id)
      if (document.otType !== 'sharejs-text-ot') throw new CliError(`Comment creation does not support OT type ${document.otType}.`)
      const { start, end, quotedText } = parseCommentRange(document.content, options)
      const threadId = objectId()
      await client.post(`project/${projectId}/thread/${threadId}/messages`, { content })
      try {
        await socket.applyOtUpdate(entity.id, {
          doc: entity.id,
          v: document.version,
          op: [{ p: start, c: quotedText, t: threadId }],
        })
      } catch (error) {
        await client.delete(`project/${projectId}/doc/${entity.id}/thread/${threadId}`).catch(() => undefined)
        throw error
      }
      await socket.leaveDoc(entity.id)
      return { projectId, path: entity.path, docId: entity.id, threadId, start, end, quotedText }
    })
  }
  const threadId = parseEntityId(args[1] || options.thread, 'thread ID')
  if (action === 'replace') {
    const replacement = parseReplacementText(readInput(options))
    const docId = await resolveCommentDocument(client, projectId, threadId, options['doc-id'])
    const beforeThread = parseThreadSnapshot(await client.get(`project/${projectId}/threads`), threadId)
    return withProjectSocket(client, projectId, async (socket, _project, tree) => {
      const entity = tree.entities.find(item => item.id === docId)
      if (!entity || entity.type !== 'doc') throw new CliError(`Comment document is not an editable document: ${docId}`)
      const document = await socket.joinDoc(entity.id)
      if (document.otType !== 'sharejs-text-ot') throw new CliError(`Comment replacement does not support OT type ${document.otType}.`)
      const ranges = parseAttachedCommentRanges(document.content, document.ranges)
      const matches = ranges.filter(range => range.threadId === threadId)
      if (matches.length !== 1) throw new CliError(`Expected one attached range for comment thread ${threadId}; found ${matches.length}.`)
      const target = matches[0]
      if (target.quotedText.length === 0) {
        throw new CliError(`Comment thread ${threadId} has a zero-length range and cannot be replaced safely.`)
      }
      if (target.quotedText === replacement) {
        await socket.leaveDoc(entity.id)
        return {
          projectId,
          path: entity.path,
          docId: entity.id,
          threadId,
          changed: false,
          quotedText: replacement,
        }
      }
      const replacementEdits = [
        { kind: 'delete', start: target.start, end: target.end },
        { kind: 'insert', position: target.start },
      ]
      const otherConflicts = findCommentRangeConflicts(
        replacementEdits,
        ranges.filter(range => range.threadId !== threadId)
      )
      if (otherConflicts.length > 0) {
        throw new CliError('The commented text overlaps another review thread; replace the ranges separately.', 1, { conflicts: otherConflicts })
      }
      const checkpoint = await createHistoryCheckpoint(
        client,
        projectId,
        options['checkpoint-comment'] || `Before replacing comment ${threadId} in ${entity.path}`
      )
      try {
        await withPostCheckpointSocket(client, projectId, socket, async writeSocket => {
          const current = await writeSocket.joinDoc(entity.id)
          const currentRanges = verifyDocumentSnapshot(document, current, ranges)
          const currentTargets = currentRanges.filter(range => range.threadId === threadId)
          if (currentTargets.length !== 1 || currentTargets[0].start !== target.start || currentTargets[0].end !== target.end) {
            throw new CliError(`Comment thread ${threadId} moved while creating the history checkpoint; rerun the replacement.`)
          }
          const currentThread = parseThreadSnapshot(await client.get(`project/${projectId}/threads`), threadId)
          if (JSON.stringify(currentThread) !== JSON.stringify(beforeThread)) {
            throw new CliError(`Comment thread ${threadId} messages or resolved state changed before replacement.`)
          }
          const { content, update } = buildCommentReplacementUpdate(
            entity.id,
            current.version,
            current.content,
            currentTargets[0],
            replacement
          )
          await writeSocket.applyOtUpdate(entity.id, update)
          await writeSocket.leaveDoc(entity.id)
          const verified = await writeSocket.joinDoc(entity.id)
          if (verified.content !== content) throw new CliError('Document content differs from the requested replacement.')
          const verifiedRanges = parseAttachedCommentRanges(verified.content, verified.ranges)
          const verifiedMatches = verifiedRanges.filter(range => range.threadId === threadId)
          if (verifiedMatches.length !== 1) {
            throw new CliError(`Comment thread ${threadId} has ${verifiedMatches.length} attached ranges after replacement.`)
          }
          if (verifiedMatches[0].quotedText !== replacement) {
            throw new CliError(`Comment thread ${threadId} was not attached to the replacement text.`)
          }
          const afterThread = parseThreadSnapshot(await client.get(`project/${projectId}/threads`), threadId)
          if (JSON.stringify(afterThread) !== JSON.stringify(beforeThread)) {
            throw new CliError(`Comment thread ${threadId} messages or resolved state changed during replacement.`)
          }
          await writeSocket.leaveDoc(entity.id)
        })
      } catch (error) {
        throw new CliError(
          'The comment replacement could not be verified. No automatic rollback was attempted.',
          1,
          {
            cause: error.message || String(error),
            checkpointVersion: checkpoint.version,
            rollback: rollbackFileDescriptor(projectId, entity.path, checkpoint.version),
          }
        )
      }
      return {
        projectId,
        path: entity.path,
        docId: entity.id,
        threadId,
        changed: true,
        previousQuotedText: target.quotedText,
        quotedText: replacement,
        messagesVerified: beforeThread.messages.length,
        resolved: beforeThread.resolved,
        checkpoint,
        rollback: rollbackFileDescriptor(projectId, entity.path, checkpoint.version),
      }
    })
  }
  if (action === 'reply') {
    const content = parseNonEmpty(options.content, '--content')
    await client.post(`project/${projectId}/thread/${threadId}/messages`, { content })
    return { projectId, threadId, replied: true }
  }
  if (action === 'edit') {
    const messageId = parseEntityId(args[2] || options.message, 'message ID')
    const content = parseNonEmpty(options.content, '--content')
    await client.post(`project/${projectId}/thread/${threadId}/messages/${messageId}/edit`, { content })
    return { projectId, threadId, messageId, edited: true }
  }
  if (action === 'delete-message') {
    requireYes(options, 'Deleting a comment message')
    const messageId = parseEntityId(args[2] || options.message, 'message ID')
    await client.delete(`project/${projectId}/thread/${threadId}/messages/${messageId}`)
    return { projectId, threadId, messageId, deleted: true }
  }
  const docId = await resolveCommentDocument(client, projectId, threadId, options['doc-id'])
  if (action === 'resolve') {
    await client.post(`project/${projectId}/doc/${docId}/thread/${threadId}/resolve`, {})
    return { projectId, docId, threadId, resolved: true }
  }
  if (action === 'reopen') {
    await client.post(`project/${projectId}/doc/${docId}/thread/${threadId}/reopen`, {})
    return { projectId, docId, threadId, resolved: false }
  }
  if (action === 'delete-thread') {
    requireYes(options, 'Deleting a comment thread')
    await client.delete(`project/${projectId}/doc/${docId}/thread/${threadId}`)
    return { projectId, docId, threadId, deleted: true }
  }
  throw new CliError('Unknown comment action.')
}

async function commandCompile(client, action, args, options) {
  const projectId = await client.resolveProject(args[0] || options.project)
  if (action === 'run' || action === 'download' || action === 'log') {
    const requestedArtifacts = []
    if (action === 'download') requestedArtifacts.push(['pdf', 'output.pdf', options.output, '--output'])
    if (action === 'log') requestedArtifacts.push(['log', 'output.log', options.output, '--output'])
    if (options['pdf-output'] !== undefined) requestedArtifacts.push(['pdf', 'output.pdf', options['pdf-output'], '--pdf-output'])
    if (options['log-output'] !== undefined) requestedArtifacts.push(['log', 'output.log', options['log-output'], '--log-output'])
    const names = requestedArtifacts.map(([name]) => name)
    if (new Set(names).size !== names.length) {
      throw new CliError('Each compile artifact may be requested only once.')
    }
    for (const artifact of requestedArtifacts) artifact[2] = parseNonEmpty(artifact[2], artifact[3])
    const compile = await runCompile(client, projectId, options)
    const artifacts = {}
    for (const [name, artifactPath, outputPath] of requestedArtifacts) {
      artifacts[name] = await downloadCompileArtifact(client, compile, artifactPath, outputPath)
    }
    return {
      projectId,
      compile,
      ...(requestedArtifacts.length > 0 ? { artifacts } : {}),
    }
  }
  if (action === 'stop') {
    await client.post(`project/${projectId}/compile/stop`, {})
    return { projectId, stopped: true }
  }
  if (action === 'clean') {
    await client.delete(`project/${projectId}/output`)
    return { projectId, cleaned: true }
  }
  throw new CliError('Unknown compile action.')
}

async function commandHistory(client, action, args, options) {
  const projectId = await client.resolveProject(args[0] || options.project)
  if (action === 'current') {
    return { projectId, version: await currentHistoryVersion(client, projectId) }
  }
  if (action === 'checkpoint') {
    const comment = options.comment || `Manual checkpoint ${new Date().toISOString()}`
    return { projectId, checkpoint: await createHistoryCheckpoint(client, projectId, comment) }
  }
  if (action === 'list') {
    const before = options.before ? `&before=${encodeURIComponent(options.before)}` : ''
    return { projectId, updates: await client.get(`project/${projectId}/updates?min_count=10${before}`) }
  }
  if (action === 'labels') return { projectId, labels: await client.get(`project/${projectId}/labels`) }
  if (action === 'label-create') {
    const comment = parseNonEmpty(options.comment, '--comment')
    const version = parseInteger(options.version, '--version')
    return { projectId, label: await client.post(`project/${projectId}/labels`, { comment, version }) }
  }
  if (action === 'label-delete') {
    requireYes(options, 'Deleting a history label')
    const labelId = parseEntityId(args[1] || options.label, 'label ID')
    await client.delete(`project/${projectId}/labels/${labelId}`)
    return { projectId, labelId, deleted: true }
  }
  if (action === 'download') {
    const version = parseInteger(options.version, '--version')
    const content = await client.get(`project/${projectId}/version/${version}/zip`, { raw: true })
    return writeFileOutput(content, options)
  }
  if (action === 'revert-file') {
    requireYes(options, 'Reverting a file to a historical version')
    const projectPath = parseProjectPath(args[1] || options.path)
    const version = parseInteger(options.version, '--version')
    const undoCheckpoint = await createHistoryCheckpoint(
      client,
      projectId,
      options['checkpoint-comment'] || `Before reverting ${projectPath} to version ${version}`
    )
    await requireHistoryHead(client, projectId, undoCheckpoint.version)
    const restored = await client.post(`project/${projectId}/revert_file`, { version, pathname: projectPath })
    const headVersion = await currentHistoryVersion(client, projectId)
    return {
      projectId,
      path: projectPath,
      restoredVersion: version,
      restored,
      headVersion,
      undoCheckpoint,
      undo: rollbackFileDescriptor(projectId, projectPath, undoCheckpoint.version),
    }
  }
  if (action === 'revert-project') {
    requireYes(options, 'Reverting the project to a historical version')
    const version = parseInteger(options.version, '--version')
    const undoCheckpoint = await createHistoryCheckpoint(
      client,
      projectId,
      options['checkpoint-comment'] || `Before reverting project to version ${version}`
    )
    await requireHistoryHead(client, projectId, undoCheckpoint.version)
    const restored = await client.post(`project/${projectId}/revert-project`, { version })
    const headVersion = await currentHistoryVersion(client, projectId)
    return {
      projectId,
      restoredVersion: version,
      restored,
      headVersion,
      undoCheckpoint,
      undo: rollbackProjectDescriptor(projectId, undoCheckpoint.version),
    }
  }
  throw new CliError('Unknown history action.')
}

async function commandChat(client, action, args, options) {
  const projectId = await client.resolveProject(args[0] || options.project)
  if (action === 'list') {
    const limit = options.limit === undefined ? 50 : parseInteger(options.limit, '--limit', 1)
    return { projectId, messages: await client.get(`project/${projectId}/messages?limit=${limit}`) }
  }
  if (action === 'send') {
    const content = parseNonEmpty(options.content, '--content')
    const clientId = options['client-id'] || crypto.randomUUID()
    await client.post(`project/${projectId}/messages`, { client_id: clientId, content })
    return { projectId, clientId, sent: true }
  }
  throw new CliError('Unknown chat action.')
}

// The editor page no longer exposes these values as meta tags; the joinProject record does.
function projectSettings(project) {
  const tree = flattenProject(project)
  const rootDoc = tree.entities.find(item => item.type === 'doc' && item.id === project.rootDoc_id)
  return {
    compiler: project.compiler,
    rootDoc_id: project.rootDoc_id || null,
    rootDocPath: rootDoc ? rootDoc.path : null,
    spellCheckLanguage: project.spellCheckLanguage,
    imageName: project.imageName,
  }
}

async function readProjectSettings(client, projectId, socketFactory) {
  const socket = socketFactory ? socketFactory(client, projectId) : new SocketIo0Client(client, projectId)
  try {
    const project = await socket.connect()
    return { project, settings: projectSettings(project) }
  } finally {
    socket.close()
  }
}

async function readProjectSettingsWithRetry(client, projectId, socketFactory, attempts = 3, delayMs = 1500) {
  let lastError
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await readProjectSettings(client, projectId, socketFactory)
    } catch (error) {
      lastError = error
      if (attempt < attempts) await sleep(delayMs)
    }
  }
  throw lastError
}

async function setRootDocument(client, projectId, rawPath, socketFactory, retryDelayMs = 1500) {
  const { project } = await readProjectSettings(client, projectId, socketFactory)
  const entity = findEntity(flattenProject(project), rawPath, ['doc'])
  await client.post(`project/${projectId}/settings`, { rootDocId: entity.id })
  let settings
  try {
    ;({ settings } = await readProjectSettingsWithRetry(client, projectId, socketFactory, 3, retryDelayMs))
  } catch (error) {
    throw new CliError(`Main document update to ${entity.path} was sent but could not be verified: ${error.message} Run \`settings get\` to check.`)
  }
  if (settings.rootDoc_id !== entity.id) {
    throw new CliError(`Main document was not updated: Overleaf still reports ${settings.rootDocPath || settings.rootDoc_id || 'none'}.`)
  }
  return { projectId, rootDocPath: settings.rootDocPath, rootDoc_id: settings.rootDoc_id, verified: true }
}

async function commandSettings(client, action, args, options) {
  const projectId = await client.resolveProject(args[0] || options.project)
  if (action === 'get') {
    const { settings } = await readProjectSettings(client, projectId)
    return { projectId, settings }
  }
  if (action === 'set-root') {
    return setRootDocument(client, projectId, parseNonEmpty(args[1] || options.path, 'main document path'))
  }
  if (action === 'set') {
    const body = parseJsonObject(options.body, '--body')
    await client.post(`project/${projectId}/settings`, body)
    try {
      const { settings } = await readProjectSettingsWithRetry(client, projectId)
      return { projectId, updated: Object.keys(body), settings }
    } catch (error) {
      throw new CliError(`Settings update (${Object.keys(body).join(', ')}) was sent but could not be read back: ${error.message} Run \`settings get\` to check.`)
    }
  }
  throw new CliError('Unknown settings action.')
}

async function commandTag(client, action, args, options) {
  if (action === 'list') return { tags: await client.get('tag') }
  if (action === 'create') {
    const name = parseNonEmpty(args[0] || options.name, 'tag name')
    return { tag: await client.post('tag', { name }) }
  }
  const tagId = parseEntityId(args[0] || options.tag, 'tag ID')
  if (action === 'rename') {
    const name = parseNonEmpty(args[1] || options.name, 'new tag name')
    await client.post(`tag/${tagId}/rename`, { name })
    return { tagId, name }
  }
  if (action === 'delete') {
    requireYes(options, 'Deleting a tag')
    await client.delete(`tag/${tagId}`)
    return { tagId, deleted: true }
  }
  const projectId = await client.resolveProject(args[1] || options.project)
  if (action === 'add-project') {
    await client.post(`tag/${tagId}/project/${projectId}`, {})
    return { tagId, projectId, added: true }
  }
  if (action === 'remove-project') {
    await client.delete(`tag/${tagId}/project/${projectId}`)
    return { tagId, projectId, removed: true }
  }
  throw new CliError('Unknown tag action.')
}

async function commandApi(client, action, args, options) {
  const method = parseNonEmpty(action, 'HTTP method').toUpperCase()
  if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) throw new CliError('Unsupported HTTP method.')
  const route = parseNonEmpty(args[0], 'route')
  if (/^https?:/i.test(route) || route.startsWith('//')) throw new CliError('route must be relative to the configured Overleaf server.')
  if (MUTATING_METHODS.has(method)) requireYes(options, `Raw ${method} request`)
  const body = options.body === undefined ? undefined : parseJsonObject(options.body, '--body')
  return client.request(method, route, { body, raw: options.raw === true })
}

function help() {
  return `overleaf — session-authenticated Overleaf CLI

Authentication:
  export OVERLEAF_SESSION2='<session value>'
  overleaf auth check

Core commands:
  overleaf project list
  overleaf project create <name> [--template none|example]
  overleaf project get|rename|clone|archive|unarchive|trash|restore|delete|download <project>
  overleaf file list <project>
  overleaf file read|download <project> <path> [--output FILE] [--raw]
  overleaf file write <project> <path> (--content TEXT|--from FILE|--stdin) [--create] [--checkpoint-comment TEXT]
  overleaf file upload <project> <path> (--from FILE|--stdin)
  overleaf file mkdir <project> <folder>
  overleaf file rename <project> <path> <new-name> [--checkpoint-comment TEXT]
  overleaf file move <project> <path> <folder>
  overleaf file delete <project> <path>... (--dry-run|--yes) [--recursive]
  overleaf file prune <project> [--root DOC]... [--only GLOB]... [--yes]
  overleaf comment list|threads <project> [--include-resolved]
  overleaf comment add <project> <path> (--quote TEXT|--start N --end N) --content TEXT
  overleaf comment replace <project> <thread> (--content TEXT|--from FILE|--stdin)
  overleaf comment reply|edit|resolve|reopen|delete-message|delete-thread <project> <thread> [message]
  overleaf compile run <project> [--root main.tex] [--pdf-output FILE] [--log-output FILE]
  overleaf compile download|log <project> --output FILE [--root main.tex]
  overleaf compile stop|clean <project>
  overleaf history current|checkpoint|list|labels|label-create|label-delete|download <project>
  overleaf history revert-file <project> <path> --version N --yes
  overleaf history revert-project <project> --version N --yes
  overleaf chat list|send <project>
  overleaf settings get <project>
  overleaf settings set-root <project> <path>
  overleaf settings set <project> --body JSON
  overleaf tag list|create|rename|delete|add-project|remove-project
  overleaf api <GET|POST|PUT|PATCH|DELETE> <relative-route> [--body JSON] [--yes]

Global options:
  --base-url URL          Overleaf server (default: https://www.overleaf.com/)
  --session-file FILE     Read a raw session value or Cookie header from a file
  --cookie-name NAME      Cookie name for a raw session value
  --pretty                Pretty-print JSON
  --yes                   Confirm destructive or raw mutating operations
  --help                  Show this help

Project selectors are either a 24-character ID or an exact project name.
JSON is the default output; --raw emits file/text content directly.
`
}

async function main() {
  const { options, positionals } = parseArgv(process.argv.slice(2))
  if (options.help || positionals.length === 0) {
    process.stdout.write(help())
    return
  }
  const [group, action, ...args] = positionals
  const client = new OverleafClient(normalizeBaseUrl(options['base-url']), parseSession(options))
  let result
  if (group === 'auth') result = await commandAuth(client, action, args, options)
  else if (group === 'project') result = await commandProject(client, action, args, options)
  else if (group === 'file') result = await commandFile(client, action, args, options)
  else if (group === 'comment') result = await commandComment(client, action, args, options)
  else if (group === 'compile') result = await commandCompile(client, action, args, options)
  else if (group === 'history') result = await commandHistory(client, action, args, options)
  else if (group === 'chat') result = await commandChat(client, action, args, options)
  else if (group === 'settings') result = await commandSettings(client, action, args, options)
  else if (group === 'tag') result = await commandTag(client, action, args, options)
  else if (group === 'api') result = await commandApi(client, action, args, options)
  else throw new CliError(`Unknown command group: ${group}`)
  writeOutput(result, options)
}

if (require.main === module) {
  main().catch(error => {
    const payload = {
      error: error.message || String(error),
      ...(error.details ? { details: error.details } : {}),
    }
    process.stderr.write(`${JSON.stringify(payload)}\n`)
    process.exitCode = error.code || 1
  })
}

module.exports = {
  buildCompileRequest,
  buildPrunePlan,
  collectTexReferences,
  deleteProjectEntities,
  extractTexReferences,
  globToRegExp,
  planEntityDeletion,
  pruneProjectFiles,
  renameProjectEntity,
  splitTexComments,
  projectSettings,
  setRootDocument,
  buildCommentReplacementUpdate,
  buildDocumentHash,
  buildTextPlan,
  buildTextOperations,
  createHistoryCheckpoint,
  currentHistoryVersion,
  downloadCompileArtifact,
  findCommentRangeConflicts,
  parseArgv,
  parseAttachedCommentRanges,
  parseJsonObject,
  parseLatestHistoryVersion,
  parseMeta,
  parseCommentRange,
  parseCompileArtifactPlan,
  parseProjectPath,
  parseThreadSnapshot,
  requireHistoryHead,
  SocketIo0Client,
  verifyAttachedComments,
  verifyDocumentSnapshot,
  withPostCheckpointSocket,
}
