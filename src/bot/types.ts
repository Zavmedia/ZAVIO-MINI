/** Chat apps that can also receive notifications. */
export type ChatPlatform = 'telegram' | 'discord';
/** Where a request came from: a chat app, or a paired device using the web/phone app. */
export type Platform = ChatPlatform | 'web';

export interface Button {
  label: string;
  /** Opaque callback data, max 64 bytes (Telegram limit). */
  data: string;
  style?: 'primary' | 'danger' | 'secondary';
}

export interface OutgoingMessage {
  text: string;
  /** Rows of buttons. */
  buttons?: Button[][];
  /** Spoken version of the reply (OGG/Opus), sent after the text. */
  voice?: Buffer;
}

export interface IncomingVoice {
  platform: Platform;
  userId: string;
  chatId: string;
  /** Size in bytes as reported by the platform, checked before downloading. */
  sizeBytes?: number;
  /** Called only after the sender is authorised. */
  download(): Promise<Buffer>;
}

export interface IncomingMessage {
  platform: Platform;
  /** Numeric platform user ID as string. Never a username. */
  userId: string;
  /** Chat/channel the message came from (for logging only). */
  chatId: string;
  text: string;
}

export interface IncomingCallback {
  platform: Platform;
  userId: string;
  chatId: string;
  data: string;
}

/**
 * Split text into parts of at most `max` chars, preferring line breaks, so long
 * replies are sent as several messages instead of being cut off.
 */
export function splitText(text: string, max: number): string[] {
  const parts: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max);
    if (cut < max / 2) cut = max; // no good line break: hard cut
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, '');
  }
  parts.push(rest);
  return parts;
}

/** Router result. `null` means "send nothing" (e.g. rate-limited silently). */
export type RouterReply = OutgoingMessage | null;
