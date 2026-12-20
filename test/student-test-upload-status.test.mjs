import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

/**
 * Backend contract for the student test flow:
 *  POST /api/student-tests/list   -> per-test answerSheetUploaded, uploadedAnswerUrl,
 *      uploadedAnswerFilename, answerUploadedAt, answerUploadAllowed,
 *      marksSubmissionAllowed, lateSubmissionAllowed, submissionStatus
 *  POST /api/student-tests/paper  -> same fields on `test`, plus selfMarksSubmitted/selfMarks
 *  POST /api/student-tests/submit -> selfMarks, remarks, studentId, password, testId
 *      (+ optional uploaded link; backend can resolve the saved upload itself)
 * uploadedAnswerUrl is the STUDENT's sheet; answerSheetUrl is the mentor's key.
 */

function loadChannel({ listResponse, submitMarksResponse } = {}) {
  const session = { studentId: 'UMP0001', password: 'student-password' };
  const requests = [];
  const sandbox = {
    console: { error() {} },
    localStorage: { getItem: (key) => (key === 'ump_student' ? JSON.stringify(session) : null) },
    fetch: async (url, options) => {
      const body = JSON.parse(options.body);
      requests.push({ url: String(url), body, action: body.action });
      if (String(url).includes('/api/student-tests/list')) {
        return { ok: true, json: async () => listResponse ?? { tests: [] } };
      }
      if (String(url).includes('/api/student-tests/submit')) {
        return { ok: true, json: async () => submitMarksResponse ?? { score: 42, total: 60, title: 'Audit paper' } };
      }
      return { ok: true, json: async () => ({ result: { url: 'https://synthetic.invalid/sheet' } }) };
    },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('web-tests.js'), sandbox, { filename: 'web-tests.js' });
  return { sandbox, requests };
}

