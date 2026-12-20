const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const root = path.resolve(__dirname, '../..');

/**
 * Backend contract for the student test flow (mobile app):
 *  POST /api/student-tests/list  -> answerSheetUploaded, uploadedAnswerUrl,
 *      uploadedAnswerFilename, answerUploadedAt, answerUploadAllowed,
 *      marksSubmissionAllowed, lateSubmissionAllowed, submissionStatus
 *  POST /api/student-tests/paper -> same fields on `test`, plus selfMarksSubmitted/selfMarks
 *  POST /api/student-tests/submit -> selfMarks, remarks, studentId, password, testId,
 *      optional uploaded link (backend can resolve the saved upload itself)
 * uploadedAnswerUrl = STUDENT's sheet; answerSheetUrl = mentor's answer key.
 */

function loadService(handler) {
  const source = fs.readFileSync(path.join(root, 'mobile/src/services/mentorTests.ts'), 'utf8');
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const requests = [];
  const fetchMock = async (url, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : null;
    requests.push({ url: String(url), body });
    const json = handler(String(url), body);
    return { ok: true, status: 200, json: async () => json };
  };
  const exportsObj = {};
  vm.runInNewContext(
    code,
    {
      exports: exportsObj,
      URL,
      Uint8Array,
      AbortController,
      setTimeout,
      clearTimeout,
      btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
      fetch: fetchMock,
      require: () => ({
        getSavedSession: async () => ({ studentId: 'UMP0001', password: 'synthetic' }),
        getSessionGeneration: () => 1,
      }),
    },
    { filename: 'mentorTests.ts' },
  );
  return { service: exportsObj, requests };
}

const CONTRACT_LIST_ITEM = {
  testId: 'TEST-1',
  title: 'Audit paper',
  kind: 'paper-test',
  attempted: true,
  answerSheetUploaded: true,
  uploadedAnswerUrl: 'https://drive.google.com/file/d/STUDENT-SHEET/view',
  uploadedAnswerFilename: 'sheet-1.jpg',
  answerUploadedAt: '2026-12-19T10:00:00Z',
  answerUploadAllowed: false,
  marksSubmissionAllowed: true,
  lateSubmissionAllowed: true,
  submissionStatus: 'marks_submitted',
};

test('listMentorTests maps every upload/submission contract field', async () => {
  const { service, requests } = loadService((url) =>
    url.includes('/api/student-tests/list') ? { tests: [CONTRACT_LIST_ITEM] } : {},
  );
  const [mapped] = await service.listMentorTests();
  assert.ok(requests[0].url.endsWith('/api/student-tests/list'));
  assert.equal(mapped.answerSheetUploaded, true);
  assert.equal(mapped.uploadedAnswerUrl, 'https://drive.google.com/file/d/STUDENT-SHEET/view');
  assert.equal(mapped.uploadedAnswerFilename, 'sheet-1.jpg');
  assert.equal(mapped.answerUploadedAt, '2026-12-19T10:00:00Z');
  assert.equal(mapped.answerUploadAllowed, false);
  assert.equal(mapped.marksSubmissionAllowed, true);
  assert.equal(mapped.lateSubmissionAllowed, true);
  assert.equal(mapped.submissionStatus, 'marks_submitted');
  // The student's upload must never be written into the mentor's key field.
  assert.equal('answerSheetUrl' in mapped, false);
});

test('listMentorTests keeps legacy behaviour when the backend omits the flags', async () => {
  const { service } = loadService((url) =>
    url.includes('/api/student-tests/list')
      ? { tests: [{ testId: 'TEST-2', title: 'Old backend', kind: 'paper-test' }] }
      : {},
  );
  const [mapped] = await service.listMentorTests();
  assert.equal(mapped.answerSheetUploaded, false);
  assert.equal(mapped.answerUploadAllowed, null); // silent — caller decides
  assert.equal(mapped.marksSubmissionAllowed, null);
  assert.equal(mapped.lateSubmissionAllowed, false);
  assert.equal(mapped.submissionStatus, null);
  assert.equal(mapped.uploadedAnswerUrl, null);

  const { service: svc2 } = loadService((url) =>
    url.includes('/api/student-tests/list')
      ? { tests: [{ testId: 'TEST-3', title: 'Link only', uploadedAnswerUrl: 'https://drive.google.com/file/d/ONLY-LINK/view' }] }
      : {},
  );
  const [linkOnly] = await svc2.listMentorTests();
  assert.equal(linkOnly.answerSheetUploaded, true, 'a stored link alone proves the upload');
});

test('getPaperMeta maps upload status, permissions and self-marks resume state', async () => {
  const paper = {
    test: {
      title: 'Audit paper',
      kind: 'paper-test',
      maxMarks: 60,
      answerSheetUrl: 'https://drive.google.com/file/d/MENTOR-KEY/view', // mentor's key
      answerSheetUploaded: true,
      uploadedAnswerUrl: 'https://drive.google.com/file/d/STUDENT-SHEET/view', // student's sheet
      uploadedAnswerFilename: 'sheet-1.jpg',
      answerUploadedAt: '2026-12-19T10:00:00Z',
      answerUploadAllowed: true, // mentor reopened a late upload
      marksSubmissionAllowed: true,
      lateSubmissionAllowed: true,
      submissionStatus: 'uploaded',
      selfMarksSubmitted: true,
      selfMarks: 42,
      selfRemarks: 'Silly mistake in Q3',
    },
    questions: [],
  };
  const { service, requests } = loadService((url) => {
    if (url.includes('/api/student-tests/paper')) return paper;
    if (url.includes('/api/student-tests/list')) return { tests: [CONTRACT_LIST_ITEM] };
    return {};
  });
  const meta = await service.getPaperMeta('TEST-1');
  assert.ok(requests.some((r) => r.url.endsWith('/api/student-tests/paper')));
  // Mentor key and student upload stay separate — never mixed.
  assert.equal(meta.answerSheetUrl, 'https://drive.google.com/file/d/MENTOR-KEY/view');
  assert.equal(meta.uploadedAnswerUrl, 'https://drive.google.com/file/d/STUDENT-SHEET/view');
  assert.equal(meta.answerSheetUploaded, true);
  assert.equal(meta.uploadedAnswerFilename, 'sheet-1.jpg');
  assert.equal(meta.answerUploadedAt, '2026-12-19T10:00:00Z');
  assert.equal(meta.answerUploadAllowed, true);
  assert.equal(meta.marksSubmissionAllowed, true);
  assert.equal(meta.lateSubmissionAllowed, true);
  assert.equal(meta.submissionStatus, 'uploaded');
  // Resume/edit state for the self-evaluation form.
  assert.equal(meta.selfMarksSubmitted, true);
  assert.equal(meta.selfMarks, 42);
  assert.equal(meta.selfRemarks, 'Silly mistake in Q3');
});

