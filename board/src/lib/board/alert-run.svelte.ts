// The run an automation card is about (#857): from the task's latest runs the pages get, or else
// asked of the board, which keeps them all, so a card about an older run still shows it and its
// agent's conversation. Made while a card component starts.
import type { AutomationAlert } from './alerts.ts';
import type { AutomationRun, AutomationTaskView } from './automation.ts';
import { readRun } from './automation-actions.ts';
import { recorded } from './recorded.svelte.ts';
import { recordedOf } from './run-sessions.ts';

export class AlertRun {
	readonly #source: () => { alert: Pick<AutomationAlert, 'taskId' | 'runId'>; task: AutomationTaskView | undefined };
	/** The board's answer for the run asked last. */
	#fetched = $state<{ key: string; answer: AutomationRun | null | 'failed' } | null>(null);
	/** The run asked last, so a new snapshot does not ask again. */
	#asked: string | null = null;

	constructor(source: () => { alert: Pick<AutomationAlert, 'taskId' | 'runId'>; task: AutomationTaskView | undefined }) {
		this.#source = source;
		$effect(() => {
			const { alert, task } = source();
			const runId = alert.runId;
			if (runId === undefined || !task || task.runs.some((run) => run.id === runId)) return;
			const key = `${task.task.id}/${runId}`;
			if (this.#asked === key) return;
			this.#asked = key;
			void readRun(task.task.id, runId).then((answer) => {
				if (this.#asked !== key) return;
				this.#fetched = { key, answer };
				if (answer && answer !== 'failed') recorded.note(recordedOf(task.task, answer));
			});
		});
	}

	#answer(): AutomationRun | null | 'failed' | undefined {
		const { alert, task } = this.#source();
		if (alert.runId === undefined || !task) return undefined;
		const listed = task.runs.find((run) => run.id === alert.runId);
		if (listed) return listed;
		const fetched = this.#fetched;
		return fetched?.key === `${task.task.id}/${alert.runId}` ? fetched.answer : undefined;
	}

	/** The run; undefined while it is being asked for, when the board has none, or the card names none. */
	get run(): AutomationRun | undefined {
		const answer = this.#answer();
		return answer && answer !== 'failed' ? answer : undefined;
	}

	/** The card names a run of a task still there, and the board's answer has not come yet. */
	get loading(): boolean {
		const { alert, task } = this.#source();
		return alert.runId !== undefined && task !== undefined && this.#answer() === undefined;
	}

	/** The board could not be asked. */
	get failed(): boolean {
		return this.#answer() === 'failed';
	}
}
