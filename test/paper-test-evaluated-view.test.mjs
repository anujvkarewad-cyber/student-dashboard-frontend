// Regression test: paper-test document visibility across the webapp's three
// phases (app.js → startPaperTest).
//
// Required behavior (matches the mobile MentorTestScreen):
//   phase 1 (pre-upload)  → Question Paper + upload UI ONLY; suggested
//                           answer sheet / marking scheme stay hidden.
//   phase 2 (post-upload) → Answer Sheet + Marking Scheme unlock (the phase-1
//                           copy promises "upload ... to unlock the Marking
//                           Scheme").
//   phase 3 (evaluated)   → Question Paper + Answer Sheet + Marking Scheme
//                           remain reachable after the final submit.
//
// The harness extracts startPaperTest (plus its renderMentorRemark/escapeHtml
// dependencies) from the real app.js source and runs it inside a vm context
// with a fake player, so assertions run against the shipped code — not a copy.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

function sliceBetween(src, startMarker, endMarker) {
  const start = src.indexOf(startMarker);
  assert.notEqual(start, -1, `start marker not found: ${startMarker}`);
  const end = src.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(end, -1, `end marker not found: ${endMarker}`);
  return src.slice(start, end);
}

function buildHarness() {
  const app = read("app.js");
  const escapeHtmlSrc = sliceBetween(app, "function escapeHtml(str) {", "\n  function showMentorFeedback(");
  const mentorSrc = sliceBetween(app, "function renderMentorRemark(", "\n  function renderTests()");
  const paperSrc = sliceBetween(app, "function startPaperTest(", "\n  // Answer-sheet upload transport");

  const elements = new Map();
  const element = (sel) => {
    if (!elements.has(sel)) {
      elements.set(sel, {
        onclick: null,
        style: {},
        value: "",
        textContent: "",
        disabled: false,
        files: [],
        getAttribute: () => null,
      });
    }
    return elements.get(sel);
  };

  const opened = [];
  const selectAllCalls = [];
  let cachedHtml = null;
  let cachedButtons = [];

  const player = {
    innerHTML: "",
    querySelector: (sel) => element(sel),
    querySelectorAll: null,
  };
  // Return fake buttons parsed out of the rendered HTML so the wiring block
  // (onclick assignment) can be exercised for real.
  player.querySelectorAll = (sel) => {
    selectAllCalls.push(sel);
    if (sel !== ".test-viewer-btn") return [];
    // Re-parse only when the rendered HTML changed, so the wiring block and
    // the test share the same button objects (onclick handlers persist).
    if (cachedHtml !== player.innerHTML) {
      cachedHtml = player.innerHTML;
      cachedButtons = [];
      const re = /<button[^>]*class='([^']*)'[^>]*data-url='([^']*)'[^>]*data-label='([^']*)'[^>]*>/g;
      let m;
      while ((m = re.exec(player.innerHTML)) !== null) {
        if (!m[1].includes("test-viewer-btn")) continue;
        const url = m[2];
        const label = m[3];
        cachedButtons.push({
          onclick: null,
          getAttribute: (name) => (name === "data-url" ? url : name === "data-label" ? label : null),
        });
      }
    }
    return cachedButtons;
  };

  const ctx = {
    console,
    localStorage: {
      getItem: (key) => (key === "ump_student" ? JSON.stringify({ studentId: "UMP0001", password: "pw" }) : null),
    },
    privateFence: () => () => true, // returns a session-fence checker, like app.js's privateFence
    startAnswerUpload: ({ onDone }) => onDone("https://files.example/uploaded-answer.pdf"),
    renderTests: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
    testDocumentPreviewUrl: (url) => url,
    openNoteViewer: (opts) => opened.push(opts),
    window: {
      UMP_TEST_CHANNEL: {
        submitMarks: async () => ({ score: 45, total: 60 }),
        load: async () => [],
      },
      alert: () => {},
      open: () => {},
    },
  };
  vm.createContext(ctx);
  vm.runInContext(`${escapeHtmlSrc}\n${mentorSrc}\n${paperSrc}`, ctx, { filename: "app.js#startPaperTest" });

  return { ctx, player, element, opened, selectAllCalls };
}

const fileMeta = () => ({
  title: "Unit Test",
  subject: "Maths",
  maxMarks: 60,
  durationMinutes: 30,
  paperUrl: "https://files.example/paper.pdf",
  answerSheetUrl: "https://files.example/answer-sheet.pdf",
  answerSheetText: "",
  markingScheme: "2 marks per correct answer.\nNo negative marking.",
  markingSchemeUrl: "",
});

test("phase 1 (pre-upload) keeps suggested answer sheet and marking scheme hidden", () => {
  const { ctx, player } = buildHarness();
  const meta = { ...fileMeta(), markingSchemeUrl: "https://files.example/marking-scheme.pdf" };
  ctx.startPaperTest({ id: "T1", title: "Unit Test" }, { test: meta }, player);
  const html = player.innerHTML;

  // Question paper + upload flow stay exactly as before.
  assert.match(html, /data-label='Question Paper'/);
  assert.match(html, /https:\/\/files\.example\/paper\.pdf/);
  assert.match(html, /upload-btn/);
  assert.match(html, /Upload Answer Sheet/);

  // Suggested material must not leak before the answer sheet upload.
  assert.doesNotMatch(html, /data-label='Answer Sheet'/);
  assert.doesNotMatch(html, /data-label='Marking Scheme'/);
  assert.doesNotMatch(html, /Open Answer Sheet/);
  assert.doesNotMatch(html, /Open Marking Scheme/);
  assert.doesNotMatch(html, /files\.example\/answer-sheet\.pdf/);
  assert.doesNotMatch(html, /files\.example\/marking-scheme\.pdf/);
  assert.doesNotMatch(html, /2 marks per correct answer/);
});

