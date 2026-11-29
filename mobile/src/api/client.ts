import { getSavedSession, clearSavedSession, getSessionGeneration } from '../storage/session';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as FileSystem from 'expo-file-system/legacy';
import { readWorkspaceInbox } from '../services/workspaceInbox';
import { config } from '../config';
import type { AddSolvedQuestionsPayload, Announcement, ApiSuccess, AppRelease, AttendanceStatus, LeaderboardEntry, MentorFeedback, MentorNote, SolvedQuestionsSummary, Stats, Student, StudyLog, StudyLogPayload, StudyNote, WeeklyReport } from '../types';
type ApiEnvelope<T> = { result?: T; error?: string };
type NativeJsonResponse<T> = { status: number; data: ApiEnvelope<T> };
export type ApiMode = 'mock' | 'live-readonly' | 'live';

const AUTH_FLOW_ACTIONS = new Set(['validateLogin','validateStudent','forgotPassword','verifyOTP','resetPassword','changePassword']);
const PRIVATE_ACTIONS = new Set(['getStats','getStudyLog','getSolvedQuestions','getWeeklyReports','getStudentMentorNotes','getStudentFeedback','getAnnouncements','getLeaderboard','notes.listForStudent','attendance.status','addStudyLog','deleteStudyLog','addSolvedQuestions','deleteSolvedQuestions','attendance.markAbsent','attendance.requestLeave','attendance.cancelLeave','feedback.read','saveDeviceToken','messages.thread','messages.send','ai.ask','ai.dailyTarget','ai.evaluate','revision.plan']);

const MODE_STORAGE_KEY = 'ump_api_mode_v2';

/**
 * React Native's fetch implementation can cancel otherwise healthy Android
 * requests before response.json() runs (the affected devices report
 * "fetch request has been canceled"). XHR uses React Native's mature native
 * networking bridge and gives us deterministic timeout/status/response text.
 *
 * Deliberately one request only: silently retrying generic API calls could
 * duplicate writes such as study logs or password changes.
 */
function postJsonNative<T>(
  url: string,
  body: Record<string, unknown>,
  timeoutMs: number,
  studyLogWrite = false,
  actorHeaders: Record<string,string> = {},
  method: 'POST' | 'GET' = 'POST',
): Promise<NativeJsonResponse<T>> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let settled = false;

    const fail = (message: string) => {
      if (settled) return;
      settled = true;
      reject(new Error(studyLogWrite
        ? 'Save outcome is unknown. Keep this draft and check Study tracker before retrying.'
        : message));
    };

    xhr.open(method, url, true);
    xhr.timeout = timeoutMs;
    xhr.setRequestHeader('Content-Type', 'application/json');
    Object.entries(actorHeaders).forEach(([name,value]) => xhr.setRequestHeader(name,value));

    xhr.onload = () => {
      if (settled) return;
      const raw = String(xhr.responseText || '').trim();
      let data: ApiEnvelope<T>;
      try {
        data = JSON.parse(raw) as ApiEnvelope<T>;
      } catch {
        fail(`Server returned an unreadable response (HTTP ${xhr.status || 0}). Please try again.`);
        return;
      }
      settled = true;
      resolve({ status: xhr.status, data });
    };
    xhr.onerror = () => fail('Unable to connect. Check your internet connection and try again.');
    xhr.ontimeout = () => fail('The server is taking too long to respond. Please try again.');
    xhr.onabort = () => fail('The request was cancelled before completion. Please try again.');

    try {
      xhr.send(method === 'GET' ? null : JSON.stringify(body));
    } catch {
      fail('Unable to start the request. Please reopen the app and try again.');
    }
  });
}

class ApiClient {
  private mode: ApiMode = config.defaultApiMode;
  private initialized = false;

  async initializeMode() {
    if (this.initialized) return this.mode;
    this.initialized = true;
    if (!config.allowModeSelection) {
      this.mode = config.defaultApiMode;
      return this.mode;
    }
    try {
      const saved = await AsyncStorage.getItem(MODE_STORAGE_KEY);
      if (saved === 'mock' || saved === 'live-readonly' || saved === 'live') this.mode = saved;
    } catch { /* retain the build's safe default */ }
    return this.mode;
  }

  async setMode(mode: ApiMode) {
    if (!config.allowModeSelection && mode !== config.defaultApiMode) {
      throw new Error('Data mode is locked for this app build.');
    }
    this.mode = mode;
    this.initialized = true;
    await AsyncStorage.setItem(MODE_STORAGE_KEY, mode);
  }

  getMode() { return this.mode; }
  isUsingMocks() { return this.mode === 'mock'; }
  isReadOnlyMode() { return this.mode === 'live-readonly'; }
  isLiveMode() { return this.mode === 'live'; }

