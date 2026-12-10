import { useEffect, useMemo, useRef, useState } from 'react';
import { motion } from 'motion/react';
import {
  CalendarClock,
  Check,
  GitBranch,
  MessageSquare,
  RotateCcw,
  Send,
  Sparkles,
  User,
  X,
} from 'lucide-react';
import type {
  ChatTurn,
  ParsedReminderDraft,
  ParseInputResponse,
  ReminderCategory,
  ReminderItem,
  ReminderPriority,
  UserProfile,
} from '../types/reminder';
import { auth } from '../firebase';
import { isClientAiAnalysisPaused, parseNaturalInput } from '../services/api';
import {
  parseReminderInputLocally,
  previewNaturalInputLocally,
} from '../services/localNlp';
import { adjustOutOfQuietHours } from '../services/time';
import { AssistantOrb } from './AssistantOrb';

interface AddReminderModalProps {
  userProfile: UserProfile;
  existingPeople: string[];
  existingItems: ReminderItem[];
  initialPerson?: string | null;
  initialDateIso?: string | null;
  initialPrompt?: string | null;
  onCreateItems: (drafts: ParsedReminderDraft[], rawNote: string) => void;
  onClose: () => void;
}

interface QuickChatBubble {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  quickOptions?: string[];
  allowCustomDateTimePicker?: boolean;
  isError?: boolean;
  lastFailedInput?: string;
}

