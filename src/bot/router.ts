import { DateTime } from 'luxon';
import type { Logger } from 'pino';
import type { IncomingMessage, IncomingCallback, IncomingVoice, OutgoingMessage, RouterReply, Platform } from './types.js';
import type { VoiceEngine } from '../voice/voice.js';
import type { Authorizer } from '../core/auth/authorizer.js';
import type { DeviceService } from '../web/devices.js';
import type { AuditLog } from '../core/audit/audit.js';
import { type ExecutionGate, InvalidTransitionError, ExecutionBlockedError } from '../core/emergency-stop/execution-gate.js';
import type { HealthRegistry } from '../observability/health.js';
import type { JobQueue } from '../scheduler/worker.js';
import type { Notifier } from '../notify/notifier.js';
import type { ReminderService } from '../reminders/service.js';
import { ReminderNotFoundError, ReminderStateError } from '../reminders/service.js';
import { parseReminder, parseDurationMinutes } from '../reminders/parse.js';
import { describeRecurrence } from '../reminders/recurrence.js';
import { RateLimiter } from '../core/rate-limit.js';
import { ConfirmationStore } from './confirmations.js';
import { matchIntent } from './nl.js';
import { type Clock, fmtLocal, fmtRelative } from '../core/time.js';
import type { TaskService } from '../tasks/service.js';
import { TaskError } from '../tasks/service.js';
import type { ReportService } from '../tasks/reports.js';
import type { StatsService } from '../stats/service.js';
import { taskCommands, taskCallback, type TaskCommandDeps } from '../tasks/commands.js';

export interface RouterDeps {
  auth: Authorizer;
  audit: AuditLog;
  gate: ExecutionGate;
  health: HealthRegistry;
  queue: JobQueue;
  notifier: Notifier;
  reminders: ReminderService;
  tasks: TaskService;
  reports: ReportService;
  /** YouTube / app store / own-app numbers; absent = /stats says nothing is connected. */
  stats?: StatsService;
  clock: Clock;
  logger: Logger;
  timezone: string;
  version: string;
  /** Exit the process so the service manager restarts it. Never touches the gate. */
  requestRestart: () => void;
  /** Local speech engine; absent or unconfigured = voice notes get a "type it" reply. */
  voice?: VoiceEngine;
  /** Send a spoken reply to voice notes when text-to-speech is configured. */
  voiceReplies?: boolean;
  /** Paired web/phone-app devices; absent = /pair and /devices say the app is off. */
  devices?: DeviceService;
  /** Address the app is served on, shown with the pairing code. */
  webUrl?: string;
  /** Optional AI fallback for free text no rule matched (Milestone 9). Must not be required. */
  aiFallback?: (msg: IncomingMessage) => Promise<OutgoingMessage | null>;
}

interface Ctx {
  msg: { platform: Platform; userId: string };
  actor: string;
  args: string;
}

type Handler = (ctx: Ctx) => Promise<OutgoingMessage>;

interface CommandDef {
  summary: string;
  usage?: string;
  section: 'General' | 'Reminders' | 'Projects & tasks' | 'Control' | 'Coming soon';
  run: Handler;
}

const text = (t: string, buttons?: OutgoingMessage['buttons']): OutgoingMessage => (buttons ? { text: t, buttons } : { text: t });

/** ~2 minutes of Opus voice is well under this; anything bigger is refused before transcribing. */
const MAX_VOICE_BYTES = 5 * 1024 * 1024;

/**
 * Platform-neutral command router: authorise → rate-limit → parse → dispatch.
 * Everything here is deterministic code; the AI is an optional last resort for
 * unrecognised free text only, and never handles control commands.
 */
export class CommandRouter {
  private readonly limiter: RateLimiter;
  private readonly rejectLimiter: RateLimiter;
  private readonly confirms: ConfirmationStore;
  private readonly commands: Record<string, CommandDef>;
  private readonly aliases: Record<string, string> = {
    ping: 'status', agenda: 'today', reminderlist: 'reminders', stop: 'kill', emergency: 'kill', commands: 'help',
  };

