import { describe, it, expect, vi, afterEach } from 'vitest';
import { Bot } from 'grammy';
import { testApp, testConfig, FakeVoice, OWNER_TG, OWNER_DC, STRANGER, silentLogger } from './helpers.js';
import { cleanTranscript, speakableText, LocalVoiceEngine, VoiceError } from '../src/voice/voice.js';
import { TelegramChannel } from '../src/integrations/telegram/telegram.js';
import { SecretScrubber } from '../src/core/logger.js';
import type { Platform } from '../src/bot/types.js';

const appWith = (voice: FakeVoice) =>
  testApp({}, new Date('2026-12-04T06:54:00Z'), testConfig({ TELEGRAM_ALLOWED_USER_IDS: OWNER_TG, DISCORD_ALLOWED_USER_IDS: OWNER_DC }), voice);

/** Send a voice note through the router; counts downloads so we can prove auth happens first. */
function voiceNote(app: Awaited<ReturnType<typeof testApp>>['app'], userId = OWNER_TG, platform: Platform = 'telegram', sizeBytes = 12_000) {
  const downloads: number[] = [];
  const reply = app.router.handleVoice({
    platform, userId, chatId: userId, sizeBytes,
    download: async () => {
      downloads.push(1);
      return Buffer.from('fake-opus-audio');
    },
  });
  return { reply, downloads };
}

describe('transcript cleanup (whisper output → parser input)', () => {
  it('normalises how speech is written', () => {
    expect(cleanTranscript(' Add task Bluemantle, fix login due Friday 5 p.m. ')).toBe('Add task Bluemantle, fix login due Friday 5 pm');
    expect(cleanTranscript('Remind me tomorrow at 10 a.m. to call the client.')).toBe('Remind me tomorrow at 10 am to call the client');
    expect(cleanTranscript('Done task number four.')).toBe('Done task 4');
    expect(cleanTranscript('Complete task twelve')).toBe('Complete task 12');
    expect(cleanTranscript('Snooze number three')).toBe('Snooze #3');
    expect(cleanTranscript('Show my task list')).toBe('Show my task list');
    expect(cleanTranscript('[BLANK_AUDIO]')).toBe('');
    expect(cleanTranscript(' (music) What is next? ')).toBe('What is next');
  });

  it('drops spoken lead-ins ("Hey Zavio, …", "Okay, …") but keeps a bare greeting', () => {
    expect(cleanTranscript(" Hey Zavio, what's on today?")).toBe("what's on today");
    expect(cleanTranscript('Hey Savio. Stop everything.')).toBe('Stop everything');
    expect(cleanTranscript('Zavio, show me my tasks.')).toBe('show me my tasks');
    expect(cleanTranscript('Okay, so give me the weekly report.')).toBe('so give me the weekly report');
    expect(cleanTranscript('Hey Zavio.')).toBe('Hey Zavio');
    expect(cleanTranscript('Okay.')).toBe('Okay');
    expect(cleanTranscript('Something urgent')).toBe('Something urgent');
  });

  it('never turns speech into a raw slash command', () => {
    expect(cleanTranscript('/kill now')).toBe('kill now');
    expect(cleanTranscript('!kill now')).toBe('kill now');
  });

  it('makes replies speakable: no emoji, ids read as numbers, bounded length', () => {
    expect(speakableText('✅ Added #3 to Bluemantle\n⬜🟠 #3 fix login')).toBe('Added number 3 to Bluemantle. number 3 fix login');
    const long = speakableText(Array.from({ length: 80 }, (_, i) => `• task ${i} is here.`).join('\n'));
    expect(long.length).toBeLessThan(520);
    expect(long).toMatch(/the rest is in the message/);
  });
});

