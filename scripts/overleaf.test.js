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


// ---------------------------------------------------------------------------
// rename / delete / prune

const {
  buildPrunePlan,
  collectTexReferences,
  deleteProjectEntities,
  extractTexReferences,
  globToRegExp,
  pruneProjectFiles,
  renameProjectEntity,
  splitTexComments,
} = require('./overleaf')

const FILE_PROJECT_DOCS = {
  'main.tex': [
    '\\documentclass{article}',
    '\\usepackage[submission]{aaai}',
    '\\graphicspath{{img/}}',
    '\\begin{document}',
    '\\input{sections/intro}',
    '\\includegraphics[width=\\linewidth]{figures/a}',
    '\\includegraphics{b}',
    '% \\includegraphics{figures/c.pdf}',
    'Save 50\\% here \\includegraphics{figures/e.png}',
    '\\bibliography{refs}',
    '\\end{document}',
  ].join('\n'),
  'sections/intro.tex': '\\section{Intro}\\input sections/detail ',
  'sections/detail.tex': 'Detail.',
  'sections/old.tex': 'Old text.',
  'supp.tex': '\\documentclass{article}\\begin{document}\\includegraphics{figures/s1.pdf}\\end{document}',
  'aaai.sty': '\\RequirePackage{xcolor}\\bibliographystyle{aaai}',
  'aaai.bst': 'ENTRY',
  'refs.bib': '@misc{x}',
}

function fileProject() {
  return {
    _id: 'p1',
    rootDoc_id: 'dmain',
    compiler: 'pdflatex',
    rootFolder: [{
      _id: 'root',
      folders: [
        {
          _id: 'ffig',
          name: 'figures',
          folders: [],
          docs: [],
          fileRefs: [
            { _id: 'fa', name: 'a.pdf' },
            { _id: 'fc', name: 'c.pdf' },
            { _id: 'fd', name: 'd.pdf' },
            { _id: 'fe', name: 'e.png' },
            { _id: 'fs1', name: 's1.pdf' },
          ],
        },
        { _id: 'fimg', name: 'img', folders: [], docs: [], fileRefs: [{ _id: 'fb', name: 'b.jpg' }] },
        {
          _id: 'fsec',
          name: 'sections',
          folders: [],
          docs: [
            { _id: 'dintro', name: 'intro.tex' },
            { _id: 'ddetail', name: 'detail.tex' },
            { _id: 'dold', name: 'old.tex' },
          ],
          fileRefs: [],
        },
      ],
      docs: [
        { _id: 'dmain', name: 'main.tex' },
        { _id: 'dsupp', name: 'supp.tex' },
        { _id: 'dsty', name: 'aaai.sty' },
        { _id: 'dbst', name: 'aaai.bst' },
        { _id: 'dbib', name: 'refs.bib' },
      ],
      fileRefs: [{ _id: 'fword', name: 'notes.docx' }],
    }],
  }
}

function eachFolder(folder, visit) {
  visit(folder)
  for (const child of folder.folders || []) eachFolder(child, visit)
}

function contentById(project, docs) {
  const byId = new Map()
  const walk = (folder, prefix) => {
    for (const child of folder.folders || []) walk(child, `${prefix}${child.name}/`)
    for (const doc of folder.docs || []) byId.set(doc._id, docs[`${prefix}${doc.name}`])
  }
  walk(project.rootFolder[0], '')
  return byId
}

function fakeFileServer({ ignoreRename = false, ignoreDelete = false, docs = FILE_PROJECT_DOCS, failDeleteOf } = {}) {
  const project = fileProject()
  const contents = contentById(project, docs)
  const state = { project, calls: [], version: 10 }
  const client = {
    async post(route, body) {
      state.calls.push(['POST', route, body])
      if (route.endsWith('/flush')) return null
      if (route.endsWith('/labels')) return { id: `label${body.version}`, version: body.version }
      const rename = /\/(doc|file|folder)\/([^/]+)\/rename$/.exec(route)
      if (rename && !ignoreRename) {
        eachFolder(project.rootFolder[0], folder => {
          for (const list of [folder.docs, folder.fileRefs, folder.folders]) {
            for (const item of list || []) if (item._id === rename[2]) item.name = body.name
          }
        })
        state.version += 1
      }
      return {}
    },
    async get(route) {
      state.calls.push(['GET', route])
      return { updates: [{ fromV: state.version - 1, toV: state.version }] }
    },
    async delete(route) {
      state.calls.push(['DELETE', route])
      const id = route.split('/').pop()
      if (id === failDeleteOf) throw new Error('HTTP 500')
      if (!ignoreDelete) {
        eachFolder(project.rootFolder[0], folder => {
          folder.docs = (folder.docs || []).filter(item => item._id !== id)
          folder.fileRefs = (folder.fileRefs || []).filter(item => item._id !== id)
          folder.folders = (folder.folders || []).filter(item => item._id !== id)
        })
        state.version += 1
      }
      return null
    },
  }
  const socketFactory = () => ({
    async connect() { return JSON.parse(JSON.stringify(project)) },
    async joinDoc(id) { return { content: contents.get(id) } },
    async leaveDoc() {},
    close() {},
  })
  return { state, client, socketFactory }
}

