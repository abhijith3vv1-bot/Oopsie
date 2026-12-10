import type {
  BrainQueryResponse,
  ChatItemUpdate,
  ChatTurn,
  ConnectImportMethod,
  ConnectPlatformId,
  ConversationAnalysisResult,
  ParsedReminderDraft,
  ParseInputResponse,
  ReminderCategory,
  ReminderItem,
  ReminderPriority,
  UpdateSummaryResponse,
  UserProfile,
} from '../types/reminder';
import { adjustOutOfQuietHours, formatDueLabel } from './time';

interface DateTimeSignal {
  hasDay: boolean;
  hasTime: boolean;
  isRelative: boolean;
  dayLabel: string | null;
  timeLabel: string | null;
  dueAtIso: string | null;
}

const MONTHS: Record<string, number> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};

const WEEKDAYS: Record<string, number> = {
  sun: 0,
  sunday: 0,
  mon: 1,
  monday: 1,
  tue: 2,
  tues: 2,
  tuesday: 2,
  wed: 3,
  wednesday: 3,
  thu: 4,
  thur: 4,
  thurs: 4,
  thursday: 4,
  fri: 5,
  friday: 5,
  sat: 6,
  saturday: 6,
};

const NON_PEOPLE = new Set([
  'Today',
  'Tomorrow',
  'Tonight',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
  'Sunday',
  'Morning',
  'Afternoon',
  'Evening',
  'The',
  'My',
  'This',
  'That',
  'An',
  'A',
  'Bill',
  'Invoice',
  'Doctor',
  'Dentist',
  'Work',
  'Gym',
  'Mom',
  'Dad',
]);

function addLocalDays(base: Date, deltaDays: number): Date {
  const next = new Date(base.getTime());
  next.setDate(next.getDate() + deltaDays);
  return next;
}

export function extractLocalDateTimeSignal(text: string, now = new Date()): DateTimeSignal {
  const lower = text.toLowerCase();

  const relMatch = lower.match(
    /\bin\s+(?:(\d+)|(an?|one|half\s+an?))\s*(min|mins|minute|minutes|hr|hrs|hour|hours|day|days)\b/
  );
  if (relMatch) {
    const rawNum = relMatch[1];
    const wordNum = relMatch[2] || '';
    const amount = rawNum
      ? Number(rawNum)
      : /half/.test(wordNum)
        ? 0.5
        : 1;
    const unit = relMatch[3];
    let deltaMs = amount * 60000;
    if (unit.startsWith('hr') || unit.startsWith('hour')) deltaMs = amount * 3600000;
    if (unit.startsWith('day')) deltaMs = amount * 86400000;
    return {
      hasDay: true,
      hasTime: true,
      isRelative: true,
      dayLabel: null,
      timeLabel: null,
      dueAtIso: new Date(now.getTime() + deltaMs).toISOString(),
    };
  }

  let hasDay = false;
  const target = new Date(now.getTime());
  let dayLabel: string | null = null;

  const isoDateMatch = lower.match(/(?:^|[^0-9])(\d{4})-(\d{1,2})-(\d{1,2})(?![0-9])/);
  const dmyMatch = lower.match(/(?:^|[^0-9])(\d{1,2})-(\d{1,2})-(\d{4})(?![0-9])/);
  const monthDayMatch = lower.match(
    /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2})(?:,?\s*(\d{4}))?\b/
  );

  if (isoDateMatch) {
    hasDay = true;
    target.setFullYear(Number(isoDateMatch[1]), Number(isoDateMatch[2]) - 1, Number(isoDateMatch[3]));
    dayLabel = `${target.getFullYear()}-${String(target.getMonth() + 1).padStart(2, '0')}-${String(target.getDate()).padStart(2, '0')}`;
  } else if (dmyMatch) {
    hasDay = true;
    target.setFullYear(Number(dmyMatch[3]), Number(dmyMatch[2]) - 1, Number(dmyMatch[1]));
    dayLabel = `${target.getFullYear()}-${String(target.getMonth() + 1).padStart(2, '0')}-${String(target.getDate()).padStart(2, '0')}`;
  } else if (monthDayMatch) {
    hasDay = true;
    const month = MONTHS[monthDayMatch[1]] - 1;
    const day = Number(monthDayMatch[2]);
    const year = monthDayMatch[3] ? Number(monthDayMatch[3]) : now.getFullYear();
    target.setFullYear(year, month, day);
    dayLabel = monthDayMatch[0].replace(/\b\w/g, (c) => c.toUpperCase());
  } else if (/\bday after tomorrow\b/.test(lower)) {
    hasDay = true;
    target.setTime(addLocalDays(now, 2).getTime());
    dayLabel = 'Day after tomorrow';
  } else if (/\btoday\b|\btonight\b|\bthis evening\b|\bthis afternoon\b|\bthis morning\b/.test(lower)) {
    hasDay = true;
    dayLabel = /\btonight\b/.test(lower) ? 'Tonight' : 'Today';
  } else if (/\btomorrow\b|\btmrw\b|\btommorow\b/.test(lower)) {
    hasDay = true;
    target.setTime(addLocalDays(now, 1).getTime());
    dayLabel = 'Tomorrow';
  } else if (/\bnext week\b/.test(lower)) {
    hasDay = true;
    target.setTime(addLocalDays(now, 7).getTime());
    dayLabel = 'Next week';
  } else {
    const wdMatch = lower.match(
      /\b(?:(this|next)\s+)?(sunday|sun|monday|mon|tuesday|tues|tue|wednesday|wed|thursday|thurs|thur|thu|friday|fri|saturday|sat)\b/
    );
    if (wdMatch) {
      hasDay = true;
      const targetWd = WEEKDAYS[wdMatch[2]];
      let diff = (targetWd - now.getDay() + 7) % 7;
      if (diff === 0) diff = 7;
      target.setTime(addLocalDays(now, diff).getTime());
      dayLabel = wdMatch[2].replace(/\b\w/g, (c) => c.toUpperCase());
    }
  }

  let hasTime = false;
  let targetHour = 9;
  let targetMinute = 30;
  let timeLabel: string | null = null;

  const ampmMatch = lower.match(/\b(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?|am|pm|mp|ma)\b/);
  const milMatch = lower.match(/(?:^|[^0-9:])([01]?\d|2[0-3]):([0-5]\d)(?![0-9])/);
  if (ampmMatch) {
    hasTime = true;
    let h = Number(ampmMatch[1]);
    const m = ampmMatch[2] ? Number(ampmMatch[2]) : 0;
    const rawMer = ampmMatch[3].replace(/\./g, '').toLowerCase();
    const mer = rawMer === 'mp' || rawMer.startsWith('p') ? 'pm' : 'am';
    if (mer === 'pm' && h < 12) h += 12;
    if (mer === 'am' && h === 12) h = 0;
    targetHour = h;
    targetMinute = m;
    timeLabel = `${ampmMatch[1]}:${String(m).padStart(2, '0')} ${mer.toUpperCase()}`;
  } else if (milMatch) {
    hasTime = true;
    targetHour = Number(milMatch[1]);
    targetMinute = Number(milMatch[2]);
    const mer = targetHour >= 12 ? 'PM' : 'AM';
    const h12 = targetHour % 12 || 12;
    timeLabel = `${h12}:${String(targetMinute).padStart(2, '0')} ${mer}`;
  } else if (/\bnoon\b/.test(lower)) {
    hasTime = true;
    targetHour = 12;
    targetMinute = 0;
    timeLabel = '12:00 PM';
  } else if (/\bmidnight\b/.test(lower)) {
    hasTime = true;
    targetHour = 23;
    targetMinute = 59;
    timeLabel = '11:59 PM';
  } else if (/\btonight\b/.test(lower)) {
    hasTime = true;
    targetHour = 20;
    targetMinute = 0;
    timeLabel = '8:00 PM';
  } else if (/\bmorning\b/.test(lower)) {
    hasTime = true;
    targetHour = 9;
    targetMinute = 30;
    timeLabel = '9:30 AM';
  } else if (/\bafternoon\b/.test(lower)) {
    hasTime = true;
    targetHour = 14;
    targetMinute = 0;
    timeLabel = '2:00 PM';
  } else if (/\bevening\b/.test(lower)) {
    hasTime = true;
    targetHour = 18;
    targetMinute = 30;
    timeLabel = '6:30 PM';
  }

  let dueAtIso: string | null = null;
  if (hasDay && hasTime) {
    const dt = new Date(target.getTime());
    dt.setHours(targetHour, targetMinute, 0, 0);
    if (dt.getTime() < now.getTime() - 60000 && dayLabel === 'Today') {
      dt.setDate(dt.getDate() + 1);
    }
    dueAtIso = dt.toISOString();
  }

  return {
    hasDay,
    hasTime,
    isRelative: false,
    dayLabel,
    timeLabel,
    dueAtIso,
  };
}

