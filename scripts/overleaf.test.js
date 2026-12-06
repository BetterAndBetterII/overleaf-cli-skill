'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const DiffMatchPatch = require('diff-match-patch')
const {
  buildCommentReplacementUpdate,
  buildCompileRequest,
  projectSettings,
  setRootDocument,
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
} = require('./overleaf')

test('parseArgv separates positional and typed option inputs', () => {
  assert.deepEqual(parseArgv(['file', 'write', 'p', 'main.tex', '--content', 'x', '--create']), {
    positionals: ['file', 'write', 'p', 'main.tex'],
    options: Object.assign(Object.create(null), { content: 'x', create: true }),
  })
})

test('parseProjectPath normalizes an in-project path and rejects traversal', () => {
  assert.equal(parseProjectPath('./sections/main.tex'), 'sections/main.tex')
  assert.throws(() => parseProjectPath('..'), /parent-directory/)
})

test('parseJsonObject accepts objects only', () => {
  assert.deepEqual(parseJsonObject('{"compiler":"xelatex"}', 'body'), { compiler: 'xelatex' })
  assert.throws(() => parseJsonObject('[]', 'body'), /JSON object/)
})

test('parseMeta does not depend on attribute order', () => {
  const html = '<meta content="token" data-type="string" name="ol-csrfToken">'
  assert.equal(parseMeta(html, 'ol-csrfToken'), 'token')
})

test('parseCommentRange requires an occurrence for repeated exact quotes', () => {
  assert.deepEqual(parseCommentRange('one two one', { quote: 'two' }), {
    start: 4,
    end: 7,
    quotedText: 'two',
  })
  assert.deepEqual(parseCommentRange('one two one', { quote: 'one', occurrence: '2' }), {
    start: 8,
    end: 11,
    quotedText: 'one',
  })
  assert.throws(() => parseCommentRange('one two one', { quote: 'one' }), /occurs 2 times/)
})

test('buildTextOperations reproduces target text', () => {
  const before = 'alpha beta\ngamma\n'
  const after = 'alpha BETA\ngamma delta\n'
  const operations = buildTextOperations(before, after)
  const dmp = new DiffMatchPatch()
  let actual = before
  for (const operation of operations) {
    if (operation.d !== undefined) {
      assert.equal(actual.slice(operation.p, operation.p + operation.d.length), operation.d)
      actual = actual.slice(0, operation.p) + actual.slice(operation.p + operation.d.length)
    } else {
      actual = actual.slice(0, operation.p) + operation.i + actual.slice(operation.p)
    }
  }
  assert.equal(actual, after)
  assert.ok(dmp.diff_main(before, after).length > 0)
})

test('document hash uses JavaScript text length for non-ASCII content', () => {
  assert.equal(buildDocumentHash('×'), 'ebec13fc2cb1c79f2149cc558101bd7aef6626e8')
})

test('buildTextPlan records edit positions in the original document', () => {
  const plan = buildTextPlan('alpha beta gamma', 'alpha BETA gamma!')
  assert.deepEqual(plan.edits, [
    { kind: 'delete', start: 6, end: 10 },
    { kind: 'insert', position: 10 },
    { kind: 'insert', position: 16 },
  ])
})

test('comment conflict detection uses half-open deletes and interior insertions', () => {
  const ranges = [{ threadId: 'thread01', start: 6, end: 10, quotedText: 'beta', resolved: false }]
  assert.equal(findCommentRangeConflicts([{ kind: 'delete', start: 7, end: 8 }], ranges).length, 1)
  assert.equal(findCommentRangeConflicts([{ kind: 'insert', position: 6 }], ranges).length, 0)
  assert.equal(findCommentRangeConflicts([{ kind: 'insert', position: 8 }], ranges).length, 1)
  assert.equal(findCommentRangeConflicts([{ kind: 'insert', position: 10 }], ranges).length, 0)
  assert.equal(findCommentRangeConflicts([{ kind: 'delete', start: 0, end: 6 }], ranges).length, 0)
  assert.equal(findCommentRangeConflicts([{ kind: 'insert', position: 11 }], ranges).length, 0)
  assert.equal(findCommentRangeConflicts(
    [{ kind: 'delete', start: 4, end: 6 }],
    [{ threadId: 'thread02', start: 6, end: 6, quotedText: '', resolved: false }]
  ).length, 1)
})