function treeOf(project) {
  const entities = []
  const walk = (folder, prefix) => {
    for (const child of folder.folders || []) {
      entities.push({ id: child._id, name: child.name, path: `${prefix}${child.name}`, type: 'folder' })
      walk(child, `${prefix}${child.name}/`)
    }
    for (const doc of folder.docs || []) entities.push({ id: doc._id, name: doc.name, path: `${prefix}${doc.name}`, type: 'doc' })
    for (const file of folder.fileRefs || []) entities.push({ id: file._id, name: file.name, path: `${prefix}${file.name}`, type: 'file' })
  }
  walk(project.rootFolder[0], '')
  return { rootId: 'root', entities }
}

const loadFileDoc = async docPath => FILE_PROJECT_DOCS[docPath]
const mutations = calls => calls.filter(([method, route]) => method === 'DELETE' || /\/(rename|labels)$/.test(route))

test('parseArgv collects repeated --root and --only, and compile still takes one root', () => {
  const { options } = parseArgv(['file', 'prune', 'p', '--root', 'a.tex', '--root=b.tex', '--only', 'figures/*', '--yes'])
  assert.deepEqual(options.root, ['a.tex', 'b.tex'])
  assert.equal(options.only, 'figures/*')
  assert.equal(parseArgv(['compile', 'run', 'p', '--root', 'a.tex']).options.root, 'a.tex')
  assert.throws(() => buildCompileRequest({ root: ['a.tex', 'b.tex'] }), /single --root/)
})

test('splitTexComments keeps escaped percent signs in code', () => {
  assert.deepEqual(splitTexComments('50\\% done % note\n%all'), { code: '50\\% done \n', comments: ' note\nall' })
})

test('extractTexReferences reads optional arguments, lists, bare \\input, and two-argument imports', () => {
  const references = extractTexReferences([
    '\\includegraphics[width=0.5\\linewidth, trim={0 0 1 1}]{figures/x}',
    '\\input sections/a \\include{b}',
    '\\usepackage[T1]{fontenc,local}',
    '\\bibliography{refs, more}',
    '\\import{chapters/}{one}',
    '\\inputminted{python}{code/run.py}',
    '\\graphicspath{{img/}{plots/}}',
    '\\def\\input@path{{x/}}',
  ].join('\n'))
  assert.deepEqual(references.map(item => [item.command, item.target, item.directory]), [
    ['includegraphics', 'figures/x', undefined],
    ['input', 'sections/a', undefined],
    ['include', 'b', undefined],
    ['usepackage', 'fontenc', undefined],
    ['usepackage', 'local', undefined],
    ['bibliography', 'refs', undefined],
    ['bibliography', 'more', undefined],
    ['import', 'one', 'chapters/'],
    ['inputminted', 'code/run.py', undefined],
    ['graphicspath', 'img/,plots/', undefined],
  ])
})

test('globToRegExp matches one segment with * and any depth with **', () => {
  assert.equal(globToRegExp('figures/*').test('figures/a.pdf'), true)
  assert.equal(globToRegExp('figures/*').test('figures/old/a.pdf'), false)
  assert.equal(globToRegExp('figures/**').test('figures/old/a.pdf'), true)
  assert.equal(globToRegExp('figures/').test('figures/old/a.pdf'), true)
  assert.equal(globToRegExp('**/*.png').test('a.png'), true)
  assert.equal(globToRegExp('**/*.png').test('x/y/a.png'), true)
  assert.equal(globToRegExp('fig?.pdf').test('fig1.pdf'), true)
  assert.equal(globToRegExp('a.pdf').test('aXpdf'), false)
})

test('collectTexReferences follows inputs and packages and resolves graphics extensions and paths', async () => {
  const tree = treeOf(fileProject())
  const scan = await collectTexReferences(tree, ['main.tex'], loadFileDoc)
  assert.deepEqual(scan.scanned, ['main.tex', 'aaai.sty', 'sections/intro.tex', 'sections/detail.tex'])
  assert.deepEqual([...scan.referenced.keys()].sort(), [
    'aaai.bst', 'aaai.sty', 'figures/a.pdf', 'figures/e.png', 'img/b.jpg', 'refs.bib',
    'sections/detail.tex', 'sections/intro.tex',
  ])
  assert.deepEqual([...scan.commentReferenced.keys()], ['figures/c.pdf'])
  assert.deepEqual(scan.missing, [])
})

