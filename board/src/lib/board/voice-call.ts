// The spoken conversation with the board's voice assistant (Spec #1119), as the server tells it to
// every logged-in page: one call for the whole board, its state and what was said.

import type { SpokenOn } from './spoken-page.ts';

/** What the call is doing, as its panel says it. `off`: no call, before or after one. */
export type VoicePhase = 'off' | 'connecting' | 'listening' | 'checking' | 'acting' | 'speaking';

export const VOICE_PHASE_TEXT: Record<Exclude<VoicePhase, 'off'>, string> = {
	connecting: '連線中',
	listening: '在聽你說',
	checking: '在查看板',
	acting: '在操作',
	speaking: '助理在說'
};

/** One line of the conversation. `read` stands while the board is being read; it goes once read,
 *  or stays as `read-failed` with the reason. `action` is something the assistant did: `text` says
 *  what and to whom, `content` with what, `state` how it stands by the board's own answer. `note` is the board's own word, such as a backend
 *  that did not answer. */
export interface VoiceLine {
	id: number;
	kind: 'user' | 'assistant' | 'read' | 'read-failed' | 'action' | 'note';
	text: string;
	/** Why a read or an action failed, or what is worth knowing of one that was done. */
	reason?: string;
	content?: string;
	state?: VoiceActionState;
	/** The inbox item where the user can do it instead. */
	item?: string;
}

/** `doing` until the board answers. `partly`: done, but something after it went wrong; `unknown`: it
 *  may or may not be done. */
export type VoiceActionState = 'doing' | 'done' | 'partly' | 'failed' | 'unknown';
export const VOICE_ACTION_TEXT: Record<VoiceActionState, string> = {
	doing: '處理中',
	done: '完成',
	partly: '部分完成',
	failed: '沒做成',
	unknown: '結果不明'
};

/** How a call ended. `lost`: it broke off, and the page that had it may connect again with the
 *  conversation kept; `over`: ended on purpose or for being idle. */
export interface VoiceEnd {
	kind: 'lost' | 'over';
	/** What the user is told; null when they ended it themselves. */
	reason: string | null;
}

export interface VoiceView {
	/** Grows with every change, from the server's start time on. */
	revision: number;
	/** The call going on or the last one; null before the first. Not a secret: only its key lets a page control it. */
	callId: string | null;
	phase: VoicePhase;
	muted: boolean;
	lines: VoiceLine[];
	/** Null while a call is on, and before the first. */
	end: VoiceEnd | null;
}

export const EMPTY_VOICE: VoiceView = { revision: 0, callId: null, phase: 'off', muted: false, lines: [], end: null };

/** The answer to 開始說話: the call and the voice's side of the connection. */
export interface VoiceStarted {
	callId: string;
	sdp: string;
}

/** What the page that has the call tells the server, at least every `VOICE_BEAT_MS`: that it is
 *  still there, and what tells which sentence a hand-off came from. `key` is the one it began with. */
export interface VoicePageNews {
	callId: string;
	key: string;
	/** Its connection to the voice stands. */
	connected?: boolean;
	muted?: boolean;
	/** With `page`, the user began to speak, on that page; told again when that turns out doubtful. */
	links?: ({ item: string; turn: string } | { turn: string; text: string } | { turn: string; page: SpokenOn })[];
}

export const VOICE_BEAT_MS = 5_000;
/** The longest to wait for the microphone, and then again for a standing connection. */
export const VOICE_CONNECT_MS = 20_000;

export const VOICE_TAKEN_TEXT = '已在其他裝置開始通話';
export const VOICE_FAILED_TEXT = '語音連線失敗';
