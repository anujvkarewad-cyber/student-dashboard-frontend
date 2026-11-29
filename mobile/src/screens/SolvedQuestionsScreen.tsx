import { Ionicons } from '@expo/vector-icons';
import { useFocusEffect } from '@react-navigation/native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system/legacy';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Linking,
  Modal,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { api } from '../api/client';
import { PrivateProofViewer } from '../components/PrivateProofViewer';
import { Card, Chip, EmptyState, ErrorBanner, FormInput, PrimaryButton } from '../components/ui';
import { useAuth } from '../context/AuthContext';
import type { RootStackParamList } from '../navigation/types';
import { isPrivateProofLink, loadPrivateProof, type PrivateProof } from '../services/privateProof';
import { getSavedSession, getSessionGeneration } from '../storage/session';
import { colors, radius, shadow, spacing } from '../theme';
import type { SolvedAssignedChapter, SolvedQuestionsSummary } from '../types';

type Props = NativeStackScreenProps<RootStackParamList, 'SolvedQuestions'>;
type PickedProof = { uri: string; name: string; mimeType: string; size: number };

export const SOLVED_SUBJECTS = ['Accounts', 'Law', 'DT', 'GST', 'Costing', 'Audit', 'FM', 'SM'] as const;
const MAX_PROOF_BYTES = 10 * 1024 * 1024;
const PROOF_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];

const proofMimeType = (name: string, reported?: string | null) => {
  const mime = String(reported || '').split(';')[0].toLowerCase();
  if (PROOF_MIME_TYPES.includes(mime)) return mime;
  const extension = name.toLowerCase().split('.').pop();
  if (extension === 'jpg' || extension === 'jpeg') return 'image/jpeg';
  if (extension === 'png') return 'image/png';
  if (extension === 'webp') return 'image/webp';
  if (extension === 'pdf') return 'application/pdf';
  return '';
};

const safeCacheName = (name: string) => name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-100) || 'sheet';

const istDateKey = () => {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date());
    const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
    if (map.year && map.month && map.day) return `${map.year}-${map.month}-${map.day}`;
  } catch { /* fallback below */ }
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

const niceDate = (value?: string) => {
  if (!value) return '—';
  const d = new Date(`${value.slice(0, 10)}T00:00:00`);
  return Number.isNaN(d.getTime())
    ? value
    : d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
};

const EMPTY_SUMMARY: SolvedQuestionsSummary = {
  entries: [],
  assignedChapters: [],
  bySubject: {},
  todaySubjects: [],
  todaySubmitted: false,
  totalQuestions: 0,
  totalSheets: 0,
  daysSubmitted: 0,
  streak: 0,
};