test('prune plan protects roots and standalone documents and keeps commented-out figures', async () => {
  const tree = treeOf(fileProject())
  const plan = await buildPrunePlan(tree, 'dmain', { only: 'figures/*' }, loadFileDoc)
  assert.deepEqual(plan.roots, [
    { path: 'main.tex', reason: 'main-document' },
    { path: 'supp.tex', reason: 'standalone-document' },
  ])
  assert.deepEqual(plan.candidates.map(item => item.path), ['figures/d.pdf'])
  assert.deepEqual(plan.keptByComment, [{ path: 'figures/c.pdf', commentedIn: ['main.tex'] }])

  const strict = await buildPrunePlan(tree, 'dmain', { root: 'main.tex', 'roots-only': true, 'prune-commented': true }, loadFileDoc)
  assert.deepEqual(strict.candidates.map(item => item.path).sort(), [
    'figures/c.pdf', 'figures/d.pdf', 'figures/s1.pdf', 'notes.docx', 'sections/old.tex',
  ])
  assert.ok(strict.protected.some(item => item.path === 'supp.tex' && item.reason === 'standalone-document'))
})

test('prune plan reports macro arguments as unresolved and missing files as missing', async () => {
  const docs = { ...FILE_PROJECT_DOCS, 'main.tex': '\\newcommand{\\fig}[1]{\\includegraphics{figures/#1}}\\input{nothere}' }
  const plan = await buildPrunePlan(treeOf(fileProject()), 'dmain', {}, async docPath => docs[docPath])
  assert.deepEqual(plan.unresolved, [{ from: 'main.tex', command: 'includegraphics', target: 'figures/#1' }])
  assert.deepEqual(plan.missing, [{ from: 'main.tex', command: 'input', target: 'nothere' }])
})

test('rename accepts a bare name or a same-folder path and verifies the result', async () => {
  const { state, client, socketFactory } = fakeFileServer()
  const result = await renameProjectEntity(client, 'p1', 'figures/a.pdf', 'figure1.pdf', {}, socketFactory)
  assert.equal(result.path, 'figures/figure1.pdf')
  assert.equal(result.verified, true)
  assert.match(result.undo.command, /file rename 'p1' 'figures\/figure1\.pdf' 'a\.pdf'/)
  const again = await renameProjectEntity(client, 'p1', 'figures/figure1.pdf', 'figures/figure2.pdf', {}, socketFactory)
  assert.equal(again.path, 'figures/figure2.pdf')
  assert.deepEqual(mutations(state.calls).map(([, route, body]) => [route, body]), [
    ['project/p1/file/fa/rename', { name: 'figure1.pdf' }],
    ['project/p1/file/fa/rename', { name: 'figure2.pdf' }],
  ])
})

test('rename refuses other folders, existing targets, and bad names before posting', async () => {
  const { state, client, socketFactory } = fakeFileServer()
  await assert.rejects(renameProjectEntity(client, 'p1', 'figures/a.pdf', 'img/a.pdf', {}, socketFactory), /use `file move`/)
  await assert.rejects(renameProjectEntity(client, 'p1', 'figures/a.pdf', 'd.pdf', {}, socketFactory), /already exists: figures\/d\.pdf/)
  await assert.rejects(renameProjectEntity(client, 'p1', 'figures/a.pdf', 'a*.pdf', {}, socketFactory), /Invalid file or folder name/)
  await assert.rejects(renameProjectEntity(client, 'p1', 'figures/none.pdf', 'b.pdf', {}, socketFactory), /does not exist/)
  assert.deepEqual(mutations(state.calls), [])
  const same = await renameProjectEntity(client, 'p1', 'figures/a.pdf', 'a.pdf', {}, socketFactory)
  assert.equal(same.changed, false)
})

test('rename labels history only when asked and fails loudly if Overleaf ignores it', async () => {
  const { state, client, socketFactory } = fakeFileServer()
  const result = await renameProjectEntity(client, 'p1', 'refs.bib', 'main.bib', { 'checkpoint-comment': 'before rename' }, socketFactory)
  assert.equal(result.checkpoint.version, 10)
  assert.deepEqual(mutations(state.calls).map(([, route]) => route), ['project/p1/labels', 'project/p1/doc/dbib/rename'])
  const ignored = fakeFileServer({ ignoreRename: true })
  await assert.rejects(
    renameProjectEntity(ignored.client, 'p1', 'refs.bib', 'main.bib', {}, ignored.socketFactory),
    /Rename was not applied: Overleaf reports refs\.bib/
  )
})