function extractOptionChoices(texts: string[]) {
  const joined = texts.join(' ').toLowerCase();
  let priority: ReminderPriority = 'medium';
  let intervalDays: number | null = null;
  let followUpEnabled = false;
  let optionsExplicit = false;

  const everyMatch = joined.match(/\bevery\s+(\d+)\s*days?\b/);
  if (everyMatch) {
    optionsExplicit = true;
    followUpEnabled = true;
    intervalDays = Math.max(1, Number(everyMatch[1]));
  } else if (/\bdaily\b|\bevery day\b/.test(joined)) {
    optionsExplicit = true;
    followUpEnabled = true;
    intervalDays = 1;
  } else if (/\bweekly\b|\bevery week\b/.test(joined)) {
    optionsExplicit = true;
    followUpEnabled = true;
    intervalDays = 7;
  }

  if (/\bfollow up\b|\bfollow-up\b|\bcheck after\b|\bfollow up once\b/.test(joined)) {
    optionsExplicit = true;
    followUpEnabled = true;
  }

  if (/\bhigh priority\b|\burgent\b|\bimportant\b|\basap\b/.test(joined)) {
    optionsExplicit = true;
    priority = 'high';
  } else if (/\blow priority\b/.test(joined)) {
    optionsExplicit = true;
    priority = 'low';
  }

  if (
    /\bone[-\s]?time\b|\bjust once\b|\bremind(?: me)? once\b|\bno repeat\b|\bsave as normal\b|\bnormal\b|\bno follow\b|\bmedium priority\b|\bstandard\b|\byes\b|\bsave\b|\block it in\b|\bconfirm\b/.test(
      joined
    )
  ) {
    optionsExplicit = true;
  }

  return { priority, intervalDays, followUpEnabled, optionsExplicit };
}

