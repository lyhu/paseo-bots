import { describe, expect, it, vi } from "vitest";
import { BotsHost } from "../server/host";

// 这些测试只关心 BotsHost 门面下的连接语义：fallback 不能顶掉真实 API，
// 监听者注册时立刻拿到已有 API，错误文案逐字保持。

const settings = { read: async () => ({ status: "invalid" as const }) };

function makeHost(): BotsHost {
  return new BotsHost(settings as never);
}

const api = (name: string) => ({ name }) as never;

describe("host Paseo connection", () => {
  it("does not let a fallback connection replace the plugin's real API", () => {
    const host = makeHost();
    const real = api("real");
    const fallback = api("fallback");
    host.attach(real);

    expect(host.paseo).toBe(real);
    expect(host.hasPluginApi).toBe(true);

    host.attach(fallback, true);
    expect(host.paseo).toBe(real);
    expect(host.hasPluginApi).toBe(true);
  });

  it("marks a fallback attach as borrowed until a real API arrives", () => {
    const host = makeHost();
    const fallback = api("fallback");
    const real = api("real");

    host.attach(fallback, true);
    expect(host.paseo).toBe(fallback);
    expect(host.hasPluginApi).toBe(false);

    host.attach(real);
    expect(host.paseo).toBe(real);
    expect(host.hasPluginApi).toBe(true);
  });

  it("hands an already attached API to a new listener immediately", () => {
    const host = makeHost();
    const first = api("first");
    host.attach(first);

    const listener = vi.fn();
    const detach = host.onAttach(listener);
    expect(listener).toHaveBeenCalledWith(first);

    detach();
    host.attach(api("second"));
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("keeps the bootstrap error text until a connection succeeds", () => {
    const host = makeHost();
    expect(() => host.requirePaseo()).toThrow("Paseo is still connecting. Try again shortly.");

    host.bootstrapError = "Unattended scheduler connection failed: boom";
    expect(host.bootstrapError).toBe("Unattended scheduler connection failed: boom");
    expect(() => host.requirePaseo()).toThrow("Unattended scheduler connection failed: boom");

    host.attach(api("real"));
    expect(host.bootstrapError).toBeNull();
    expect(host.requirePaseo()).toBe(host.paseo);
  });
});
