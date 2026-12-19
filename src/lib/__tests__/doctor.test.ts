import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { doctorCommand } from "../../commands/doctor.js";

it("checks a container manifest and reads its Dockerfile in ESM", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mcpize-doctor-"));
  try {
    await writeFile(join(dir, "mcpize.yaml"), "version: 1\nruntime: container\nstartCommand:\n  type: http\n");
    await writeFile(join(dir, "Dockerfile"), "FROM node:22-alpine\nUSER node\nEXPOSE 8080\n");
    vi.spyOn(process, "cwd").mockReturnValue(dir);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await doctorCommand({ manifest: true });
    const output = log.mock.calls.flat().join(" ");
    expect(output).toContain("EXPOSE 8080 configured");
    expect(output).toContain("Non-root user configured");
    expect(output).not.toContain("Manifest: entry");
    expect(output).not.toContain("Could not read file");
  } finally {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  }
});
