// This page's side of the call with the voice assistant (Spec #1119). It is kept outside every
// component, so changing the tab, the controller or the agent neither stops it nor draws it anew.
// The page talks to OpenAI over its own WebRTC connection; the server only passes the two sides'
// connection data, and shows the conversation (`view`, by the board's event stream).
import { request } from './api.ts';
import { BargeIn, POLL_MS, voicedLevel } from './barge-in.ts';
import { holdsUnsent } from './build-update.ts';
import { newId } from './new-id.ts';
import { SpokenPage } from './spoken-page.ts';
import { voiceFeed, type MicWait } from './voice-feed.svelte.ts';
import { micConstraints, micGone } from './mic-choice.ts';
import { micDevices } from './mic-devices.svelte.ts';
import { EMPTY_VOICE, VOICE_BEAT_MS, VOICE_CONNECT_MS, VOICE_FAILED_TEXT, VOICE_PHASE_TEXT, VOICE_TAKEN_TEXT, type VoicePageNews, type VoiceStarted, type VoiceView } from './voice-call.ts';

/** How long a connection that dropped may take to come back by itself. */
const DROPPED_MS = 5_000;
/** The board unheard for this long has ended the call on its side too. */
const BOARD_GONE_MS = 15_000;
/** The longest to wait for the browser's own network addresses before the offer is sent. */
const GATHER_MS = 2_000;
/** A microphone not given by then is waiting for the user's answer; one already allowed comes sooner. */
const ASKING_MS = 400;
/** The sound that draws the wave at full height, and the least of the assistant's that draws it. */
const WAVE_FULL = 0.2;
const WAVE_LEAST = 0.005;
/** How long the wave takes to fall from the last voiced sound. */
const WAVE_HELD_MS = 250;

/** Why the microphone could not be opened, in the user's terms. */
export function micFailure(error: unknown, action = '錄音'): string {
	const name = (error as Error).name;
	if (name === 'NotAllowedError' || name === 'SecurityError') return '沒有麥克風權限：請在瀏覽器的網站設定允許這個網址使用麥克風，再按一次。';
	if (name === 'NotFoundError') return '找不到麥克風。';
	return `無法開始${action}：${(error as Error).message || name}`;
}

class Failed extends Error {
	/** Another call began since the one to go on with: only a new one can begin. */
	taken = false;
}

const supported = () => !!navigator.mediaDevices?.getUserMedia && typeof RTCPeerConnection !== 'undefined';

/** What the panel shows in place of a phase: what went wrong, and what the button does next. */
interface Trouble {
	reason: string;
	/** The key of the call that broke off: 重新連線 keeps its conversation. */
	resume: string | null;
	/** `重新連線` after a call broke off, else `開始說話`. */
	lost: boolean;
}

/** One attempt and the call it became. */
interface Line {
	stream: MediaStream | null;
	peer: RTCPeerConnection | null;
	/** This page's hold on the call; no other page is told it. */
	key: string;
	/** The server was asked to begin it. */
	asked: boolean;
	started: VoiceStarted | null;
	beat?: ReturnType<typeof setInterval>;
	dropped?: ReturnType<typeof setTimeout>;
	/** Listens for the user speaking over the voice. */
	barge: BargeIn;
	ears: AudioContext | null;
	listening?: ReturnType<typeof setInterval>;
	/** Says what the microphone waits for, once it has waited a while. */
	asking?: ReturnType<typeof setTimeout>;
	/** Gives up on a microphone or a connection that does not come. */
	late?: ReturnType<typeof setTimeout>;
	heard: number;
	links: NonNullable<VoicePageNews['links']>;
}

class VoiceCall {
	/** The call as the server last told it. */
	view = $state.raw<VoiceView>(EMPTY_VOICE);
	/** This page is opening a call or has it. */
	mine = $state(false);
	muted = $state(false);
	trouble = $state.raw<Trouble | null>(null);
	/** A recording for a text box is under way: the call hears nothing meanwhile. */
	#paused = 0;
	#line: Line | null = null;
	/** The call this page had last: the server's word on it may be behind what happened here. */
	#was = $state<string | null>(null);
	#sound: HTMLAudioElement | null = null;
	#spoken = new SpokenPage();

