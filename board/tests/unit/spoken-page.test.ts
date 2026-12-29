// Which page a sentence was begun on (ouob-tw/LoopAgentTeams-work#1139), by the browser's own times:
// the voice's word that the user began comes 1.16 to 1.6 s after they did.
import { expect, test } from 'bun:test';
import { SpokenPage } from '../../src/lib/board/spoken-page.ts';

/** Pages opened and voices heard (`[from, to]`), then what is told of a sentence begun at `spoke`, its word `late` ms behind. */
function told({ pages, voices, spoke, late = 1_350 }: { pages: [string | null, number][]; voices: [number, number][]; spoke: number; late?: number }) {
	const page = new SpokenPage();
	const opened = [...pages];
	for (let now = 0; now <= spoke + late; now += 10) {
		while (opened.length && opened[0][1] <= now) page.opened(...opened.shift()!);
		page.heard(now, voices.some(([from, to]) => now >= from && now < to) ? 0.1 : 0, false);
	}
	return page.begun('t1', 0, spoke + late);
}
const A: [string, number] = ['A', 0];

test.each([1_160, 1_350, 1_600])('its word %p ms late: switched and spoken at once is the new page, spoken and switched at once is asked', (late) => {
	// The voice is noticed 80 ms after it began.
	const spoken = (switched: number, id: string | null = 'B') => told({ pages: [A, [id, switched]], voices: [[5_080, 7_000]], spoke: 5_000, late });
	expect(spoken(4_600)).toEqual({ id: 'B' });
	expect(spoken(4_600, null)).toEqual({ id: null });
	expect(spoken(5_200)).toBeNull();
	expect(spoken(6_300)).toEqual({ id: 'A' });
	expect(spoken(1_000)).toEqual({ id: 'B' });
	// The assistant's voice up to the switch, and the user's within one stretch with it.
	expect(told({ pages: [A, ['B', 4_850]], voices: [[4_400, 4_820], [5_060, 6_000]], spoke: 5_000, late })).toBeNull();
	// Within what the microphone can tell apart, it is not guessed.
	expect(spoken(5_000)).toBeNull();
	expect(spoken(4_900)).toBeNull();
});

test('near a switch with no voice noticed, or voices on both pages, it cannot be told', () => {
	expect(told({ pages: [A, ['B', 5_100]], voices: [], spoke: 5_000 })).toBeNull();
	expect(told({ pages: [A, ['B', 4_900]], voices: [[4_400, 4_600], [5_250, 6_000]], spoke: 5_200 })).toBeNull();
	// Far from any switch the microphone is not needed.
	expect(told({ pages: [A], voices: [], spoke: 5_000 })).toEqual({ id: 'A' });
});

test('a sentence that goes on after a switch becomes doubtful, once; one only finished later does not', () => {
	const page = new SpokenPage();
	page.opened('A', 0);
	page.heard(4_990, 0, false);
	for (const at of [5_020, 5_050, 5_080, 5_110, 5_140]) page.heard(at, 0.1, false);
	expect(page.begun('t1', 1_000, 6_400)).toEqual({ id: 'A' });
	expect(page.went('t1', 1_400)).toBe(false);
	page.opened('B', 6_500);
	page.heard(6_970, 0, false);
	for (const at of [7_000, 7_030, 7_060, 7_090]) page.heard(at, 0.1, false);
	expect(page.went('t1', 1_800)).toBe(false);
	expect(page.went('other', 3_400)).toBe(false);
	expect(page.went('t1', 3_400)).toBe(true);
	expect(page.went('t1', 3_600)).toBe(false);
});