test("phase 2 (post-upload) unlocks Answer Sheet and Marking Scheme", () => {
  const { ctx, player, element } = buildHarness();
  ctx.startPaperTest({ id: "T1", title: "Unit Test" }, { test: fileMeta() }, player);

  element("#answer-file").files = [{ name: "scan.jpg", size: 2048 }];
  element("#upload-btn").onclick();
  const html = player.innerHTML;

  assert.match(html, /Step 3: Self-Evaluation/);
  assert.match(html, /data-label='Answer Sheet'/);
  assert.match(html, /https:\/\/files\.example\/answer-sheet\.pdf/);
  assert.match(html, /2 marks per correct answer/, "marking scheme text unlocks after upload");
  assert.doesNotMatch(html, /Mentor has not provided a marking scheme/);
  assert.match(html, /submit-evaluation-btn/);
  // Phase 1's copy promised the marking scheme would unlock on upload.
  assert.doesNotMatch(html, /to unlock the Marking Scheme/);

  // URL variant: the marking scheme renders as an openable viewer button.
  const { ctx: ctx2, player: player2, element: element2 } = buildHarness();
  ctx2.startPaperTest({ id: "T1", title: "Unit Test" }, { test: { ...fileMeta(), markingSchemeUrl: "https://files.example/marking-scheme.pdf" } }, player2);
  element2("#answer-file").files = [{ name: "scan.jpg", size: 2048 }];
  element2("#upload-btn").onclick();
  assert.match(player2.innerHTML, /data-label='Marking Scheme'/);
  assert.match(player2.innerHTML, /files\.example\/marking-scheme\.pdf/);
});

test("phase 3 (evaluated) keeps Question Paper, Answer Sheet and Marking Scheme reachable", () => {
  const { ctx, player, opened, selectAllCalls } = buildHarness();
  const exam = { id: "T1", title: "Unit Test", lastScore: 45, lastTotal: 60 };
  // URL variant for the marking scheme: button path of the ternary.
  const meta = { ...fileMeta(), markingSchemeUrl: "https://files.example/marking-scheme.pdf" };
  ctx.startPaperTest(exam, { test: meta }, player);
  const html = player.innerHTML;

  assert.match(html, /Test Evaluated/);
  assert.match(html, /45/);
  assert.match(html, /data-label='Question Paper'/);
  assert.match(html, /https:\/\/files\.example\/paper\.pdf/);
  assert.match(html, /data-label='Answer Sheet'/);
  assert.match(html, /https:\/\/files\.example\/answer-sheet\.pdf/);
  assert.match(html, /data-label='Marking Scheme'/);
  assert.match(html, /https:\/\/files\.example\/marking-scheme\.pdf/);

  // The document buttons must be wired to the viewer, not just rendered.
  assert.ok(selectAllCalls.includes(".test-viewer-btn"), "viewer wiring must run in phase 3");
  const qpButton = player.querySelectorAll(".test-viewer-btn").find((b) => b.getAttribute("data-label") === "Question Paper");
  assert.ok(qpButton, "Question Paper button should be parseable");
  qpButton.onclick();
  assert.equal(opened.length, 1);
  assert.equal(opened[0].title, "Question Paper");
  assert.equal(opened[0].viewUrl, "https://files.example/paper.pdf");
});

test("full journey: upload → self-evaluation → evaluated view still shows all documents", async () => {
  const { ctx, player, element } = buildHarness();
  const exam = { id: "T1", title: "Unit Test", maxMarks: 60 };
  ctx.startPaperTest(exam, { test: fileMeta() }, player);

  // Upload the answer sheet.
  element("#answer-file").files = [{ name: "scan.jpg", size: 2048 }];
  element("#upload-btn").onclick();
  assert.match(player.innerHTML, /data-label='Answer Sheet'/, "answer sheet unlocks after upload");

  // Submit the final evaluation.
  element("#eval-marks").value = "45";
  element("#eval-remarks").value = "Careless arithmetic in Q3.";
  element("#submit-evaluation-btn").onclick();
  await new Promise((resolve) => setImmediate(resolve));

  const html = player.innerHTML;
  assert.match(html, /Test Evaluated/);
  assert.match(html, /data-label='Question Paper'/);
  assert.match(html, /data-label='Answer Sheet'/);
  assert.match(html, /2 marks per correct answer/, "marking scheme text stays reachable after final submit");
  assert.doesNotMatch(html, /files\.example\/uploaded-answer\.pdf/, "student's own upload URL must not be rendered");
});

test("phase 3 falls back to text documents when the mentor attached no files", () => {
  const { ctx, player } = buildHarness();
  const meta = {
    ...fileMeta(),
    answerSheetUrl: "",
    answerSheetText: "1. B\n2. C",
    markingSchemeUrl: "",
    markingScheme: "1 mark each.",
  };
  ctx.startPaperTest({ id: "T1", title: "Unit Test", lastScore: 45, lastTotal: 60 }, { test: meta }, player);
  const html = player.innerHTML;

  assert.match(html, /1\. B<br>2\. C/, "answer sheet text renders with line breaks");
  assert.match(html, /1 mark each\./, "marking scheme text renders");
  assert.doesNotMatch(html, /data-label='Answer Sheet'/);
  assert.doesNotMatch(html, /data-label='Marking Scheme'/);
});