test('submitSelfMarks omits the uploaded link when none is held (backend uses saved upload)', async () => {
  const { service, requests } = loadService((url) =>
    url.includes('/api/student-tests/submit') ? { score: 42, total: 60, title: 'Audit paper' } : {},
  );
  await service.submitSelfMarks({ testId: 'TEST-1', selfMarks: 42, remarks: 'Silly mistake in Q3' });
  const submit = requests.find((r) => r.url.endsWith('/api/student-tests/submit'));
  assert.equal('answerUrl' in submit.body, false, 'no empty answerUrl may be sent');
  assert.equal(submit.body.selfMarks, 42);
  assert.equal(submit.body.remarks, 'Silly mistake in Q3');
  assert.equal(submit.body.testId, 'TEST-1');
  assert.equal(submit.body.studentId, 'UMP0001');
  assert.equal(submit.body.password, 'synthetic');

  await service.submitSelfMarks({
    testId: 'TEST-1',
    selfMarks: 45,
    remarks: 'Better',
    answerUrl: 'https://drive.google.com/file/d/STUDENT-SHEET/view',
  });
  const again = requests.filter((r) => r.url.endsWith('/api/student-tests/submit'))[1];
  assert.equal(again.body.answerUrl, 'https://drive.google.com/file/d/STUDENT-SHEET/view');
});

test('test list screen surfaces the backend Uploaded status', () => {
  const source = fs.readFileSync(path.join(root, 'mobile/src/screens/TestsScreen.tsx'), 'utf8');
  assert.match(source, /if \(t\.answerSheetUploaded\) return \{ label: '📤 Uploaded'/);
  assert.match(source, /if \(t\.submissionStatus\)/);
  // Mentor-reopened late window is visible on the list too.
  assert.match(source, /if \(t\.lateSubmissionAllowed\) return \{ label: '📄 Open · late upload open'/);
  // Refresh from the server whenever the screen opens (no stale local list).
  assert.match(source, /const list = await listMentorTests\(\);/);
});

test('paper screen keeps upload and marks as separate server-driven states', () => {
  const source = fs.readFileSync(path.join(root, 'mobile/src/screens/MentorTestScreen.tsx'), 'utf8');
  // Server refresh on open/re-enter.
  assert.match(source, /const m = await getPaperMeta\(testId\);/);
  // Uploaded state: status card + view action; upload form is not primary.
  assert.match(source, /const answerUploaded = Boolean\(uploadedUrl\) \|\| meta\?\.answerSheetUploaded === true;/);
  assert.match(source, /const uploadOpen = answerUploaded \? meta\?\.answerUploadAllowed === true : meta\?\.answerUploadAllowed !== false;/);
  assert.match(source, /label="👁 View uploaded sheet"/);
  assert.match(source, /openProtected\(uploadedUrl, 'Your Uploaded Answer Sheet'\)/);
  assert.match(source, /\) : uploadOpen \? \(/, 'upload form renders only inside the uploadOpen branch');
  // Late reopen: the mentor-reopened re-upload lives in the uploaded branch.
  assert.match(source, /Your mentor reopened uploads/);
  // Marks gate is independent of the upload state.
  assert.match(source, /const marksOpen =/);
  assert.match(source, /meta\?\.marksSubmissionAllowed !== false/);
  assert.match(source, /meta\?\.marksSubmissionAllowed === true \|\| answerUploaded/);
  // Resume/edit from selfMarksSubmitted/selfMarks.
  assert.match(source, /if \(m\.selfMarksSubmitted && !m\.previousEvaluation\)/);
  assert.match(source, /setSelfSubmitted\(\{ marks, remarks \}\)/);
  assert.match(source, /label=\{selfSubmitted \? 'Update Self-Evaluation' : 'Final Submit'\}/);
  // The optional link rides along only when we actually hold one.
  assert.match(source, /answerUrl: uploadedUrl \|\| undefined/);
  // Mentor key (answerSheetUrl) is labelled as the key, never as the upload.
  assert.match(source, /openProtected\(meta\.answerSheetUrl, 'Answer Key'\)/);
  assert.equal(source.includes('const unlocked = Boolean(answerUrl) || Boolean(evaluated)'), false);
  // The paper submit records a submitted state — only the server-graded MCQ
  // path may flip straight to "evaluated".
  assert.equal(
    source.includes('setEvaluated({ score: res.score ?? marks, total: res.total ?? max ?? undefined });'),
    false,
    'self-marks submit is not an instant evaluation',
  );
  assert.equal(source.includes('setEvaluated({ score: res.score, total: res.total });'), true, 'MCQ grading still evaluates server-side');
});
