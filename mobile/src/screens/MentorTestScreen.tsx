import { Ionicons } from '@expo/vector-icons';
import { useRoute } from '@react-navigation/native';
import type { RouteProp } from '@react-navigation/native';
import * as DocumentPicker from 'expo-document-picker';
import * as ImagePicker from 'expo-image-picker';
import * as LegacyFileSystem from 'expo-file-system/legacy';
import React, { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Card, ErrorBanner, PrimaryButton } from '../components/ui';
import { useAuth } from '../context/AuthContext';
import type { RootStackParamList } from '../navigation/types';
import {
  fetchPdfBase64,
  getPaperMeta,
  MAX_UPLOAD_BYTES,
  submitMcqAnswers,
  submitSelfMarks,
  uploadAnswerSheet,
  type PaperMeta,
} from '../services/mentorTests';
import { drivePreviewUrl, testDocumentPreviewUrl } from '../services/testDocumentLinks';
import { PDF_VIEWER_HTML } from '../services/pdfViewerBundle';
import { colors, radius, spacing } from '../theme';

// react-native-webview has no web implementation - load it lazily like NotePreviewScreen.
const NativeWebView: any =
  Platform.OS === 'web' ? null : (require('react-native-webview').WebView as any);

/** Proven in NotePreviewScreen: hide Drive's download/print/export controls. */
const hideDownloadControls = `
  (function protectPreview() {
    var style = document.createElement('style');
    style.innerHTML = [
      '[aria-label*="Download" i]',
      '[data-tooltip*="Download" i]',
      '[aria-label*="Print" i]',
      '[data-tooltip*="Print" i]',
      'a[download]',
      'a[href*="export=download"]',
      'a[href*="/uc?"]'
    ].join(',') + '{display:none!important;visibility:hidden!important;pointer-events:none!important;}';
    document.documentElement.appendChild(style);
    document.addEventListener('contextmenu', function(event) { event.preventDefault(); });
    document.addEventListener('dragstart', function(event) { event.preventDefault(); });
    new MutationObserver(function() {
      document.querySelectorAll('[aria-label*="Download" i],[data-tooltip*="Download" i],[aria-label*="Print" i],[data-tooltip*="Print" i],a[download],a[href*="export=download"],a[href*="/uc?"]').forEach(function(node) { node.remove(); });
    }).observe(document.documentElement, { childList: true, subtree: true });
  })();
  true;
`;

const zoomScript = (value: number) => `
  (function applyProtectedPreviewZoom() {
    var scale = ${value / 100};
    document.documentElement.style.setProperty('zoom', String(scale), 'important');
  })();
  true;
`;

/**
 * Mentor Test screen - simple two-action format (owner-approved):
 *   [ Open Question Paper ]  [ Upload Answer Sheet ]
 * No "Step 1/2/3" labels. After upload: answer key + marking scheme +
 * marks/mistakes submit appear. MCQ tests render questions directly.
 *
 * Upload status and marks submission are SEPARATE states, both refreshed from
 * the server on open (answerSheetUploaded / uploadedAnswerUrl / *Allowed flags):
 *  - answerSheetUploaded  -> "Uploaded" status + "View uploaded sheet" action;
 *    the upload form never comes back as the primary action (only as an
 *    explicit late re-upload when the mentor reopens with answerUploadAllowed).
 *  - marksSubmissionAllowed -> the marks/remarks form stays available even
 *    when the sheet was uploaded earlier; selfMarksSubmitted/selfMarks seed a
 *    resume/edit state.
 * The student's uploaded sheet (uploadedAnswerUrl) is NEVER shown as the
 * mentor's answer key (answerSheetUrl).
 */
