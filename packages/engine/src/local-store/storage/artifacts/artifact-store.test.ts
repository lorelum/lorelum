import { expect, test } from "bun:test";
import * as nodeCrypto from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { calculateArtifactDigest, promoteArtifact, sealSnapshot } from "./artifact-store";

async function withDirectory(run: (path: string) => Promise<void>): Promise<void> {
  const path = await mkdtemp(join(tmpdir(), "lorelum-artifact-"));
  try {
    await run(path);
  } finally {
    await rm(path, { recursive: true, force: true });
  }
}

test("artifact digest is stable across file creation order and reacts to raw bytes", async () => {
  await withDirectory(async (path) => {
    const first = join(path, "first");
    const second = join(path, "second");
    await mkdir(join(first, "nested"), { recursive: true });
    await mkdir(join(second, "nested"), { recursive: true });
    await writeFile(join(first, "nested", "b.txt"), "b\r\n");
    await writeFile(join(first, "a.txt"), "a\n");
    await writeFile(join(second, "a.txt"), "a\n");
    await writeFile(join(second, "nested", "b.txt"), "b\r\n");
    expect(await calculateArtifactDigest(first)).toBe(await calculateArtifactDigest(second));
    await writeFile(join(second, "nested", "b.txt"), "b\n");
    expect(await calculateArtifactDigest(first)).not.toBe(await calculateArtifactDigest(second));
  });
});

test(
  "artifact digest handles 20,000 sibling files without recursive stack growth",
  async () => {
    await withDirectory(async (root) => {
      const snapshot = join(root, "large");
      await mkdir(snapshot);
      const names = Array.from(
        { length: 20_000 },
        (_, index) => `file-${index.toString().padStart(5, "0")}.txt`,
      );
      const batchSize = 500;
      for (let offset = names.length - batchSize; offset >= 0; offset -= batchSize) {
        const batch = names.slice(offset, offset + batchSize);
        // eslint-disable-next-line no-await-in-loop -- bounded batches avoid unbounded pending writes
        await Promise.all(batch.map((name) => writeFile(join(snapshot, name), name)));
      }

      const expected = nodeCrypto.createHash("sha256");
      for (const name of names) {
        expected.update(name, "utf8");
        expected.update(Buffer.from([0]));
        expected.update(name, "utf8");
        expected.update(Buffer.from([10]));
      }
      expect(await calculateArtifactDigest(snapshot)).toBe(expected.digest("hex"));
    });
  },
  process.platform === "win32" ? 120_000 : 30_000,
);

test("promotion publishes the sealed snapshot under its content digest", async () => {
  await withDirectory(async (root) => {
    const staging = join(root, "staging");
    await mkdir(staging);
    await writeFile(join(staging, "pack.yaml"), "name: platform\n");
    const sealed = await sealSnapshot(staging);
    const result = await promoteArtifact(root, "platform", sealed);
    expect(await calculateArtifactDigest(result.targetPath)).toBe(sealed.artifactDigest);
    expect(result.stagedSnapshotConsumed).toBe(true);
  });
});

test("promotion rejects a digest-mismatched target for lifecycle to handle safely", async () => {
  await withDirectory(async (root) => {
    const firstStaging = join(root, "first-staging");
    await mkdir(firstStaging);
    await writeFile(join(firstStaging, "pack.yaml"), "name: platform\n");
    const firstSealed = await sealSnapshot(firstStaging);
    const target = (await promoteArtifact(root, "platform", firstSealed)).targetPath;

    await writeFile(join(target, "pack.yaml"), "tampered\n");
    const secondStaging = join(root, "second-staging");
    await mkdir(secondStaging);
    await writeFile(join(secondStaging, "pack.yaml"), "name: platform\n");
    const secondSealed = await sealSnapshot(secondStaging);
    await expect(promoteArtifact(root, "platform", secondSealed)).rejects.toThrow(
      "existing artifact digest differs",
    );
  });
});

test("promotion can replace a corrupt unreferenced target only with explicit authorization", async () => {
  await withDirectory(async (root) => {
    const firstStaging = join(root, "first-staging");
    await mkdir(firstStaging);
    await writeFile(join(firstStaging, "pack.yaml"), "name: platform\n");
    const firstSealed = await sealSnapshot(firstStaging);
    const first = await promoteArtifact(root, "platform", firstSealed);

    await writeFile(join(first.targetPath, "pack.yaml"), "tampered\n");
    const secondStaging = join(root, "second-staging");
    await mkdir(secondStaging);
    await writeFile(join(secondStaging, "pack.yaml"), "name: platform\n");
    const secondSealed = await sealSnapshot(secondStaging);
    const replacement = await promoteArtifact(root, "platform", secondSealed, {
      replaceCorruptTarget: { activeReferences: [] },
    });

    expect(replacement.targetPath).toBe(first.targetPath);
    expect(replacement.stagedSnapshotConsumed).toBe(true);
    expect(await readFile(join(replacement.targetPath, "pack.yaml"), "utf8")).toBe(
      "name: platform\n",
    );
  });
});

test("promotion never replaces a corrupt target still referenced by an active Pack", async () => {
  await withDirectory(async (root) => {
    const firstStaging = join(root, "first-staging");
    await mkdir(firstStaging);
    await writeFile(join(firstStaging, "pack.yaml"), "name: platform\n");
    const firstSealed = await sealSnapshot(firstStaging);
    const first = await promoteArtifact(root, "platform", firstSealed);

    await writeFile(join(first.targetPath, "pack.yaml"), "tampered\n");
    const secondStaging = join(root, "second-staging");
    await mkdir(secondStaging);
    await writeFile(join(secondStaging, "pack.yaml"), "name: platform\n");
    const secondSealed = await sealSnapshot(secondStaging);
    await expect(
      promoteArtifact(root, "platform", secondSealed, {
        replaceCorruptTarget: {
          activeReferences: [
            { storageKey: "platform", artifactDigest: firstSealed.artifactDigest },
          ],
        },
      }),
    ).rejects.toThrow("cannot replace an artifact referenced by an active Pack");
    expect(await readFile(join(first.targetPath, "pack.yaml"), "utf8")).toBe("tampered\n");
  });
});

test("promotion reports that an existing valid target did not consume staging", async () => {
  await withDirectory(async (root) => {
    const firstStaging = join(root, "first-staging");
    await mkdir(firstStaging);
    await writeFile(join(firstStaging, "pack.yaml"), "name: platform\n");
    const firstSealed = await sealSnapshot(firstStaging);
    const first = await promoteArtifact(root, "platform", firstSealed);

    const secondStaging = join(root, "second-staging");
    await mkdir(secondStaging);
    await writeFile(join(secondStaging, "pack.yaml"), "name: platform\n");
    const secondSealed = await sealSnapshot(secondStaging);
    const second = await promoteArtifact(root, "platform", secondSealed);
    expect(second.targetPath).toBe(first.targetPath);
    expect(second.stagedSnapshotConsumed).toBe(false);
    expect(await readFile(join(secondStaging, "pack.yaml"), "utf8")).toBe("name: platform\n");
  });
});

test("artifact digest rejects symbolic links instead of following them", async () => {
  await withDirectory(async (path) => {
    await writeFile(join(path, "outside.txt"), "outside");
    try {
      await symlink(join(path, "outside.txt"), join(path, "linked.txt"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code === "EPERM") return;
      throw error;
    }
    await expect(calculateArtifactDigest(path)).rejects.toThrow("symbolic links are not allowed");
  });
});