test('delete removes every listed path after one checkpoint and verifies them', async () => {
  const { state, client, socketFactory } = fakeFileServer()
  const result = await deleteProjectEntities(client, 'p1', ['figures/c.pdf', 'figures/d.pdf'], { yes: true }, socketFactory)
  assert.deepEqual(result.deleted.map(item => item.path), ['figures/c.pdf', 'figures/d.pdf'])
  assert.equal(result.verified, true)
  assert.deepEqual(result.restore.map(item => item.path), ['figures/c.pdf', 'figures/d.pdf'])
  assert.deepEqual(mutations(state.calls).map(([method, route]) => `${method} ${route}`), [
    'POST project/p1/labels',
    'DELETE project/p1/file/fc',
    'DELETE project/p1/file/fd',
  ])
})

test('delete validates every path before deleting anything', async () => {
  const { state, client, socketFactory } = fakeFileServer()
  await assert.rejects(deleteProjectEntities(client, 'p1', ['figures/c.pdf', 'figures/zzz.pdf'], { yes: true }, socketFactory), /does not exist/)
  await assert.rejects(deleteProjectEntities(client, 'p1', ['main.tex'], { yes: true }, socketFactory), /main document/)
  await assert.rejects(deleteProjectEntities(client, 'p1', ['sections'], { yes: true }, socketFactory), /non-empty folder .*--recursive/)
  await assert.rejects(deleteProjectEntities(client, 'p1', ['figures/c.pdf'], {}, socketFactory), /requires --yes/)
  await assert.rejects(deleteProjectEntities(client, 'p1', [], { yes: true }, socketFactory), /at least one/)
  assert.deepEqual(mutations(state.calls), [])
  const dry = await deleteProjectEntities(client, 'p1', ['sections', 'sections/old.tex'], { 'dry-run': true, recursive: true }, socketFactory)
  assert.deepEqual(dry.wouldDelete, [{
    path: 'sections',
    entityId: 'fsec',
    entityType: 'folder',
    contains: ['sections/intro.tex', 'sections/detail.tex', 'sections/old.tex'],
  }])
  assert.deepEqual(mutations(state.calls), [])
})

test('delete reports partial progress and a failed verification', async () => {
  const failing = fakeFileServer({ failDeleteOf: 'fd' })
  await assert.rejects(
    deleteProjectEntities(failing.client, 'p1', ['figures/c.pdf', 'figures/d.pdf'], { yes: true }, failing.socketFactory),
    error => /Deleting figures\/d\.pdf failed/.test(error.message)
      && error.details.deleted.join() === 'figures/c.pdf'
      && error.details.remaining.join() === 'figures/d.pdf'
      && error.details.checkpoint.version === 10
  )
  const ignored = fakeFileServer({ ignoreDelete: true })
  await assert.rejects(
    deleteProjectEntities(ignored.client, 'p1', ['figures/c.pdf'], { yes: true }, ignored.socketFactory),
    /still lists deleted entities: figures\/c\.pdf/
  )
})

test('prune is a dry run unless --yes and deletes only --only matches', async () => {
  const { state, client, socketFactory } = fakeFileServer()
  const dry = await pruneProjectFiles(client, 'p1', {}, socketFactory)
  assert.equal(dry.dryRun, true)
  assert.deepEqual(dry.candidates.map(item => item.path), ['figures/d.pdf', 'sections/old.tex', 'notes.docx'])
  assert.deepEqual(mutations(state.calls), [])
  await assert.rejects(pruneProjectFiles(client, 'p1', { yes: true }, socketFactory), /requires at least one --only/)
  assert.deepEqual(mutations(state.calls), [])
  const result = await pruneProjectFiles(client, 'p1', { yes: true, only: 'figures/*' }, socketFactory)
  assert.deepEqual(result.deleted.map(item => item.path), ['figures/d.pdf'])
  assert.deepEqual(mutations(state.calls).map(([method, route]) => `${method} ${route}`), [
    'POST project/p1/labels',
    'DELETE project/p1/file/fd',
  ])
})

test('prune refuses to delete while macro references are unresolved', async () => {
  const docs = { ...FILE_PROJECT_DOCS, 'main.tex': '\\includegraphics{figures/\\name}' }
  const { state, client, socketFactory } = fakeFileServer({ docs })
  await assert.rejects(pruneProjectFiles(client, 'p1', { yes: true, only: 'figures/*' }, socketFactory), /--allow-unresolved/)
  assert.deepEqual(mutations(state.calls), [])
  const forced = await pruneProjectFiles(client, 'p1', { yes: true, only: 'figures/*', 'allow-unresolved': true }, socketFactory)
  assert.ok(forced.deleted.length > 0)
})