function extractCleanTaskDetails(userTexts: string[]): {
  title: string | null;
  person: string | null;
  category: ReminderCategory;
} {
  const cleanedCandidates: string[] = [];
  for (const raw of userTexts) {
    let s = raw.trim();
    if (!s) continue;

    s = s
      .replace(
        /\b(one[-\s]?time reminder|one[-\s]?time|follow up once after|follow up once|check every \d+ days?|save as normal|high priority|low priority|medium priority)\b/gi,
        ''
      )
      .replace(
        /\b\d{4}-\d{1,2}-\d{1,2}(?:[T\s]+\d{1,2}:\d{2})?\b/gi,
        ''
      )
      .replace(
        /\b\d{1,2}-\d{1,2}-\d{4}\b/gi,
        ''
      )
      .replace(
        /\b(?:mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun|monday|tuesday|wednesday|thursday|friday|saturday|sunday),?\s*(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\s+\d{1,2}(?:,?\s*\d{4})?(?:\s*(?:at|,)\s*\d{1,2}(?::\d{2})?\s*(?:am|pm))?/gi,
        ''
      )
      .replace(
        /\b(?:day after tomorrow|next week|today|tonight|tomorrow|tmrw|(?:(?:this|next|on|by)\s+)?(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun))\s*(?:at\s*)?(?:\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?|am|pm|mp|ma)|noon|midnight|morning|afternoon|evening)?/gi,
        ''
      )
      .replace(/\bin\s+(?:\d+|an?|one|half\s+an?)\s*(?:min|mins|minute|minutes|hr|hrs|hour|hours|day|days)\b/gi, '')
      .replace(/\b(?:at\s+)?\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?|am|pm|mp|ma)\b/gi, '')
      .replace(/(?:^|[^0-9:])([01]?\d|2[0-3]):([0-5]\d)(?![0-9])/g, '')
      .replace(/^(?:please\s+|hey\s+oopsie[,!]?\s*|oopsie[,!]?\s*)+/i, '')
      .replace(
        /^(?:can you\s+|could you\s+|please\s+)?(?:set\s+(?:a\s+)?reminder(?:\s+for|\s+to)?|remind\s+me(?:\s+to|\s+about|\s+for)?|don'?t\s+let\s+me\s+forget(?:\s+to|\s+about)?)\s*/i,
        ''
      )
      .replace(/^[\s,.:;-]+|[\s,.:;-]+$/g, '')
      .trim();

    if (s.length >= 2) {
      cleanedCandidates.push(s);
    }
  }

  const rawTitle = cleanedCandidates[0] || null;
  if (!rawTitle) {
    return { title: null, person: null, category: 'Personal' };
  }

  const title = rawTitle.charAt(0).toUpperCase() + rawTitle.slice(1);
  let person: string | null = null;
  const personMatch = title.match(
    /\b(?:[Ww]ith|[Tt]o|[Cc]all|[Ee]mail|[Tt]ext|[Aa]sk|[Mm]essage|[Pp]ing|[Pp]ay|[Rr]emind|[Ff]rom|[Aa]bout)\s+([A-Z][a-z]{1,24}(?:\s+[A-Z][a-z]{1,24})?)\b/
  );
  if (personMatch) {
    const firstWord = personMatch[1].split(/\s+/)[0];
    if (!NON_PEOPLE.has(firstWord)) {
      person = personMatch[1];
    }
  } else if (/\bcall\s+mom\b/i.test(title)) {
    person = 'Mom';
  } else if (/\bcall\s+dad\b/i.test(title)) {
    person = 'Dad';
  }

  const lower = title.toLowerCase();
  let category: ReminderCategory = 'Personal';
  if (/\binvoice\b|\bbill\b|\bpay\b|\brent\b|\btax\b|\bbank\b|\bquote\b|\bquotation\b/.test(lower)) {
    category = 'Finance';
  } else if (/\bdoctor\b|\bdentist\b|\bmed\b|\bgym\b|\bworkout\b|\bappointment\b/.test(lower)) {
    category = 'Health';
  } else if (/\bgrocery\b|\bmilk\b|\bbuy\b|\bpick up\b|\bclean\b|\berrand\b/.test(lower)) {
    category = 'Errands';
  } else if (/\bmom\b|\bdad\b|\bdinner\b|\blunch\b|\bparty\b|\bbirthday\b|\bfriend\b/.test(lower)) {
    category = 'Social';
  } else if (/\bmeeting\b|\bclient\b|\breport\b|\bproject\b|\bsprint\b|\bemail\b|\boffice\b/.test(lower) || person) {
    category = 'Work';
  }

  return { title, person, category };
}

function splitMultiClauses(input: string): string[] {
  const parts = input.split(/\s*(?:;|\band\s+(?=(?:call|pay|email|text|send|check|buy|meet|remind|follow\s+up|finish|review|book)\b))\s*/i);
  const cleaned = parts.map((p) => p.trim()).filter((p) => p.length >= 3);
  return cleaned.length > 1 ? cleaned : [input];
}

function tryMatchItemUpdate(
  input: string,
  existingItems: ReminderItem[],
  history: ChatTurn[] = []
): {
  update: ChatItemUpdate;
  item: ReminderItem;
} | null {
  const lower = input.toLowerCase();
  const isComplete = /\b(mark|set)\b.+\b(done|complete|completed|closed|finished)\b|\bcomplete\b.+\breminder\b|\bdone with\b/i.test(lower);
  const isDelete = /\b(delete|remove|cancel|drop)\b.+\b(reminder|task)\b/i.test(lower);
  const isReschedule = /\b(reschedule|move|postpone|shift|change\s+(?:the\s+)?time)\b/i.test(lower);
  const isSnooze = /\b(snooze|push back|delay)\b/i.test(lower);

  if (!isComplete && !isDelete && !isSnooze && !isReschedule) return null;
  const active = existingItems.filter((i) => i.status !== 'closed');
  if (active.length === 0) return null;

  const stop = new Set([
    'mark', 'set', 'as', 'done', 'complete', 'completed', 'closed', 'finished',
    'delete', 'remove', 'cancel', 'snooze', 'reschedule', 'move', 'postpone',
    'shift', 'reminder', 'task', 'the', 'my', 'for', 'to', 'at', 'on',
    'tonight', 'today', 'tomorrow', 'minutes', 'hours', 'min', 'hr', 'am', 'pm', 'mp', 'ma',
  ]);
  const tokens = lower.replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter((t) => t.length >= 2 && !stop.has(t));

  let best: { item: ReminderItem; score: number } | null = null;
  if (tokens.length > 0) {
    for (const item of active) {
      const hay = `${item.title} ${item.person || ''}`.toLowerCase();
      let score = 0;
      for (const tok of tokens) {
        if (hay.includes(tok)) score += 1;
      }
      if (score > 0 && (!best || score > best.score)) {
        best = { item, score };
      }
    }
  }
  if (!best && (isReschedule || isSnooze) && history.length > 0) {
    const recentText = history.slice(-4).map((h) => h.text).join(' ').toLowerCase();
    for (const item of active) {
      if (recentText.includes(item.title.toLowerCase())) {
        best = { item, score: 1 };
        break;
      }
    }
  }
  if (!best && (isReschedule || isSnooze) && active.length === 1) {
    best = { item: active[0], score: 1 };
  }
  if (!best) return null;

  if (isComplete) {
    return {
      item: best.item,
      update: { targetItemId: best.item.id, updateType: 'complete', newDueAtIso: null, noteText: null },
    };
  }
  if (isDelete) {
    return {
      item: best.item,
      update: { targetItemId: best.item.id, updateType: 'delete', newDueAtIso: null, noteText: null },
    };
  }
  const signal = extractLocalDateTimeSignal(input);
  const newDueIso = signal.dueAtIso || new Date(Date.now() + 3600000).toISOString();
  return {
    item: best.item,
    update: {
      targetItemId: best.item.id,
      updateType: isReschedule ? 'reschedule' : 'snooze',
      newDueAtIso: newDueIso,
      noteText: isReschedule
        ? `Moved to ${formatDueLabel(newDueIso)}.`
        : 'Snoozed from chat',
    },
  };
}