const contractItem = {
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

test('web test list maps every upload/submission contract field from the backend', async () => {
  const { sandbox } = loadChannel({ listResponse: { tests: [contractItem] } });
  const tests = await sandbox.UMP_TEST_CHANNEL.load();
  const mapped = tests[0];
  assert.equal(mapped.answerSheetUploaded, true);
  assert.equal(mapped.uploadedAnswerUrl, 'https://drive.google.com/file/d/STUDENT-SHEET/view');
  assert.equal(mapped.uploadedAnswerFilename, 'sheet-1.jpg');
  assert.equal(mapped.answerUploadedAt, '2026-12-19T10:00:00Z');
  assert.equal(mapped.answerUploadAllowed, false);
  assert.equal(mapped.marksSubmissionAllowed, true);
  assert.equal(mapped.lateSubmissionAllowed, true);
  assert.equal(mapped.submissionStatus, 'marks_submitted');
  // The student's upload must never be confused with the mentor's key field.
  assert.equal(mapped.answerSheetUrl, undefined);
});

test('web test list keeps legacy behaviour when the backend omits the new flags', async () => {
  const { sandbox } = loadChannel({
    listResponse: { tests: [{ testId: 'TEST-2', title: 'Old backend test', kind: 'paper-test' }] },
  });
  const [mapped] = await sandbox.UMP_TEST_CHANNEL.load();
  assert.equal(mapped.answerSheetUploaded, false);
  assert.equal(mapped.answerUploadAllowed, null); // silent — caller decides
  assert.equal(mapped.marksSubmissionAllowed, null);
  assert.equal(mapped.lateSubmissionAllowed, false);
  assert.equal(mapped.submissionStatus, null);
  assert.equal(mapped.uploadedAnswerUrl, null);
  // A stored link alone is proof of the upload.
  const { sandbox: sandbox2 } = loadChannel({
    listResponse: { tests: [{ testId: 'TEST-3', title: 'Link only', uploadedAnswerUrl: 'https://drive.google.com/file/d/ONLY-LINK/view' }] },
  });
  const [linkOnly] = await sandbox2.UMP_TEST_CHANNEL.load();
  assert.equal(linkOnly.answerSheetUploaded, true);
});

test('submitMarks sends the uploaded link only when one exists (backend can use the saved upload)', async () => {
  const { sandbox, requests } = loadChannel();
  await sandbox.UMP_TEST_CHANNEL.submitMarks('TEST-1', 42, 'Silly mistake in Q3', null);
  const withoutLink = requests.find((r) => r.url.includes('/api/student-tests/submit'));
  assert.equal('answerUrl' in withoutLink.body, false, 'no empty answerUrl may be sent');
  assert.equal(withoutLink.body.selfMarks, 42);
  assert.equal(withoutLink.body.remarks, 'Silly mistake in Q3');
  assert.equal(withoutLink.body.testId, 'TEST-1');
  assert.equal(withoutLink.body.studentId, 'UMP0001');
  assert.equal(withoutLink.body.password, 'student-password');

  await sandbox.UMP_TEST_CHANNEL.submitMarks('TEST-1', 45, 'Better', 'https://drive.google.com/file/d/STUDENT-SHEET/view');
  const withLink = requests.filter((r) => r.url.includes('/api/student-tests/submit'))[1];
  assert.equal(withLink.body.answerUrl, 'https://drive.google.com/file/d/STUDENT-SHEET/view');
});

test('web test list shows upload/submission status and the late-upload window', () => {
  const app = read('app.js');
  // Evaluated score first, then the backend's own submissionStatus, then the
  // derived "uploaded" label — same precedence as the mobile statusOf.
  assert.match(app, /else if \(test\.submissionStatus\) bits\.push\(prettyStatus\(test\.submissionStatus\)\);/);
  assert.match(app, /else if \(test\.answerSheetUploaded\) bits\.push\("uploaded"\);/);
  assert.match(app, /const prettyStatus = \(value\) => String\(value\)\.replace\(\/\[_-\]\+\/g, " "\)\.replace\(\/\^\.\/, \(c\) => c\.toUpperCase\(\)\);/);
  // Mentor-reopened late window surfaces on the list before opening the test.
  assert.match(app, /if \(test\.lateSubmissionAllowed && test\.lastScore == null\) bits\.push\("late upload open"\);/);
});

test('paper screen re-opens at the uploaded/marks state, never the upload form', () => {
  const app = read('app.js');
  // The old initialiser collapsed to `? 1 : 1` — both branches were the upload phase.
  assert.equal(/test\.attempted \? 1 : 1/.test(app), false);
  assert.match(app, /phase: test\.lastScore != null \? 3 : \(uploadedNow \? 2 : 1\)/);
  // Server refresh on open/re-enter: startWebTest already calls paper(); the
  // upload + marks handlers must also re-sync from the server afterwards.
  assert.ok((app.match(/UMP_TEST_CHANNEL\.paper\(/g) || []).length >= 3);
});

test('uploaded sheet and answer key stay separate actions on the paper screen', () => {
  const app = read('app.js');
  assert.match(app, /data-url='\$\{escapeHtml\(state\.answerUrl\)\}' data-label='Your Uploaded Sheet'/);
  assert.match(app, /View uploaded sheet/);
  // Mentor's key comes from meta.answerSheetUrl under its own label.
  assert.match(app, /data-url='\$\{escapeHtml\(meta\.answerSheetUrl\)\}' data-label='Answer Key'/);
  // The primary upload button must not render once the sheet is stored unless
  // the mentor explicitly reopens uploads (answerUploadAllowed === true).
  assert.match(app, /answerUploadedNow\(\) \? meta\.answerUploadAllowed === true : meta\.answerUploadAllowed !== false/);
});

test('marks submission is gated by marksSubmissionAllowed and resumable from selfMarks', () => {
  const app = read('app.js');
  assert.match(app, /meta\.marksSubmissionAllowed !== false &&/);
  assert.match(app, /meta\.marksSubmissionAllowed === true \|\| answerUploadedNow\(\) \|\| state\.selfSubmitted/);
  // selfMarksSubmitted/selfMarks seed the resume/edit state (prefilled inputs).
  assert.match(app, /selfSubmitted: meta\.selfMarksSubmitted === true \|\| typeof meta\.selfMarks === "number"/);
  assert.match(app, /value="\$\{escapeHtml\(prefillMarks\)\}"/);
  // A self-marks submit records a SUBMITTED state, not an instant evaluation.
  assert.match(app, /state\.selfSubmitted = true;/);
  assert.equal(/test\.lastScore = res\.score/.test(app), false);
  assert.equal(/state\.phase = 3;\s*\n\s*render\(\);\s*\n\s*setTimeout/.test(app), false);
});