  private blockBackendWrite(action: string) {
    if (this.isReadOnlyMode()) {
      throw new Error(`${action} is disabled in Live read-only mode. Select Full live to send backend updates.`);
    }
  }

  private async call<T>(action: string, payload: Record<string, unknown> = {}): Promise<T> {
    if (!config.apiUrl) throw new Error('Cloud gateway is not configured for this build.');

    const protectedCall = PRIVATE_ACTIONS.has(action);
    const epoch = getSessionGeneration();
    // Present the session on every call: the server protects more actions than
    // this list knows about, and a missing header surfaced as a bare
    // "Request failed (401)." even with a perfectly valid session.
    const saved = await getSavedSession();
    if (protectedCall && (!saved?.studentId || !saved.password)) throw new Error('Please sign in again.');
    if (saved && payload.studentId && String(payload.studentId).trim().toUpperCase() !== saved.studentId.trim().toUpperCase()) throw new Error('Student scope denied.');
    const actorHeaders: Record<string,string> = saved ? { 'X-Student-Id':saved.studentId, 'X-Session-Password':saved.password } : {};
    if (protectedCall && epoch !== getSessionGeneration()) throw new Error('Student session changed.');
    const { status, data } = await postJsonNative<T>(
      config.apiUrl,
      { action, payload },
      config.requestTimeoutMs,
      action === 'addStudyLog',
      actorHeaders,
    );

    if (saved) {
      const active = await getSavedSession();
      if (epoch !== getSessionGeneration() || active?.studentId !== saved?.studentId || active?.password !== saved?.password) throw new Error('Student session changed.');
      const authFlow = AUTH_FLOW_ACTIONS.has(action);
      if (status === 403 && action === 'getSolvedQuestions') {
        return {
          entries: [],
          assignedChapters: [],
          bySubject: {},
          todaySubjects: [],
          todaySubmitted: false,
          totalQuestions: 0,
          totalSheets: 0,
          daysSubmitted: 0,
          streak: 0,
        } as T;
      }
      if ((status === 401 && !authFlow) || (status === 403 && protectedCall)) {
        await clearSavedSession();
        const expired = new Error('Your session expired. Your draft is kept — sign in again to continue.');
        (expired as Error & { sessionExpired?: boolean }).sessionExpired = true;
        throw expired;
      }
    }
    if (action === 'addStudyLog') {
      const result = data?.result as ApiSuccess | undefined;
      if (status < 200 || status >= 300 || data?.error || result?.success !== true) {
        // Caller reads the log back to replace this with the truth.
        const unknown = new Error(result?.message || 'Save outcome is unknown. Keep this draft and check Study tracker before retrying.');
        (unknown as Error & { saveOutcomeUnknown?: boolean }).saveOutcomeUnknown = true;
        throw unknown;
      }
      return data.result as T;
    }

    if (status < 200 || status >= 300) {
      // Prefer the server's own sentence (e.g. "Incorrect password.") over a code.
      const detail = (data as { detail?: string; error?: string })?.detail;
      throw new Error(detail || data.error || `Request failed (${status}).`);
    }
    if (data.error) throw new Error(data.error);
    return data.result as T;
  }

  async getAppRelease(): Promise<AppRelease> {
    return this.call<AppRelease>('app.version');
  }

  async validateLogin(studentId: string, password: string): Promise<Student> {
    return this.call<Student>('validateLogin', { studentId, password });
  }

  async validateStudent(studentId: string): Promise<ApiSuccess> {
    return this.call<ApiSuccess>('validateStudent', { studentId });
  }

  async forgotPassword(studentId: string, email: string): Promise<ApiSuccess> {
    this.blockBackendWrite('Password recovery');
    return this.call<ApiSuccess>('forgotPassword', { studentId, email });
  }

  async verifyOTP(studentId: string, otp: string): Promise<ApiSuccess> {
    this.blockBackendWrite('OTP verification');
    return this.call<ApiSuccess>('verifyOTP', { studentId, otp });
  }

  async resetPassword(studentId: string, password: string): Promise<ApiSuccess> {
    this.blockBackendWrite('Password reset');
    return this.call<ApiSuccess>('resetPassword', { studentId, password });
  }

  async changePassword(studentId: string, currentPassword: string, newPassword: string): Promise<ApiSuccess> {
    this.blockBackendWrite('Password changes');
    return this.call<ApiSuccess>('changePassword', { studentId, currentPassword, newPassword });
  }

  async getStats(studentId: string): Promise<Stats> {
    return this.call<Stats>('getStats', { studentId });
  }

  async getStudyLog(studentId: string): Promise<StudyLog[]> {
    return this.call<StudyLog[]>('getStudyLog', { studentId });
  }