  constructor(private readonly d: RouterDeps) {
    const now = () => d.clock.now().getTime();
    this.limiter = new RateLimiter(20, 20, now); // burst 20, 20/min
    this.rejectLimiter = new RateLimiter(1, 1 / 60, now); // tell strangers at most once per hour
    this.confirms = new ConfirmationStore(60_000, now);
    this.commands = this.buildCommands();
  }

  // ---------------- entry points ----------------

  async handleMessage(msg: IncomingMessage): Promise<RouterReply> {
    if (!(await this.authorize(msg.platform, msg.userId, msg.chatId, 'message'))) {
      return this.rejectLimiter.take(`${msg.platform}:${msg.userId}`) ? text('⛔ This is a private assistant.') : null;
    }
    if (!this.limiter.take(`${msg.platform}:${msg.userId}`)) {
      return text('⏳ Slow down — too many commands. Try again in a minute. (/kill always works via the button below.)');
    }
    return this.dispatch(msg);
  }

  /**
   * A voice note: authorise → rate-limit → download → transcribe locally → handle the
   * transcript exactly like typed text, then optionally speak the reply.
   */
  async handleVoice(v: IncomingVoice): Promise<RouterReply> {
    if (!(await this.authorize(v.platform, v.userId, v.chatId, 'voice'))) {
      return this.rejectLimiter.take(`${v.platform}:${v.userId}`) ? text('⛔ This is a private assistant.') : null;
    }
    if (!this.limiter.take(`${v.platform}:${v.userId}`)) return text('⏳ Slow down — try again in a minute.');
    const voice = this.d.voice;
    if (!voice?.canListen) return text('🎙 Voice isn\'t set up on the server yet, so please type it. (Setup: docs/VOICE.md)');
    if ((v.sizeBytes ?? 0) > MAX_VOICE_BYTES) return text('🎙 That recording is too long. Keep voice notes under 2 minutes.');

    let heard: string;
    try {
      const audio = await v.download();
      if (audio.length > MAX_VOICE_BYTES) return text('🎙 That recording is too long. Keep voice notes under 2 minutes.');
      heard = await voice.transcribe(audio);
    } catch (err) {
      this.d.logger.warn({ err }, 'voice transcription failed');
      return text('🎙 I couldn\'t process that voice note. Please try again or type it.');
    }
    if (!heard) return text('🎙 I couldn\'t hear anything in that. Try again a bit closer to the mic.');

    const reply = await this.dispatch({ platform: v.platform, userId: v.userId, chatId: v.chatId, text: heard });
    if (!reply) return null;
    const out: OutgoingMessage = { ...reply, text: `🎙 “${heard}”\n\n${reply.text}` };
    if (voice.canSpeak && this.d.voiceReplies !== false) {
      try {
        out.voice = await voice.speak(reply.text);
      } catch (err) {
        this.d.logger.warn({ err }, 'spoken reply failed; sending text only');
      }
    }
    return out;
  }

  private async dispatch(msg: IncomingMessage): Promise<RouterReply> {
    const raw = msg.text.trim();
    if (!raw) return null;
    const actor = `${msg.platform}:${msg.userId}`;

    let name: string;
    let args: string;
    if (/^[/!]/.test(raw)) {
      const [first = '', ...rest] = raw.slice(1).split(/\s+/);
      name = first.toLowerCase().replace(/@.*$/, '');
      args = rest.join(' ').trim();
    } else {
      const intent = matchIntent(raw);
      if (!intent) return this.unrecognised(msg);
      name = intent.command;
      args = intent.args;
    }
    name = this.aliases[name] ?? name;

    const cmd = this.commands[name];
    if (!cmd) return text(`Unknown command /${name}. Send /help for the list.`);
    try {
      return await cmd.run({ msg: { platform: msg.platform, userId: msg.userId }, actor, args });
    } catch (err) {
      return this.errorReply(err, name);
    }
  }

