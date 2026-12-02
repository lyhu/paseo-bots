import { describe, expect, it } from "vitest";
import { EMPTY_LIBRARY } from "../shared/bot";
import { registerApps } from "../server/registration/apps";
import { registerCommands } from "../server/registration/commands";
import { registerCore } from "../server/registration/core";
import { registerFleet } from "../server/registration/fleet";
import { registerInbox } from "../server/registration/inbox";
import { registerLibrary } from "../server/registration/library";
import { registerMcp } from "../server/registration/mcp";
import { registerMemory } from "../server/registration/memory";
import { registerProposals } from "../server/registration/proposals";
import { registerRoutines } from "../server/registration/routines";
import { registerShare } from "../server/registration/share";
import { registerTurnHooks } from "../server/registration/turns";

function fakeServer() {
  const names: string[] = [];
  const hooks: string[] = [];
  const server = {
    handle: (contract: { name: string }) => { names.push(contract.name); },
    addHook: (name: string) => { hooks.push(name); },
  } as never;
  return { server, names, hooks };
}

const attach = () => {};

describe("domain registration", () => {
  it("registers every domain's RPC exactly once", () => {
    const { server, names, hooks } = fakeServer();
    registerCore(server, { host: {} as never, scheduler: { running: true } as never, library: async () => EMPTY_LIBRARY, attach });
    registerMemory(server, { journal: {} as never });
    registerLibrary(server);
    registerMcp(server, { oauth: {} as never, oauthProxy: {} as never });
    registerApps(server, { host: {} as never, relay: {} as never });
    registerInbox(server, { host: {} as never, attach });
    registerProposals(server, { host: {} as never, attach });
    registerRoutines(server, { scheduler: {} as never, attach });
    registerCommands(server, { commands: {} as never, host: {} as never });
    registerFleet(server);
    registerShare(server, { library: async () => EMPTY_LIBRARY });
    registerTurnHooks(server, { host: {} as never, journal: {} as never, scheduler: {} as never });

    expect(new Set(names).size).toBe(names.length);
    expect(names).toHaveLength(52);
    expect(names).toEqual(expect.arrayContaining([
      "bots.hello",
      "bots.memory.list",
      "bots.library.import-skills",
      "bots.library.test-mcp",
      "bots.apps.status",
      "bots.pending.list",
      "bots.proposals.get",
      "bots.routines.status",
      "bots.commands.list",
      "bots.fleet.plan",
      "bots.export",
    ]));
    expect(names.filter((name) => name === "bots.pending.list")).toHaveLength(1);
    expect(hooks).toEqual(expect.arrayContaining(["agent.permission.before", "agent.turn.before", "agent.turn.after"]));
  });
});
