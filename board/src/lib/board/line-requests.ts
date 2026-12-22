// What `GET /api/line-agent/requests` answers (server: line-requests.ts).

/** A request the LINE agent pass sent, found by its ID. `state`: `running` (taken, not ended),
 *  `done` (ended: `status` and `body` are what it was answered), `unknown` (the board stopped
 *  while it ran: it may or may not have been done, and is not run again) or `expired` (taken more
 *  than 30 days ago: only its `status` is kept, `body` is null; a null `status` was never known). A
 *  request with a status of 500 or more is not known to have done nothing either. */
export type LineRequestLookup =
	| { requestId: string; found: false }
	| {
			requestId: string;
			found: true;
			state: 'running' | 'done' | 'unknown' | 'expired';
			/** `METHOD /route/id` of the request. */
			action: string;
			/** Whether it carried the owner's consent mark. */
			ownerConsent: boolean;
			time: string;
			endedAt: string | null;
			status: number | null;
			body: unknown;
	  };
