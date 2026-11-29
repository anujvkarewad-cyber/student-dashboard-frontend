const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const mobileRoot = path.resolve(__dirname, '..');
const readSrc = (rel) => fs.readFileSync(path.join(mobileRoot, 'src', rel), 'utf8');

test('Home Hub and Tracker Screen both expose Chapter Solved Questions entry points', () => {
  const hub = readSrc('components/ReformHubCards.tsx');
  const tracker = readSrc('screens/TrackerScreen.tsx');
  const nav = readSrc('navigation/AppNavigator.tsx');
  const screen = readSrc('screens/SolvedQuestionsScreen.tsx');

  assert.match(hub, /navigation\.navigate\('SolvedQuestions'\)/);
  assert.match(hub, /Chapter Solved Questions/);
  assert.match(tracker, /navigation\.navigate\('SolvedQuestions'\)/);
  assert.match(tracker, /Chapter Solved Questions/);
  assert.match(nav, /name="SolvedQuestions"\s+component=\{SolvedQuestionsScreen\}/);

  for (const subj of ['Accounts', 'Law', 'DT', 'GST', 'Costing', 'Audit', 'FM', 'SM']) {
    assert.match(screen, new RegExp(`'${subj}'`), `SolvedQuestionsScreen must include ${subj}`);
  }
});

test('native ApiClient wires getSolvedQuestions, addSolvedQuestions, deleteSolvedQuestions with rollout-safe 403 handling', async () => {
  const clientCode = ts.transpileModule(readSrc('api/client.ts'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;

  let session = { studentId: 'UMP0101', password: 'Demo@2026' };
  let epoch = 0;
  let status = 200;
  let reply = { result: { entries: [], assignedChapters: [], totalQuestions: 18, totalSheets: 1 } };
  let cleared = 0;
  const calls = [];

  class XHR {
    headers = {};
    open() {}
    setRequestHeader(k, v) { this.headers[k] = v; }
    send(body) {
      calls.push({ headers: this.headers, body: JSON.parse(body) });
      this.status = status;
      this.responseText = JSON.stringify(reply);
      this.onload();
    }
  }

  const modules = {
    '../storage/session': {
      getSavedSession: async () => session,
      getSessionGeneration: () => epoch,
      clearSavedSession: async () => { epoch++; session = null; cleared++; },
    },
    '@react-native-async-storage/async-storage': {},
    'expo-file-system/legacy': {},
    '../services/workspaceInbox': { readWorkspaceInbox: async () => null },
    '../config': { config: { apiUrl: 'https://student.example.test/api/proxy', requestTimeoutMs: 1000, defaultApiMode: 'live' } },
  };

  const ctx = {
    exports: {},
    XMLHttpRequest: XHR,
    require: (name) => {
      assert.ok(modules[name], `missing mock for ${name}`);
      return modules[name];
    },
  };
  vm.runInNewContext(clientCode, ctx);
  const { api } = ctx.exports;

  const got = await api.getSolvedQuestions('UMP0101');
  assert.equal(got.totalQuestions, 18);
  assert.equal(calls[0].body.action, 'getSolvedQuestions');
  assert.equal(calls[0].headers['X-Student-Id'], 'UMP0101');

  reply = { result: { success: true } };
  await api.addSolvedQuestions('UMP0101', {
    date: '2026-11-28',
    solvedQuestions: [{ chapterId: 'SQCH-DT-01', count: 20 }],
  });
  assert.equal(calls[1].body.action, 'addSolvedQuestions');
  assert.equal(calls[1].body.payload.solvedQuestions[0].chapterId, 'SQCH-DT-01');

  await api.deleteSolvedQuestions('UMP0101', {
    date: '2026-11-28',
    subject: 'DT',
    chapterId: 'SQCH-DT-01',
  });
  assert.equal(calls[2].body.action, 'deleteSolvedQuestions');

  // Rollout safety: 403 on getSolvedQuestions must NOT clear saved student session
  status = 403;
  reply = { error: 'Student action denied.' };
  const fallback = await api.getSolvedQuestions('UMP0101');
  assert.equal(fallback.totalQuestions, 0);
  assert.equal(cleared, 0);
  assert.equal(session.studentId, 'UMP0101');
});