export const MentorTestScreen = () => {
  const route = useRoute<RouteProp<RootStackParamList, 'MentorTest'>>();
  const testId = route.params.testId;
  const { student } = useAuth();

  const [meta, setMeta] = useState<PaperMeta | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const [viewerError, setViewerError] = useState('');
  const [viewerAttempt, setViewerAttempt] = useState(0);

  const [uploadedUrl, setUploadedUrl] = useState('');
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState('');
  const [uploadSeconds, setUploadSeconds] = useState(0);
  const [uploadSize, setUploadSize] = useState('');
  const [pickerOpen, setPickerOpen] = useState(false);

  const [evaluated, setEvaluated] = useState<{ score?: number; total?: number } | null>(null);
  // Self-evaluation already sent to the mentor (selfMarksSubmitted/selfMarks
  // from the server, or a successful submit in this session) — resume/edit state.
  const [selfSubmitted, setSelfSubmitted] = useState<{ marks: number | null; remarks: string } | null>(null);
  const [editingSelf, setEditingSelf] = useState(false);
  const [marksInput, setMarksInput] = useState('');
  const [remarks, setRemarks] = useState('');
  const [marksError, setMarksError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const [viewer, setViewer] = useState<{ label: string; url: string; b64?: string } | null>(null);
  const [zoomPercent, setZoomPercent] = useState(100);
  const [textDoc, setTextDoc] = useState<{ label: string; text: string } | null>(null);
  const viewerRef = useRef<any>(null);
  const viewerReady = useRef(false);

  const [answers, setAnswers] = useState<Record<string, string>>({});

  // Elapsed-seconds ticker so students can tell a slow upload is still alive.
  useEffect(() => {
    if (!uploading) { setUploadSeconds(0); return; }
    const t = setInterval(() => setUploadSeconds((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [uploading]);

  useEffect(() => {
    let alive = true;
    // Never carry one test's upload/marks state into another test.
    setLoading(true);
    setUploadedUrl('');
    setEvaluated(null);
    setSelfSubmitted(null);
    setEditingSelf(false);
    setViewer(null);
    setTextDoc(null);
    setMarksInput('');
    setRemarks('');
    setAnswers({});
    (async () => {
      try {
        const m = await getPaperMeta(testId);
        if (!alive) return;
        setMeta(m);
        setEvaluated(m.previousEvaluation || null);
        // Server-side upload status — reopening the screen must not offer the
        // upload form again when the sheet is already stored.
        setUploadedUrl(m.uploadedAnswerUrl || '');
        if (m.selfMarksSubmitted && !m.previousEvaluation) {
          setSelfSubmitted({ marks: m.selfMarks, remarks: m.selfRemarks });
        }
        if (m.selfMarks != null) setMarksInput(String(m.selfMarks));
        if (m.selfRemarks) setRemarks(m.selfRemarks);
        setError(m.previousEvaluationUnavailable ? 'Previous submission status could not be checked. Reopen this test to retry; you do not need to upload again just to check its status.' : '');
      } catch (e) {
        if (alive) setError(e instanceof Error ? e.message : 'Could not load this test.');
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => { alive = false; };
  }, [testId]);

  /** Best-effort re-sync with the server after an upload/marks submit.
   *  Local state already reflects the action; a failed refresh never rolls it back. */
  const refreshMeta = async () => {
    try {
      const m = await getPaperMeta(testId);
      setMeta(m);
      if (m.previousEvaluation) setEvaluated(m.previousEvaluation);
      if (m.uploadedAnswerUrl) setUploadedUrl((current) => current || m.uploadedAnswerUrl || '');
      if (m.selfMarksSubmitted && !m.previousEvaluation) {
        setSelfSubmitted((current) => current || { marks: m.selfMarks, remarks: m.selfRemarks });
      }
    } catch {
      /* keep the locally confirmed state */
    }
  };

  // Upload status and marks permissions are separate gates:
  //  - upload re-opens only on an explicit answerUploadAllowed (late reopen);
  //  - marks open on explicit permission, or legacy unlock (uploaded/submitted/evaluated).
  const answerUploaded = Boolean(uploadedUrl) || meta?.answerSheetUploaded === true;
  const uploadOpen = answerUploaded ? meta?.answerUploadAllowed === true : meta?.answerUploadAllowed !== false;
  const marksOpen =
    meta?.marksSubmissionAllowed !== false &&
    (meta?.marksSubmissionAllowed === true || answerUploaded || Boolean(selfSubmitted) || Boolean(evaluated));
  // Answer key + marking scheme unlock (mentor docs) — the student's uploaded
  // sheet is a different document and is never shown as the key.
  const docsOpen = answerUploaded || Boolean(selfSubmitted) || Boolean(evaluated) || meta?.marksSubmissionAllowed === true;
  const isPaper = (meta?.kind || 'mcq-test') === 'paper-test';
  const isMcq = !isPaper && (meta?.questions.length ?? 0) > 0;
  const hasAnswerDoc = Boolean(meta?.answerSheetUrl || meta?.answerSheetText);
  const hasMarkingDoc = Boolean(meta?.markingSchemeUrl || meta?.markingSchemeText);

  const openProtected = async (url: string | null, label: string) => {
    if (!url) return;
    setError('');
    setViewerError('');
    try { testDocumentPreviewUrl(url); } catch { setError('Invalid document link. Please ask your mentor to check this attachment.'); return; }
    setZoomPercent(100);
    viewerReady.current = false;
    const driveId = drivePreviewUrl(url);
    // Drive docs render through the /preview embed on BOTH platforms:
    // native -> WebView, web (sandbox preview) -> inline iframe. No popups,
    // because the sandboxed preview iframe blocks window.open().
    if (driveId || Platform.OS === 'web') {
      setViewer({ label, url });
      return;
    }
    try {
      const b64 = await fetchPdfBase64(url); // memory only - never written to disk
      setViewer({ label, url, b64 });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not open the document.');
    }
  };

  useEffect(() => {
    if (viewer && drivePreviewUrl(viewer.url) && viewerRef.current) {
      viewerRef.current.injectJavaScript(zoomScript(zoomPercent));
    }
  }, [zoomPercent, viewer]);

  const openAnswerDoc = () => {
    // Mentor's answer KEY (backend `answerSheetUrl`) — never the student's upload.
    if (meta?.answerSheetUrl) void openProtected(meta.answerSheetUrl, 'Answer Key');
    else if (meta?.answerSheetText) setTextDoc({ label: 'Answer Key', text: meta.answerSheetText });
  };
  const openUploadedSheet = () => {
    // Student's own uploaded sheet (backend `uploadedAnswerUrl`).
    if (uploadedUrl) void openProtected(uploadedUrl, 'Your Uploaded Answer Sheet');
  };
  const openMarkingDoc = () => {
    if (meta?.markingSchemeUrl) void openProtected(meta.markingSchemeUrl, 'Marking Scheme');
    else if (meta?.markingSchemeText) setTextDoc({ label: 'Marking Scheme', text: meta.markingSchemeText });
  };

  const pickAndUpload = async (source: 'camera' | 'gallery' | 'file') => {
    if (uploading) return;
    setPickerOpen(false);
    setUploadError('');
    try {
      let uri = '';
      let name = `answer-${Date.now()}.jpg`;
      let mime = 'image/jpeg';
      if (source === 'camera') {
        const r = await ImagePicker.launchCameraAsync({ quality: 0.75 });
        if (r.canceled || !r.assets?.length) return;
        uri = r.assets[0].uri;
        mime = r.assets[0].mimeType || mime;
      } else if (source === 'gallery') {
        const r = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images'], quality: 0.85 });
        if (r.canceled || !r.assets?.length) return;
        uri = r.assets[0].uri;
        mime = r.assets[0].mimeType || mime;
      } else {
        const r = await DocumentPicker.getDocumentAsync({ type: ['application/pdf', 'image/*'], copyToCacheDirectory: true });
        if (r.canceled || !r.assets?.length) return;
        uri = r.assets[0].uri;
        name = r.assets[0].name || name;
        mime = r.assets[0].mimeType || (name.toLowerCase().endsWith('.pdf') ? 'application/pdf' : mime);
      }
      const info = await LegacyFileSystem.getInfoAsync(uri);
      const size = (info as { size?: number }).size || 0;
      if (size > MAX_UPLOAD_BYTES) {
        setUploadError('File is larger than 10 MB. Photograph fewer pages or compress the PDF, then try again.');
        return;
      }
      setUploadSize(`${(size / (1024 * 1024)).toFixed(1)} MB`);
      setUploading(true);
      const base64 = await LegacyFileSystem.readAsStringAsync(uri, { encoding: LegacyFileSystem.EncodingType.Base64 });
      const url = await uploadAnswerSheet({ base64, mimeType: mime, filename: name });
      setUploadedUrl(url);
      // Pull the authoritative upload status/permissions from the server so
      // the form state (uploaded, late-reopen, filename) matches the backend.
      void refreshMeta();
    } catch (e) {
      setUploadError(e instanceof Error ? `Upload failed: ${e.message}` : 'Upload failed. Try again.');
    } finally {
      setUploading(false);
    }
  };

  const submit = async () => {
    if (submitting) return;
    setMarksError('');
    const marks = Number(marksInput);
    const max = meta?.maxMarks ?? null;
    if (marksInput.trim() === '' || Number.isNaN(marks) || marks < 0) {
      setMarksError('Enter the marks you scored.');
      return;
    }
    if (max != null && marks > max) {
      setMarksError(`Marks cannot be greater than ${max}.`);
      return;
    }
    setSubmitting(true);
    try {
      // answerUrl is optional — the backend can resolve the saved upload link.
      await submitSelfMarks({ testId, selfMarks: marks, remarks, answerUrl: uploadedUrl || undefined });
      // Self-marks are a SUBMITTED state (editable while allowed), not an
      // instant "evaluated" — the mentor score arrives separately.
      setSelfSubmitted({ marks, remarks });
      setEditingSelf(false);
      void refreshMeta();
    } catch (e) {
      setMarksError(e instanceof Error ? e.message : 'Submit failed. Try again.');
    } finally {
      setSubmitting(false);
    }
  };

  const submitMcq = async () => {
    if (submitting || !meta) return;
    setMarksError('');
    if (Object.keys(answers).length < meta.questions.length) {
      setMarksError(`Answer all questions before submitting (${Object.keys(answers).length}/${meta.questions.length} done).`);
      return;
    }
    setSubmitting(true);
    try {
      const res = await submitMcqAnswers({ testId, answers });
      setEvaluated({ score: res.score, total: res.total });
    } catch (e) {
      setMarksError(e instanceof Error ? e.message : 'Submit failed. Try again.');
    } finally {
      setSubmitting(false);
    }
  };

  const togglePicker = () => {
    if (Platform.OS === 'web') setUploadError('Uploads are available in the phone app (preview mode here).');
    else setPickerOpen((o) => !o);
  };

  // Shared by the first upload and an explicit mentor-reopened re-upload.
  const uploadControls = (
    <>
      {pickerOpen ? (
        <View style={styles.pickerRow}>
          <Pressable style={styles.pickBtn} onPress={() => void pickAndUpload('camera')}>
            <Ionicons name="camera" size={20} color={colors.primary} />
            <Text style={styles.pickLabel}>Camera</Text>
          </Pressable>
          <Pressable style={styles.pickBtn} onPress={() => void pickAndUpload('gallery')}>
            <Ionicons name="images" size={20} color={colors.primary} />
            <Text style={styles.pickLabel}>Gallery</Text>
          </Pressable>
          <Pressable style={styles.pickBtn} onPress={() => void pickAndUpload('file')}>
            <Ionicons name="document" size={20} color={colors.primary} />
            <Text style={styles.pickLabel}>PDF</Text>
          </Pressable>
        </View>
      ) : null}
      {uploading ? (
        <View style={styles.progressRow}>
          <ActivityIndicator color={colors.primary} />
          <View style={{ flex: 1 }}>
            <Text style={styles.progressText}>
              Uploading… {uploadSeconds}s{uploadSize ? ` (${uploadSize})` : ''}
            </Text>
            <Text style={styles.progressHint}>
              Large PDFs can take 30–120s on mobile data — please keep this screen open. If it fails, the original file is kept and you can retry (Wi-Fi is best for multi-MB PDFs).
            </Text>
          </View>
        </View>
      ) : null}
      {uploadError ? <Text style={styles.errorText}>{uploadError}</Text> : null}
    </>
  );

  const feedViewer = async () => {
    const wv = viewerRef.current;
    const b64 = viewer?.b64;
    if (!wv || !b64 || viewerReady.current) return;
    const CH = 262144;
    for (let i = 0; i < b64.length; i += CH) {
      const chunk = JSON.stringify(b64.slice(i, i + CH));
      await wv.injectJavaScript(`window.__pushChunk(${chunk}); true;`);
    }
    await wv.injectJavaScript(`window.__render(); true;`);
    viewerReady.current = true;
  };

  return (
    <SafeAreaView style={styles.page} edges={['top']}>
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={styles.flex}>
        <ScrollView contentContainerStyle={styles.content} showsVerticalScrollIndicator={false} keyboardShouldPersistTaps="handled">
          <View style={styles.header}>
            <Text style={styles.title}>{meta?.title || 'Mentor test'}</Text>
            <Text style={styles.subtitle}>
              {[meta?.subject, meta?.maxMarks ? `${meta.maxMarks} marks` : null, meta?.durationMinutes ? `${meta.durationMinutes} min` : null]
                .filter(Boolean)
                .join(' · ') || 'Paper test'}
            </Text>
          </View>

          {meta?.mentorRemark ? (
            <Card style={styles.mentorRemarkCard}>
              <View style={styles.mentorRemarkHeading}>
                <Ionicons name="chatbubble-ellipses" size={16} color={colors.primary} />
                <Text style={styles.mentorRemarkTitle}>Mentor's remark</Text>
              </View>
              <Text style={styles.mentorRemarkText}>{meta.mentorRemark}</Text>
            </Card>
          ) : null}

          {error ? <ErrorBanner message={error} /> : null}

          {loading ? (
            <Card style={styles.card}><ActivityIndicator color={colors.primary} /></Card>
          ) : evaluated ? (
            <Card style={styles.evalCard}>
              <Text style={styles.evalTitle}>✅ Test Evaluated</Text>
              <Text style={styles.evalScore}>{evaluated.score} / {evaluated.total ?? '?'}</Text>
              <Text style={styles.evalSub}>Your self-evaluation has been recorded and sent to your mentor.</Text>
              {meta?.paperUrl ? <PrimaryButton label="📄 Open Question Paper" icon="document-text-outline" variant="secondary" onPress={() => void openProtected(meta.paperUrl, 'Question Paper')} /> : null}
              {answerUploaded && uploadedUrl ? <PrimaryButton label="👁 View Uploaded Sheet" icon="eye-outline" variant="secondary" onPress={openUploadedSheet} /> : null}
              {hasAnswerDoc ? <PrimaryButton label="🔑 Open Answer Key" icon="key-outline" variant="secondary" onPress={openAnswerDoc} /> : null}
              {hasMarkingDoc ? <PrimaryButton label="📊 Marking Scheme" icon="list-outline" variant="secondary" onPress={openMarkingDoc} /> : null}
            </Card>
          ) : isMcq ? (
            <>
              <Card style={styles.card}>
                <PrimaryButton label="📄 Open Question Paper" icon="document-text-outline" onPress={() => void openProtected(meta?.paperUrl ?? null, 'Question Paper')} />
                {meta?.instructions ? <Text style={styles.instructions}>{meta.instructions}</Text> : null}
              </Card>
              {meta?.questions.map((q, qi) => (
                <Card key={q.id || qi} style={styles.card}>
                  <Text style={styles.qPrompt}>Q{qi + 1}. {q.prompt}</Text>
                  {q.options.map((op) => (
                    <Pressable
                      key={op.id}
                      onPress={() => setAnswers((a) => ({ ...a, [q.id]: op.id }))}
                      style={[styles.optRow, answers[q.id] === op.id ? styles.optSel : null]}
                    >
                      <Ionicons name={answers[q.id] === op.id ? 'radio-button-on' : 'radio-button-off'} size={18} color={answers[q.id] === op.id ? colors.primary : colors.muted} />
                      <Text style={styles.optText}>{op.id}. {op.text}</Text>
                    </Pressable>
                  ))}
                </Card>
              ))}
              <Card style={styles.card}>
                <Text style={styles.muted}>Answered {Object.keys(answers).length} of {meta?.questions.length ?? 0}</Text>
                {marksError ? <Text style={styles.errorText}>{marksError}</Text> : null}
                <PrimaryButton label="Submit Answers" icon="checkmark-circle-outline" loading={submitting} onPress={() => void submitMcq()} />
              </Card>
            </>
          ) : (
            <>
              {/* Two big actions - no step numbers */}
              <Card style={styles.card}>
                <PrimaryButton label="📄 Open Question Paper" icon="document-text-outline" onPress={() => void openProtected(meta?.paperUrl ?? null, 'Question Paper')} />
                {!meta?.paperUrl ? <Text style={styles.errorText}>No question paper attached to this test.</Text> : null}
                {meta?.instructions ? <Text style={styles.instructions}>{meta.instructions}</Text> : null}
              </Card>

              {/* Upload status/action — separate state from marks submission.
                  Once uploaded, this card shows the stored sheet, never the
                  primary upload form again (unless the mentor reopens it). */}
              <Card style={styles.card}>
                {answerUploaded ? (
                  <View style={styles.uploadedStack}>
                    <View style={styles.okBox}>
                      <Ionicons name="cloud-done" size={20} color={colors.teal} />
                      <View style={styles.uploadedCopy}>
                        <Text style={styles.okText}>Answer sheet uploaded</Text>
                        <Text style={styles.uploadedMeta}>
                          {[
                            meta?.uploadedAnswerFilename,
                            meta?.answerUploadedAt
                              ? new Date(meta.answerUploadedAt).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
                              : null,
                            meta?.submissionStatus ? `status: ${meta.submissionStatus}` : null,
                          ].filter(Boolean).join(' · ')}
                        </Text>
                      </View>
                    </View>
                    {uploadedUrl ? (
                      <PrimaryButton label="👁 View uploaded sheet" icon="eye-outline" variant="secondary" onPress={openUploadedSheet} />
                    ) : (
                      <Text style={styles.muted}>Your sheet is saved on the server. Reopen this test if its link does not appear yet.</Text>
                    )}
                    {uploadOpen ? (
                      <>
                        <Text style={styles.reopenNote}>Your mentor reopened uploads — you can replace your answer sheet.</Text>
                        <PrimaryButton label="⬆️ Upload Again" icon="cloud-upload-outline" loading={uploading} onPress={togglePicker} />
                        {uploadControls}
                      </>
                    ) : null}
                  </View>
                ) : uploadOpen ? (
                  <>
                    <PrimaryButton label="⬆️ Upload Answer Sheet" icon="cloud-upload-outline" loading={uploading} onPress={togglePicker} />
                    {uploadControls}
                  </>
                ) : (
                  <View style={styles.lockedBox}>
                    <Ionicons name="lock-closed" size={18} color={colors.muted} />
                    <Text style={styles.muted}>Uploads are closed for this test. Ask your mentor if you need to upload or replace your answer sheet.</Text>
                  </View>
                )}
              </Card>

              {/* Mentor's documents (answer KEY + marking scheme) — never the
                  student's uploaded sheet, which lives in the card above. */}
              {docsOpen ? (
                <Card style={styles.card}>
                  <View style={styles.duoRow}>
                    <View style={styles.duoHalf}>
                      <PrimaryButton label="🔑 Answer Key" icon="key-outline" onPress={openAnswerDoc} />
                    </View>
                    <View style={styles.duoHalf}>
                      <PrimaryButton label="📊 Marking Scheme" icon="list-outline" variant="secondary" onPress={openMarkingDoc} />
                    </View>
                  </View>
                  {!hasAnswerDoc ? <Text style={styles.errorText}>Mentor has not provided an answer key.</Text> : null}
                  {!hasMarkingDoc ? <Text style={styles.errorText}>Mentor has not provided a marking scheme.</Text> : null}
                </Card>
              ) : null}

              {/* Marks submission — its own gate (marksSubmissionAllowed), kept
                  separate from the upload state and resumable/editable from
                  selfMarksSubmitted/selfMarks. */}
              {selfSubmitted && !editingSelf ? (
                <Card style={styles.selfDoneCard}>
                  <View style={styles.marksHead}>
                    <Ionicons name="checkmark-circle" size={18} color={colors.teal} />
                    <Text style={styles.marksTitle}>Self-Evaluation Submitted</Text>
                    <Text style={styles.marksBadge}>Sent to mentor</Text>
                  </View>
                  <Text style={styles.selfDoneScore}>
                    {selfSubmitted.marks ?? '—'}{meta?.maxMarks ? ` / ${meta.maxMarks}` : ''} marks
                  </Text>
                  {selfSubmitted.remarks ? <Text style={styles.selfDoneRemarks}>“{selfSubmitted.remarks}”</Text> : null}
                  <Text style={styles.muted}>Your mentor can see the marks you gave yourself.</Text>
                  {marksOpen ? (
                    <PrimaryButton label="✏️ Edit Self-Evaluation" icon="create-outline" variant="secondary" onPress={() => {
                      setEditingSelf(true);
                      if (selfSubmitted.marks != null) setMarksInput(String(selfSubmitted.marks));
                      setRemarks(selfSubmitted.remarks);
                      setMarksError('');
                    }} />
                  ) : (
                    <Text style={styles.muted}>Self-evaluation is closed for this test.</Text>
                  )}
                </Card>
              ) : marksOpen ? (
                <Card style={styles.card}>
                  {selfSubmitted && editingSelf ? (
                    <Text style={styles.editingNote}>Previously submitted — update the values below and resubmit.</Text>
                  ) : null}
                  <Text style={styles.label}>Marks obtained{meta?.maxMarks ? ` (out of ${meta.maxMarks})` : ''}</Text>
                  <TextInput
                    style={styles.input}
                    keyboardType="number-pad"
                    placeholder="e.g. 45"
                    placeholderTextColor={colors.muted}
                    value={marksInput}
                    onChangeText={setMarksInput}
                  />
                  <Text style={styles.label}>What mistakes did you make? (self-analysis)</Text>
                  <TextInput
                    style={[styles.input, styles.textarea]}
                    multiline
                    numberOfLines={4}
                    placeholder="e.g. Silly sign errors in Q3, missed units in Q5…"
                    placeholderTextColor={colors.muted}
                    value={remarks}
                    onChangeText={setRemarks}
                  />
                  {marksError ? <Text style={styles.errorText}>{marksError}</Text> : null}
                  <PrimaryButton
                    label={selfSubmitted ? 'Update Self-Evaluation' : 'Final Submit'}
                    icon="checkmark-circle-outline"
                    loading={submitting}
                    onPress={() => void submit()}
                  />
                  {selfSubmitted && editingSelf ? (
                    <PrimaryButton label="Cancel" icon="close" variant="secondary" onPress={() => { setEditingSelf(false); setMarksError(''); }} />
                  ) : null}
                </Card>
              ) : (
                <Card style={styles.card}>
                  <View style={styles.lockedBox}>
                    <Ionicons name="lock-closed" size={18} color={colors.muted} />
                    <Text style={styles.muted}>
                      {answerUploaded || Boolean(selfSubmitted)
                        ? 'Marks submission is closed for this test right now. Your mentor can reopen it later.'
                        : 'After you upload the answer sheet, the answer key, marking scheme and marks submission open up.'}
                    </Text>
                  </View>
                </Card>
              )}
            </>
          )}
        </ScrollView>
      </KeyboardAvoidingView>

      {/* Protected in-app document viewer (notes-format Drive embed) */}
      <Modal visible={Boolean(viewer) && Platform.OS !== 'web'} transparent={false} animationType="slide" onRequestClose={() => setViewer(null)}>
        <SafeAreaView style={styles.viewerPage} edges={['top', 'bottom']}>
          <View style={styles.viewerBar}>
            <Text style={styles.viewerTitle} numberOfLines={1}>{viewer?.label || 'Document'}</Text>
            {(viewer ? drivePreviewUrl(viewer.url) : null) ? (
              <View style={styles.zoomBox}>
                <Pressable style={styles.zoomBtn} onPress={() => setZoomPercent((z) => Math.max(60, z - 20))}><Ionicons name="remove" size={18} color="#fff" /></Pressable>
                <Text style={styles.zoomLabel}>{zoomPercent}%</Text>
                <Pressable style={styles.zoomBtn} onPress={() => setZoomPercent((z) => Math.min(220, z + 20))}><Ionicons name="add" size={18} color="#fff" /></Pressable>
              </View>
            ) : null}
            <Pressable style={styles.viewerClose} onPress={() => setViewer(null)}>
              <Ionicons name="close" size={22} color="#fff" />
            </Pressable>
          </View>
          {viewerError ? <View accessibilityRole="alert" style={styles.card}>
            <Text style={styles.errorText}>{viewerError}</Text>
            <PrimaryButton label="Retry document" onPress={() => { setViewerError(''); viewerReady.current = false; setViewerAttempt(n => n + 1); }} />
          </View> : null}
          {viewer && NativeWebView ? (
            drivePreviewUrl(viewer.url) ? (
              <NativeWebView
                ref={viewerRef}
                key={`${viewer.url}:${viewerAttempt}`}
                source={{ uri: drivePreviewUrl(viewer.url)! }}
                onError={() => setViewerError('The document could not load. Check your connection and retry. If it still fails, tell your mentor which test and document.')}
                onHttpError={(event: any) => {
                  // An unrelated Drive font/image error must not label the PDF
                  // itself inaccessible. Handle the main preview request only.
                  const failedUrl = event.nativeEvent?.url;
                  const preview = drivePreviewUrl(viewer.url)!;
                  if (!failedUrl || failedUrl.split('?')[0] === preview.split('?')[0]) {
                    setViewerError('Document access failed. Retry once; if it still fails, ask your mentor to check the file access.');
                  }
                }}
                javaScriptEnabled
                domStorageEnabled
                injectedJavaScript={hideDownloadControls}
                style={styles.viewerWeb}
              />
            ) : (
              <NativeWebView
                ref={viewerRef}
                key={`${viewer.url}:${viewerAttempt}`}
                source={{ html: PDF_VIEWER_HTML }}
                onError={() => setViewerError('The document viewer could not load. Please retry.')}
                originWhitelist={['*']}
                javaScriptEnabled
                scrollEnabled
                onLoadEnd={() => void feedViewer()}
                onMessage={(e: any) => {
                  const d = e.nativeEvent.data;
                  if (typeof d === 'string' && d.startsWith('error:')) setViewerError('This document could not be displayed. Retry, or ask your mentor to check the file.');
                }}
                style={styles.viewerWeb}
              />
            )
          ) : null}
          <Text style={styles.viewerHint}>Protected document · sharing disabled</Text>
        </SafeAreaView>
      </Modal>

      {/* WEB (sandbox preview) viewer: the sandboxed preview iframe blocks
          window.open(), so instead of a new tab we render the SAME Drive
          /preview embed inline through an iframe - closest web parity to the
          native WebView. Zoom is not injectable cross-origin, so it is omitted. */}
      {Platform.OS === 'web' && viewer ? (
        <View style={styles.webViewerRoot}>
          <View style={styles.viewerBar}>
            <Text style={styles.viewerTitle} numberOfLines={1}>{viewer.label}</Text>
            <Pressable style={styles.viewerClose} onPress={() => setViewer(null)}>
              <Ionicons name="close" size={22} color="#fff" />
            </Pressable>
          </View>
          {React.createElement('iframe', {
            key: viewer.url,
            src: testDocumentPreviewUrl(viewer.url),
            title: viewer.label,
            style: { flex: 1, width: '100%', border: 'none', backgroundColor: '#525659' },
          })}
          <Text style={styles.viewerHint}>Protected preview · sharing disabled</Text>
        </View>
      ) : null}

      {/* Protected TEXT document (marking scheme / answer sheet sent as text) */}
      <Modal visible={Boolean(textDoc)} transparent animationType="slide" onRequestClose={() => setTextDoc(null)}>
        <View style={styles.textOverlay}>
          <View style={styles.textCard}>
            <View style={styles.textBar}>
              <Text style={styles.textTitle} numberOfLines={1}>{textDoc?.label || 'Document'}</Text>
              <Pressable onPress={() => setTextDoc(null)}><Ionicons name="close" size={20} color={colors.ink} /></Pressable>
            </View>
            <ScrollView style={styles.textScroll} showsVerticalScrollIndicator>
              <Text style={styles.textBody}>{textDoc?.text}</Text>
            </ScrollView>
            <Text style={styles.textHint}>Protected · {student?.studentId} · sharing disabled</Text>
          </View>
        </View>
      </Modal>
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: colors.canvas },
  flex: { flex: 1 },
  content: { paddingHorizontal: spacing.lg, paddingBottom: spacing.xxxl },
  header: { paddingTop: spacing.lg, paddingBottom: spacing.md },
  title: { color: colors.ink, fontSize: 20, fontWeight: '900' },
  subtitle: { color: colors.muted, fontSize: 11, marginTop: 2 },
  card: { padding: spacing.lg, marginBottom: spacing.md },
  mentorRemarkCard: { padding: spacing.lg, marginBottom: spacing.md, backgroundColor: colors.primarySoft },
  mentorRemarkHeading: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  mentorRemarkTitle: { color: colors.primary, fontSize: 12, fontWeight: '900' },
  mentorRemarkText: { color: colors.ink, fontSize: 12, lineHeight: 18, marginTop: spacing.sm },
  muted: { color: colors.muted, fontSize: 11, lineHeight: 16, marginBottom: spacing.sm },
  instructions: { color: colors.inkSoft, fontSize: 11, lineHeight: 16, marginTop: spacing.sm },
  duoRow: { flexDirection: 'row', gap: spacing.sm },
  duoHalf: { flex: 1 },
  pickerRow: { flexDirection: 'row', gap: spacing.sm, marginTop: spacing.md },
  pickBtn: { flex: 1, alignItems: 'center', gap: 4, backgroundColor: colors.canvas, borderRadius: radius.md, paddingVertical: spacing.md },
  pickLabel: { color: colors.inkSoft, fontSize: 10, fontWeight: '800' },
  okBox: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, backgroundColor: colors.tealSoft, borderRadius: radius.md, padding: spacing.md },
  okText: { color: colors.teal, fontSize: 11, fontWeight: '800', flex: 1 },
  uploadedStack: { gap: spacing.sm },
  uploadedCopy: { flex: 1 },
  uploadedMeta: { color: colors.inkSoft, fontSize: 9.5, marginTop: 2, flexShrink: 1 },
  reopenNote: { color: colors.amber, fontSize: 10.5, fontWeight: '700' },
  editingNote: { color: colors.purple, fontSize: 10.5, fontWeight: '700', marginBottom: spacing.sm },
  selfDoneCard: { padding: spacing.lg, marginBottom: spacing.md, gap: spacing.sm, backgroundColor: colors.tealSoft, borderColor: colors.teal, borderWidth: 1 },
  marksHead: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  marksTitle: { flex: 1, fontSize: 13.5, fontWeight: '900', color: colors.ink },
  marksBadge: { fontSize: 9, fontWeight: '900', color: colors.teal, backgroundColor: '#FFFFFF', paddingHorizontal: 8, paddingVertical: 4, borderRadius: 999, overflow: 'hidden' },
  selfDoneScore: { fontSize: 24, fontWeight: '900', color: colors.ink },
  selfDoneRemarks: { fontSize: 11.5, color: colors.inkSoft, lineHeight: 16, fontStyle: 'italic' },
  lockedBox: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, backgroundColor: colors.canvas, borderRadius: radius.md, padding: spacing.md },
  progressRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, marginTop: spacing.sm },
  progressText: { color: colors.inkSoft, fontSize: 10 },
  progressHint: { color: colors.inkSoft, fontSize: 9, marginTop: 3, opacity: 0.85 },
  errorText: { color: colors.red, fontSize: 10, marginTop: spacing.sm },
  label: { color: colors.ink, fontSize: 11, fontWeight: '800', marginBottom: 4 },
  input: { backgroundColor: colors.canvas, borderRadius: radius.md, paddingHorizontal: spacing.md, paddingVertical: spacing.sm, color: colors.ink, fontSize: 13, marginBottom: spacing.md, borderWidth: 1, borderColor: colors.border },
  textarea: { minHeight: 88, textAlignVertical: 'top' },
  evalCard: { padding: spacing.xl, alignItems: 'center', marginBottom: spacing.md },
  evalTitle: { color: colors.teal, fontSize: 15, fontWeight: '900' },
  evalScore: { color: colors.ink, fontSize: 30, fontWeight: '900', marginTop: spacing.sm },
  evalSub: { color: colors.muted, fontSize: 10, marginTop: spacing.sm, textAlign: 'center', marginBottom: spacing.md },
  qPrompt: { color: colors.ink, fontSize: 12, fontWeight: '800', lineHeight: 18, marginBottom: spacing.sm },
  optRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, paddingHorizontal: spacing.md, paddingVertical: spacing.sm, borderRadius: radius.md, marginBottom: 4, backgroundColor: colors.canvas },
  optSel: { backgroundColor: colors.primarySoft, borderWidth: 1, borderColor: colors.primary },
  optText: { color: colors.inkSoft, fontSize: 11, flex: 1, lineHeight: 16 },
  viewerPage: { flex: 1, backgroundColor: '#202124' },
  webViewerRoot: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: '#202124', zIndex: 2147483000 },
  viewerBar: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: spacing.lg, paddingVertical: spacing.sm },
  viewerTitle: { color: '#fff', fontSize: 13, fontWeight: '800', flex: 1 },
  viewerClose: { padding: spacing.xs, backgroundColor: 'rgba(255,255,255,0.15)', borderRadius: radius.sm },
  zoomBox: { flexDirection: 'row', alignItems: 'center', gap: 2, marginRight: spacing.sm },
  zoomBtn: { padding: 2, backgroundColor: 'rgba(255,255,255,0.15)', borderRadius: radius.sm },
  zoomLabel: { color: '#fff', fontSize: 10, fontWeight: '800', minWidth: 34, textAlign: 'center' },
  viewerWeb: { flex: 1, backgroundColor: '#525659' },
  viewerHint: { color: 'rgba(255,255,255,0.55)', fontSize: 9, textAlign: 'center', paddingVertical: spacing.xs },
  textOverlay: { flex: 1, backgroundColor: 'rgba(9,20,43,0.72)', justifyContent: 'center', padding: spacing.lg },
  textCard: { flex: 1, backgroundColor: colors.surface, borderRadius: radius.xl, padding: spacing.lg, marginTop: spacing.xxl, marginBottom: spacing.xxl },
  textBar: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: spacing.md },
  textTitle: { color: colors.ink, fontSize: 14, fontWeight: '900', flex: 1 },
  textScroll: { flex: 1 },
  textBody: { color: colors.inkSoft, fontSize: 12, lineHeight: 19 },
  textHint: { color: colors.muted, fontSize: 9, textAlign: 'center', marginTop: spacing.sm },
});