describe('voice notes through the router', () => {
  it('runs a spoken task command like typed text, shows what it heard, and speaks the reply', async () => {
    const voice = new FakeVoice();
    const { app } = await appWith(voice);
    voice.heard = cleanTranscript('Add task Bluemantle, fix login due Friday 5 p.m.');
    const r = await voiceNote(app).reply;
    expect(r?.text).toMatch(/^🎙 “Add task Bluemantle, fix login due Friday 5 pm”/);
    expect(r?.text).toMatch(/Added #1 to Bluemantle/);
    const t = await app.tasks.get(1);
    expect(t.title).toBe('fix login');
    expect(t.due_at).toBe('2026-12-04T11:30:00.000Z');
    expect(r?.voice?.toString()).toBe('OggS-fake');
    expect(voice.spoken[0]).toMatch(/Added #1 to Bluemantle/); // spoken text is the reply, not the "I heard" echo
    await app.stop();
  });

  it('understands "to <project>" and first-word project names without a comma', async () => {
    const voice = new FakeVoice();
    const { app } = await appWith(voice);
    voice.heard = 'add task to ZAV Info Tech, call the client';
    await voiceNote(app).reply;
    voice.heard = 'add task life gym session';
    await voiceNote(app).reply;
    voice.heard = 'add task call the bank';
    await voiceNote(app).reply;
    const [a, b, c] = [await app.tasks.get(1), await app.tasks.get(2), await app.tasks.get(3)];
    expect([a.title, a.project_id]).toEqual(['call the client', (await app.tasks.findProject('zav'))!.id]);
    expect([b.title, b.project_id]).toEqual(['gym session', (await app.tasks.findProject('life'))!.id]);
    expect([c.title, c.project_id]).toEqual(['call the bank', null]);
    await app.stop();
  });

  it('understands everyday spoken phrasings end to end', async () => {
    const voice = new FakeVoice();
    const { app } = await appWith(voice);
    const say = async (raw: string) => {
      voice.heard = cleanTranscript(raw);
      return (await voiceNote(app).reply)?.text ?? '';
    };
    await say('Hey Zavio, add a task to Bluemantle, fix the login by Friday at 5 p.m.');
    const t = await app.tasks.get(1);
    expect([t.title, t.project_id, t.due_at]).toEqual(['fix the login', (await app.tasks.findProject('bluemantle'))!.id, '2026-12-04T11:30:00.000Z']);
    await say('Add task, call the bank.');
    expect((await app.tasks.get(2)).title).toBe('call the bank');
    expect(await say("What's my next task?")).toMatch(/#1/);
    expect(await say('Mark task number one as done.')).toMatch(/#1/);
    expect((await app.tasks.get(1)).status).toBe('completed');
    expect(await say('Task two is done.')).toMatch(/#2/);
    expect((await app.tasks.get(2)).status).toBe('completed');
    expect(await say('Okay, give me the weekly report.')).toMatch(/week/i);
    expect(await say('Zavio, show me my tasks.')).not.toMatch(/didn.t understand|not sure/i);
    expect(await say('Hey Savio. Stop everything.')).toMatch(/Emergency stop: halt ALL/);
    expect(app.gate.mode).toBe('running');
    await app.stop();
  });

  it('rejects strangers before downloading anything', async () => {
    const voice = new FakeVoice();
    const { app } = await appWith(voice);
    voice.heard = 'stop everything';
    const { reply, downloads } = voiceNote(app, STRANGER);
    expect((await reply)?.text).toMatch(/private assistant/);
    expect(downloads).toHaveLength(0);
    expect(app.gate.mode).toBe('running');
    await app.stop();
  });

  it('refuses oversized recordings before downloading', async () => {
    const { app } = await appWith(new FakeVoice());
    const { reply, downloads } = voiceNote(app, OWNER_TG, 'telegram', 50 * 1024 * 1024);
    expect((await reply)?.text).toMatch(/too long/);
    expect(downloads).toHaveLength(0);
    await app.stop();
  });

  it('voice emergency stop still asks for the confirm tap; "/kill now" by voice does not bypass it', async () => {
    const voice = new FakeVoice();
    const { app } = await appWith(voice);
    voice.heard = cleanTranscript('Stop everything!');
    const r = await voiceNote(app).reply;
    expect(r?.buttons?.[0]?.[0]?.data).toMatch(/^ctl:kill:/);
    voice.heard = cleanTranscript('/kill now');
    await voiceNote(app).reply;
    expect(app.gate.mode).toBe('running');
    await app.stop();
  });

  it('works from Discord too, and degrades gracefully when parts fail', async () => {
    const voice = new FakeVoice();
    const { app } = await appWith(voice);
    voice.heard = 'status';
    expect((await voiceNote(app, OWNER_DC, 'discord').reply)?.text).toMatch(/ZAVIO Mini v/);

    voice.failSpeak = true; // text-to-speech down → text reply still arrives
    const r = await voiceNote(app).reply;
    expect(r?.text).toMatch(/ZAVIO Mini v/);
    expect(r?.voice).toBeUndefined();

    voice.failListen = true; // speech-to-text down → friendly message, typing still works
    expect((await voiceNote(app).reply)?.text).toMatch(/couldn't process that voice note/);
    expect((await app.router.handleMessage({ platform: 'telegram', userId: OWNER_TG, chatId: OWNER_TG, text: '/status' }))?.text).toMatch(/ZAVIO Mini v/);

    voice.failListen = false;
    voice.heard = '';
    expect((await voiceNote(app).reply)?.text).toMatch(/couldn't hear anything/);
    await app.stop();
  });

  it('says so plainly when voice is not set up, without downloading', async () => {
    const { app } = await appWith(new FakeVoice(false, false));
    const { reply, downloads } = voiceNote(app);
    expect((await reply)?.text).toMatch(/Voice isn't set up/);
    expect(downloads).toHaveLength(0);
    await app.stop();
  });

  it('the real engine reports "not set up" when no model is configured', async () => {
    const engine = new LocalVoiceEngine({ ffmpegBin: 'ffmpeg', whisperBin: 'whisper-cli', translate: true, maxSeconds: 120, threads: 2, piperBin: 'piper' });
    expect([engine.canListen, engine.canSpeak]).toEqual([false, false]);
    await expect(engine.transcribe(Buffer.from('x'))).rejects.toBeInstanceOf(VoiceError);
    const { app } = await testApp();
    expect((await app.health.report()).checks.voice?.status).toBe('disabled');
    await app.stop();
  });
});

describe.skipIf(process.platform === 'win32')('LocalVoiceEngine process calls (stand-in binaries)', () => {
  it('converts with ffmpeg, transcribes+translates with whisper, speaks with piper, cleans up temp files', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const os = await import('node:os');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zavio-fakebin-'));
    const log = path.join(dir, 'calls.log');
    const shim = (name: string, body: string) => {
      const f = path.join(dir, name);
      fs.writeFileSync(f, `#!/bin/sh\necho "${name} $*" >> "${log}"\n${body}\n`, { mode: 0o755 });
      return f;
    };
    // ffmpeg: last argument is the output file
    const ffmpeg = shim('ffmpeg', 'for a; do out="$a"; done; printf RIFF > "$out"');
    const whisper = shim('whisper', 'echo " [BLANK_AUDIO] Add task zav, call Arun at 5 p.m. "');
    const piper = shim('piper', 'while [ $# -gt 0 ]; do [ "$1" = "--output_file" ] && out="$2"; shift; done; cat > "$out"');
    const engine = new LocalVoiceEngine({ ffmpegBin: ffmpeg, whisperBin: whisper, whisperModel: '/models/ggml-small.bin', translate: true, maxSeconds: 90, threads: 3, piperBin: piper, piperModel: '/models/en.onnx' });

    expect(await engine.transcribe(Buffer.from('opus'))).toBe('Add task zav, call Arun at 5 pm');
    const speech = await engine.speak('✅ Added #1');
    expect(speech.toString()).toBe('RIFF');

    const calls = fs.readFileSync(log, 'utf8').trim().split('\n');
    expect(calls[0]).toMatch(/^ffmpeg .* -t 90 -ar 16000 -ac 1 -c:a pcm_s16le .*in\.wav$/);
    expect(calls[1]).toMatch(/^whisper -m \/models\/ggml-small\.bin -f .*in\.wav -l auto -t 3 -nt -np -tr$/);
    expect(calls[2]).toMatch(/^piper --model \/models\/en\.onnx --output_file .*out\.wav$/);
    expect(calls[3]).toMatch(/^ffmpeg .* -c:a libopus .*out\.ogg$/);
    expect(fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('zavio-voice-'))).toEqual([]); // temp files removed
  });
});

describe('Telegram voice notes (offline adapter)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('downloads the voice file, replies with text then a voice note', async () => {
    const voice = new FakeVoice();
    const { app } = await appWith(voice);
    voice.heard = "what's next";
    const bot = new Bot('123456:TESTTOKENTESTTOKENTESTTOKENTESTTOKEN', {
      botInfo: { id: 42, is_bot: true, first_name: 'ZAVIO', username: 'ZavioMiniBot' } as never,
    });
    const calls: Array<{ method: string; payload: Record<string, unknown> }> = [];
    bot.api.config.use(async (_prev, method, payload) => {
      calls.push({ method, payload: payload as Record<string, unknown> });
      const result =
        method === 'getFile' ? { file_id: 'f1', file_unique_id: 'u1', file_path: 'voice/file_1.oga' }
        : method === 'sendMessage' || method === 'sendVoice' ? { message_id: calls.length, date: 0, chat: { id: 1, type: 'private' } }
        : true;
      return { ok: true, result } as never;
    });
    const fetched: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      fetched.push(url);
      return new Response(Buffer.from('opus-bytes'));
    });
    new TelegramChannel({ token: 'SECRET-TOKEN', ownerIds: [OWNER_TG], router: app.router, logger: silentLogger, scrubber: new SecretScrubber(), bot });

    await bot.handleUpdate({
      update_id: 900,
      message: {
        message_id: 9, date: 0,
        from: { id: Number(OWNER_TG), is_bot: false, first_name: 'U' },
        chat: { id: Number(OWNER_TG), type: 'private', first_name: 'U' },
        voice: { file_id: 'f1', file_unique_id: 'u1', duration: 3, mime_type: 'audio/ogg', file_size: 9000 },
      },
    } as never);

    expect(fetched).toEqual(['https://api.telegram.org/file/botSECRET-TOKEN/voice/file_1.oga']);
    const methods = calls.map((c) => c.method).filter((m) => m !== 'sendChatAction');
    expect(methods).toEqual(['getFile', 'sendMessage', 'sendVoice']);
    expect(calls.find((c) => c.method === 'sendMessage')!.payload.text).toMatch(/🎙 “what's next”/);
    await app.stop();
  });
});