  async handleCallback(cb: IncomingCallback): Promise<RouterReply> {
    if (!(await this.authorize(cb.platform, cb.userId, cb.chatId, 'callback'))) return null;
    if (!this.limiter.take(`${cb.platform}:${cb.userId}`) && !cb.data.startsWith('ctl:kill')) {
      return text('⏳ Slow down — try again in a minute.');
    }
    const actor = `${cb.platform}:${cb.userId}`;
    const [ns, action, a, b] = cb.data.split(':');
    try {
      if (ns === 'ctl') return await this.controlCallback(cb.userId, actor, action ?? '', a ?? '');
      if (ns === 'rem') return await this.reminderCallback(actor, action ?? '', Number(a), b);
      if (ns === 'task') return await taskCallback(this.taskDeps(), actor, action ?? '', Number(a));
      return text('This button has expired.');
    } catch (err) {
      return this.errorReply(err, `${ns}:${action}`);
    }
  }

  /** Command list for platform menus (Telegram setMyCommands, Discord slash commands). */
  menu(): Array<{ name: string; description: string }> {
    return Object.entries(this.commands)
      .filter(([n, c]) => c.section !== 'Coming soon' && n !== 'start')
      .map(([name, c]) => ({ name, description: c.summary.slice(0, 100) }));
  }

  // ---------------- auth ----------------

  private async authorize(platform: Platform, userId: string, chatId: string, kind: string): Promise<boolean> {
    if (this.d.auth.isAllowedUser(platform, userId)) return true;
    if (this.rejectLimiter.take(`audit:${platform}:${userId}`)) {
      await this.d.audit.record({
        actorType: 'user',
        actorId: `${platform}:${userId}`,
        action: 'auth.rejected',
        target: `${platform}:chat:${chatId}`,
        outcome: 'rejected',
        details: { kind },
      });
    }
    this.d.logger.warn({ platform, userId, kind }, 'rejected unauthorised identity');
    return false;
  }

  // ---------------- commands ----------------

