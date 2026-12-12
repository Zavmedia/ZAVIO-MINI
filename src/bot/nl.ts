/**
 * Deterministic natural-language intent matcher. It is the first thing that
 * reads free text and needs no AI, so the assistant still understands everyday
 * requests when the AI provider is down, slow, out of quota or not configured.
 *
 * Emergency intents never execute directly from free text: they map to the
 * same confirmation flow as the slash commands.
 */
export interface Intent {
  command: string;
  args: string;
}

interface Rule {
  re: RegExp;
  to: (m: RegExpMatchArray, text: string) => Intent;
}

const RULES: Rule[] = [
  // Reminders
  { re: /^(please\s+)?(can you\s+)?(remind|ping|notify|alert)\s+(me|us)\b/i, to: (_m, t) => ({ command: 'remind', args: t }) },
  { re: /^(set|create|add)\s+(a\s+)?(recurring\s+)?reminder\b/i, to: (_m, t) => ({ command: 'remind', args: t }) },
  { re: /^(every|each|daily)\b.+/i, to: (_m, t) => ({ command: 'remind', args: t }) },
  { re: /^(show|list|what are|view)\s+(me\s+)?(my\s+|all\s+)?reminders\b/i, to: () => ({ command: 'reminders', args: '' }) },
  { re: /^(my\s+)?reminders\??$/i, to: () => ({ command: 'reminders', args: '' }) },
  { re: /^snooze\s+#?(\d+)\s+(?:for\s+)?(\S+)/i, to: (m) => ({ command: 'reminder', args: `snooze ${m[1]} ${m[2]}` }) },
  { re: /^(done|complete|completed|finished)\s+#?(\d+)$/i, to: (m) => ({ command: 'reminder', args: `complete ${m[2]}` }) },
  { re: /^(cancel|delete|remove)\s+(reminder\s+)?#?(\d+)$/i, to: (m) => ({ command: 'reminder', args: `cancel ${m[3]}` }) },

  // Projects & tasks
  { re: /^(?:add|new|create)\s+(?:a\s+)?(?:new\s+)?task\s*[:,]?\s+(.+)$/i, to: (m) => ({ command: 'task', args: `add ${m[1]}` }) },
  { re: /^(?:todo|to do|to-do)\s*:\s*(.+)$/i, to: (m) => ({ command: 'task', args: `add ${m[1]}` }) },
  { re: /^(?:what('?s| is| should i do)\s+)?(?:my\s+)?next(?:\s+task)?(?:\s+(?:for|in|on)\s+(.+?))?\??$/i, to: (m) => ({ command: 'task', args: `next ${m[2] ?? ''}`.trim() }) },
  { re: /^(start|begin)\s+task\s+#?(\d+)$/i, to: (m) => ({ command: 'task', args: `start ${m[2]}` }) },
  { re: /^(done|complete|completed|finished|finish)\s+task\s+#?(\d+)$/i, to: (m) => ({ command: 'task', args: `complete ${m[2]}` }) },
  { re: /^(?:mark\s+)?task\s+#?(\d+)\s+(?:as\s+|is\s+)?(?:done|complete|completed|finished)$/i, to: (m) => ({ command: 'task', args: `complete ${m[1]}` }) },
  { re: /^(cancel|delete|remove)\s+task\s+#?(\d+)$/i, to: (m) => ({ command: 'task', args: `cancel ${m[2]}` }) },
  { re: /^(?:show\s+|list\s+|me\s+|my\s+|all\s+)*(?:open\s+)?tasks(?:\s+(?:for|in|on)\s+(.+?))?\??$/i, to: (m) => ({ command: 'tasks', args: m[1] ?? '' }) },
  { re: /^(?:show\s+|list\s+|me\s+|my\s+|all\s+)*projects\??$/i, to: () => ({ command: 'projects', args: '' }) },
  { re: /^(?:show\s+|my\s+)*inbox\??$/i, to: () => ({ command: 'inbox', args: '' }) },
  { re: /^(?:(?:give|show|send)\s+(?:me\s+)?)?(?:the\s+|my\s+)?(?:stats|statistics|numbers|analytics)(?:\s+(?:for\s+)?(?:the\s+)?(week|this week|today))?\??$/i, to: (m) => ({ command: 'stats', args: m[1]?.toLowerCase().includes('week') ? 'week' : '' }) },
  { re: /^(?:how(?:'?s| is| are)\s+)(?:my\s+)?(?:youtube|channel|apps?|downloads|installs)(?:\s+(?:doing|performing))?\??$/i, to: () => ({ command: 'stats', args: '' }) },
  { re: /^(?:(?:give|show|send)\s+(?:me\s+)?)?(?:the\s+|my\s+)?(daily|morning|evening|weekly)\s+(report|review|agenda)$/i, to: (m) => ({ command: 'report', args: m[1]!.toLowerCase() }) },

  // Agenda
  { re: /^(what('?s| is)\s+)?(on\s+)?(for\s+)?(my\s+)?(agenda|plan|schedule)(\s+(for\s+)?today)?\??$/i, to: () => ({ command: 'today', args: '' }) },
  { re: /^(what('?s| is)\s+)?(on\s+)?(for\s+)?today\??$/i, to: () => ({ command: 'today', args: '' }) },
  { re: /^(what do i have|what('?s| is) (up|due))(\s+today)?\??$/i, to: () => ({ command: 'today', args: '' }) },

  // Status / health
  { re: /^(status|health|ping|are you (alive|there|ok|up|working)|you there)\??!?$/i, to: () => ({ command: 'status', args: '' }) },

  // Control — routed to the same confirmation flows as the commands
  { re: /^(pause|hold on|pause (everything|all|automation))\.?$/i, to: () => ({ command: 'pause', args: '' }) },
  { re: /^(resume|continue|unpause|carry on)\.?$/i, to: () => ({ command: 'resume', args: '' }) },
  { re: /^(emergency stop|kill( switch)?|stop everything|stop all|shut ?down( everything)?|abort everything)\.?!*$/i, to: () => ({ command: 'kill', args: '' }) },
  { re: /^(recover|unkill|clear (the )?emergency stop)\.?$/i, to: () => ({ command: 'recover', args: '' }) },

  // Help
  { re: /^(help|commands|what can you do|menu|\?)\??$/i, to: () => ({ command: 'help', args: '' }) },
  { re: /^(hi|hello|hey|yo|hai|good (morning|afternoon|evening))\b/i, to: () => ({ command: 'start', args: '' }) },
];

export function matchIntent(text: string): Intent | null {
  const original = text.trim();
  // "urgent: remind me…" — match on the text after the urgency marker, keep the marker in args.
  const t = original.replace(/^((urgent|asap|important)[\s:!,-]*)+/i, '');
  for (const rule of RULES) {
    const m = t.match(rule.re);
    if (m) {
      const intent = rule.to(m, t);
      return intent.command === 'remind' ? { ...intent, args: original } : intent;
    }
  }
  return null;
}