test('attached comment ranges parse and verify preserved thread state', () => {
  const content = 'alpha beta gamma'
  const before = parseAttachedCommentRanges(content, {
    comments: [{ op: { p: 6, c: 'beta', t: 'thread01' }, resolved: true }],
  })
  const after = parseAttachedCommentRanges(`prefix ${content}`, {
    comments: [{ op: { p: 13, c: 'beta', t: 'thread01' }, resolved: true }],
  })
  verifyAttachedComments(before, after)
  assert.throws(
    () => verifyAttachedComments(before, [{ ...after[0], quotedText: 'BETA' }]),
    /changed its quoted text/
  )
  assert.throws(
    () => parseAttachedCommentRanges(content, { comments: [{ op: { p: 6, c: 'oops', t: 'thread01' } }] }),
    /does not match/
  )
})

test('post-checkpoint socket replaces the stale connection before OT work', async () => {
  const calls = []
  const staleSocket = { close() { calls.push('stale-close') } }
  const freshSocket = {
    async connect() { calls.push('fresh-connect') },
    close() { calls.push('fresh-close') },
  }
  const result = await withPostCheckpointSocket(
    {},
    'project01',
    staleSocket,
    async socket => {
      calls.push('action')
      assert.equal(socket, freshSocket)
      return 'done'
    },
    () => freshSocket
  )
  assert.equal(result, 'done')
  assert.deepEqual(calls, ['stale-close', 'fresh-connect', 'action', 'fresh-close'])
})

test('OT update errors survive the follow-on socket disconnect', async () => {
  const socket = new SocketIo0Client({}, 'project01')
  socket.handlePacket({
    type: 'event',
    name: 'otUpdateError',
    args: ['Invalid hash', { error: 'Invalid hash' }],
  })
  await assert.rejects(
    socket.emitAck('joinDoc', ['doc01']),
    /Socket.IO OT update failed: Invalid hash/
  )
})

test('document snapshot verification rejects concurrent content changes', () => {
  const before = {
    content: 'alpha beta',
    otType: 'sharejs-text-ot',
    ranges: { comments: [] },
  }
  assert.deepEqual(verifyDocumentSnapshot(before, { ...before }, []), [])
  assert.throws(
    () => verifyDocumentSnapshot(before, { ...before, content: 'alpha BETA' }, []),
    /Document changed while creating the history checkpoint/
  )
})

test('history version parser requires the latest update to carry toV', () => {
  assert.equal(parseLatestHistoryVersion({ updates: [{ fromV: 4, toV: 8 }] }), 8)
  assert.throws(() => parseLatestHistoryVersion({ updates: [] }), /no version/)
  assert.throws(() => parseLatestHistoryVersion({ updates: [{ toV: 'latest' }] }), /integer/)
  assert.throws(() => parseLatestHistoryVersion({ updates: [{ toV: 4 }, { toV: 5 }] }), /newest first/)
})

test('thread snapshot parses the documented thread shape', () => {
  assert.deepEqual(parseThreadSnapshot({
    thread01: {
      resolved: true,
      messages: [{ id: 'message01', content: 'revise', user_id: 'user0001' }],
    },
  }, 'thread01'), {
    resolved: true,
    messages: [{ id: 'message01', content: 'revise', userId: 'user0001' }],
  })
  assert.throws(() => parseThreadSnapshot({}, 'thread01'), /does not exist/)
})

test('comment replacement keeps the thread attachment in the same OT update', () => {
  const result = buildCommentReplacementUpdate(
    'doc00001',
    17,
    'alpha beta gamma',
    { threadId: 'thread01', start: 6, end: 10, quotedText: 'beta' },
    'BETA revised'
  )
  assert.equal(result.content, 'alpha BETA revised gamma')
  assert.deepEqual(result.update.op, [
    { p: 6, d: 'beta' },
    { p: 6, i: 'BETA revised' },
    { p: 6, c: 'BETA revised', t: 'thread01' },
  ])
  assert.equal(result.update.doc, 'doc00001')
  assert.equal(result.update.v, 17)
  assert.match(result.update.hash, /^[a-f0-9]{40}$/)
})

test('text plans retain UTF-16 offsets for emoji and CJK', () => {
  const plan = buildTextPlan('A😀中文Z', 'A😀中英Z')
  assert.deepEqual(plan.edits, [
    { kind: 'delete', start: 4, end: 5 },
    { kind: 'insert', position: 5 },
  ])
  assert.deepEqual(plan.operations, [
    { p: 4, d: '文' },
    { p: 4, i: '英' },
  ])
})