  private buildCommands(): Record<string, CommandDef> {
    const d = this.d;
    const soon = (what: string, milestone: number): CommandDef => ({
      summary: `${what} (Milestone ${milestone})`,
      section: 'Coming soon',
      run: async () => text(`🚧 ${what} arrives in Milestone ${milestone}. Not built yet — I won't pretend otherwise.`),
    });

    return {
      start: {
        summary: 'Welcome + quick guide',
        section: 'General',
        run: async () =>
          text(
            `👋 ZAVIO Mini v${d.version} is online. Mode: ${this.modeBadge()}.\n\n` +
              'Try:\n• "remind me tomorrow at 10am to call the client"\n• /today\n• /status\n\nSend /help for every command.',
          ),
      },
      help: { summary: 'Show all commands', section: 'General', run: async () => text(this.helpText()) },
      status: { summary: 'Service status and mode', section: 'General', run: async () => this.statusReply() },
      health: { summary: 'Detailed subsystem health', section: 'General', run: async () => this.healthReply() },
      logs: {
        summary: 'Recent audit events',
        usage: '/logs [count]',
        section: 'General',
        run: async ({ args }) => {
          const n = Math.min(Math.max(Number(args) || 10, 1), 30);
          const events = await d.audit.recent(n);
          if (!events.length) return text('No audit events yet.');
          return text(
            '🧾 Recent events (newest first)\n' +
              events
                .map((e) => `${fmtLocal(e.ts, d.timezone)} · ${e.action} · ${e.outcome}${e.actor_id ? ` · ${e.actor_id}` : ''}`)
                .join('\n'),
          );
        },
      },
      today: { summary: "Today's agenda", section: 'General', run: async () => this.todayReply() },

      remind: {
        summary: 'Create a reminder (natural language)',
        usage: '/remind tomorrow 10am call the client',
        section: 'Reminders',
        run: async ({ args, actor }) => this.createReminder(args, actor),
      },
      stats: {
        summary: 'YouTube, app downloads and your apps\' numbers',
        usage: '/stats · /stats week · /stats refresh',
        section: 'General',
        run: async ({ args }) => {
          if (!d.stats) return text('📈 Stats are not available.');
          const a = args.trim().toLowerCase();
          if (/^(refresh|update|now)$/.test(a)) {
            if (!d.stats.enabled) return text(await d.stats.text());
            try {
              await d.stats.refreshNow();
            } catch (err) {
              if (err instanceof ExecutionBlockedError) return text(`⏸ ZAVIO is ${err.mode}, so it is not contacting outside services. ${err.mode === 'paused' ? 'Send /resume first.' : 'Send /recover first.'}`);
              throw err;
            }
          }
          return text(await d.stats.text(/^(week|weekly|7d)$/.test(a) ? 'week' : 'day'));
        },
      },
      pair: {
        summary: 'Pair the web / phone app (one-time code)',
        section: 'Control',
        run: async ({ msg, actor }) => {
          if (!d.devices) return text('The web app is turned off on the server (WEB_ENABLED=false).');
          if (msg.platform === 'web') return text('This device is already paired.');
          const { code } = await d.devices.createCode(actor);
          return text(`📱 Pairing code: ${code}\nType it into the ZAVIO app${d.webUrl ? ` (${d.webUrl})` : ''} within 10 minutes. It works once.`);
        },
      },
      devices: {
        summary: 'List paired app devices · /devices revoke <id>',
        usage: '/devices · /devices revoke 2',
        section: 'Control',
        run: async ({ actor, args }) => {
          if (!d.devices) return text('The web app is turned off on the server (WEB_ENABLED=false).');
          const m = args.match(/^(?:revoke|remove|unpair)\s+#?(\d+)$/i);
          if (m) {
            const r = await d.devices.revoke(Number(m[1]), actor);
            return text(r ? `🔒 Device #${r.id} (${r.name}) can no longer use ZAVIO.` : `No active device #${m[1]}.`);
          }
          const list = await d.devices.list();
          if (!list.length) return text('No paired devices. Send /pair to add one.');
          const fmt = (iso: string | null) => (iso ? DateTime.fromISO(iso).setZone(d.timezone).toFormat('d LLL, HH:mm') : 'never');
          return text('📱 Paired devices\n\n' + list.map((x) => `#${x.id} ${x.name} · paired ${fmt(x.created_at)} · last seen ${fmt(x.last_seen_at)}`).join('\n') + '\n\nRemove one: /devices revoke <id>');
        },
      },
      reminders: {
        summary: 'List open reminders',
        section: 'Reminders',
        run: async () => {
          const list = await d.reminders.listOpen();
          if (!list.length) return text('No open reminders. Create one: "remind me in 2 hours to stretch".');
          return text(`⏰ Open reminders (${list.length})\n\n` + list.map((r) => d.reminders.describe(r)).join('\n'));
        },
      },
      reminder: {
        summary: 'Manage a reminder: snooze/complete/cancel',
        usage: '/reminder snooze <id> <30m|2h> · /reminder complete <id> · /reminder cancel <id>',
        section: 'Reminders',
        run: async ({ args, actor }) => this.manageReminder(args, actor),
      },

      pause: {
        summary: 'Pause AI + automation (reminders continue)',
        section: 'Control',
        run: async ({ actor }) => {
          const r = await d.gate.pause(actor);
          return text(`⏸ Paused. AI and automations stopped; reminders ${this.remindersDuringPause() ? 'still deliver' : 'are held'}.\nMode: ${r.mode}. Use /resume to continue.`);
        },
      },
      resume: {
        summary: 'Resume normal operation',
        section: 'Control',
        run: async ({ actor }) => {
          await d.gate.resume(actor);
          return text('▶️ Resumed. Mode: running.');
        },
      },
      kill: {
        summary: 'EMERGENCY STOP all execution (persists)',
        usage: '/kill (asks to confirm) · /kill now (immediate)',
        section: 'Control',
        run: async ({ args, actor, msg }) => {
          if (/^(now|confirm|yes|!)$/i.test(args)) return this.doKill(actor);
          if (d.gate.mode === 'killed') return text('🛑 Already killed. Use /recover when ready.');
          const nonce = this.confirms.create(msg.userId, 'kill');
          return text('🛑 Emergency stop: halt ALL AI, automations, scheduled jobs and reminders?\nThis persists across restarts until /recover.', [
            [
              { label: '🛑 YES, KILL', data: `ctl:kill:${nonce}`, style: 'danger' },
              { label: 'Cancel', data: 'ctl:nop' },
            ],
          ]);
        },
      },
      recover: {
        summary: 'Clear an emergency stop (→ paused)',
        section: 'Control',
        run: async ({ msg }) => {
          if (d.gate.mode !== 'killed') return text(`Nothing to recover — mode is ${d.gate.mode}.`);
          const nonce = this.confirms.create(msg.userId, 'recover');
          return text('♻️ Clear the emergency stop? The service goes to PAUSED; send /resume afterwards to run again.', [
            [
              { label: '♻️ Recover', data: `ctl:recover:${nonce}`, style: 'primary' },
              { label: 'Cancel', data: 'ctl:nop' },
            ],
          ]);
        },
      },
      restart: {
        summary: 'Restart the service (keeps mode)',
        section: 'Control',
        run: async ({ actor }) => {
          await d.audit.record({ actorType: 'user', actorId: actor, action: 'service.restart_requested', outcome: 'success', riskLevel: 1 });
          setTimeout(() => d.requestRestart(), 1500).unref();
          return text(`🔄 Restarting… back in a few seconds. Mode stays ${this.modeBadge()} (a restart never clears /kill).`);
        },
      },

      ...taskCommands(this.taskDeps()),

      automation: soon('Automations', 5),
      approvals: soon('Approvals', 5),
      leads: soon('ZAV leads', 6),
    };
  }

  private taskDeps(): TaskCommandDeps {
    return { tasks: this.d.tasks, reports: this.d.reports, clock: this.d.clock, timezone: this.d.timezone };
  }

  // ---------------- control ----------------

  private async doKill(actor: string): Promise<OutgoingMessage> {
    const r = await this.d.gate.kill(actor, 'owner emergency stop');
    return text(
      `🛑 KILLED. All AI, automation, scheduled jobs and reminders are stopped${r.aborted ? ` (${r.aborted} running job(s) aborted)` : ''}.\n` +
        'Data, logs and this control channel are intact. It stays killed across restarts.\nUse /recover when ready.',
    );
  }

  private async controlCallback(userId: string, actor: string, action: string, nonce: string): Promise<OutgoingMessage> {
    if (action === 'nop') return text('Cancelled. Nothing changed.');
    const c = this.confirms.consume(userId, nonce);
    if (!c || c.action !== action) return text('⌛ That confirmation expired. Send the command again.');
    if (action === 'kill') return this.doKill(actor);
    if (action === 'recover') {
      await this.d.gate.recover(actor);
      return text('♻️ Emergency stop cleared. Mode: PAUSED. Send /resume to start running again.');
    }
    return text('Unknown action.');
  }

  // ---------------- reminders ----------------

  private async createReminder(args: string, actor: string): Promise<OutgoingMessage> {
    const parsed = parseReminder(args, this.d.clock.now(), this.d.timezone);
    if (!parsed.ok) return text(`🤔 ${parsed.error}`);
    const v = parsed.value;
    const { reminder, duplicate } = await this.d.reminders.create({
      title: v.title,
      dueAt: v.dueAt,
      recurrence: v.recurrence,
      priority: v.priority,
      createdBy: actor,
    });
    if (duplicate) return text(`ℹ️ You already have this reminder:\n${this.d.reminders.describe(reminder)}`);

    const lines = [
      `✅ Reminder #${reminder.id} set${v.priority === 'urgent' ? ' (urgent)' : ''}`,
      `📝 ${v.title}`,
      `🕒 ${fmtLocal(v.dueAt, this.d.timezone)} (${fmtRelative(v.dueAt, this.d.clock.now())})`,
    ];
    if (v.recurrence) lines.push(`🔁 ${describeRecurrence(v.recurrence)}`);
    lines.push(...v.notes.map((n) => `ℹ️ ${n}`));
    if (this.d.gate.mode === 'killed') lines.push('⚠️ Service is KILLED — this will not fire until /recover.');

    const buttons: NonNullable<OutgoingMessage['buttons']> = [];
    if (v.alternativeDueAt) {
      lines.push(`❓ Did you mean ${fmtLocal(v.alternativeDueAt, this.d.timezone)} instead?`);
      buttons.push([{ label: `Use ${fmtLocal(v.alternativeDueAt, this.d.timezone)}`, data: `rem:mv:${reminder.id}:${v.alternativeDueAt.getTime()}` }]);
    }
    buttons.push([{ label: '🗑 Undo', data: `rem:cxl:${reminder.id}`, style: 'danger' }]);
    return text(lines.join('\n'), buttons);
  }

  private async manageReminder(args: string, actor: string): Promise<OutgoingMessage> {
    const [sub = '', idRaw = '', ...rest] = args.split(/\s+/);
    const id = Number(idRaw.replace('#', ''));
    if (!Number.isInteger(id) || id <= 0) return text(`Usage: ${this.commands.reminder!.usage}`);
    switch (sub.toLowerCase()) {
      case 'snooze': {
        const mins = parseDurationMinutes(rest.join('')) ?? 15;
        const r = await this.d.reminders.snooze(id, mins, actor);
        return text(`😴 Snoozed #${r.id} for ${mins} min.`);
      }
      case 'complete':
      case 'done': {
        const { reminder, seriesContinues } = await this.d.reminders.complete(id, actor);
        return text(seriesContinues ? `✅ Got it. Next: ${fmtLocal(reminder.due_at, reminder.timezone)}.` : `✅ #${id} marked done.`);
      }
      case 'cancel':
      case 'delete':
        await this.d.reminders.cancel(id, actor);
        return text(`🗑 Reminder #${id} cancelled.`);
      default:
        return text(`Usage: ${this.commands.reminder!.usage}`);
    }
  }

  private async reminderCallback(actor: string, action: string, id: number, extra?: string): Promise<OutgoingMessage> {
    if (!Number.isInteger(id)) return text('Invalid reminder.');
    switch (action) {
      case 'done': {
        const { reminder, seriesContinues } = await this.d.reminders.complete(id, actor);
        return text(seriesContinues ? `✅ #${id} acknowledged. Next: ${fmtLocal(reminder.due_at, reminder.timezone)}.` : `✅ #${id} done.`);
      }
      case 'snz': {
        const mins = Math.min(Math.max(Number(extra) || 15, 1), 1440);
        await this.d.reminders.snooze(id, mins, actor);
        return text(`😴 #${id} snoozed ${mins} min.`);
      }
      case 'cxl':
        await this.d.reminders.cancel(id, actor);
        return text(`🗑 #${id} cancelled.`);
      case 'mv': {
        const at = new Date(Number(extra));
        if (Number.isNaN(at.getTime()) || at <= this.d.clock.now()) return text('That time has passed.');
        const r = await this.d.reminders.reschedule(id, at, actor);
        return text(`🕒 #${id} moved to ${fmtLocal(r.due_at, r.timezone)}.`);
      }
      default:
        return text('Unknown action.');
    }
  }

  // ---------------- views ----------------

  private async todayReply(): Promise<OutgoingMessage> {
    const now = this.d.clock.now();
    const { upcoming, awaiting, failed } = await this.d.reminders.today();
    const parts = [`📅 Today · ${fmtLocal(now, this.d.timezone).replace(/, .*$/, '')} · mode ${this.modeBadge()}`];
    parts.push(
      upcoming.length
        ? `\n⏰ Coming up\n` + upcoming.map((r) => `• ${fmtLocal(r.due_at, r.timezone).split(', ')[1]} — ${r.title} (#${r.id})`).join('\n')
        : '\n⏰ No more reminders today.',
    );
    if (awaiting.length) parts.push(`\n📬 Sent, not marked done\n` + awaiting.map((r) => `• ${r.title} (#${r.id}) — /reminder complete ${r.id}`).join('\n'));
    if (failed.length) parts.push(`\n⚠️ Failed deliveries\n` + failed.map((r) => `• ${r.title} (#${r.id})`).join('\n'));
    const due = await this.d.tasks.dueBefore(this.d.tasks.dayStart(now, 1));
    parts.push(
      due.length
        ? '\n📋 Tasks due today / overdue\n' +
            due.map((t) => `• #${t.id} ${t.title} — ${fmtLocal(t.due_at!, this.d.timezone)}${t.due_at! < now.toISOString() ? ' ⚠️ overdue' : ''}`).join('\n')
        : '\n📋 No tasks due today.',
    );
    const next = await this.d.tasks.next();
    if (next) parts.push(`➡️ Next up: #${next.id} ${next.title}`);
    return text(parts.join('\n'));
  }

  private async statusReply(): Promise<OutgoingMessage> {
    const report = await this.d.health.report();
    const s = this.d.gate.state;
    const jobs = await this.d.queue.stats();
    const channels = this.d.notifier.available();
    const lines = [
      `🤖 ZAVIO Mini v${report.version}`,
      `Mode: ${this.modeBadge()}${s.mode !== 'running' ? ` — ${s.reason ?? ''} (by ${s.changedBy ?? '?'}, ${fmtRelative(s.changedAt, this.d.clock.now())})` : ''}`,
      `Health: ${report.status} · up ${Math.floor(report.uptimeSec / 3600)}h ${Math.floor((report.uptimeSec % 3600) / 60)}m`,
      `Channels: ${channels.length ? channels.join(' + ') : 'none connected'}`,
      `Jobs: ${jobs.pending ?? 0} pending · ${jobs.running ?? 0} running · ${jobs.failed ?? 0} failed`,
      `Core engine: rule-based, works without AI ✅`,
      `AI: ${report.checks.ai?.status === 'ok' ? 'connected' : report.checks.ai ? report.checks.ai.status : 'not configured (optional)'}`,
    ];
    return text(lines.join('\n'));
  }

  private async healthReply(): Promise<OutgoingMessage> {
    const r = await this.d.health.report();
    const icon = (s: string) => (s === 'ok' ? '✅' : s === 'degraded' ? '🟡' : s === 'disabled' ? '⚪' : '🔴');
    const lines = Object.entries(r.checks).map(([name, c]) => `${icon(c.status)} ${name}${c.detail ? ` — ${c.detail}` : ''}${c.data ? ` ${JSON.stringify(c.data)}` : ''}`);
    return text(`🩺 Health: ${r.status}\n` + lines.join('\n'));
  }

  private helpText(): string {
    const sections: Record<string, string[]> = {};
    for (const [name, c] of Object.entries(this.commands)) {
      if (name === 'start') continue;
      (sections[c.section] ??= []).push(c.section === 'Coming soon' ? `/${name}` : `/${name} — ${c.summary}${c.usage ? `\n    ${c.usage}` : ''}`);
    }
    const order = ['General', 'Reminders', 'Projects & tasks', 'Control', 'Coming soon'] as const;
    return (
      '📖 ZAVIO Mini commands\n' +
      order
        .filter((s) => sections[s])
        .map((s) => `\n${s}\n` + (s === 'Coming soon' ? sections[s]!.join(' ') : sections[s]!.join('\n')))
        .join('\n') +
      '\n\nYou can also just type: "remind me friday 5pm to send invoice", "what\'s on today", "status", "stop everything".'
    );
  }

  private modeBadge(): string {
    return { running: '🟢 running', paused: '⏸ paused', killed: '🛑 KILLED' }[this.d.gate.mode];
  }

  /** Call after pausing: whether the gate still lets reminders out. */
  private remindersDuringPause(): boolean {
    return this.d.gate.canExecute('reminder_delivery');
  }

  // ---------------- fallbacks ----------------

  private async unrecognised(msg: IncomingMessage): Promise<RouterReply> {
    if (this.d.aiFallback && this.d.gate.canExecute('ai')) {
      try {
        const r = await this.d.aiFallback(msg);
        if (r) return r;
      } catch (err) {
        this.d.logger.warn({ err }, 'AI fallback failed; using rule-based reply');
      }
    }
    return text(
      "🤔 I didn't catch that. I understand things like:\n" +
        '• "remind me tomorrow 9am to call Arun"\n• "every weekday at 9am standup"\n• "add task bluemantle: fix login due friday" · "what\'s next"\n• "what\'s on today" · "status" · "stop everything"\n' +
        'Or send /help.',
    );
  }

  private errorReply(err: unknown, where: string): OutgoingMessage {
    if (err instanceof InvalidTransitionError) return text(`⚠️ ${err.message}`);
    if (err instanceof ReminderNotFoundError || err instanceof ReminderStateError || err instanceof TaskError) return text(`⚠️ ${err.message}`);
    const id = Math.random().toString(36).slice(2, 8);
    this.d.logger.error({ err, where, errorId: id }, 'command failed');
    // Never echo stack traces or raw errors into chat.
    return text(`❌ Something went wrong (error ${id}). It's logged; nothing was changed unless stated.`);
  }
}

