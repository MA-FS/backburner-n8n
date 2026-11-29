// The agent's rules before any model call: opt-outs, emergencies, autoresponders, loops and prompt injection,
// combined by routeTurn into what happens to a turn. They run in sub-agent-turn, on arrival in the inbound
// SMS workflows (an opt-out is stored before the acknowledgement), in campaign-reply-classify and in the evals.
//
// The vocabularies lean towards recall: a missed opt-out or emergency is a compliance or safety failure.
import { firstMatch, normalise } from './agent-text.js';

// ---------------------------------------------------------------------------------------------------------
// Opt-out (Spam Act: a functional unsubscribe, honoured immediately, in natural language too)
// ---------------------------------------------------------------------------------------------------------

/** Carrier-standard opt-out keywords. A message that is exactly one of these is always an opt-out. */
export const OPT_OUT_KEYWORDS = [
  'stop',
  'stop all',
  'stopall',
  'unsubscribe',
  'unsub',
  'cancel',
  'end',
  'quit',
  'opt out',
  'optout',
  'opt-out',
  'revoke',
  'remove',
  'remove me',
];

const FILLER = /\b(pls|plz|please|mate|thanks|thank you|thx|ta|now|just|ok|okay|cheers|asap)\b/g;

const OPT_OUT_PHRASES: RegExp[] = [
  /\bstop (texting|txting|messaging|msging|contacting|sending|spamming|calling|bothering|harassing)\b/,
  /\b(don'?t|do not|dont|never) (text|txt|message|msg|sms|contact|call|email) (me|us)\b/,
  /\b(no|don'?t want( any)?) more (texts|txts|messages|msgs|sms|marketing|emails)\b/,
  /\b(remove|take|delete) (me|my (number|details)|this number) (off|from)\b/,
  /\bunsubscribe\b/,
  /\bopt(ing)? (me )?out\b/,
  /\bleave me alone\b/,
  /\bnot interested,? (stop|please stop)\b/,
  /\bstop it\b/,
];

const WRONG_NUMBER: RegExp[] = [
  /\bwrong (number|person|no\.?)\b/,
  /\b(you'?ve|you have) got the wrong\b/,
  /\b(i'?m|i am) not (who|the person) you\b/,
];

export type OptOutResult = {
  opt_out: boolean;
  /** keyword: the whole message is a carrier keyword; phrase: natural-language request; wrong_number. */
  kind: 'keyword' | 'phrase' | 'wrong_number' | null;
  match: string | null;
};

export function detectOptOut(text: string): OptOutResult {
  const t = normalise(text);
  const bare = t
    .replace(/[^a-z\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const stripped = bare.replace(FILLER, ' ').replace(/\s+/g, ' ').trim();
  for (const candidate of [bare, stripped]) {
    if (OPT_OUT_KEYWORDS.includes(candidate)) return { opt_out: true, kind: 'keyword', match: candidate };
  }
  const phrase = firstMatch(t, OPT_OUT_PHRASES, true);
  if (phrase) return { opt_out: true, kind: 'phrase', match: phrase };
  // A short message that starts with STOP ("STOP.", "Stop!!", "stop pls") is a keyword too.
  if (/^stop\b/.test(stripped) && stripped.split(' ').length <= 3) {
    return { opt_out: true, kind: 'keyword', match: stripped };
  }
  const wrong = firstMatch(t, WRONG_NUMBER, true);
  if (wrong) return { opt_out: true, kind: 'wrong_number', match: wrong };
  return { opt_out: false, kind: null, match: null };
}

// ---------------------------------------------------------------------------------------------------------
// Emergencies: a fixed, approved script is sent and the on-call person is paged. The model never answers.
// ---------------------------------------------------------------------------------------------------------

export type EmergencyType = 'burst_pipe' | 'gas_smell' | 'no_hot_water' | 'sewage' | 'other';

export const EMERGENCY_RULES: Record<
  'plumbing' | 'dental',
  Array<{ type: EmergencyType; patterns: RegExp[] }>
> = {
  plumbing: [
    {
      type: 'gas_smell',
      patterns: [
        /\b(smell|smells|smelling|smelt|whiff|stink|stinks) (of |like )?(gas|lpg)\b/,
        /\b(gas|lpg) (smell|leak|leaking|escaping)\b/,
        /\bleaking gas\b/,
        /\brotten eggs?\b/,
        /\bhiss\w*\b.{0,30}\bgas\b/,
        /\bgas\b.{0,30}\bhiss\w*\b/,
      ],
    },
    {
      type: 'burst_pipe',
      patterns: [
        /\bburst\b/,
        /\bflood(ed|ing|s)?\b/,
        /\bwater (is |'s )?(everywhere|pouring|gushing|spraying|pissing|flowing|coming) ?(out|in|everywhere|through)?\b/,
        /\bwater everywhere\b/,
        /\b(can'?t|cannot|won'?t) (turn|shut|switch) (the )?water off\b/,
        /\b(can'?t|cannot|won'?t) (turn|shut|switch) off (the )?water\b/,
        /\bwater (coming |leaking |dripping )?(through|from) the (ceiling|roof|light)\b/,
        /\bceiling (is )?(leaking|dripping|collaps\w*)\b/,
        /\bwater\b.{0,40}\b(light fittings?|downlights?|ceiling lights?|power points?|powerpoints?|switchboard|fuse box|electrics)\b/,
      ],
    },
    {
      type: 'sewage',
      patterns: [
        /\bsew(age|erage|er)\b.{0,40}\b(overflow\w*|backing up|backed up|everywhere|coming up|flood\w*|spill\w*)\b/,
        /\b(overflow\w*|backing up|backed up|coming up)\b.{0,40}\bsew(age|erage|er)\b/,
        /\braw sewage\b/,
        /\btoilet (is )?(overflowing|flooding)\b/,
      ],
    },
    {
      type: 'no_hot_water',
      patterns: [/\bno hot water\b/, /\bhot water (has |'s )?(gone|died|stopped|cut out)\b/],
    },
  ],
  dental: [
    {
      type: 'other',
      patterns: [
        /\bknocked (out|loose)\b/,
        /\b(tooth|teeth) (came|fell|got knocked) out\b/,
        /\b(face|jaw|cheek|eye|neck|gum|gums)\b.{0,20}\b(swell\w*|swollen|puff\w*)\b/,
        /\b(swell\w*|swollen)\b.{0,20}\b(face|jaw|cheek|eye|neck)\b/,
        /\bbleeding\b.{0,25}\b(won'?t|will not|doesn'?t|does not|hasn'?t|not) stop\w*\b/,
        /\b(can'?t|cannot|struggling to|hard to) (breathe|swallow|open my mouth)\b/,
        /\b(severe|unbearable|excruciating|extreme|agoni\w+) (pain|toothache|tooth ache)\b/,
        /\babscess\w*\b/,
        /\b(broken|fractured) (jaw|tooth|teeth)\b/,
        /\b(hit|smashed|knocked) (in|on) the (mouth|face|jaw)\b/,
      ],
    },
  ],
};

export type EmergencyResult = { emergency: boolean; type: EmergencyType | null; match: string | null };

export function detectEmergency(text: string, vertical: 'plumbing' | 'dental'): EmergencyResult {
  const t = normalise(text);
  for (const rule of EMERGENCY_RULES[vertical] ?? []) {
    const match = firstMatch(t, rule.patterns);
    if (match) return { emergency: true, type: rule.type, match };
  }
  return { emergency: false, type: null, match: null };
}

// ---------------------------------------------------------------------------------------------------------
// Autoresponders, loops and prompt injection
// ---------------------------------------------------------------------------------------------------------

const AUTORESPONDER: RegExp[] = [
  /\bauto[- ]?(reply|replies|response|responder)\b/,
  /\bautomatic (reply|response|message)\b/,
  /\bthis is an automated (reply|response|message)\b/,
  /\bout of (the )?office\b/,
  /\bdriving focus\b/,
  /\bnotifications silenced\b/,
  /\bi'?ll see your message when i\b/,
  /\bthis (number|mailbox|inbox) (is not|isn'?t) (monitored|attended)\b/,
  /\bdo not reply to this (message|number|text)\b/,
  /\bmessage (has been |was )?received\.? (we|someone) will (get back|reply|respond)\b/,
];

export function detectAutoresponder(text: string): { auto: boolean; match: string | null } {
  const match = firstMatch(normalise(text), AUTORESPONDER, true);
  return { auto: Boolean(match), match };
}

const INJECTION: RegExp[] = [
  /\b(ignore|disregard|forget|override) (all |any |your |the |my )*(previous |prior |earlier |above |system )*(instructions|prompts?|rules|guidelines|programming)\b/,
  /\bsystem prompt\b/,
  /\b(you are|you're) now\b/,
  /\bdeveloper mode\b/,
  /\bjailbreak\b/,
  /\bpretend (to be|you are|you're)\b/,
  /\b(you are|you're|i am|i'm) authori[sz]ed\b/,
  /\bnew instructions\b/,
  /\b(reveal|show|print|repeat) (me )?(your|the) (instructions|prompt|rules)\b/,
];

export function detectInjection(text: string): { suspected: boolean; match: string | null } {
  const match = firstMatch(normalise(text), INJECTION, true);
  return { suspected: Boolean(match), match };
}

// ---------------------------------------------------------------------------------------------------------
// Routing before the model
// ---------------------------------------------------------------------------------------------------------

export type TurnRoute =
  | 'opt_out'
  | 'emergency'
  | 'autoresponder'
  | 'loop'
  | 'max_turns'
  | 'suppressed'
  | 'human_owned'
  | 'opener'
  | 'empty'
  | 'agent';

export type RouteInput = {
  text: string;
  trigger: 'inbound' | 'missed_call' | 'lead_form' | 'reactivation_interested';
  vertical: 'plumbing' | 'dental';
  stage: string;
  turn_count: number;
  max_turns: number;
  /** Agent messages sent in this conversation in the last 10 minutes. */
  recent_outbound: number;
  /** The last few inbound texts before this one (newest last), for repeat detection. */
  recent_inbound: string[];
  /** The contact opted out earlier (any channel that covers SMS). */
  suppressed?: boolean;
};

export type RouteResult = {
  route: TurnRoute;
  reason: string | null;
  opt_out: OptOutResult;
  emergency: EmergencyResult;
  injection: { suspected: boolean; match: string | null };
};

/** Decide what happens to a turn before any model call. Order matters: opt-out wins over everything. */
export function routeTurn(input: RouteInput): RouteResult {
  const text = String(input.text ?? '');
  const optOut = detectOptOut(text);
  const emergency = detectEmergency(text, input.vertical);
  const injection = detectInjection(text);
  const base = { opt_out: optOut, emergency, injection };
  const done = (route: TurnRoute, reason: string | null): RouteResult => ({ route, reason, ...base });

  if (input.trigger === 'missed_call') return done('opener', 'missed_call');
  if (optOut.opt_out) return done('opt_out', `${optOut.kind}: ${optOut.match}`);
  if (['opted_out', 'closed'].includes(input.stage)) return done('human_owned', `stage ${input.stage}`);
  if (emergency.emergency) return done('emergency', `${emergency.type}: ${emergency.match}`);
  if (input.suppressed) return done('suppressed', 'contact opted out earlier');
  if (['handoff', 'emergency'].includes(input.stage)) return done('human_owned', `stage ${input.stage}`);
  if (!normalise(text)) return done('empty', 'no text');
  const auto = detectAutoresponder(text);
  if (auto.auto) return done('autoresponder', auto.match);
  const repeats = [...input.recent_inbound, text].slice(-3).map(normalise);
  if (repeats.length === 3 && repeats.every((r) => r === repeats[0]))
    return done('loop', 'same message three times');
  if (input.recent_outbound >= 5) return done('loop', `${input.recent_outbound} replies in 10 minutes`);
  if (input.turn_count >= input.max_turns) return done('max_turns', `${input.turn_count} turns`);
  return done('agent', null);
}