test('checkpoint flushes, reads latest toV, and labels that exact version', async () => {
  const calls = []
  const client = {
    async post(route, body) {
      calls.push(['POST', route, body])
      if (route.endsWith('/labels')) return { id: 'label001', version: body.version }
      return null
    },
    async get(route) {
      calls.push(['GET', route])
      return { updates: [{ fromV: 2, toV: 4 }] }
    },
  }
  assert.equal(await currentHistoryVersion(client, 'project01'), 4)
  assert.deepEqual(await createHistoryCheckpoint(client, 'project01', 'before edit'), {
    version: 4,
    label: { id: 'label001', version: 4 },
  })
  assert.deepEqual(calls, [
    ['POST', 'project/project01/flush', {}],
    ['GET', 'project/project01/updates?min_count=1'],
    ['POST', 'project/project01/flush', {}],
    ['GET', 'project/project01/updates?min_count=1'],
    ['POST', 'project/project01/labels', { comment: 'before edit', version: 4 }],
  ])
})

test('history head guard refuses a concurrent version advance', async () => {
  const client = {
    async post() { return null },
    async get() { return { updates: [{ fromV: 4, toV: 5 }] } },
  }
  await assert.rejects(
    requireHistoryHead(client, 'project01', 4),
    error => error.details.expectedVersion === 4 && error.details.actualVersion === 5
  )
})

test('compile artifact plan builds the exact Overleaf CDN request', () => {
  const plan = parseCompileArtifactPlan({
    status: 'success',
    compileGroup: 'priority',
    clsiServerId: 'clsi/node-1',
    pdfDownloadDomain: 'https://compiles.example.test/zone/d',
    outputFiles: [
      { path: 'output.pdf', url: '/project/project01/build/build01/output/output.pdf' },
      { path: 'output.log', url: '/project/project01/build/build01/output/output.log' },
    ],
  }, 'output.pdf')
  assert.equal(plan.mode, 'cdn')
  const url = new URL(plan.url)
  assert.equal(url.origin, 'https://compiles.example.test')
  assert.equal(url.pathname, '/zone/d/project/project01/build/build01/output/output.pdf')
  assert.equal(url.searchParams.get('compileGroup'), 'priority')
  assert.equal(url.searchParams.get('clsiserverid'), 'clsi/node-1')
  assert.equal(url.searchParams.get('enable_pdf_caching'), 'true')
})

test('compile artifact plan uses the authenticated web route on legacy responses', () => {
  assert.deepEqual(parseCompileArtifactPlan({
    status: 'success',
    outputFiles: [{ path: 'output.log', url: '/project/project01/output/output.log' }],
  }, 'output.log'), {
    mode: 'web',
    route: 'project/project01/output/output.log',
    artifactPath: 'output.log',
  })
  assert.throws(() => parseCompileArtifactPlan({
    status: 'success',
    pdfDownloadDomain: 'https://compiles.example.test/zone/d',
    outputFiles: [{ path: 'output.pdf', url: '/project/project01/output/output.pdf' }],
  }, 'output.pdf'), /both pdfDownloadDomain and clsiServerId/)
})

test('compile artifact downloader writes CDN bytes without frontend cookies', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'overleaf-compile-test-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const target = path.join(directory, 'paper.pdf')
  let request
  const client = {
    async fetchWithRetry(url, init) {
      request = { url, init }
      return new Response(Buffer.from('%PDF-test'), { status: 200 })
    },
  }
  const result = await downloadCompileArtifact(client, {
    status: 'success',
    compileGroup: 'standard',
    clsiServerId: 'clsi-1',
    pdfDownloadDomain: 'https://compiles.example.test/zone/d',
    outputFiles: [{ path: 'output.pdf', url: '/project/project01/output/output.pdf' }],
  }, 'output.pdf', target)
  assert.equal(fs.readFileSync(target, 'utf8'), '%PDF-test')
  assert.equal(result.output, target)
  assert.equal(result.bytes, 9)
  assert.equal(request.init.headers, undefined)
  assert.match(request.url, /enable_pdf_caching=true/)
})

const SAMPLE_PROJECT = {
  _id: 'p1',
  rootDoc_id: 'd1',
  compiler: 'pdflatex',
  imageName: 'texlive-full:2026.1',
  spellCheckLanguage: 'en_US',
  rootFolder: [{
    _id: 'root',
    folders: [{ _id: 'f1', name: 'sections', folders: [], docs: [{ _id: 'd3', name: 'intro.tex' }], fileRefs: [] }],
    docs: [{ _id: 'd1', name: 'main.tex' }, { _id: 'd2', name: 'CameraReady.tex' }],
    fileRefs: [{ _id: 'b1', name: 'fig.pdf' }],
  }],
}

