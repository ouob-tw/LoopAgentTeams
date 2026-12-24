// What a resident agent says each person or group may use, and one switch of it (#1068). Every
// label, name and reason is the agent's own; the board names no ability itself.

export interface ResidentAbility {
	key: string;
	label: string;
}

export interface ResidentPermission {
	on: boolean;
	canChange: boolean;
	/** Why it cannot be changed, when the agent says so. */
	reason: string | null;
}

export interface ResidentSubject {
	/** The agent's own opaque name for it. */
	ref: string;
	name: string;
	/** The end of its ID, to tell two of the same name apart. */
	tail: string;
	kind: 'person' | 'group';
	/** Goes back with a change: the agent refuses one made on an older state. */
	revision: string;
	/** Why its settings are not in effect. */
	problem: string | null;
	abilities: Record<string, ResidentPermission>;
}

export interface ResidentPermissions {
	abilities: ResidentAbility[];
	subjects: ResidentSubject[];
}

export interface ResidentPermissionChange {
	requestId: string;
	ref: string;
	ability: string;
	on: boolean;
	revision: string;
}

/** What became of a change; `unknown` when the agent gave no answer that can be used. */
export interface ResidentPermissionResult {
	result: 'changed' | 'unchanged' | 'conflict' | 'refused' | 'unknown';
	reason: string | null;
	/** The subject as it is now. */
	subject: ResidentSubject | null;
}

export const PERMISSION_ID_MAX = 200;
export const ABILITY_KEY = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;
