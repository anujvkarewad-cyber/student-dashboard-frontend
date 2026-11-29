export type Student = {
  success?: boolean;
  message?: string;
  code?: 'wrong_password' | 'not_found' | 'group_closed' | 'server_unreachable' | string;
  forcePasswordChange?: boolean;
  studentId: string;
  studentName: string;
  caLevel?: string;
  group?: string;
  email?: string;
  phone?: string;
  joinedOn?: string;
  attempt?: string;
  batch?: string;
  targetHours?: number;
};

export type Stats = {
  streak?: number;
  todayHours?: number;
  weeklyHours?: number;
  monthlyHours?: number;
  totalHours?: number;
  averageHours?: number;
  totalEntries?: number;
  lastSubmission?: string;
  rank?: number;
  weeklyRank?: number;
  monthlyRank?: number;
  last7?: number[];
};

export type StudyLog = {
  date: string;
  topic?: string;
  hours: number;
  proof?: string;
};

export type LeaderboardEntry = {
  rank: number;
  studentId: string;
  studentName: string;
  weeklyHours?: number;
  totalHours?: number;
  streak?: number;
  status?: string;
  rankOverall?: number;
  rankWeekly?: number;
  weekStart?: string;
  weekEnd?: string;
};

export type WeeklyReport = {
  weekOf: string;
  level?: string;
  weeklyHours?: number;
  streak?: number;
  rank?: number;
};

export type Announcement = {
  title: string;
  message?: string;
  body?: string;
  date?: string;
};

export type MentorNote = {
  date?: string;
  note: string;
};

export type StudyNote = {
  id: string;
  title: string;
  description?: string;
  date?: string;
  subject?: string;
  category?: string;
  /** Mentor-set chapter label ("Ch 2 — Audit Strategy") — becomes a folder. */
  chapter?: string;
  fileId?: string;
  url?: string;
};

export type MentorFeedback = {
  id: string;
  mentor?: string;
  date?: string;
  time?: string;
  message: string;
};

export type ProofFile = {
  fileName: string;
  mimeType: string;
  base64: string;
};

export type StudyLogPayload = {
  date: string;
  hours: number;
  studiedAsPlanned: 'Yes' | 'No' | 'Maybe';
  reason: string;
  subjects: string;
  targetCompleted: string;
  tomorrowTarget: string;
  mentorSupport: string;
  /** Cloudflare uploads the binary directly to Drive before this JSON write. */
  proofUrl?: string;
  /** Legacy field retained only for old mock fixtures during migration. */
  proofFile?: ProofFile | null;
};

export type ApiSuccess = {
  success: boolean;
  message?: string;
  proofUrl?: string;
};

export type AppRelease = {
  version: string;
  versionCode: number;
  minimumVersionCode?: number;
  apkUrl: string;
  releaseNotes?: string;
  forceUpdate?: boolean;
  publishedAt?: string;
};

export type DashboardData = {
  stats: Stats;
  studyLog: StudyLog[];
  leaderboard: LeaderboardEntry[];
  reports: WeeklyReport[];
  announcements: Announcement[];
  mentorNotes: MentorNote[];
  studyNotes: StudyNote[];
  feedback: MentorFeedback[];
};

/** On-leave / absent self-reporting (student app <-> mentor tracker). */
export type LeaveRecord = {
  leaveId: string;
  from: string;
  to: string;
  days: number;
  reason: string;
  source?: string;
  /** true when today falls inside this range */
  active: boolean;
};

export type AttendanceStatus = {
  studentId: string;
  today: string;
  /** "leave" | "absent" | "none" */
  status: string;
  reason: string;
  recordId: string;
  leaves: LeaveRecord[];
  recentAbsent: { date: string; reason: string }[];
  limits: { maxLeaveDays: number; backfillDays: number };
};

export type SolvedAssignedChapter = {
  chapterId: string;
  subject: string;
  chapterName: string;
  targetQuestions?: number;
  dueDate?: string;
  submitted: boolean;
  questionsSolved?: number;
  submittedDate?: string;
  proofUrl?: string;
};

export type SolvedDayItem = {
  subject: string;
  chapterId?: string;
  chapterName?: string;
  sheetName?: string;
  count: number;
  proofUrl?: string;
  notes?: string;
};

export type SolvedDayEntry = {
  date: string;
  totalQuestions?: number;
  items?: SolvedDayItem[];
};

export type SolvedQuestionsSummary = {
  entries: SolvedDayEntry[];
  assignedChapters: SolvedAssignedChapter[];
  bySubject?: Record<string, number>;
  todaySubjects?: string[];
  todaySubmitted?: boolean;
  totalQuestions: number;
  totalSheets: number;
  daysSubmitted?: number;
  streak?: number;
};

export type AddSolvedQuestionsPayload = {
  date: string;
  chapterId?: string;
  subject?: string;
  sheetName?: string;
  count?: number;
  notes?: string;
  proofUrl?: string;
  solvedQuestions?: Array<{
    chapterId?: string;
    subject?: string;
    sheetName?: string;
    count: number;
    notes?: string;
    proofUrl?: string;
  }>;
};