export function previewNaturalInputLocally(raw: string): {
  person: string | null;
  action: string;
  dayLabel: string | null;
  timeLabel: string | null;
  isConditionBased: boolean;
  conditionText: string | null;
} {
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      person: null,
      action: '',
      dayLabel: null,
      timeLabel: null,
      isConditionBased: false,
      conditionText: null,
    };
  }

  const condMatch = trimmed.match(/\b(if\s+[^.!?]{4,90})/i);
  const { title, person } = extractCleanTaskDetails([trimmed.replace(/\b(if\s+[^.!?]+)$/i, '')]);
  const signal = extractLocalDateTimeSignal(trimmed);

  return {
    person,
    action: title || trimmed,
    dayLabel: signal.dayLabel || (signal.isRelative ? 'Scheduled' : null),
    timeLabel:
      signal.timeLabel ||
      (signal.isRelative && signal.dueAtIso ? formatDueLabel(signal.dueAtIso) : null),
    isConditionBased: Boolean(condMatch),
    conditionText: condMatch ? condMatch[1].trim() : null,
  };
}

export function parseReminderInputLocally(params: {
  input: string;
  userProfile: UserProfile;
  existingItems?: ReminderItem[];
  conversationHistory?: ChatTurn[];
  autoCompleteDefaults?: boolean;
  skipOptionsPrompt?: boolean;
}): ParseInputResponse {
  const trimmed = params.input.trim();
  const lower = trimmed.toLowerCase();
  const now = new Date();
  const history = params.conversationHistory || [];
  const existing = params.existingItems || [];

  // 1. Check casual greetings / thanks
  if (/^(hi|hello|hey|hey oopsie|hi oopsie|thanks|thank you|thx|cool|awesome|great)[!.?]*$/i.test(trimmed)) {
    return {
      action: 'chitchat',
      needsClarification: false,
      clarifyingQuestion: null,
      quickOptions: [],
      allowCustomDateTimePicker: false,
      items: [],
      itemUpdate: null,
      citedItemIds: [],
      assistantReply: /thank/i.test(trimmed)
        ? "Anytime! Oopsie's got your back."
        : `Hey ${params.userProfile.name || 'friend'}! Tell me anything you want to remember or ask about an active loop.`,
    };
  }

  // 2. Check existing item updates
  const matchedUpdate = tryMatchItemUpdate(trimmed, existing, history);
  if (matchedUpdate) {
    const label =
      matchedUpdate.update.updateType === 'complete'
        ? `Done — marked "${matchedUpdate.item.title}" closed!`
        : matchedUpdate.update.updateType === 'delete'
          ? `Removed "${matchedUpdate.item.title}".`
          : `Rescheduled "${matchedUpdate.item.title}".`;
    return {
      action: 'update_item',
      needsClarification: false,
      clarifyingQuestion: null,
      quickOptions: [],
      allowCustomDateTimePicker: false,
      items: [],
      itemUpdate: matchedUpdate.update,
      citedItemIds: [matchedUpdate.item.id],
      assistantReply: label,
    };
  }

  // 3. Check explicit queries about stored reminders (only when no active clarification thread)
  if (
    history.length === 0 &&
    (/^(what|which|who|show|list|do i have|any)\b/i.test(lower) || /\?\s*$/.test(trimmed)) &&
    !/\bremind\b|\bdon't let me forget\b/i.test(lower)
  ) {
    const brainRes = answerSecondBrainLocally(trimmed, existing);
    return {
      action: 'answer_query',
      needsClarification: false,
      clarifyingQuestion: null,
      quickOptions: [],
      allowCustomDateTimePicker: false,
      items: [],
      itemUpdate: null,
      citedItemIds: brainRes.citedItemIds,
      assistantReply: brainRes.answer,
    };
  }

  // 4. Multi-clause support on a fresh utterance when each clause has clear timing (or autoCompleteDefaults is true)
  const clauses = history.length === 0 ? splitMultiClauses(trimmed) : [trimmed];
  if (clauses.length > 1) {
    const builtDrafts: ParsedReminderDraft[] = [];
    const sharedOptions = extractOptionChoices([trimmed]);
    const parentSig = extractLocalDateTimeSignal(trimmed, now);
    let allClausesTimed = true;

    for (const clause of clauses) {
      const details = extractCleanTaskDetails([clause]);
      if (!details.title) continue;
      let sig = extractLocalDateTimeSignal(clause, now);
      if (!sig.hasDay || !sig.hasTime) {
        if (parentSig.hasDay && parentSig.hasTime && parentSig.dueAtIso) {
          sig = { ...sig, hasDay: true, hasTime: true, dueAtIso: parentSig.dueAtIso };
        } else if (params.autoCompleteDefaults) {
          const dt = addLocalDays(now, 1);
          dt.setHours(9, 30, 0, 0);
          sig = { ...sig, hasDay: true, hasTime: true, dueAtIso: dt.toISOString() };
        } else {
          allClausesTimed = false;
          break;
        }
      }
      const dueIso = sig.dueAtIso || adjustOutOfQuietHours(new Date(Date.now() + 3600000).toISOString(), params.userProfile);
      builtDrafts.push({
        title: details.title,
        person: details.person,
        project: null,
        category: details.category,
        priority: sharedOptions.priority,
        dueAtIso: dueIso,
        needsFollowUp: sharedOptions.followUpEnabled || Boolean(details.person),
        initialStatus: sharedOptions.followUpEnabled && details.person ? 'waiting' : 'needs_action',
        followUpRule: {
          enabled: sharedOptions.followUpEnabled,
          intervalDays: sharedOptions.intervalDays,
          description: sharedOptions.intervalDays
            ? `Check every ${sharedOptions.intervalDays} day${sharedOptions.intervalDays === 1 ? '' : 's'} until resolved`
            : null,
        },
      });
    }
    if (allClausesTimed && builtDrafts.length > 1) {
      return {
        action: 'create',
        needsClarification: false,
        clarifyingQuestion: null,
        quickOptions: [],
        allowCustomDateTimePicker: false,
        items: builtDrafts,
        itemUpdate: null,
        citedItemIds: [],
        assistantReply: `No oops this time — Oopsie saved ${builtDrafts.length} reminders for you.`,
      };
    }
  }

  // 5. Single-item multi-turn resolution
  let startIdx = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    if (
      history[i].role === 'assistant' &&
      /no oops this time|i'll remind you|oopsie saved|marked|updated/i.test(history[i].text)
    ) {
      startIdx = i + 1;
      break;
    }
  }
  const activeTurns = history.slice(startIdx);
  const userTexts = [...activeTurns.filter((t) => t.role === 'user').map((t) => t.text), trimmed];

  const { title, person, category } = extractCleanTaskDetails(userTexts);
  let bestSignal = extractLocalDateTimeSignal(trimmed, now);

  for (let i = userTexts.length - 2; i >= 0; i--) {
    if (bestSignal.hasDay && bestSignal.hasTime) break;
    const prevSig = extractLocalDateTimeSignal(userTexts[i], now);
    if (!bestSignal.hasDay && prevSig.hasDay) {
      bestSignal = { ...bestSignal, hasDay: true, dayLabel: prevSig.dayLabel };
    }
    if (!bestSignal.hasTime && prevSig.hasTime) {
      bestSignal = { ...bestSignal, hasTime: true, timeLabel: prevSig.timeLabel };
    }
    if (bestSignal.hasDay && bestSignal.hasTime && !bestSignal.dueAtIso) {
      const combined = extractLocalDateTimeSignal(
        `${bestSignal.dayLabel || ''} ${bestSignal.timeLabel || ''}`.trim(),
        now
      );
      bestSignal.dueAtIso = combined.dueAtIso || prevSig.dueAtIso;
    }
  }

  if (bestSignal.hasDay && bestSignal.hasTime && !bestSignal.dueAtIso) {
    bestSignal.dueAtIso = extractLocalDateTimeSignal(userTexts.join(' '), now).dueAtIso;
  }

  const options = extractOptionChoices(userTexts);
  const assistantAskedOptions = activeTurns.some(
    (t) =>
      t.role === 'assistant' &&
      /priority|options|one-time|every|follow up|how (?:should|would)(?: you like)? oopsie|how would you like|handle it/i.test(
        t.text
      )
  );

  // One-shot quick-add modal flow can auto-fill defaults rather than looping through clarifications
  if (params.autoCompleteDefaults) {
    const cleanTitle = title || trimmed;
    let dueIso = bestSignal.dueAtIso;
    if (!dueIso && bestSignal.hasDay) {
      const synth = extractLocalDateTimeSignal(`${bestSignal.dayLabel || 'tomorrow'} at 9:30 AM`, now);
      dueIso = synth.dueAtIso;
    }
    if (!dueIso && bestSignal.hasTime) {
      const synth = extractLocalDateTimeSignal(`tomorrow at ${bestSignal.timeLabel || '9:30 AM'}`, now);
      dueIso = synth.dueAtIso;
    }
    if (!dueIso) {
      const tomorrow = addLocalDays(now, 1);
      tomorrow.setHours(9, 30, 0, 0);
      dueIso = adjustOutOfQuietHours(tomorrow.toISOString(), params.userProfile);
    }

    const condMatch = userTexts.join(' ').match(/\b(if\s+[^.!?]{4,90})/i);
    const needsFollowUp = options.followUpEnabled || Boolean(condMatch) || Boolean(person);
    const followUpDescription = options.intervalDays
      ? `Check every ${options.intervalDays} day${options.intervalDays === 1 ? '' : 's'} until resolved`
      : condMatch
        ? `Condition: ${condMatch[1].trim()}`
        : person
          ? `Follow up with ${person}`
          : null;

    return {
      action: 'create',
      needsClarification: false,
      clarifyingQuestion: null,
      quickOptions: [],
      allowCustomDateTimePicker: false,
      assistantReply: `Saved "${cleanTitle}" for ${formatDueLabel(dueIso)}.`,
      citedItemIds: [],
      itemUpdate: null,
      items: [
        {
          title: cleanTitle,
          person,
          project: null,
          category,
          priority: options.priority,
          dueAtIso: dueIso,
          needsFollowUp,
          initialStatus: needsFollowUp && person ? 'waiting' : 'needs_action',
          followUpRule: {
            enabled: needsFollowUp,
            intervalDays: options.intervalDays,
            description: followUpDescription,
          },
        },
      ],
    };
  }

  if (!title) {
    const friendly = bestSignal.dueAtIso ? formatDueLabel(bestSignal.dueAtIso) : null;
    const q = friendly
      ? `Got ${friendly}! What would you like Oopsie to remind you about then?`
      : 'What would you like Oopsie to remind you to do?';
    return {
      action: 'clarify',
      needsClarification: true,
      clarifyingQuestion: q,
      quickOptions: [],
      allowCustomDateTimePicker: false,
      assistantReply: q,
      citedItemIds: [],
      itemUpdate: null,
      items: [],
    };
  }

  if (!bestSignal.hasDay && !bestSignal.hasTime) {
    const q = `Got it — "${title}"! What day and time should Oopsie remind you?`;
    return {
      action: 'clarify',
      needsClarification: true,
      clarifyingQuestion: q,
      quickOptions: ['Today at 6:00 PM', 'Tomorrow at 9:30 AM', 'Tomorrow at 4:00 PM', 'In 1 hour'],
      allowCustomDateTimePicker: true,
      assistantReply: q,
      citedItemIds: [],
      itemUpdate: null,
      items: [],
    };
  }

  if (bestSignal.hasDay && !bestSignal.hasTime) {
    const dLabel = bestSignal.dayLabel || 'that day';
    const q = `Got ${dLabel}! What time on ${dLabel} should Oopsie remind you about "${title}"?`;
    return {
      action: 'clarify',
      needsClarification: true,
      clarifyingQuestion: q,
      quickOptions: [
        `${dLabel} at 9:30 AM`,
        `${dLabel} at 12:30 PM`,
        `${dLabel} at 4:00 PM`,
        `${dLabel} at 7:00 PM`,
      ],
      allowCustomDateTimePicker: true,
      assistantReply: q,
      citedItemIds: [],
      itemUpdate: null,
      items: [],
    };
  }

  if (!bestSignal.hasDay && bestSignal.hasTime) {
    const tLabel = bestSignal.timeLabel || 'that time';
    const q = `Got ${tLabel}! Which day should Oopsie remind you about "${title}"?`;
    return {
      action: 'clarify',
      needsClarification: true,
      clarifyingQuestion: q,
      quickOptions: [`Today at ${tLabel}`, `Tomorrow at ${tLabel}`, `This Friday at ${tLabel}`],
      allowCustomDateTimePicker: true,
      assistantReply: q,
      citedItemIds: [],
      itemUpdate: null,
      items: [],
    };
  }

  const dueAtIso = bestSignal.dueAtIso || new Date(Date.now() + 3600000).toISOString();
  const friendlyDue = formatDueLabel(dueAtIso);
  const conditionalMatch = userTexts.join(' ').match(/\b(if\s+[^.!?]{4,90})/i);
  const optionsReady =
    Boolean(params.skipOptionsPrompt) ||
    options.optionsExplicit ||
    assistantAskedOptions ||
    bestSignal.isRelative ||
    Boolean(conditionalMatch);

  if (!optionsReady) {
    const q = `Awesome — "${title}" for ${friendlyDue}. How would you like Oopsie to handle it?`;
    return {
      action: 'clarify',
      needsClarification: true,
      clarifyingQuestion: q,
      quickOptions: ['One-time reminder', 'Follow up once after', 'Check every 2 days', 'High priority'],
      allowCustomDateTimePicker: false,
      assistantReply: q,
      citedItemIds: [],
      itemUpdate: null,
      items: [],
    };
  }

  const needsFollowUp =
    options.followUpEnabled || Boolean(conditionalMatch) || Boolean(person && options.intervalDays);
  const followUpDescription = options.intervalDays
    ? `Check every ${options.intervalDays} day${options.intervalDays === 1 ? '' : 's'} until resolved`
    : conditionalMatch
      ? `Condition: ${conditionalMatch[1].trim()}`
      : options.followUpEnabled
        ? 'Check in after reminder triggers'
        : null;

  return {
    action: 'create',
    needsClarification: false,
    clarifyingQuestion: null,
    quickOptions: [],
    allowCustomDateTimePicker: false,
    assistantReply: `No oops this time — Oopsie saved "${title}" for ${friendlyDue}.`,
    citedItemIds: [],
    itemUpdate: null,
    items: [
      {
        title,
        person,
        project: null,
        category,
        priority: options.priority,
        dueAtIso,
        needsFollowUp,
        initialStatus: needsFollowUp && person ? 'waiting' : 'needs_action',
        followUpRule: {
          enabled: options.followUpEnabled,
          intervalDays: options.intervalDays,
          description: followUpDescription,
        },
      },
    ],
  };
}