export const SolvedQuestionsScreen = ({ route }: Props) => {
  const { student, backendMode } = useAuth();
  const canSubmit = backendMode !== 'live-readonly';
  const [summary, setSummary] = useState<SolvedQuestionsSummary>(EMPTY_SUMMARY);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const [subjectFilter, setSubjectFilter] = useState<string>(route.params?.subject || 'All');
  const [proofViewer, setProofViewer] = useState<PrivateProof | null>(null);

  // Submit modal state
  const [modalVisible, setModalVisible] = useState(false);
  const [selectedChapterId, setSelectedChapterId] = useState<string>('');
  const [customSubject, setCustomSubject] = useState<string>('DT');
  const [customSheetName, setCustomSheetName] = useState<string>('');
  const [date, setDate] = useState<string>(istDateKey());
  const [countText, setCountText] = useState<string>('');
  const [notes, setNotes] = useState<string>('');
  const [pickedProof, setPickedProof] = useState<PickedProof | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState('');

  useEffect(() => {
    setProofViewer(null);
  }, [student?.studentId]);

  const loadSummary = useCallback(async (isRefresh = false) => {
    if (!student?.studentId) return;
    const epoch = getSessionGeneration();
    if (isRefresh) setRefreshing(true);
    else setLoading(true);
    setError('');
    try {
      const next = await api.getSolvedQuestions(student.studentId);
      if (epoch !== getSessionGeneration()) return;
      setSummary(next || EMPTY_SUMMARY);
    } catch (err) {
      if (epoch !== getSessionGeneration()) return;
      setError(err instanceof Error ? err.message : 'Could not load solved questions.');
    } finally {
      if (epoch === getSessionGeneration()) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, [student?.studentId]);

  useFocusEffect(
    useCallback(() => {
      void loadSummary(false);
    }, [loadSummary]),
  );

  const openSubmitModal = useCallback((chapter?: SolvedAssignedChapter | null, presetSubject?: string) => {
    setSubmitError('');
    setPickedProof(null);
    setDate(istDateKey());
    setNotes('');
    if (chapter) {
      setSelectedChapterId(chapter.chapterId);
      setCustomSubject(chapter.subject || 'DT');
      setCustomSheetName(chapter.chapterName || '');
      setCountText(chapter.questionsSolved ? String(chapter.questionsSolved) : chapter.targetQuestions ? String(chapter.targetQuestions) : '');
    } else {
      setSelectedChapterId('__custom__');
      setCustomSubject(presetSubject && presetSubject !== 'All' ? presetSubject : 'DT');
      setCustomSheetName('');
      setCountText('');
    }
    setModalVisible(true);
  }, []);

  useEffect(() => {
    const targetCid = route.params?.chapterId;
    if (!targetCid || !summary.assignedChapters.length) return;
    const match = summary.assignedChapters.find((c) => c.chapterId === targetCid);
    if (match) openSubmitModal(match);
  }, [openSubmitModal, route.params?.chapterId, summary.assignedChapters]);

  const assigned = useMemo(
    () => (Array.isArray(summary.assignedChapters) ? summary.assignedChapters : []),
    [summary.assignedChapters],
  );
  const completedCount = useMemo(() => assigned.filter((c) => c.submitted).length, [assigned]);
  const pendingCount = useMemo(() => assigned.filter((c) => !c.submitted).length, [assigned]);

  const visibleChapters = useMemo(
    () => (subjectFilter === 'All' ? assigned : assigned.filter((c) => c.subject === subjectFilter)),
    [assigned, subjectFilter],
  );

  const historyRows = useMemo(() => {
    const out: Array<{
      date: string;
      subject: string;
      chapterId: string;
      title: string;
      count: number;
      proofUrl: string;
    }> = [];
    (summary.entries || []).forEach((dayEntry) => {
      (dayEntry.items || []).forEach((item) => {
        if (subjectFilter !== 'All' && item.subject !== subjectFilter) return;
        out.push({
          date: dayEntry.date,
          subject: item.subject,
          chapterId: item.chapterId || '',
          title: item.chapterName || item.sheetName || `${item.subject} Practice Sheet`,
          count: Number(item.count || 0),
          proofUrl: item.proofUrl || '',
        });
      });
    });
    return out;
  }, [subjectFilter, summary.entries]);

  const chooseProof = async () => {
    setSubmitError('');
    try {
      const result = await DocumentPicker.getDocumentAsync({
        type: PROOF_MIME_TYPES,
        copyToCacheDirectory: true,
        multiple: false,
      });
      if (result.canceled) return;
      const asset = result.assets[0];
      const mimeType = proofMimeType(asset.name, asset.mimeType);
      if (!mimeType) {
        setPickedProof(null);
        setSubmitError('Choose a JPEG, PNG, WebP or PDF sheet file.');
        return;
      }
      let uri = asset.uri;
      if (!uri.startsWith('file://')) {
        if (!FileSystem.cacheDirectory) throw new Error('App cache is unavailable on this phone.');
        const destination = `${FileSystem.cacheDirectory}sq-proof-${Date.now()}-${safeCacheName(asset.name)}`;
        await FileSystem.copyAsync({ from: uri, to: destination });
        uri = destination;
      }
      const info = await FileSystem.getInfoAsync(uri);
      if (!info.exists) throw new Error('Selected sheet file could not be read. Choose it again.');
      const size = Number(('size' in info && info.size) || asset.size || 0);
      if (size > MAX_PROOF_BYTES) {
        setPickedProof(null);
        setSubmitError('Practice sheet proof must be 10 MB or smaller.');
        return;
      }
      if (size <= 0) throw new Error('Selected file is empty. Choose another file.');
      setPickedProof({ uri, name: asset.name, mimeType, size });
    } catch (err) {
      setPickedProof(null);
      setSubmitError(err instanceof Error ? err.message : 'Could not read selected file.');
    }
  };

  const handleSubmit = async () => {
    if (!student?.studentId) return;
    const parsedCount = Number.parseInt(countText.trim(), 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date.trim())) {
      setSubmitError('Enter a valid date in YYYY-MM-DD format.');
      return;
    }
    if (!Number.isFinite(parsedCount) || parsedCount < 1 || parsedCount > 500) {
      setSubmitError('Enter how many questions you solved (1 to 500).');
      return;
    }
    setSubmitError('');
    setSubmitting(true);
    try {
      let proofUrl = '';
      if (pickedProof) {
        const saved = await getSavedSession();
        if (!saved || saved.studentId !== student.studentId) {
          throw new Error('Your saved session expired. Sign in again before uploading sheet proof.');
        }
        const uploaded = await api.uploadProof({
          studentId: saved.studentId,
          password: saved.password,
          fileName: pickedProof.name,
          mimeType: pickedProof.mimeType,
          fileUri: pickedProof.uri,
        });
        proofUrl = uploaded.proofUrl;
      }

      const item: {
        chapterId?: string;
        subject?: string;
        sheetName?: string;
        count: number;
        notes?: string;
        proofUrl?: string;
      } = {
        count: parsedCount,
        notes: notes.trim(),
      };

      if (selectedChapterId && selectedChapterId !== '__custom__') {
        item.chapterId = selectedChapterId;
      } else {
        item.subject = customSubject;
        item.sheetName = customSheetName.trim() || `${customSubject} Practice Sheet`;
      }
      if (proofUrl) item.proofUrl = proofUrl;

      const res = await api.addSolvedQuestions(student.studentId, {
        date: date.trim(),
        solvedQuestions: [item],
      });
      if (!res || res.success === false) {
        throw new Error(res?.message || 'Could not submit solved questions.');
      }
      if (res.summary) setSummary(res.summary);
      else await loadSummary(true);
      setModalVisible(false);
      Alert.alert('Chapter submitted', `${parsedCount} solved questions recorded.`);
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : 'Could not submit solved questions.');
    } finally {
      setSubmitting(false);
    }
  };

  const viewProof = async (value: string) => {
    try {
      if (isPrivateProofLink(value)) {
        setProofViewer(await loadPrivateProof(value));
        return;
      }
      const url = new URL(value);
      if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Invalid proof link.');
      await Linking.openURL(url.toString());
    } catch {
      Alert.alert('Sheet proof unavailable', 'Sign in again or ask your mentor to check access.');
    }
  };

  const confirmDelete = (row: { date: string; subject: string; chapterId: string; title: string }) => {
    if (!student?.studentId) return;
    Alert.alert('Remove submission?', `${row.subject} · ${row.title}`, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Remove',
        style: 'destructive',
        onPress: async () => {
          try {
            const res = await api.deleteSolvedQuestions(student.studentId, {
              date: row.date,
              subject: row.subject,
              chapterId: row.chapterId || undefined,
            });
            if (res?.summary) setSummary(res.summary);
            else await loadSummary(true);
          } catch (err) {
            Alert.alert('Could not remove', err instanceof Error ? err.message : 'Try again.');
          }
        },
      },
    ]);
  };

  const selectedMentorChapter = useMemo(
    () => assigned.find((c) => c.chapterId === selectedChapterId) || null,
    [assigned, selectedChapterId],
  );

  return (
    <SafeAreaView style={styles.safe} edges={['bottom']}>
      <ScrollView
        contentContainerStyle={styles.content}
        showsVerticalScrollIndicator={false}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => void loadSummary(true)}
            colors={[colors.primary]}
          />
        }
      >
        <Card style={styles.heroCard}>
          <View style={styles.heroHeader}>
            <View style={styles.heroIcon}>
              <Ionicons name="checkbox" size={22} color={colors.primary} />
            </View>
            <View style={styles.heroCopy}>
              <Text style={styles.eyebrow}>SEPARATE FROM DAILY STUDY HOURS</Text>
              <Text style={styles.heroTitle}>Chapter Solved Questions</Text>
              <Text style={styles.heroSub}>
                Pick chapters created by your mentor (DT &amp; GST separate) and submit solved questions.
              </Text>
            </View>
          </View>
          {canSubmit ? (
            <PrimaryButton
              label="Submit Solved Questions"
              icon="paper-plane-outline"
              onPress={() => openSubmitModal(assigned.find((c) => !c.submitted) || null, subjectFilter)}
            />
          ) : null}
        </Card>

        {error ? <ErrorBanner message={error} onRetry={() => void loadSummary(false)} /> : null}

        <View style={styles.kpiRow}>
          <Card style={[styles.kpiCard, styles.kpiGreen]}>
            <Text style={styles.kpiLabel}>DONE</Text>
            <Text style={[styles.kpiValue, { color: colors.success }]}>{completedCount}</Text>
          </Card>
          <Card style={[styles.kpiCard, styles.kpiAmber]}>
            <Text style={styles.kpiLabel}>PENDING</Text>
            <Text style={[styles.kpiValue, { color: colors.amber }]}>{pendingCount}</Text>
          </Card>
          <Card style={styles.kpiCard}>
            <Text style={styles.kpiLabel}>SOLVED QS</Text>
            <Text style={styles.kpiValue}>{summary.totalQuestions ?? 0}</Text>
          </Card>
          <Card style={styles.kpiCard}>
            <Text style={styles.kpiLabel}>SHEETS</Text>
            <Text style={styles.kpiValue}>{summary.totalSheets ?? 0}</Text>
          </Card>
        </View>

        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.filterRow}>
          {['All', ...SOLVED_SUBJECTS].map((subj) => (
            <Chip
              key={subj}
              label={subj === 'All' ? 'All Subjects' : subj}
              selected={subjectFilter === subj}
              onPress={() => setSubjectFilter(subj)}
            />
          ))}
        </ScrollView>

        <View style={styles.sectionHead}>
          <Text style={styles.sectionTitle}>Mentor-Assigned Chapters</Text>
          <Text style={styles.sectionMeta}>{visibleChapters.length} chapters</Text>
        </View>

        {loading && !assigned.length ? (
          <ActivityIndicator color={colors.primary} style={styles.loader} />
        ) : visibleChapters.length === 0 ? (
          <EmptyState
            icon="book-outline"
            title={subjectFilter === 'All' ? 'No mentor chapters assigned yet' : `No ${subjectFilter} chapters yet`}
            message="When your mentor creates a chapter, it appears here automatically. You can still submit extra practice sheets above."
          />
        ) : (
          <View style={styles.stack}>
            {visibleChapters.map((ch) => (
              <Card key={ch.chapterId} style={[styles.chapterCard, ch.submitted && styles.chapterDone]}>
                <View style={styles.chapterTop}>
                  <View style={styles.subjPill}>
                    <Text style={styles.subjPillText}>{ch.subject}</Text>
                  </View>
                  <View style={[styles.statusPill, ch.submitted ? styles.statusDone : styles.statusPending]}>
                    <Ionicons
                      name={ch.submitted ? 'checkmark-circle' : 'time-outline'}
                      size={13}
                      color={ch.submitted ? colors.success : colors.amber}
                    />
                    <Text style={[styles.statusText, ch.submitted ? styles.statusTextDone : styles.statusTextPending]}>
                      {ch.submitted ? `Submitted · ${ch.questionsSolved || 0} Qs` : 'Pending'}
                    </Text>
                  </View>
                </View>

                <Text style={styles.chapterName}>{ch.chapterName}</Text>
                <Text style={styles.chapterMeta}>
                  {[
                    ch.targetQuestions ? `Target: ${ch.targetQuestions} Qs` : '',
                    ch.dueDate ? `Due: ${niceDate(ch.dueDate)}` : '',
                    ch.submitted && ch.submittedDate ? `Submitted: ${niceDate(ch.submittedDate)}` : '',
                  ]
                    .filter(Boolean)
                    .join(' · ') || 'Assigned by Mentor'}
                </Text>

                <View style={styles.chapterActions}>
                  {ch.proofUrl ? (
                    <Pressable style={styles.proofLink} onPress={() => void viewProof(ch.proofUrl!)}>
                      <Ionicons name="document-text-outline" size={16} color={colors.primary} />
                      <Text style={styles.proofLinkText}>View Sheet</Text>
                    </Pressable>
                  ) : (
                    <View />
                  )}
                  {canSubmit ? (
                    <Pressable
                      style={[styles.chapterSubmitBtn, ch.submitted && styles.chapterUpdateBtn]}
                      onPress={() => openSubmitModal(ch)}
                    >
                      <Ionicons
                        name={ch.submitted ? 'create-outline' : 'paper-plane'}
                        size={14}
                        color={ch.submitted ? colors.primary : colors.surface}
                      />
                      <Text style={[styles.chapterSubmitText, ch.submitted && styles.chapterUpdateText]}>
                        {ch.submitted ? 'Update' : 'Submit Chapter'}
                      </Text>
                    </Pressable>
                  ) : null}
                </View>
              </Card>
            ))}
          </View>
        )}

        <View style={styles.sectionHead}>
          <Text style={styles.sectionTitle}>Recent Submissions</Text>
          <Text style={styles.sectionMeta}>{historyRows.length} entries</Text>
        </View>

        {historyRows.length === 0 ? (
          <Card style={styles.emptyHistory}>
            <Text style={styles.emptyHistoryText}>No solved question submissions recorded yet.</Text>
          </Card>
        ) : (
          <View style={styles.stack}>
            {historyRows.map((row, idx) => (
              <Card key={`${row.date}-${row.subject}-${row.chapterId}-${idx}`} style={styles.historyCard}>
                <View style={styles.historyBody}>
                  <View style={styles.historyTop}>
                    <View style={styles.subjPill}>
                      <Text style={styles.subjPillText}>{row.subject}</Text>
                    </View>
                    <Text style={styles.historyDate}>{niceDate(row.date)}</Text>
                  </View>
                  <Text style={styles.historyTitle} numberOfLines={2}>{row.title}</Text>
                </View>
                <View style={styles.countBadge}>
                  <Text style={styles.countBadgeText}>{row.count} Qs</Text>
                </View>
                {row.proofUrl ? (
                  <Pressable onPress={() => void viewProof(row.proofUrl)} hitSlop={10}>
                    <Ionicons name="open-outline" size={19} color={colors.primary} />
                  </Pressable>
                ) : null}
                {canSubmit ? (
                  <Pressable onPress={() => confirmDelete(row)} hitSlop={10}>
                    <Ionicons name="trash-outline" size={18} color={colors.red} />
                  </Pressable>
                ) : null}
              </Card>
            ))}
          </View>
        )}
      </ScrollView>

      <Modal visible={modalVisible} animationType="slide" transparent onRequestClose={() => setModalVisible(false)}>
        <KeyboardAvoidingView
          style={styles.modalBackdrop}
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        >
          <View style={styles.modalSheet}>
            <View style={styles.modalHeader}>
              <Text style={styles.modalTitle}>Submit Chapter Questions</Text>
              <Pressable onPress={() => setModalVisible(false)} hitSlop={12}>
                <Ionicons name="close" size={22} color={colors.muted} />
              </Pressable>
            </View>

            <ScrollView keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
              <Text style={styles.fieldLabel}>Select Mentor Chapter *</Text>
              <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chapterChipRow}>
                {assigned.map((ch) => (
                  <Chip
                    key={ch.chapterId}
                    label={`${ch.subject}: ${ch.chapterName}`}
                    selected={selectedChapterId === ch.chapterId}
                    onPress={() => {
                      setSelectedChapterId(ch.chapterId);
                      if (ch.targetQuestions && !countText) setCountText(String(ch.targetQuestions));
                    }}
                  />
                ))}
                <Chip
                  label="+ Custom Practice Sheet"
                  selected={selectedChapterId === '__custom__' || !selectedChapterId}
                  onPress={() => setSelectedChapterId('__custom__')}
                />
              </ScrollView>

              {selectedMentorChapter ? (
                <View style={styles.selectedChapterBox}>
                  <Text style={styles.selectedChapterSubj}>{selectedMentorChapter.subject}</Text>
                  <Text style={styles.selectedChapterTitle}>{selectedMentorChapter.chapterName}</Text>
                </View>
              ) : (
                <>
                  <Text style={styles.fieldLabel}>Subject (DT &amp; GST Separate) *</Text>
                  <View style={styles.subjGrid}>
                    {SOLVED_SUBJECTS.map((subj) => (
                      <Chip
                        key={subj}
                        label={subj}
                        selected={customSubject === subj}
                        onPress={() => setCustomSubject(subj)}
                      />
                    ))}
                  </View>
                  <FormInput
                    label="Chapter / Sheet Name"
                    value={customSheetName}
                    onChangeText={setCustomSheetName}
                    placeholder="e.g. Ch 4 — PGBP Sheet 1"
                  />
                </>
              )}

              <FormInput
                label="Questions Solved *"
                value={countText}
                onChangeText={setCountText}
                placeholder="e.g. 25"
                keyboardType="number-pad"
              />

              <FormInput
                label="Submission Date (YYYY-MM-DD)"
                value={date}
                onChangeText={setDate}
                placeholder="YYYY-MM-DD"
                autoCapitalize="none"
              />

              <FormInput
                label="Notes (Optional)"
                value={notes}
                onChangeText={setNotes}
                placeholder="Any doubt or tricky question numbers"
              />

              <Text style={styles.fieldLabel}>Practice Sheet Photo / PDF (Optional)</Text>
              <Pressable style={styles.proofPicker} onPress={() => void chooseProof()}>
                <Ionicons name="attach" size={19} color={colors.primary} />
                <Text style={styles.proofPickerText} numberOfLines={1}>
                  {pickedProof ? pickedProof.name : 'Attach solved sheet photo or PDF (max 10 MB)'}
                </Text>
                {pickedProof ? (
                  <Pressable onPress={() => setPickedProof(null)} hitSlop={8}>
                    <Ionicons name="close-circle" size={18} color={colors.muted} />
                  </Pressable>
                ) : null}
              </Pressable>

              {submitError ? <Text style={styles.submitError}>{submitError}</Text> : null}

              <View style={styles.modalActions}>
                <PrimaryButton
                  label="Cancel"
                  variant="secondary"
                  onPress={() => setModalVisible(false)}
                  disabled={submitting}
                  style={styles.flexBtn}
                />
                <PrimaryButton
                  label="Submit"
                  icon="paper-plane-outline"
                  loading={submitting}
                  onPress={() => void handleSubmit()}
                  style={styles.flexBtn}
                />
              </View>
            </ScrollView>
          </View>
        </KeyboardAvoidingView>
      </Modal>

      <PrivateProofViewer proof={proofViewer} onClose={() => setProofViewer(null)} />
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: colors.canvas },
  content: { padding: spacing.lg, paddingBottom: 48, gap: spacing.md },
  heroCard: { gap: spacing.md, borderColor: '#BFDBFE', borderWidth: 1, backgroundColor: '#F8FAFF' },
  heroHeader: { flexDirection: 'row', gap: spacing.md, alignItems: 'flex-start' },
  heroIcon: {
    width: 44,
    height: 44,
    borderRadius: 13,
    backgroundColor: colors.primarySoft,
    alignItems: 'center',
    justifyContent: 'center',
  },
  heroCopy: { flex: 1, gap: 3 },
  eyebrow: { fontSize: 10, fontWeight: '900', letterSpacing: 1, color: colors.primary },
  heroTitle: { fontSize: 19, fontWeight: '900', color: colors.ink },
  heroSub: { fontSize: 12.5, lineHeight: 18, color: colors.muted },
  loader: { marginVertical: spacing.lg },
  kpiRow: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  kpiCard: { flex: 1, minWidth: '22%', padding: spacing.md, alignItems: 'center', gap: 4 },
  kpiGreen: { borderColor: '#A7F3D0', borderWidth: 1 },
  kpiAmber: { borderColor: '#FDE68A', borderWidth: 1 },
  kpiLabel: { fontSize: 9.5, fontWeight: '800', color: colors.muted, letterSpacing: 0.6 },
  kpiValue: { fontSize: 20, fontWeight: '900', color: colors.ink },
  filterRow: { gap: 8, paddingVertical: 2 },
  sectionHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: spacing.xs,
  },
  sectionTitle: { fontSize: 16, fontWeight: '900', color: colors.ink },
  sectionMeta: { fontSize: 12, fontWeight: '700', color: colors.muted },
  stack: { gap: spacing.sm },
  chapterCard: { gap: 8, padding: spacing.md },
  chapterDone: { borderColor: '#A7F3D0', borderWidth: 1, backgroundColor: '#F8FFFC' },
  chapterTop: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  subjPill: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: radius.pill,
    backgroundColor: colors.primarySoft,
  },
  subjPillText: { fontSize: 11, fontWeight: '800', color: colors.primary },
  statusPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: radius.pill,
  },
  statusDone: { backgroundColor: '#ECFDF5' },
  statusPending: { backgroundColor: colors.amberSoft },
  statusText: { fontSize: 11, fontWeight: '800' },
  statusTextDone: { color: colors.success },
  statusTextPending: { color: '#B45309' },
  chapterName: { fontSize: 15, fontWeight: '800', color: colors.ink },
  chapterMeta: { fontSize: 12, color: colors.muted },
  chapterActions: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingTop: 8,
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
  proofLink: { flexDirection: 'row', alignItems: 'center', gap: 5 },
  proofLinkText: { fontSize: 12.5, fontWeight: '700', color: colors.primary },
  chapterSubmitBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: colors.primary,
    paddingHorizontal: 13,
    paddingVertical: 8,
    borderRadius: 11,
  },
  chapterUpdateBtn: {
    backgroundColor: colors.primarySoft,
  },
  chapterSubmitText: { fontSize: 12.5, fontWeight: '800', color: colors.surface },
  chapterUpdateText: { color: colors.primary },
  emptyHistory: { padding: spacing.md, alignItems: 'center' },
  emptyHistoryText: { fontSize: 13, color: colors.muted },
  historyCard: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, padding: spacing.md },
  historyBody: { flex: 1, gap: 4 },
  historyTop: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  historyDate: { fontSize: 11.5, color: colors.muted, fontWeight: '600' },
  historyTitle: { fontSize: 14, fontWeight: '700', color: colors.ink },
  countBadge: {
    backgroundColor: colors.tealSoft,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: radius.pill,
  },
  countBadgeText: { fontSize: 12, fontWeight: '800', color: colors.teal },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(15, 23, 42, 0.48)',
    justifyContent: 'flex-end',
  },
  modalSheet: {
    backgroundColor: colors.surface,
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    padding: spacing.lg,
    maxHeight: '88%',
    ...shadow,
  },
  modalHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: spacing.md,
  },
  modalTitle: { fontSize: 18, fontWeight: '900', color: colors.ink },
  fieldLabel: {
    fontSize: 12,
    fontWeight: '800',
    color: colors.inkSoft,
    marginTop: spacing.sm,
    marginBottom: 6,
  },
  chapterChipRow: { gap: 8, paddingBottom: 6 },
  selectedChapterBox: {
    padding: spacing.md,
    borderRadius: radius.md,
    backgroundColor: colors.primarySoft,
    marginVertical: 6,
    gap: 2,
  },
  selectedChapterSubj: { fontSize: 11, fontWeight: '900', color: colors.primary },
  selectedChapterTitle: { fontSize: 14.5, fontWeight: '800', color: colors.ink },
  subjGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: spacing.sm },
  proofPicker: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    padding: 13,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.canvas,
  },
  proofPickerText: { flex: 1, fontSize: 13, color: colors.inkSoft, fontWeight: '600' },
  submitError: { color: colors.red, fontSize: 12.5, fontWeight: '700', marginTop: spacing.sm },
  modalActions: { flexDirection: 'row', gap: spacing.sm, marginTop: spacing.lg, marginBottom: spacing.sm },
  flexBtn: { flex: 1 },
});
