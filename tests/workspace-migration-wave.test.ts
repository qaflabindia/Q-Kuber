import { describe, expect, it } from "vitest";
import {
  InMemoryMigrationWaveStore, InMemoryWorkspaceRegistry, WorkspaceMigrationWaveController,
  provisionRecord, transitionWorkspace, type OnboardingRequest,
} from "../packages/workspaces/src/index.ts";

const request = (id: string): OnboardingRequest => ({
  requestId: `req_wave_${id}`, idempotencyKey: `idem_wave_${id}`, tenantId: `ten_wave_${id}`,
  region: "india-mumbai", environment: "staging", templateRevision: "template-2026.10.29",
  requestedOwner: `owner:${id}`, requestedAt: "2026-10-29T12:00:00.000Z",
});
const ready = (id: string) => {
  const pending = provisionRecord(request(id), "2026-10-29T12:01:00.000Z");
  const provisioning = transitionWorkspace(pending, "provisioning", "2026-10-29T12:02:00.000Z");
  return transitionWorkspace(provisioning, "ready", "2026-10-29T12:03:00.000Z", "schema-2026.10.28");
};
const now = "2026-10-29T13:00:00.000Z";

describe("workspace migration wave gate", () => {
  it("runs an explicit workspace set, records outcomes and restores each workspace to ready", async () => {
    const registry = new InMemoryWorkspaceRegistry(); const a = ready("a"); const b = ready("b");
    await registry.save(a); await registry.save(b);
    const seen: string[] = [];
    const controller = new WorkspaceMigrationWaveController(registry, {
      apply: async ({ workspace, templateRevision }) => { seen.push(`${workspace.workspaceId}:${templateRevision}`); return { schemaRevision: "schema-2026.10.29" }; },
    }, new InMemoryMigrationWaveStore());
    await controller.create({ waveId: "wave_2026_10_29_a", releaseId: "release-2026.10.29", templateRevision: "template-2026.10.29",
      expectedSchemaRevision: "schema-2026.10.29", migrationChecksum: "sha256:abc123", workspaceIds: [a.workspaceId, b.workspaceId], now });
    const result = await controller.run("wave_2026_10_29_a", "2026-10-29T13:01:00.000Z");
    expect(result.state).toBe("completed");
    expect(Object.values(result.outcomes).every((outcome) => outcome.state === "applied")).toBe(true);
    expect(seen).toEqual([`${a.workspaceId}:template-2026.10.29`, `${b.workspaceId}:template-2026.10.29`]);
    expect((await registry.findByWorkspaceId(a.workspaceId))?.schemaRevision).toBe("schema-2026.10.29");
  });

  it("supports an explicit pause/resume and does not rerun applied workspaces", async () => {
    const registry = new InMemoryWorkspaceRegistry(); const a = ready("pause_a"); const b = ready("pause_b");
    await registry.save(a); await registry.save(b);
    const store = new InMemoryMigrationWaveStore(); let calls = 0;
    const controller = new WorkspaceMigrationWaveController(registry, { apply: async ({ workspace }) => {
      calls++;
      if (workspace.workspaceId === a.workspaceId) {
        const wave = await store.find("wave_pause_2026");
        if (wave) { wave.state = "paused"; wave.pauseReason = "financial control freeze"; await store.save(wave, wave.version); }
      }
      return { schemaRevision: "schema-2026.10.29" };
    } }, store);
    await controller.create({ waveId: "wave_pause_2026", releaseId: "release-2026.10.29", templateRevision: "template-2026.10.29",
      expectedSchemaRevision: "schema-2026.10.29", migrationChecksum: "sha256:def456", workspaceIds: [a.workspaceId, b.workspaceId], now });
    const paused = await controller.run("wave_pause_2026", "2026-10-29T13:01:00.000Z");
    expect(paused.state).toBe("paused"); expect(paused.outcomes[a.workspaceId]?.state).toBe("applied"); expect(paused.outcomes[b.workspaceId]?.state).toBe("pending");
    await controller.resume("wave_pause_2026", "2026-10-29T13:03:00.000Z");
    expect((await controller.run("wave_pause_2026", "2026-10-29T13:04:00.000Z")).state).toBe("completed");
    expect(calls).toBe(2);
  });

  it("fails closed on an unknown target, duplicate wave and unapproved result", async () => {
    const registry = new InMemoryWorkspaceRegistry(); const a = ready("fail"); await registry.save(a);
    const controller = new WorkspaceMigrationWaveController(registry, { apply: async () => ({ schemaRevision: "schema-other" }) }, new InMemoryMigrationWaveStore());
    await expect(controller.create({ waveId: "wave_bad_2026", releaseId: "release-2026.10.29", templateRevision: "template-2026.10.29",
      expectedSchemaRevision: "schema-2026.10.29", migrationChecksum: "sha256:ghi789", workspaceIds: ["ws_missing"], now })).rejects.toThrow(/unknown workspace/);
    await controller.create({ waveId: "wave_bad_2026", releaseId: "release-2026.10.29", templateRevision: "template-2026.10.29",
      expectedSchemaRevision: "schema-2026.10.29", migrationChecksum: "sha256:ghi789", workspaceIds: [a.workspaceId], now });
    await expect(controller.create({ waveId: "wave_bad_2026", releaseId: "release-2026.10.29", templateRevision: "template-2026.10.29",
      expectedSchemaRevision: "schema-2026.10.29", migrationChecksum: "sha256:ghi789", workspaceIds: [a.workspaceId], now })).rejects.toThrow(/already exists/);
    const result = await controller.run("wave_bad_2026", "2026-10-29T13:05:00.000Z");
    expect(result.state).toBe("failed"); expect(result.outcomes[a.workspaceId]?.state).toBe("failed");
    expect((await registry.findByWorkspaceId(a.workspaceId))?.state).toBe("upgrade_required");
    await expect(controller.run("wave_bad_2026", "2026-10-29T13:06:00.000Z")).rejects.toThrow(/failed/);
  });
});