export function answerSecondBrainLocally(
  rawQuery: string,
  items: ReminderItem[],
  now = new Date()
): BrainQueryResponse {
  const queryText = rawQuery.trim();
  if (items.length === 0) {
    return {
      answer:
        "You haven't saved any reminders with Oopsie yet—add one on the Home tab and I'll remember every detail and update here for you!",
      citedItemIds: [],
      suggestedAction: null,
    };
  }

  const lowerQ = queryText.toLowerCase();
  const nowMs = now.getTime();

  const stopWords = new Set([
    'what', 'am', 'i', 'did', 'does', 'do', 'told', 'tell', 'say', 'said', 'me', 'my',
    'in', 'to', 'the', 'a', 'an', 'of', 'for', 'with', 'about', 'on', 'is', 'are',
    'was', 'were', 'previous', 'last', 'latest', 'update', 'updates', 'reminder',
    'reminders', 'remember', 'oopsie', 'show', 'everything', 'from', 'have', 'or',
    'others', 'needing', 'which', 'who', 'any', 'list',
  ]);

  const tokens = lowerQ
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2 && !stopWords.has(w));

  let matches: ReminderItem[] = [];

  if (/\boverdue\b|\blate\b|\bmissed\b|\bneeding action\b|\bneeds action\b|\btodo\b/.test(lowerQ)) {
    const overdueOrAction = items.filter(
      (it) =>
        it.status !== 'closed' &&
        (new Date(it.dueAt).getTime() < nowMs || it.status === 'needs_action')
    );
    if (overdueOrAction.length > 0) {
      matches = overdueOrAction.slice(0, 6);
    }
  } else if (/\bwaiting\b|\bothers\b|\bowes\b|\bpending reply\b/.test(lowerQ)) {
    const waiting = items.filter(
      (it) => it.status === 'waiting' || (it.status !== 'closed' && Boolean(it.person))
    );
    if (waiting.length > 0) {
      matches = waiting.slice(0, 6);
    }
  } else if (/\btoday\b/.test(lowerQ) && tokens.length <= 1) {
    const endOfToday = new Date(now);
    endOfToday.setHours(23, 59, 59, 999);
    matches = items
      .filter((it) => it.status !== 'closed' && new Date(it.dueAt).getTime() <= endOfToday.getTime())
      .slice(0, 6);
  } else if (/\bclosed\b|\bcompleted\b|\bfinished\b|\bdone\b/.test(lowerQ) && tokens.length <= 1) {
    matches = items.filter((it) => it.status === 'closed').slice(0, 6);
  }

  if (matches.length === 0 && tokens.length > 0) {
    const scored = items
      .map((it) => {
        const haystack = [
          it.title,
          it.person || '',
          it.project || '',
          it.category,
          ...(it.timeline || []).map((t) => t.text),
        ]
          .join(' ')
          .toLowerCase();
        let score = 0;
        for (const tok of tokens) {
          if (haystack.includes(tok)) score += 3;
          else if (tok.length >= 4 && haystack.includes(tok.slice(0, 4))) score += 1;
        }
        return { it, score };
      })
      .filter((e) => e.score > 0)
      .sort((a, b) => b.score - a.score);
    matches = scored.slice(0, 5).map((s) => s.it);
  }

  if (matches.length === 0 && /\beverything\b|\ball\b/.test(lowerQ)) {
    matches = items.filter((it) => it.status !== 'closed').slice(0, 5);
  }

  if (matches.length === 0) {
    return {
      answer: `I checked all ${items.length} saved reminder${items.length === 1 ? '' : 's'} on this device, and didn't spot a match for "${queryText}".`,
      citedItemIds: [],
      suggestedAction: 'Try searching by person name, topic, or ask "What am I waiting on?"',
    };
  }

  const lines = matches.slice(0, 4).map((m) => {
    const rev = [...(m.timeline || [])].reverse();
    const note =
      rev.find((t) => t.type === 'user_update' || t.type === 'ai_summary') ||
      rev.find((t) => t.type !== 'reminded');
    const who = m.person ? ` (${m.person})` : '';
    const due = formatDueLabel(m.dueAt, now);
    return note
      ? `• "${m.title}"${who} · ${due}: "${note.text}"`
      : `• "${m.title}"${who} · ${due} (${m.status.replace('_', ' ')})`;
  });

  return {
    answer: `Here's what I found across your saved notes:\n\n${lines.join('\n')}`,
    citedItemIds: matches.map((m) => m.id),
    suggestedAction: 'Tap any matching thread below to view its timeline or log a quick update.',
  };
}

