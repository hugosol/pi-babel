import { afterEach, expect, spyOn, test } from "bun:test";
import connectArgo from "../../extensions/connect-argo/harnesses/omp";
import { ControlledClock } from "./support/controlled-clock";
import { ompDouble } from "./support/omp-double";
import { cleanupPanelTest, envelopeOf, registered, setPanelRequestForTest } from "./support/panel-protocol";

afterEach(cleanupPanelTest);

test("the panel owns expiry, so a healthy connection still reports after the startup window", async () => {
	const clock = new ControlledClock();
	const host = ompDouble({ timers: { kind: "controlled", clock } });
	const now = spyOn(performance, "now").mockImplementation(() => clock.now());
	const sent: [string, number][] = [];
	try {
		connectArgo(host.api);
		setPanelRequestForTest(async (_url, init = {}) => {
			const { kind } = envelopeOf({ init });
			sent.push([kind, clock.now()]);
			return { ok: true, response: Response.json(kind === "full" ? registered() : { outcome: "accepted" }) };
		});
		const connected = host.nextNotification();
		host.run("connect-argo", "", host.context({ sessionId: "long-lived", cwd: process.cwd() }));
		await connected;
		await clock.advanceBy(40_000);
		expect(sent).toEqual([["full", 0], ["compact", 0], ["compact", 10_000], ["compact", 20_000], ["compact", 30_000], ["compact", 40_000]]);
	} finally { now.mockRestore(); }
});