	constructor() {
		// A new build waits: loading the page again would end the call.
		holdsUnsent(() => this.mine);
		if (typeof addEventListener === 'function') addEventListener('pagehide', () => this.#line && this.#drop(this.#line, null, true));
	}

	/** Whether a call is on, here or on another page. One this page had and let go of is over,
	 *  whatever the server still says: offline it cannot be told. */
	get live(): boolean {
		return this.mine || (this.view.phase !== 'off' && this.view.callId !== this.#was);
	}
	/** The wave moves: the call hears or speaks. */
	get moving(): boolean {
		return this.live && !this.#hushed && this.view.phase !== 'off' && this.view.phase !== 'connecting';
	}
	get #hushed(): boolean {
		return this.mine ? this.muted : this.view.muted;
	}
	get status(): string {
		if (this.mine && (this.view.phase === 'off' || this.view.callId !== this.#line?.started?.callId)) return VOICE_PHASE_TEXT.connecting;
		if (this.view.phase === 'off') return '';
		if (this.#hushed && this.view.phase !== 'connecting') return '已靜音';
		return VOICE_PHASE_TEXT[this.view.phase];
	}

	/** The server's word on the call. */
	told(view: VoiceView): void {
		if (view.revision <= this.view.revision) return;
		this.view = view;
		const line = this.#line;
		if (!line?.started) return;
		line.heard = performance.now();
		// Another page has the call now, or it ended on the server.
		if (view.callId === null) this.#over(line, { reason: '看板已重新啟動', resume: null, lost: true });
		else if (view.callId !== line.started.callId) this.#over(line, { reason: VOICE_TAKEN_TEXT, resume: null, lost: false });
		else if (view.end) this.#over(line, view.end.reason === null ? null : { reason: view.end.reason, resume: line.key, lost: view.end.kind === 'lost' });
	}

	async start(): Promise<void> {
		if (this.mine) return;
		if (!supported()) {
			this.trouble = { resume: null, lost: false, ...this.trouble, reason: '這個瀏覽器不能通話；麥克風只在 HTTPS 或 localhost 的網址可用。' };
			return;
		}
		const resume = this.trouble?.resume && this.trouble.lost ? this.trouble.resume : null;
		this.trouble = null;
		this.muted = false;
		this.mine = true;
		// Made while the button's click still counts, or a phone may refuse to play.
		const sound = (this.#sound ??= new Audio());
		sound.autoplay = true;
		sound.muted = false;
		const line: Line = (this.#line = { barge: new BargeIn((silent) => (sound.muted = silent)), ears: ears(), stream: null, peer: null, key: newId(), asked: false, started: null, heard: performance.now(), links: [] });
		// From the click on: a question for the microphone nobody answers ends too.
		this.#limit(line, '沒有等到麥克風權限：請允許這個網址使用麥克風。', resume);
		try {
			await this.#open(line, sound, resume);
		} catch (error) {
			this.#lose(line, error instanceof Failed ? error.message : VOICE_FAILED_TEXT, error instanceof Failed && error.taken ? null : resume);
		}
	}

	async #open(line: Line, sound: HTMLAudioElement, resume: string | null): Promise<void> {
		line.asking = setTimeout(async () => {
			const waiting = await micWait();
			if (this.#line === line && !line.stream) voiceFeed.mic = waiting;
		}, ASKING_MS);
		line.stream = await this.#microphone();
		clearTimeout(line.asking);
		if (this.#line === line) voiceFeed.mic = null;
		// Ended or given up while the browser asked for the microphone; another call may be on by now.
		if (this.#line !== line) return line.stream.getTracks().forEach((track) => track.stop());
		// The time the user took to allow it is not the connection's.
		this.#limit(line, '語音一直沒有接通', resume);
		this.#listen(line);
		const peer = (line.peer = new RTCPeerConnection());
		for (const track of line.stream.getTracks()) peer.addTrack(track, line.stream);
		peer.ontrack = (event) => {
			const voice = event.streams[0] ?? new MediaStream([event.track]);
			sound.srcObject = voice;
			void sound.play().catch(() => undefined);
			this.#overhear(line, voice);
		};
		const channel = peer.createDataChannel('oai-events');
		channel.onmessage = (event) => this.#hear(line, event.data);
		peer.onconnectionstatechange = () => this.#connection(line);
		await peer.setLocalDescription(await peer.createOffer());
		await gathered(peer);
		if (this.#line !== line) return;
		line.asked = true;
		const result = await request<VoiceStarted>('/api/voice-call', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ offer: peer.localDescription!.sdp, key: line.key, resume })
		});
		if (!result.ok) {
			if (result.kind === 'network') throw new Failed('連不到看板');
			const failed = new Failed((result.body as { reason?: string } | null)?.reason ?? VOICE_FAILED_TEXT);
			failed.taken = result.status === 409;
			throw failed;
		}
		line.started = result.value;
		this.#was = result.value.callId;
		if (this.#line !== line) return void this.#tellEnd(line.key, null);
		line.heard = performance.now();
		line.beat = setInterval(() => void this.#news(line), VOICE_BEAT_MS);
		await peer.setRemoteDescription({ type: 'answer', sdp: result.value.sdp });
		this.#connection(line);
	}

	/** Give up on this step of the call after VOICE_CONNECT_MS; the step before no longer counts. */
	#limit(line: Line, reason: string, resume: string | null): void {
		clearTimeout(line.late);
		line.late = setTimeout(() => this.#lose(line, reason, resume), VOICE_CONNECT_MS);
	}

	async #microphone(): Promise<MediaStream> {
		const media = navigator.mediaDevices;
		const wanted = (chosen: string | null) => {
			const { audio } = micConstraints(chosen);
			return { audio: { ...(typeof audio === 'object' ? audio : {}), echoCancellation: true, noiseSuppression: true, autoGainControl: true } };
		};
		const chosen = micDevices.chosen;
		try {
			try {
				return await media.getUserMedia(wanted(chosen));
			} catch (error) {
				// The chosen microphone was unplugged: the system default this once.
				if (!chosen || !micGone(error)) throw error;
				return await media.getUserMedia(wanted(null));
			}
		} catch (error) {
			throw new Failed(micFailure(error, '通話'));
		}
	}

	#connection(line: Line): void {
		if (this.#line !== line || !line.started) return;
		const state = line.peer!.connectionState;
		clearTimeout(line.dropped);
		if (state === 'connected') clearTimeout(line.late);
		if (state === 'connected') void this.#news(line, { connected: true });
		else if (state === 'failed') this.#lose(line, '語音連線中斷');
		else if (state === 'disconnected') line.dropped = setTimeout(() => this.#lose(line, '語音連線中斷'), DROPPED_MS);
	}

	/** Measure voiced microphone sound and playback level. If the browser refuses, the assistant
	 *  still stops by itself, only later. */
	#overhear(line: Line, voice: MediaStream): void {
		const { ears, stream } = line;
		if (!ears || !stream || line.listening) return;
		try {
			// About 40 ms for pitch detection even when the device uses a different sample rate.
			const pitchWindow = 2 ** Math.round(Math.log2(ears.sampleRate * 0.043));
			const mic = samplesOf(ears, stream, Math.max(1024, pitchWindow));
			const other = samplesOf(ears, voice, 1024);
			let spoke = { at: -Infinity, level: 0 };
			let before = [0, 0];
			line.listening = setInterval(() => {
				const input = mic();
				const level = rms(input.subarray(-1024));
				const voiced = voicedLevel(input.subarray(-pitchWindow), ears.sampleRate);
				const played = rms(other());
				line.barge.levels(performance.now(), { rms: level, voiced }, played);
				// The assistant while it is heard, else the user's voiced sound, which falls off over
				// the unpitched sounds of a word: how loud the microphone is never raises the wave.
				const now = performance.now();
				// A key's sound can pass for voiced in one reading; a voice does so again at once.
				if (voiced && before.some(Boolean)) {
					spoke = { at: now, level: voiced };
					this.#spoken.voiced(now, played > WAVE_LEAST);
				}
				before = [before[1], voiced];
				const user = spoke.level * Math.max(0, 1 - (now - spoke.at) / WAVE_HELD_MS);
				const heard = !this.#sound?.muted && played > WAVE_LEAST ? played : user;
				voiceFeed.level = Math.min(1, Math.sqrt(heard / WAVE_FULL));
			}, POLL_MS);
		} catch {
			// As without them.
		}
	}

	/** The voice's own events: only what ties a hand-off to its sentence, and that to its page, is passed on. */
	#hear(line: Line, data: unknown): void {
		let event: { type?: string; turn_id?: string; start_ms?: number; item?: { id?: string; user_bidi_turn_id?: string }; turn?: { id?: string; role?: string; start_ms?: number; transcript?: string } };
		try {
			event = JSON.parse(String(data));
		} catch {
			return;
		}
		if (event.type === 'input_transcript.added') return line.barge.userWord(performance.now());
		if (event.type === 'delegation.created' && event.item?.id && event.item.user_bidi_turn_id) line.links.push({ item: event.item.id, turn: event.item.user_bidi_turn_id });
		else if (event.type === 'turn.done' && event.turn?.role === 'user' && event.turn.id && event.turn.transcript) line.links.push({ turn: event.turn.id, text: event.turn.transcript });
		else if (event.type === 'turn.created' && event.turn?.role === 'user' && event.turn.id) line.links.push({ turn: event.turn.id, page: this.#spoken.begun(event.turn.id, event.turn.start_ms ?? 0, performance.now()) });
		else if (event.type === 'turn.delta' && event.turn_id && this.#spoken.went(event.turn_id, event.start_ms ?? 0)) line.links.push({ turn: event.turn_id, page: null });
		else return;
		void this.#news(line, {}, true);
	}

	/** Tell the server the page is there and whether it is muted, with what it has not told yet;
	 *  `again`: once more when that does not get through. */
	async #news(line: Line, more: { connected?: true } = {}, again = !!more.connected): Promise<void> {
		if (this.#line !== line || !line.started) return;
		const links = line.links.splice(0);
		const { callId } = line.started;
		const { key } = line;
		const result = await request('/api/voice-call/page', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ callId, key, links, muted: this.muted, ...more } satisfies VoicePageNews) });
		if (this.#line !== line) return;
		if (result.ok) return void (line.heard = performance.now());
		// The event stream says why a call this page no longer has is over; without it, only that it is.
		if (result.kind === 'http' && result.status === 409) return void setTimeout(() => this.#over(line, { reason: '通話已結束', resume: null, lost: false }), 1_000);
		line.links.unshift(...links);
		if (performance.now() - line.heard >= BOARD_GONE_MS) this.#lose(line, '連不到看板');
		else if (again) setTimeout(() => void this.#news(line, more, true), 1_000);
	}

	/** The page now open here is this controller's or agent's, or neither's: what the user says next is about it. */
	opens(id: string | null): void {
		this.#spoken.opened(id, performance.now());
	}

	toggleMute(): void {
		const line = this.#line;
		if (!line) return;
		this.muted = !this.muted;
		this.#listen(line);
		void this.#news(line, {}, true);
	}

	/** A recording for a text box begins: until the returned function is called the call hears nothing. */
	pause(): () => void {
		this.#paused++;
		if (this.#line) this.#listen(this.#line);
		let done = false;
		return () => {
			if (done) return;
			done = true;
			this.#paused--;
			if (this.#line) this.#listen(this.#line);
		};
	}

	#listen(line: Line): void {
		for (const track of line.stream?.getAudioTracks() ?? []) track.enabled = !this.muted && !this.#paused;
	}

	/** 結束. */
	end(): void {
		if (this.#line) this.#drop(this.#line, null);
	}

	/** The call broke off here: the server is told, and the page may connect again. */
	#lose(line: Line, reason: string, resume: string | null = null): void {
		if (this.#line !== line) return;
		// Until it began, the call before is the one to go on with.
		const key = line.started ? line.key : resume;
		this.#drop(line, reason);
		this.trouble = { reason, resume: key, lost: key !== null };
	}

	#drop(line: Line, reason: string | null, leaving = false): void {
		this.#over(line, null);
		if (line.asked) this.#tellEnd(line.key, reason, leaving);
	}

	#tellEnd(key: string, reason: string | null, keepalive = true): void {
		void request('/api/voice-call', { method: 'DELETE', keepalive, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key, ...(reason ? { reason } : {}) }) });
	}

	#over(line: Line, trouble: Trouble | null): void {
		if (this.#line !== line) return;
		this.#line = null;
		this.mine = false;
		this.muted = false;
		this.trouble = trouble;
		this.#hang(line);
	}

	/** Let go of the microphone, the connection and the sound at once. */
	#hang(line: Line): void {
		clearInterval(line.beat);
		clearTimeout(line.dropped);
		clearTimeout(line.late);
		clearTimeout(line.asking);
		clearInterval(line.listening);
		voiceFeed.level = 0;
		voiceFeed.mic = null;
		void line.ears?.close().catch(() => undefined);
		for (const track of line.stream?.getTracks() ?? []) track.stop();
		line.peer?.close();
		if (this.#sound) {
			this.#sound.pause();
			this.#sound.srcObject = null;
		}
	}
}

/** What a microphone not given yet waits for, as far as the browser can say. */
async function micWait(): Promise<MicWait | null> {
	try {
		const { state } = await navigator.permissions.query({ name: 'microphone' as PermissionName });
		return state === 'prompt' ? 'asking' : null;
	} catch {
		return 'unknown';
	}
}

/** Made in the click, or a phone leaves it asleep. */
function ears(): AudioContext | null {
	try {
		const context = new AudioContext();
		void context.resume().catch(() => undefined);
		return context;
	} catch {
		return null;
	}
}

function samplesOf(context: AudioContext, stream: MediaStream, size: number): () => Float32Array {
	const analyser = context.createAnalyser();
	analyser.fftSize = size;
	context.createMediaStreamSource(stream).connect(analyser);
	const samples = new Float32Array(size);
	return () => {
		analyser.getFloatTimeDomainData(samples);
		return samples;
	};
}

function rms(samples: Float32Array): number {
	return Math.sqrt(samples.reduce((sum, sample) => sum + sample * sample, 0) / samples.length);
}

/** The browser's own addresses are in the offer, as no more can be sent after it. */
function gathered(peer: RTCPeerConnection): Promise<void> {
	if (peer.iceGatheringState === 'complete') return Promise.resolve();
	return new Promise((resolve) => {
		const done = () => {
			clearTimeout(timer);
			resolve();
		};
		const timer = setTimeout(done, GATHER_MS);
		peer.addEventListener('icegatheringstatechange', () => peer.iceGatheringState === 'complete' && done());
	});
}

export const voiceCall = new VoiceCall();
