import { compactProviderSnapshot } from "@getpaseo/protocol/provider-snapshot-codec";
import { describe, expect, it } from "vitest";
import { providerEntries } from "../shared/providers";

describe("providerEntries", () => {
  const sample = [
    {
      provider: "codex",
      label: "Codex",
      status: "ready" as const,
      enabled: true,
      models: [
        {
          provider: "codex",
          id: "gpt-6.2-sol",
          label: "GPT-6.2-Sol",
          isDefault: true,
          isSelectable: true,
          thinkingOptions: [
            { id: "low", label: "Low" },
            { id: "high", label: "High", isDefault: true },
          ],
          defaultThinkingOptionId: "high",
        },
      ],
    },
  ];

  it("expands Paseo desktop wire snapshots when entries is empty", () => {
    const wire = { entries: [], compactSnapshot: compactProviderSnapshot(sample) };
    const expanded = providerEntries<typeof sample[number]>(wire);
    expect(expanded).toHaveLength(1);
    expect(expanded[0]?.provider).toBe("codex");
    expect(expanded[0]?.models?.[0]?.id).toBe("gpt-6.2-sol");
    expect(expanded[0]?.models?.[0]?.thinkingOptions?.map((option) => option.id)).toEqual(["low", "high"]);
    expect(expanded[0]?.models?.[0]?.defaultThinkingOptionId).toBe("high");
  });

  it("returns expanded entries directly and handles empty snapshots", () => {
    expect(providerEntries({ entries: sample })).toEqual(sample);
    expect(providerEntries(null)).toEqual([]);
    expect(providerEntries(undefined)).toEqual([]);
    expect(providerEntries({ entries: [] })).toEqual([]);
  });
});