test('compile request omits rootResourcePath unless --root is given', () => {
  const body = buildCompileRequest({})
  assert.equal('rootResourcePath' in body, false)
  assert.deepEqual(body, { check: 'silent', draft: false, incrementalCompilesEnabled: true, stopOnFirstError: false })
  assert.equal(buildCompileRequest({ root: 'CameraReady.tex' }).rootResourcePath, 'CameraReady.tex')
  assert.equal(buildCompileRequest({ root: 'sections/intro.tex', draft: true }).draft, true)
})

test('project settings come from the joinProject record and resolve the main document path', () => {
  assert.deepEqual(projectSettings(SAMPLE_PROJECT), {
    compiler: 'pdflatex',
    rootDoc_id: 'd1',
    rootDocPath: 'main.tex',
    spellCheckLanguage: 'en_US',
    imageName: 'texlive-full:2026.1',
  })
  assert.equal(projectSettings({ ...SAMPLE_PROJECT, rootDoc_id: 'd3' }).rootDocPath, 'sections/intro.tex')
  assert.equal(projectSettings({ ...SAMPLE_PROJECT, rootDoc_id: undefined }).rootDocPath, null)
})

function fakeRootDocServer(initialRoot, { ignoreUpdates = false } = {}) {
  const state = { rootDoc_id: initialRoot, posts: [] }
  const client = {
    async post(route, body) {
      state.posts.push({ route, body })
      if (!ignoreUpdates && body.rootDocId) state.rootDoc_id = body.rootDocId
      return {}
    },
  }
  const socketFactory = () => ({
    async connect() { return { ...SAMPLE_PROJECT, rootDoc_id: state.rootDoc_id } },
    close() {},
  })
  return { state, client, socketFactory }
}

test('set-root posts the resolved doc id and verifies it by reading the project back', async () => {
  const { state, client, socketFactory } = fakeRootDocServer('d1')
  const result = await setRootDocument(client, 'p1', 'CameraReady.tex', socketFactory)
  assert.deepEqual(state.posts, [{ route: 'project/p1/settings', body: { rootDocId: 'd2' } }])
  assert.deepEqual(result, { projectId: 'p1', rootDocPath: 'CameraReady.tex', rootDoc_id: 'd2', verified: true })
})

test('set-root fails loudly when Overleaf does not apply the change', async () => {
  const { client, socketFactory } = fakeRootDocServer('d1', { ignoreUpdates: true })
  await assert.rejects(setRootDocument(client, 'p1', 'CameraReady.tex', socketFactory), /still reports main\.tex/)
})

test('set-root rejects missing paths and non-document entities before posting', async () => {
  const { state, client, socketFactory } = fakeRootDocServer('d1')
  await assert.rejects(setRootDocument(client, 'p1', 'missing.tex', socketFactory), /does not exist/)
  await assert.rejects(setRootDocument(client, 'p1', 'fig.pdf', socketFactory), /expected doc/)
  await assert.rejects(setRootDocument(client, 'p1', 'sections', socketFactory), /expected doc/)
  assert.equal(state.posts.length, 0)
})

test('set-root retries a transient read-back failure instead of reporting a false error', async () => {
  const { state, client } = fakeRootDocServer('d1')
  let connects = 0
  const socketFactory = () => ({
    async connect() {
      connects += 1
      if (connects === 2) throw new Error('Client network socket disconnected before secure TLS connection was established')
      return { ...SAMPLE_PROJECT, rootDoc_id: state.rootDoc_id }
    },
    close() {},
  })
  const result = await setRootDocument(client, 'p1', 'CameraReady.tex', socketFactory, 1)
  assert.equal(result.verified, true)
  assert.equal(connects, 3)
})

test('set-root says the update was sent when read-back keeps failing', async () => {
  const { client } = fakeRootDocServer('d1')
  let connects = 0
  const socketFactory = () => ({
    async connect() {
      connects += 1
      if (connects > 1) throw new Error('socket down')
      return SAMPLE_PROJECT
    },
    close() {},
  })
  await assert.rejects(setRootDocument(client, 'p1', 'CameraReady.tex', socketFactory, 1), /was sent but could not be verified: socket down/)
})