function toLocalInputValue(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function inferUpcomingFridayLocal(): string {
  const d = new Date();
  const day = d.getDay();
  const diff = (5 - day + 7) % 7 || 7;
  d.setDate(d.getDate() + diff);
  d.setHours(9, 30, 0, 0);
  return toLocalInputValue(d);
}

export function AddReminderModal({
  userProfile,
  existingPeople,
  existingItems,
  initialPerson,
  initialDateIso,
  initialPrompt,
  onCreateItems,
  onClose,
}: AddReminderModalProps) {
  const [mode, setMode] = useState<'conversational' | 'structured'>(
    initialPerson || initialDateIso ? 'structured' : 'conversational'
  );

  // Conversational Quick-Add state
  const [quickInput, setQuickInput] = useState(initialPrompt || '');
  const [parsingQuick, setParsingQuick] = useState(false);
  const [quickError, setQuickError] = useState<string | null>(null);
  const [chatMessages, setChatMessages] = useState<QuickChatBubble[]>([]);
  const [activeThread, setActiveThread] = useState<ChatTurn[]>([]);
  const [inlineDateTime, setInlineDateTime] = useState(() => {
    const d = new Date(Date.now() + 3600000);
    d.setMinutes(0, 0, 0);
    return toLocalInputValue(d);
  });
  const chatScrollRef = useRef<HTMLDivElement | null>(null);

  // Structured Form state
  const [title, setTitle] = useState('');
  const [contextNote, setContextNote] = useState('');
  const [person, setPerson] = useState(initialPerson || '');
  const [project, setProject] = useState('');
  const [category, setCategory] = useState<ReminderCategory>(
    initialPerson ? 'Work' : 'Personal'
  );
  const [priority, setPriority] = useState<ReminderPriority>('medium');
  const [dueLocal, setDueLocal] = useState(() => {
    if (initialDateIso) {
      const parsed = new Date(initialDateIso);
      if (!Number.isNaN(parsed.getTime())) return toLocalInputValue(parsed);
    }
    const d = new Date(Date.now() + 2 * 3600000);
    d.setMinutes(0, 0, 0);
    return toLocalInputValue(d);
  });
  const [notes, setNotes] = useState('');
  const [triggerType, setTriggerType] = useState<'time' | 'condition'>(
    initialPerson ? 'condition' : 'time'
  );
  const [conditionDesc, setConditionDesc] = useState('');
  const [intervalDays, setIntervalDays] = useState('');

  const livePreview = useMemo(() => previewNaturalInputLocally(quickInput), [quickInput]);

  useEffect(() => {
    if (chatMessages.length > 0 && chatScrollRef.current) {
      chatScrollRef.current.scrollTop = chatScrollRef.current.scrollHeight;
    }
  }, [chatMessages.length]);

  const applyParsedToStructured = (draft: ParsedReminderDraft, rawText: string) => {
    setTitle(draft.title);
    setPerson(draft.person || '');
    setProject(draft.project || '');
    setCategory(draft.category);
    setPriority(draft.priority);
    const dt = new Date(draft.dueAtIso);
    if (!Number.isNaN(dt.getTime())) {
      setDueLocal(toLocalInputValue(dt));
    }
    setTriggerType(draft.needsFollowUp || draft.followUpRule.enabled ? 'condition' : 'time');
    setConditionDesc(draft.followUpRule.description || '');
    setIntervalDays(draft.followUpRule.intervalDays ? String(draft.followUpRule.intervalDays) : '');
    setContextNote(rawText);
    setMode('structured');
  };

  const resetQuickChat = () => {
    setChatMessages([]);
    setActiveThread([]);
    setQuickInput('');
    setQuickError(null);
  };

  const handleReviewInDetailedForm = async () => {
    const combinedUserText = [
      ...activeThread.filter((t) => t.role === 'user').map((t) => t.text),
      quickInput.trim(),
    ]
      .filter(Boolean)
      .join(' ');

    if (!combinedUserText || parsingQuick) return;
    setParsingQuick(true);
    setQuickError(null);

    try {
      const localRes = parseReminderInputLocally({
        input: combinedUserText,
        userProfile,
        existingItems,
        autoCompleteDefaults: true,
        skipOptionsPrompt: true,
      });
      const draft = localRes.items[0];
      if (draft) {
        applyParsedToStructured(
          {
            ...draft,
            dueAtIso:
              draft.dueAtIso ||
              adjustOutOfQuietHours(new Date(Date.now() + 3600000).toISOString(), userProfile),
          },
          combinedUserText
        );
      } else {
        setTitle(combinedUserText);
        setMode('structured');
      }
    } finally {
      setParsingQuick(false);
    }
  };

  const handleQuickChatSubmit = async (overrideText?: string) => {
    const trimmed = (overrideText ?? quickInput).trim();
    if (!trimmed || parsingQuick) return;

    const historySnapshot = [...activeThread];
    setParsingQuick(true);
    setQuickError(null);
    setQuickInput('');
    setChatMessages((prev) => [
      ...prev,
      {
        id: crypto.randomUUID(),
        role: 'user',
        text: trimmed,
      },
    ]);

    const applyResult = (result: ParseInputResponse) => {
      if (
        result.action === 'clarify' ||
        (result.needsClarification && result.clarifyingQuestion)
      ) {
        const question = result.clarifyingQuestion || result.assistantReply;
        setActiveThread((prev) => [
          ...prev,
          { role: 'user', text: trimmed },
          { role: 'assistant', text: question },
        ]);
        setChatMessages((prev) => [
          ...prev,
          {
            id: crypto.randomUUID(),
            role: 'assistant',
            text: question,
            quickOptions: result.quickOptions || [],
            allowCustomDateTimePicker: Boolean(result.allowCustomDateTimePicker),
          },
        ]);
        return;
      }

      const normalizedDrafts: ParsedReminderDraft[] = (result.items || []).map((draft) => ({
        ...draft,
        dueAtIso:
          draft.dueAtIso ||
          adjustOutOfQuietHours(new Date(Date.now() + 3600000).toISOString(), userProfile),
      }));

      if (normalizedDrafts.length > 0) {
        const threadSummary =
          historySnapshot.length > 0
            ? `${historySnapshot
                .filter((t) => t.role === 'user')
                .map((t) => t.text)
                .join(' · ')} · ${trimmed}`
            : trimmed;
        onCreateItems(normalizedDrafts, threadSummary);
        onClose();
        return;
      }

      const followUp =
        result.clarifyingQuestion ||
        result.assistantReply ||
        'What day and time should Oopsie remind you about this?';
      setActiveThread((prev) => [
        ...prev,
        { role: 'user', text: trimmed },
        { role: 'assistant', text: followUp },
      ]);
      setChatMessages((prev) => [
        ...prev,
        {
          id: crypto.randomUUID(),
          role: 'assistant',
          text: followUp,
          quickOptions: result.quickOptions?.length
            ? result.quickOptions
            : ['Today at 6:00 PM', 'Tomorrow at 9:30 AM', 'Tomorrow at 4:00 PM', 'In 1 hour'],
          allowCustomDateTimePicker: true,
        },
      ]);
    };

    try {
      let result: ParseInputResponse;

      if (auth.currentUser && !isClientAiAnalysisPaused()) {
        result = await parseNaturalInput({
          input: trimmed,
          userProfile,
          existingItems,
          conversationHistory: historySnapshot,
          skipOptionsPrompt: true,
        });
      } else {
        result = parseReminderInputLocally({
          input: trimmed,
          userProfile,
          existingItems,
          conversationHistory: historySnapshot,
          autoCompleteDefaults: false,
          skipOptionsPrompt: true,
        });
      }

      applyResult(result);
    } catch (err) {
      const errMsg =
        err instanceof Error && err.message.trim()
          ? err.message.trim()
          : 'Oopsie could not reach its AI parser right now.';
      setQuickError(errMsg);
      setChatMessages((prev) => [
        ...prev,
        {
          id: crypto.randomUUID(),
          role: 'assistant',
          text: errMsg,
          isError: true,
          lastFailedInput: trimmed,
        },
      ]);
    } finally {
      setParsingQuick(false);
    }
  };

  const handleStructuredSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) return;

    const cleanPerson = person.trim() || null;
    const dueIso = dueLocal
      ? new Date(dueLocal).toISOString()
      : new Date(Date.now() + 3600000).toISOString();
    const daysNum = Number(intervalDays);
    const hasInterval = !Number.isNaN(daysNum) && daysNum > 0;
    const isCondition = triggerType === 'condition';

    const ruleDescription = isCondition
      ? conditionDesc.trim() ||
        (cleanPerson
          ? `Condition: Follow up if ${cleanPerson} hasn't responded`
          : 'Condition-based follow-up check')
      : hasInterval
        ? `Check every ${daysNum} day${daysNum === 1 ? '' : 's'}`
        : null;

    const draft: ParsedReminderDraft = {
      title: title.trim(),
      person: cleanPerson,
      project: project.trim() || null,
      category,
      priority,
      dueAtIso: dueIso,
      needsFollowUp: isCondition || hasInterval || Boolean(cleanPerson),
      followUpRule: {
        enabled: isCondition || hasInterval || Boolean(cleanPerson),
        intervalDays: hasInterval ? daysNum : null,
        description: ruleDescription,
      },
      initialStatus: isCondition || cleanPerson ? 'waiting' : 'needs_action',
    };

    const noteParts = [contextNote.trim(), notes.trim()].filter(Boolean);
    const rawSummary =
      noteParts.length > 0 ? noteParts.join(' — ') : title.trim();

    onCreateItems([draft], rawSummary);
    onClose();
  };

  const setPresetHours = (hours: number) => {
    const d = new Date(Date.now() + hours * 3600000);
    d.setMinutes(0, 0, 0);
    setDueLocal(toLocalInputValue(d));
  };

  const previewTimingText = useMemo(() => {
    if (livePreview.dayLabel && livePreview.timeLabel) {
      return `${livePreview.dayLabel} · ${livePreview.timeLabel}`;
    }
    if (livePreview.dayLabel) {
      return `${livePreview.dayLabel} · Oopsie will ask for time`;
    }
    if (livePreview.timeLabel) {
      return `${livePreview.timeLabel} · Oopsie will ask for day`;
    }
    return 'Oopsie will ask for day & time';
  }, [livePreview.dayLabel, livePreview.timeLabel]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-[#24212B]/55 backdrop-blur-sm sm:p-4 overflow-y-auto"
      role="dialog"
      aria-modal="true"
      aria-labelledby="add-reminder-title"
    >
      <motion.div
        initial={{ opacity: 0, y: 24, scale: 0.98 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        exit={{ opacity: 0, y: 20, scale: 0.98 }}
        transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
        className="w-full sm:max-w-xl rounded-t-3xl sm:rounded-3xl bg-white dark:bg-[#1A1726] border border-[#E6E1F2] dark:border-[#2C2740] shadow-2xl overflow-hidden max-h-[92dvh] flex flex-col"
      >
        {/* Drag handle on mobile */}
        <div className="sm:hidden pt-3 flex justify-center">
          <span className="w-10 h-1.5 rounded-full bg-[#E6E1F2] dark:bg-[#2C2740]" />
        </div>

        {/* Header */}
        <div className="px-5 sm:px-6 py-4 border-b border-[#EFEBF7] dark:border-[#2C2740] flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <AssistantOrb mood={parsingQuick ? 'thinking' : 'idle'} size="sm" />
            <div className="min-w-0">
              <h2
                id="add-reminder-title"
                className="text-base sm:text-lg font-semibold font-display text-[#24212B] dark:text-[#F5F3FA]"
              >
                New follow-up reminder
              </h2>
              <p className="text-xs text-[#666173] dark:text-[#A7A2B8]">
                Type naturally or fill in conversation details
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close new reminder dialog"
            className="min-w-[44px] min-h-[44px] flex items-center justify-center rounded-xl text-[#666173] hover:text-[#24212B] dark:hover:text-[#F5F3FA] hover:bg-[#FAF9FC] dark:hover:bg-[#2B2444] shrink-0"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Mode Switcher */}
        <div className="px-5 sm:px-6 pt-4">
          <div className="grid grid-cols-2 p-1 rounded-xl bg-[#FAF9FC] dark:bg-[#12101A] border border-[#EFEBF7] dark:border-[#2C2740]">
            <button
              type="button"
              onClick={() => setMode('conversational')}
              className={`min-h-[44px] inline-flex items-center justify-center gap-1.5 rounded-lg text-xs font-semibold transition-colors whitespace-nowrap ${
                mode === 'conversational'
                  ? 'bg-white dark:bg-[#241F35] text-[#7657D5] dark:text-[#C5B4FF] shadow-sm'
                  : 'text-[#666173] dark:text-[#A7A2B8] hover:text-[#24212B] dark:hover:text-[#F5F3FA]'
              }`}
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span>Quick-Add Chat</span>
            </button>
            <button
              type="button"
              onClick={() => setMode('structured')}
              className={`min-h-[44px] inline-flex items-center justify-center gap-1.5 rounded-lg text-xs font-semibold transition-colors whitespace-nowrap ${
                mode === 'structured'
                  ? 'bg-white dark:bg-[#241F35] text-[#7657D5] dark:text-[#C5B4FF] shadow-sm'
                  : 'text-[#666173] dark:text-[#A7A2B8] hover:text-[#24212B] dark:hover:text-[#F5F3FA]'
              }`}
            >
              <CalendarClock className="w-3.5 h-3.5" />
              <span>Detailed Form</span>
            </button>
          </div>
        </div>

        <div className="p-5 sm:p-6 pb-[calc(1.25rem+env(safe-area-inset-bottom))] sm:pb-6 overflow-y-auto space-y-5">
          {mode === 'conversational' ? (
            <div className="space-y-4">
              {/* Multi-turn conversation thread when Oopsie asks clarifying questions (like reminder time) */}
              {chatMessages.length > 0 && (
                <div
                  ref={chatScrollRef}
                  className="max-h-64 overflow-y-auto rounded-2xl bg-[#FAF9FC] dark:bg-[#12101A] border border-[#E6E1F2] dark:border-[#2C2740] p-3.5 space-y-3"
                >
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium text-[#666173] dark:text-[#A7A2B8]">
                      Quick-Add Chat
                    </span>
                    <button
                      type="button"
                      onClick={resetQuickChat}
                      className="inline-flex items-center gap-1 text-xs text-[#666173] hover:text-[#24212B] dark:hover:text-[#F5F3FA]"
                    >
                      <RotateCcw className="w-3 h-3" />
                      <span>Start over</span>
                    </button>
                  </div>

                  {chatMessages.map((msg, idx) => {
                    const isLatest = idx === chatMessages.length - 1;
                    return (
                      <div
                        key={msg.id}
                        className={`flex ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}
                      >
                        <div
                          className={`max-w-[92%] rounded-2xl px-3.5 py-2.5 text-sm leading-relaxed ${
                            msg.role === 'user'
                              ? 'bg-[#7657D5] text-white'
                              : msg.isError
                                ? 'bg-amber-50 dark:bg-amber-950/40 text-amber-900 dark:text-amber-200 border border-amber-200 dark:border-amber-800/60'
                                : 'bg-white dark:bg-[#1A1726] text-[#24212B] dark:text-[#F5F3FA] border border-[#E6E1F2] dark:border-[#2C2740]'
                          }`}
                        >
                          <p>{msg.text}</p>

                          {msg.lastFailedInput && (
                            <div className="mt-2 flex flex-wrap items-center gap-2">
                              <button
                                type="button"
                                onClick={() => void handleQuickChatSubmit(msg.lastFailedInput)}
                                className="min-h-[34px] px-3 py-1 rounded-lg bg-[#7657D5] hover:bg-[#6546C4] text-white text-xs font-medium"
                              >
                                Retry AI
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  const localRes = parseReminderInputLocally({
                                    input: msg.lastFailedInput!,
                                    userProfile,
                                    existingItems,
                                    conversationHistory: activeThread,
                                    autoCompleteDefaults: true,
                                    skipOptionsPrompt: true,
                                  });
                                  const draft = localRes.items[0];
                                  if (draft) {
                                    applyParsedToStructured(draft, msg.lastFailedInput!);
                                  } else {
                                    setTitle(msg.lastFailedInput!);
                                    setMode('structured');
                                  }
                                }}
                                className="min-h-[34px] px-3 py-1 rounded-lg bg-white dark:bg-[#1A1726] border border-[#E6E1F2] dark:border-[#2C2740] text-xs font-medium text-[#24212B] dark:text-[#F5F3FA] hover:border-[#7657D5]"
                              >
                                Use detailed form
                              </button>
                            </div>
                          )}

                          {isLatest && msg.role === 'assistant' && !parsingQuick && (
                            <>
                              {msg.quickOptions && msg.quickOptions.length > 0 && (
                                <div className="mt-2.5 flex flex-wrap gap-1.5">
                                  {msg.quickOptions.map((opt) => (
                                    <button
                                      key={opt}
                                      type="button"
                                      onClick={() => void handleQuickChatSubmit(opt)}
                                      className="min-h-[40px] px-3 py-1.5 rounded-xl bg-[#EAE4FF]/70 hover:bg-[#EAE4FF] dark:bg-[#2B2444] dark:hover:bg-[#372E56] border border-[#D5CFE6] dark:border-[#3D3361] text-xs font-medium text-[#4C32A8] dark:text-[#EAE4FF] transition-colors"
                                    >
                                      {opt}
                                    </button>
                                  ))}
                                </div>
                              )}

                              {msg.allowCustomDateTimePicker && (
                                <div className="mt-2.5 pt-2.5 border-t border-[#EEEAF8] dark:border-[#2C2740] flex flex-wrap items-center gap-2">
                                  <span className="inline-flex items-center gap-1 text-xs text-[#666173] dark:text-[#A7A2B8]">
                                    <CalendarClock className="w-3.5 h-3.5" />
                                    <span>Or pick exact day &amp; time:</span>
                                  </span>
                                  <input
                                    type="datetime-local"
                                    value={inlineDateTime}
                                    onChange={(e) => setInlineDateTime(e.target.value)}
                                    className="w-full sm:w-auto min-h-[44px] sm:min-h-[38px] px-2.5 rounded-lg bg-[#FAF9FC] dark:bg-[#12101A] border border-[#E6E1F2] dark:border-[#2C2740] font-mono text-xs text-[#24212B] dark:text-[#F5F3FA]"
                                  />
                                  <button
                                    type="button"
                                    onClick={() => {
                                      if (!inlineDateTime) return;
                                      const formatted = new Date(inlineDateTime).toLocaleString(
                                        'en-US',
                                        {
                                          weekday: 'short',
                                          month: 'short',
                                          day: 'numeric',
                                          year: 'numeric',
                                          hour: 'numeric',
                                          minute: '2-digit',
                                        }
                                      );
                                      void handleQuickChatSubmit(formatted);
                                    }}
                                    className="min-h-[44px] sm:min-h-[38px] px-3 py-1.5 rounded-lg bg-[#7657D5] hover:bg-[#6546C4] text-white text-xs font-medium whitespace-nowrap shrink-0"
                                  >
                                    Use this time
                                  </button>
                                </div>
                              )}
                            </>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              <div>
                <label
                  htmlFor="quick-add-textarea"
                  className="block text-xs font-semibold text-[#24212B] dark:text-[#F5F3FA] mb-2"
                >
                  {activeThread.length > 0
                    ? 'Reply with reminder day, time, or details'
                    : 'What conversation or commitment should Oopsie track?'}
                </label>
                <textarea
                  id="quick-add-textarea"
                  rows={activeThread.length > 0 ? 2 : 3}
                  autoFocus={typeof window !== 'undefined' && window.innerWidth >= 640}
                  value={quickInput}
                  onChange={(e) => setQuickInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      void handleQuickChatSubmit();
                    }
                  }}
                  placeholder={
                    activeThread.length > 0
                      ? 'Type a day and time, or pick an option above...'
                      : 'Describe what you want to follow up on and when...'
                  }
                  className="w-full rounded-2xl bg-[#FAF9FC] dark:bg-[#12101A] border border-[#E6E1F2] dark:border-[#2C2740] px-4 py-3 text-sm text-[#24212B] dark:text-[#F5F3FA] placeholder:text-[#8E889C] focus:outline-none focus:ring-2 focus:ring-[#7657D5]/30 focus:border-[#7657D5] resize-none"
                />
              </div>

              {/* Intelligent Detection Preview before chat starts */}
              {chatMessages.length === 0 && quickInput.trim() && (
                <div className="rounded-2xl bg-[#EAE4FF]/45 dark:bg-[#2B2444]/60 border border-[#DDD3FA] dark:border-[#3D3363] p-4 space-y-2">
                  <p className="text-xs font-semibold text-[#7657D5] dark:text-[#C5B4FF]">
                    Oopsie detected
                  </p>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs text-[#24212B] dark:text-[#F5F3FA]">
                    <div>
                      <span className="text-[#666173] dark:text-[#A7A2B8]">Action: </span>
                      <span className="font-medium">{livePreview.action}</span>
                    </div>
                    <div>
                      <span className="text-[#666173] dark:text-[#A7A2B8]">Person: </span>
                      <span className="font-medium">{livePreview.person || 'Just you'}</span>
                    </div>
                    <div>
                      <span className="text-[#666173] dark:text-[#A7A2B8]">Timing: </span>
                      <span className="font-medium">{previewTimingText}</span>
                    </div>
                    <div>
                      <span className="text-[#666173] dark:text-[#A7A2B8]">Trigger: </span>
                      <span className="font-medium">
                        {livePreview.isConditionBased
                          ? livePreview.conditionText
                          : 'Time-based reminder'}
                      </span>
                    </div>
                  </div>
                </div>
              )}

              {quickError && (
                <p className="text-xs text-[#D9534F]">{quickError}</p>
              )}

              <div className="flex flex-col-reverse sm:flex-row sm:items-center justify-between gap-2.5 pt-2">
                <button
                  type="button"
                  disabled={(!quickInput.trim() && activeThread.length === 0) || parsingQuick}
                  onClick={() => void handleReviewInDetailedForm()}
                  className="min-h-[44px] px-4 py-2 rounded-xl border border-[#E6E1F2] dark:border-[#2C2740] text-xs font-semibold text-[#24212B] dark:text-[#F5F3FA] hover:bg-[#FAF9FC] dark:hover:bg-[#2B2444] disabled:opacity-40 transition-colors"
                >
                  Review &amp; customize fields
                </button>
                <button
                  type="button"
                  disabled={!quickInput.trim() || parsingQuick}
                  onClick={() => void handleQuickChatSubmit()}
                  className="min-h-[44px] inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-xl bg-[#7657D5] hover:bg-[#6445C5] disabled:opacity-40 text-white text-sm font-semibold transition-colors"
                >
                  {activeThread.length > 0 ? (
                    <Send className="w-4 h-4" />
                  ) : (
                    <Check className="w-4 h-4" />
                  )}
                  <span>
                    {parsingQuick
                      ? 'Understanding...'
                      : activeThread.length > 0
                        ? 'Reply'
                        : livePreview.dayLabel && livePreview.timeLabel
                          ? 'Save reminder'
                          : 'Continue'}
                  </span>
                </button>
              </div>
            </div>
          ) : (
            <form onSubmit={handleStructuredSubmit} className="space-y-4">
              <div>
                <label className="block text-xs font-semibold text-[#24212B] dark:text-[#F5F3FA] mb-1.5">
                  Reminder title
                </label>
                <input
                  type="text"
                  required
                  autoFocus={typeof window !== 'undefined' && window.innerWidth >= 640}
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="Enter reminder title"
                  className="w-full h-11 px-3.5 rounded-xl bg-[#FAF9FC] dark:bg-[#12101A] border border-[#E6E1F2] dark:border-[#2C2740] text-sm text-[#24212B] dark:text-[#F5F3FA] focus:outline-none focus:ring-2 focus:ring-[#7657D5]/30 focus:border-[#7657D5]"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-[#24212B] dark:text-[#F5F3FA] mb-1.5">
                  Conversation or context
                </label>
                <textarea
                  rows={2}
                  value={contextNote}
                  onChange={(e) => setContextNote(e.target.value)}
                  placeholder="What was agreed or discussed last time?"
                  className="w-full px-3.5 py-2.5 rounded-xl bg-[#FAF9FC] dark:bg-[#12101A] border border-[#E6E1F2] dark:border-[#2C2740] text-sm text-[#24212B] dark:text-[#F5F3FA] focus:outline-none focus:ring-2 focus:ring-[#7657D5]/30 resize-none"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                <div>
                  <label className="block text-xs font-semibold text-[#24212B] dark:text-[#F5F3FA] mb-1.5">
                    Person or contact
                  </label>
                  <div className="relative">
                    <User className="w-4 h-4 text-[#8E889C] absolute left-3 top-1/2 -translate-y-1/2" />
                    <input
                      type="text"
                      list="oopsie-people-list"
                      value={person}
                      onChange={(e) => setPerson(e.target.value)}
                      placeholder="Contact name"
                      className="w-full h-11 pl-9 pr-3 rounded-xl bg-[#FAF9FC] dark:bg-[#12101A] border border-[#E6E1F2] dark:border-[#2C2740] text-sm text-[#24212B] dark:text-[#F5F3FA] focus:outline-none focus:ring-2 focus:ring-[#7657D5]/30"
                    />
                    <datalist id="oopsie-people-list">
                      {existingPeople.map((p) => (
                        <option key={p} value={p} />
                      ))}
                    </datalist>
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-[#24212B] dark:text-[#F5F3FA] mb-1.5">
                    Project or topic (optional)
                  </label>
                  <input
                    type="text"
                    value={project}
                    onChange={(e) => setProject(e.target.value)}
                    placeholder="Project or topic"
                    className="w-full h-11 px-3.5 rounded-xl bg-[#FAF9FC] dark:bg-[#12101A] border border-[#E6E1F2] dark:border-[#2C2740] text-sm text-[#24212B] dark:text-[#F5F3FA] focus:outline-none focus:ring-2 focus:ring-[#7657D5]/30"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                <div>
                  <label className="block text-xs font-semibold text-[#24212B] dark:text-[#F5F3FA] mb-1.5">
                    Category
                  </label>
                  <select
                    value={category}
                    onChange={(e) => setCategory(e.target.value as ReminderCategory)}
                    className="w-full h-11 px-3 rounded-xl bg-[#FAF9FC] dark:bg-[#12101A] border border-[#E6E1F2] dark:border-[#2C2740] text-sm text-[#24212B] dark:text-[#F5F3FA]"
                  >
                    <option value="Work">Work</option>
                    <option value="Personal">Personal</option>
                    <option value="Finance">Finance</option>
                    <option value="Health">Health</option>
                    <option value="Errands">Errands</option>
                    <option value="Social">Social</option>
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-[#24212B] dark:text-[#F5F3FA] mb-1.5">
                    Priority
                  </label>
                  <select
                    value={priority}
                    onChange={(e) => setPriority(e.target.value as ReminderPriority)}
                    className="w-full h-11 px-3 rounded-xl bg-[#FAF9FC] dark:bg-[#12101A] border border-[#E6E1F2] dark:border-[#2C2740] text-sm text-[#24212B] dark:text-[#F5F3FA]"
                  >
                    <option value="low">Low</option>
                    <option value="medium">Medium</option>
                    <option value="high">High</option>
                  </select>
                </div>
              </div>

              <div>
                <div className="flex flex-wrap items-center justify-between gap-2 mb-1.5">
                  <label className="text-xs font-semibold text-[#24212B] dark:text-[#F5F3FA]">
                    Date &amp; time
                  </label>
                  <div className="flex flex-wrap items-center gap-1.5 text-xs">
                    <button
                      type="button"
                      onClick={() => setPresetHours(3)}
                      className="min-h-[36px] px-2 text-[#7657D5] dark:text-[#C5B4FF] hover:underline"
                    >
                      In 3h
                    </button>
                    <span className="text-[#CBC4DA]">·</span>
                    <button
                      type="button"
                      onClick={() => setPresetHours(24)}
                      className="min-h-[36px] px-2 text-[#7657D5] dark:text-[#C5B4FF] hover:underline"
                    >
                      Tomorrow
                    </button>
                    <span className="text-[#CBC4DA]">·</span>
                    <button
                      type="button"
                      onClick={() => setDueLocal(inferUpcomingFridayLocal())}
                      className="min-h-[36px] px-2 text-[#7657D5] dark:text-[#C5B4FF] hover:underline"
                    >
                      Friday AM
                    </button>
                  </div>
                </div>
                <input
                  type="datetime-local"
                  required
                  value={dueLocal}
                  onChange={(e) => setDueLocal(e.target.value)}
                  className="w-full h-11 px-3.5 rounded-xl bg-[#FAF9FC] dark:bg-[#12101A] border border-[#E6E1F2] dark:border-[#2C2740] font-mono text-xs text-[#24212B] dark:text-[#F5F3FA]"
                />
              </div>

              {/* Time-based vs Condition-based Trigger */}
              <div className="rounded-2xl bg-[#FAF9FC] dark:bg-[#12101A] border border-[#E6E1F2] dark:border-[#2C2740] p-3.5 space-y-3">
                <span className="block text-xs font-semibold text-[#24212B] dark:text-[#F5F3FA]">
                  Follow-up trigger type
                </span>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => setTriggerType('time')}
                    className={`min-h-[44px] inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl border text-xs font-medium transition-colors ${
                      triggerType === 'time'
                        ? 'border-[#7657D5] bg-[#EAE4FF]/70 dark:bg-[#2B2444] text-[#7657D5] dark:text-[#C5B4FF]'
                        : 'border-[#E6E1F2] dark:border-[#2C2740] bg-white dark:bg-[#1A1726] text-[#666173] dark:text-[#A7A2B8]'
                    }`}
                  >
                    <CalendarClock className="w-3.5 h-3.5" />
                    <span>Time-based</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setTriggerType('condition')}
                    className={`min-h-[44px] inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl border text-xs font-medium transition-colors ${
                      triggerType === 'condition'
                        ? 'border-[#7657D5] bg-[#EAE4FF]/70 dark:bg-[#2B2444] text-[#7657D5] dark:text-[#C5B4FF]'
                        : 'border-[#E6E1F2] dark:border-[#2C2740] bg-white dark:bg-[#1A1726] text-[#666173] dark:text-[#A7A2B8]'
                    }`}
                  >
                    <GitBranch className="w-3.5 h-3.5" />
                    <span>Condition-based</span>
                  </button>
                </div>

                {triggerType === 'condition' ? (
                  <div className="space-y-2">
                    <input
                      type="text"
                      value={conditionDesc}
                      onChange={(e) => setConditionDesc(e.target.value)}
                      placeholder="Condition to monitor before following up"
                      className="w-full h-11 px-3 rounded-xl bg-white dark:bg-[#1A1726] border border-[#E6E1F2] dark:border-[#2C2740] text-xs text-[#24212B] dark:text-[#F5F3FA]"
                    />
                    <div className="flex flex-wrap items-center gap-2 text-xs text-[#666173] dark:text-[#A7A2B8]">
                      <span>Auto-check every</span>
                      <input
                        type="number"
                        min="0"
                        max="60"
                        value={intervalDays}
                        onChange={(e) => setIntervalDays(e.target.value)}
                        placeholder="2"
                        className="w-16 h-9 px-2 rounded-lg bg-white dark:bg-[#1A1726] border border-[#E6E1F2] dark:border-[#2C2740] font-mono text-center text-[#24212B] dark:text-[#F5F3FA]"
                      />
                      <span>days if still pending</span>
                    </div>
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center gap-2 text-xs text-[#666173] dark:text-[#A7A2B8]">
                    <span>Optional repeat interval: every</span>
                    <input
                      type="number"
                      min="0"
                      max="60"
                      value={intervalDays}
                      onChange={(e) => setIntervalDays(e.target.value)}
                      placeholder="0"
                      className="w-16 h-9 px-2 rounded-lg bg-white dark:bg-[#1A1726] border border-[#E6E1F2] dark:border-[#2C2740] font-mono text-center text-[#24212B] dark:text-[#F5F3FA]"
                    />
                    <span>days (leave blank for one-time)</span>
                  </div>
                )}
              </div>

              <div>
                <label className="block text-xs font-semibold text-[#24212B] dark:text-[#F5F3FA] mb-1.5">
                  Additional notes (optional)
                </label>
                <div className="relative">
                  <MessageSquare className="w-4 h-4 text-[#8E889C] absolute left-3 top-3.5" />
                  <input
                    type="text"
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                    placeholder="Any extra link, quote amount, or detail to keep handy"
                    className="w-full h-11 pl-9 pr-3.5 rounded-xl bg-[#FAF9FC] dark:bg-[#12101A] border border-[#E6E1F2] dark:border-[#2C2740] text-sm text-[#24212B] dark:text-[#F5F3FA]"
                  />
                </div>
              </div>

              <div className="flex flex-col-reverse sm:flex-row sm:items-center sm:justify-end gap-2.5 pt-2">
                <button
                  type="button"
                  onClick={onClose}
                  className="min-h-[44px] px-4 py-2 rounded-xl border border-[#E6E1F2] dark:border-[#2C2740] text-sm font-medium text-[#666173] dark:text-[#A7A2B8] hover:text-[#24212B] dark:hover:text-[#F5F3FA]"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="min-h-[44px] inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-xl bg-[#7657D5] hover:bg-[#6445C5] text-white text-sm font-semibold transition-colors"
                >
                  <Check className="w-4 h-4" />
                  <span>Save reminder</span>
                </button>
              </div>
            </form>
          )}
        </div>
      </motion.div>
    </div>
  );
}
