import test from "node:test";
import assert from "node:assert/strict";

process.env.MENTOR_API_URL = "https://mentor.example.test";
const { default: handler } = await import("../api/proxy.js");

const actor = {
  "x-student-id": "UMP0101",
  "x-session-password": "Demo@2026",
};

const makeRes = () => ({
  statusCode: 200,
  headers: {},
  body: null,
  status(n) { this.statusCode = n; return this; },
  setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
  json(b) { this.body = b; return this; },
});

test("getSolvedQuestions routes to /api/student-dashboard/get independently of getStudyLog", async () => {
  const prevFetch = global.fetch;
  let capturedUrl = "";
  let capturedBody = null;
  global.fetch = async (url, init) => {
    capturedUrl = String(url);
    capturedBody = JSON.parse(init.body);
    return Response.json({
      found: true,
      result: {
        entries: [{ date: "2026-11-28", subjects: [{ subject: "DT", count: 14 }, { subject: "GST", count: 8 }] }],
        totalQuestions: 22,
        totalSheets: 2,
        todaySubmitted: true,
      },
    });
  };
  try {
    const res = makeRes();
    await handler({ headers: actor, query: {}, body: { action: "getSolvedQuestions", payload: { studentId: "UMP0101" } } }, res);
    assert.equal(res.statusCode, 200);
    assert.ok(capturedUrl.endsWith("/api/student-dashboard/get"));
    assert.equal(capturedBody.action, "getSolvedQuestions");
    assert.equal(res.body.result.totalQuestions, 22);
    assert.equal(res.body.result.totalSheets, 2);
  } finally {
    global.fetch = prevFetch;
  }
});

test("addSolvedQuestions and deleteSolvedQuestions route to /api/student-dashboard/write", async () => {
  const prevFetch = global.fetch;
  const actionsSeen = [];
  global.fetch = async (url, init) => {
    assert.ok(String(url).endsWith("/api/student-dashboard/write"));
    const body = JSON.parse(init.body);
    actionsSeen.push(body.action);
    return Response.json({ ok: true, result: { success: true } });
  };
  try {
    const resAdd = makeRes();
    await handler({
      headers: actor,
      query: {},
      body: {
        action: "addSolvedQuestions",
        payload: {
          studentId: "UMP0101",
          date: "2026-11-28",
          solvedQuestions: [{ subject: "DT", count: 15, sheetTitle: "PGBP Sheet 1" }],
        },
      },
    }, resAdd);
    assert.equal(resAdd.statusCode, 200);

    const resDel = makeRes();
    await handler({
      headers: actor,
      query: {},
      body: {
        action: "deleteSolvedQuestions",
        payload: { studentId: "UMP0101", date: "2026-11-28", subject: "DT", chapterId: "SQCH-DT-04" },
      },
    }, resDel);
    assert.equal(resDel.statusCode, 200);
    assert.deepEqual(actionsSeen, ["addSolvedQuestions", "deleteSolvedQuestions"]);
  } finally {
    global.fetch = prevFetch;
  }
});

test("original student webapp uses crisp Royal Blue UI with zero glassmorphism, Home Live Quiz banner, and Mentor Chapter submit flow", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

  const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
  const style = fs.readFileSync(path.join(root, "style.css"), "utf8");
  const midnight = fs.readFileSync(path.join(root, "midnight.css"), "utf8");
  const appJs = fs.readFileSync(path.join(root, "app.js"), "utf8");

  assert.doesNotMatch(style, /backdrop-filter\s*:\s*blur/i, "style.css must have zero glassmorphic blur");
  assert.doesNotMatch(midnight, /backdrop-filter\s*:\s*blur/i, "midnight.css must have zero glassmorphic blur");
  assert.match(style, /--royal-700:\s*#1D4ED8/i, "Royal Blue palette token must be present");

  assert.match(html, /data-testid="home-livequiz-banner"/, "Home dashboard must display the Live Quiz Coming Soon banner");
  assert.match(html, /data-testid="home-submit-chapter-btn"/, "Home dashboard must display the Submit Chapter Questions button");
  assert.match(html, /data-view="solved"/, "Sidebar must include dedicated Solved Questions tab");
  assert.match(html, /id="solved-chapter-modal"/, "Solved chapter submission modal must exist");
  assert.match(appJs, /function renderSolvedQuestions\(\)/, "app.js must wire renderSolvedQuestions");
  const dockerfile = fs.readFileSync(path.join(root, "Dockerfile"), "utf8");
  assert.match(dockerfile, /midnight\.css/, "Dockerfile must copy midnight.css into Cloud Run image");
  assert.match(style, /\.lqsoon-banner/, "style.css must also style .lqsoon-banner");
  assert.match(style, /\.sq-home-strip/, "style.css must also style .sq-home-strip");
});

test("getSolvedQuestions gracefully returns empty summary without logging student out if backend revision predates action", async () => {
  const prevFetch = global.fetch;
  global.fetch = async () =>
    Response.json({ detail: "Student action denied." }, { status: 403 });
  try {
    const res = makeRes();
    await handler(
      { headers: actor, query: {}, body: { action: "getSolvedQuestions", payload: { studentId: "UMP0101" } } },
      res
    );
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body.result.entries, []);
    assert.equal(res.body.result.totalQuestions, 0);
  } finally {
    global.fetch = prevFetch;
  }
});