export function analyzeConversationLocally(params: {
  rawText: string;
  platform: ConnectPlatformId;
  method: ConnectImportMethod;
  userProfile: UserProfile;
  existingPeople: string[];
}): ConversationAnalysisResult {
  const raw = params.rawText.trim();
  const lines = raw
    .split(/\r?\n|(?<=[.!?])\s+/)
    .map((l) => l.trim())
    .filter(Boolean);

  const userFirstName = (params.userProfile.name || '').trim().toLowerCase();
  const speakerCounts = new Map<string, number>();
  const linePrefixRe = /^(?:\[[^\]]+\]\s*)?([A-Z][a-zA-Z0-9 .'-]{1,32}):\s*(.+)$/;

  for (const line of lines) {
    const m = line.match(linePrefixRe);
    if (m) {
      const speaker = m[1].trim();
      const sLower = speaker.toLowerCase();
      if (sLower !== 'me' && sLower !== 'you' && (!userFirstName || sLower !== userFirstName)) {
        speakerCounts.set(speaker, (speakerCounts.get(speaker) || 0) + 1);
      }
    }
  }

  let person: string | null = null;
  if (speakerCounts.size > 0) {
    person = Array.from(speakerCounts.entries()).sort((a, b) => b[1] - a[1])[0][0];
  } else {
    for (const known of params.existingPeople) {
      if (known && new RegExp(`\\b${known.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(raw)) {
        person = known;
        break;
      }
    }
    if (!person) {
      const details = extractCleanTaskDetails([raw]);
      person = details.person;
    }
  }

  if (person) {
    const existingMatch = params.existingPeople.find(
      (k) => k.toLowerCase() === person!.toLowerCase()
    );
    if (existingMatch) person = existingMatch;
  }

  const hypotheticalRe = /\b(maybe we could|would be nice|just an idea|brainstorm|hypothetically|just chatting|haha|lol)\b/i;
  const commitmentRe = /\b(i will|i'll|will send|will share|promised|promise|sending|by\s+(?:today|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday|\d{1,2})|deadline|please send|can you send|follow up|get back to you|confirm|deliver|invoice|quotation|quote|contract|report|payment)\b/i;

  const promisesByOther: string[] = [];
  const commitmentsByUser: string[] = [];
  const pendingResponses: string[] = [];
  const deadlines: string[] = [];
  const nextActions: string[] = [];

  let bestDeadlineSignal: DateTimeSignal | null = null;

  for (const line of lines) {
    if (hypotheticalRe.test(line)) continue;

    const sig = extractLocalDateTimeSignal(line);
    if (sig.hasDay || sig.hasTime) {
      if (!bestDeadlineSignal || (sig.dueAtIso && !bestDeadlineSignal.dueAtIso)) {
        bestDeadlineSignal = sig;
      }
      const label = [sig.dayLabel, sig.timeLabel].filter(Boolean).join(' ');
      if (label && !deadlines.includes(label)) {
        deadlines.push(label);
      }
    }

    if (!commitmentRe.test(line) && !line.endsWith('?')) continue;

    const speakerMatch = line.match(linePrefixRe);
    const speakerLower = speakerMatch ? speakerMatch[1].trim().toLowerCase() : '';
    const statement = speakerMatch ? speakerMatch[2].trim() : line;
    const isSelfSpeaker =
      speakerLower === 'me' ||
      speakerLower === 'you' ||
      (userFirstName && speakerLower === userFirstName);

    if (line.endsWith('?') || /\bplease\s+(?:send|confirm|share|let me know)\b/i.test(statement)) {
      if (pendingResponses.length < 4) pendingResponses.push(statement.slice(0, 180));
    } else if (isSelfSpeaker || (!speakerMatch && /\b(i will|i'll|need to|i should|remember to)\b/i.test(statement))) {
      if (commitmentsByUser.length < 4) commitmentsByUser.push(statement.slice(0, 180));
    } else {
      if (promisesByOther.length < 4) promisesByOther.push(statement.slice(0, 180));
    }
  }

  const keyLine =
    promisesByOther[0] ||
    commitmentsByUser[0] ||
    pendingResponses[0] ||
    lines[0] ||
    raw.slice(0, 140);

  const taskDetails = extractCleanTaskDetails([keyLine]);
  const topic = taskDetails.title
    ? taskDetails.title.slice(0, 80)
    : person
      ? `Follow-up with ${person}`
      : 'Conversation follow-up';

  const status: 'waiting' | 'needs_action' =
    promisesByOther.length > 0 || pendingResponses.length > 0
      ? 'waiting'
      : 'needs_action';

  if (status === 'waiting') {
    nextActions.push(
      person
        ? `Check with ${person} if no update arrives by the target date`
        : 'Follow up on the pending response'
    );
  } else {
    nextActions.push(topic);
  }

  let dueAtIso = bestDeadlineSignal?.dueAtIso || null;
  if (!dueAtIso) {
    if (bestDeadlineSignal?.hasDay) {
      const synth = extractLocalDateTimeSignal(`${bestDeadlineSignal.dayLabel} at 9:30 AM`);
      dueAtIso = synth.dueAtIso;
    }
    if (!dueAtIso) {
      const tomorrow = addLocalDays(new Date(), 1);
      tomorrow.setHours(9, 30, 0, 0);
      dueAtIso = adjustOutOfQuietHours(tomorrow.toISOString(), params.userProfile);
    }
  }

  const clarificationQuestions: string[] = [];
  if (deadlines.length === 0) {
    clarificationQuestions.push('No exact deadline was stated—confirm if tomorrow morning works.');
  }
  if (!person) {
    clarificationQuestions.push('Who is the main contact for this follow-up?');
  }

  const title = person && !topic.toLowerCase().includes(person.toLowerCase())
    ? `Follow up with ${person}: ${topic}`.slice(0, 120)
    : topic;

  return {
    person,
    conversationDate: null,
    topic,
    promisesByOther,
    commitmentsByUser,
    pendingResponses,
    deadlines,
    nextActions,
    clarificationQuestions,
    suggestedFollowUp: {
      title,
      person,
      category: taskDetails.category,
      priority: /\burgent|asap|invoice|contract\b/i.test(raw) ? 'high' : 'medium',
      dueAtIso,
      status,
      commitmentSummary: keyLine.slice(0, 220),
      ruleDescription: person
        ? `Follow up with ${person} until confirmed`
        : null,
    },
  };
}

export function localCheckInReply(
  item: ReminderItem,
  userReply: string,
  userProfile: UserProfile
): UpdateSummaryResponse {
  const trimmed = userReply.trim();
  const lower = trimmed.toLowerCase();

  const resolvedRe = /\b(all done|done|closed|close it|finished|completed|paid|resolved|sorted|received|got it|dropped|cancel)\b/i;
  if (resolvedRe.test(lower)) {
    return {
      summary: trimmed,
      isResolved: true,
      suggestedStatus: 'closed',
      nextFollowUpIso: null,
      nextFollowUpLabel: null,
      assistantReply: "Nice, that's wrapped up and closed!",
    };
  }

  const signal = extractLocalDateTimeSignal(trimmed);
  let nextIso = signal.dueAtIso;
  if (!nextIso && signal.hasDay) {
    nextIso = extractLocalDateTimeSignal(`${signal.dayLabel} at 9:30 AM`).dueAtIso;
  }
  if (!nextIso) {
    const days = item.followUpRule.intervalDays && item.followUpRule.intervalDays > 0
      ? item.followUpRule.intervalDays
      : 2;
    const target = addLocalDays(new Date(), days);
    target.setHours(9, 30, 0, 0);
    nextIso = adjustOutOfQuietHours(target.toISOString(), userProfile);
  }

  const friendlyLabel = formatDueLabel(nextIso);
  const waiting = Boolean(item.person) || /\bwaiting|reply|promised|asked for|replied\b/i.test(lower);

  return {
    summary: trimmed,
    isResolved: false,
    suggestedStatus: waiting ? 'waiting' : 'needs_action',
    nextFollowUpIso: nextIso,
    nextFollowUpLabel: friendlyLabel,
    assistantReply: `Got it—saved your update. Want me to check back ${friendlyLabel}?`,
  };
}
