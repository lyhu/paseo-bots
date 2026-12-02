import { describe, expect, it } from "vitest";
import { capMessageForRender, formatDuration, formatMessageTimestamp, utf8ByteLength } from "../shared/format";

describe("render limits", () => {
  it("caps long messages", () => {
    const long = "a".repeat(40_000);
    expect(capMessageForRender(long)).toEqual({ text: "a".repeat(32_000), capped: true });
    expect(capMessageForRender("short")).toEqual({ text: "short", capped: false });
    expect(utf8ByteLength("aé€😀")).toBe(1 + 2 + 3 + 4);
  });
});

describe("formatDuration", () => {
  it("floors like Paseo", () => {
    expect(formatDuration(400)).toBe("0s");
    expect(formatDuration(24_900)).toBe("24s");
    expect(formatDuration(95_000)).toBe("1m 35s");
    expect(formatDuration(120_000)).toBe("2m");
    expect(formatDuration(3_900_000)).toBe("1h 5m");
    expect(formatDuration(7_200_000)).toBe("2h");
    expect(formatDuration(-1)).toBe("0s");
  });
});

describe("formatMessageTimestamp", () => {
  it("uses the time today and the weekday within the week", () => {
    const now = new Date(2026, 4, 20, 15, 0);
    const today = new Date(2026, 4, 20, 10, 11);
    const threeDaysAgo = new Date(2026, 4, 17, 10, 11);
    const old = new Date(2026, 3, 14, 10, 11);
    const time = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit", hourCycle: new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).resolvedOptions().hourCycle }).format(today);
    expect(formatMessageTimestamp(today, now)).toBe(time);
    expect(formatMessageTimestamp(threeDaysAgo, now)).toContain(threeDaysAgo.toLocaleDateString(undefined, { weekday: "long" }));
    expect(formatMessageTimestamp(old, now)).toContain("2026");
  });
});
