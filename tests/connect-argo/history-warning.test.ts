import { afterEach, expect, test } from "bun:test";
import connectArgo from "../../extensions/connect-argo/harnesses/omp";
import { ompDouble } from "./support/omp-double";
import { ControlledClock } from "./support/controlled-clock";
import { cleanupPanelTest, setPanelRequestForTest } from "./support/panel-protocol";

afterEach(cleanupPanelTest);

// A failed history write cannot leave the extension armed or cause a background retry.
test("session-identity-fork-groups P58: a history persistence refusal never opens local authority", async () => {
    const requests: string[] = [];
    const clock = new ControlledClock();
    const double = ompDouble({ timers: { kind: "controlled", clock } });
    connectArgo(double.api);
    setPanelRequestForTest(async (_url, options) => {
        const kind = JSON.parse(options?.body ?? "{}").kind;
        requests.push(kind);
        return { ok: true, response: Response.json({ code: "history-save-failed" }, { status: 500 }) };
    });
    const ctx = double.context({ sessionId:"history-warning-native", cwd:"C:/literal/project", idle:false });
    try {
        const notice = double.nextNotification();
        double.run("connect-argo", "", ctx);
        await notice;
        expect(double.notifications).toEqual(["原生会话记录保存失败，未接入 Pi-Argonauts；请检查面板存储后重试"]);
        expect(double.notificationLevels).toEqual(["error"]);
        expect(double.widgets[double.widgets.length - 1]?.lines).toBeUndefined();
        await clock.advanceBy(60_000);
        expect(requests).toEqual(["register"]);
        expect(double.timers).toHaveLength(0);
    } finally {
        double.run("connect-argo", "off", ctx);
    }
});