  async deleteStudyLog(studentId: string, entry: { date: string; hours: number; topic?: string }): Promise<ApiSuccess> {
    this.blockBackendWrite('Study-log delete');
    return this.call<ApiSuccess>('deleteStudyLog', { studentId, ...entry });
  }

  async uploadProof(input: { studentId: string; password: string; fileName: string; mimeType: string; fileUri: string }): Promise<{ proofUrl: string }> {
    this.blockBackendWrite('Proof upload');
    if (!config.proofUploadUrl) throw new Error('Proof upload is not configured for this build.');
    const epoch = getSessionGeneration();
    const actor = await getSavedSession();
    if (!actor?.studentId || !actor.password || epoch !== getSessionGeneration()
      || actor.studentId.trim().toUpperCase() !== input.studentId.trim().toUpperCase()
      || actor.password !== input.password) throw new Error('Student session unavailable. Keep your draft and sign in again.');

    // Negotiate BEFORE sending student bytes; old public upload servers fail closed.
    const capability = await postJsonNative<never>(config.proofUploadUrl.replace(/\/proof-upload$/, '/proof-capabilities'), {}, config.requestTimeoutMs, false, {'X-Student-Id':actor.studentId,'X-Session-Password':actor.password}, 'GET');
    const ready=await getSavedSession();
    if(epoch!==getSessionGeneration() || ready?.studentId!==actor.studentId || ready?.password!==actor.password) throw new Error('Student session changed. Keep your draft.');
    const support=capability.data as unknown as {protocol?:string;private?:boolean;maxBytes?:number};
    if(capability.status!==200 || support.protocol!=='private-v1' || support.private!==true || support.maxBytes!==10*1024*1024) throw new Error('Private proof upload is unavailable. Keep your draft; no file was uploaded.');

      // file:// URIs that uploadAsync cannot stream must fail with student
      // guidance, not the raw native "uploadTaskStartAsync" rejection.
      const localFile = await FileSystem.getInfoAsync(input.fileUri);
      if (!localFile.exists) throw new Error('The proof photo was cleared by your phone before upload. Attach it again, then submit once more.');

    // Stream from app-owned storage in native code. Loading the whole proof into a
    // JavaScript ArrayBuffer made low-memory/older Android phones hang or lose
    // the picked file before the request ever reached Cloud Run.
    const uploadTask = FileSystem.createUploadTask(config.proofUploadUrl, input.fileUri, {
      httpMethod: 'PUT',
      uploadType: FileSystem.FileSystemUploadType.BINARY_CONTENT,
      mimeType: input.mimeType,
      headers: {
        'Content-Type': input.mimeType,
        'X-Student-Id': input.studentId,
        'X-Session-Password': input.password,
        'X-File-Name': encodeURIComponent(input.fileName),
        'X-Proof-Protocol': 'private-v1',
      },
    });
      const upload = uploadTask.uploadAsync();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        void uploadTask.cancelAsync();
        reject(new Error('Proof upload outcome is unknown. Keep your draft and check before retrying.'));
      }, 90_000);
    });

    try {
      let response;
      try {
        response = await Promise.race([upload, timeout]);
      } catch (nativeErr) {
        const raw = nativeErr instanceof Error ? nativeErr.message : String(nativeErr);
        if (/doesn'?t exist|does not exist|ENOENT|uploadTaskStartAsync/i.test(raw)) {
          throw new Error('The proof photo was cleared by your phone before upload. Attach it again, then submit once more.');
        }
        throw nativeErr;
      }
      if (!response) throw new Error('Proof upload was cancelled. Please select the file again.');
      const active = await getSavedSession();
      if (epoch !== getSessionGeneration() || active?.studentId !== actor.studentId || active?.password !== actor.password) throw new Error('Student session changed. Keep your draft.');
      if (response.status === 401 || response.status === 403) {
        await clearSavedSession();
        throw new Error('Student session unavailable. Keep your draft and sign in again.');
      }
      let result: { success?: boolean; ok?: boolean; proofUrl?: string; error?: string } = {};
      try { result = JSON.parse(response.body || '{}') as typeof result; }
      catch { throw new Error('Proof upload outcome is unknown. Keep your draft and check before retrying.'); }
      if (response.status < 200 || response.status >= 300 || result.success !== true || result.ok === false || result.error || typeof result.proofUrl !== 'string' || !result.proofUrl.trim()) {
        throw new Error(result.error || `Proof upload failed (${response.status}).`);
      }
      const proof=new URL(result.proofUrl,config.proofUploadUrl);
      if(proof.origin!==new URL(config.proofUploadUrl).origin || proof.pathname!=='/api/proof-file' || proof.username || proof.password || proof.hash || [...proof.searchParams.keys()].some(k=>k!=='fileId') || proof.searchParams.getAll('fileId').length!==1) throw new Error('Private proof was not acknowledged. Keep your draft.');
      return { proofUrl: proof.pathname+proof.search };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async addStudyLog(studentId: string, entry: StudyLogPayload): Promise<ApiSuccess> {
    this.blockBackendWrite('Study-log submission');
    return this.call<ApiSuccess>('addStudyLog', { studentId, ...entry });
  }

  async getSolvedQuestions(studentId: string): Promise<SolvedQuestionsSummary> {
    return this.call<SolvedQuestionsSummary>('getSolvedQuestions', { studentId });
  }

  async addSolvedQuestions(
    studentId: string,
    entry: AddSolvedQuestionsPayload,
  ): Promise<ApiSuccess & { summary?: SolvedQuestionsSummary }> {
    this.blockBackendWrite('Solved questions submission');
    return this.call<ApiSuccess & { summary?: SolvedQuestionsSummary }>('addSolvedQuestions', {
      studentId,
      ...entry,
    });
  }

  async deleteSolvedQuestions(
    studentId: string,
    entry: { date: string; subject: string; chapterId?: string },
  ): Promise<ApiSuccess & { summary?: SolvedQuestionsSummary }> {
    this.blockBackendWrite('Solved questions delete');
    return this.call<ApiSuccess & { summary?: SolvedQuestionsSummary }>('deleteSolvedQuestions', {
      studentId,
      ...entry,
    });
  }

  async getLeaderboard(studentId?: string): Promise<LeaderboardEntry[]> {
    return this.call<LeaderboardEntry[]>('getLeaderboard', studentId ? { studentId } : {});
  }

  async getWeeklyReports(studentId: string): Promise<WeeklyReport[]> {
    return this.call<WeeklyReport[]>('getWeeklyReports', { studentId });
  }

  async getAnnouncements(): Promise<Announcement[]> {
    const epoch = getSessionGeneration();
    const [legacy, privateInbox] = await Promise.all([this.call<Announcement[]>('getAnnouncements'), readWorkspaceInbox<{ announcements: Announcement[] }>('announcements')]);
    if (epoch !== getSessionGeneration()) throw new Error('Student session changed.');
    const rows = [...(privateInbox?.announcements || []), ...legacy];
    return [...new Map(rows.map(row => [(row as Announcement & { id?: string }).id || JSON.stringify([row.title, row.message, row.body, row.date]), row])).values()];
  }

  async getStudentMentorNotes(studentId: string): Promise<MentorNote[]> {
    return this.call<MentorNote[]>('getStudentMentorNotes', { studentId });
  }

  async getNotes(studentId: string): Promise<StudyNote[]> {
    return this.call<StudyNote[]>('notes.listForStudent', { studentId });
  }

  async getMentorFeedback(studentId: string): Promise<MentorFeedback[]> {
    return this.call<MentorFeedback[]>('getStudentFeedback', { studentId });
  }

  async markMentorFeedbackRead(id: string): Promise<ApiSuccess> {
    this.blockBackendWrite('Feedback read updates');
    return this.call<ApiSuccess>('feedback.read', { id });
  }

  async saveDeviceToken(studentId: string, token: string): Promise<ApiSuccess> {
    this.blockBackendWrite('Device-token registration');
    return this.call<ApiSuccess>('saveDeviceToken', { studentId, token });
  }

  /**
   * Leave / absent self-reporting (owner spec 14-Oct-2026). The mentor tracker
   * shows these days as Leave/Absent instead of Missed and the 23:00 / 07:00 /
   * 14:00 "tracker missing" reminders skip them.
   */
  async getAttendanceStatus(studentId: string): Promise<AttendanceStatus> {
    return this.call<AttendanceStatus>('attendance.status', { studentId });
  }

  async markAbsent(studentId: string, payload: { date?: string; reason?: string }): Promise<ApiSuccess> {
    return this.call<ApiSuccess>('attendance.markAbsent', { studentId, ...payload });
  }

  async requestLeave(
    studentId: string,
    payload: { from: string; to: string; reason?: string },
  ): Promise<ApiSuccess> {
    return this.call<ApiSuccess>('attendance.requestLeave', { studentId, ...payload });
  }

  async cancelLeave(studentId: string, leaveId: string): Promise<ApiSuccess> {
    return this.call<ApiSuccess>('attendance.cancelLeave', { studentId, leaveId });
  }

  /** Remove a self-reported absent day (up to 3 days back). Backend
   * attendance.cancelLeave accepts a plain date for absent rows — owner asked
   * students to see and undo their absent marks in Recent sessions (28 Oct). */
  async removeAbsent(studentId: string, date: string): Promise<ApiSuccess> {
    return this.call<ApiSuccess>('attendance.cancelLeave', { studentId, date });
  }
}

export const api = new ApiClient();
