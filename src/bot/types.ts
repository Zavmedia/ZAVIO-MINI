export type Platform = 'telegram' | 'discord';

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

/** Router result. `null` means "send nothing" (e.g. rate-limited silently). */
export type RouterReply = OutgoingMessage | null;
