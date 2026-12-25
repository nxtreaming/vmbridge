import { describe, expect, test } from "bun:test";
import { repoRunsOnArm, runsOnArm } from "../src/arm.ts";

const job = (runsOn: string) => `on: push\njobs:\n  test:\n    runs-on: ${runsOn}\n    steps:\n      - run: bun test\n`;

describe("a repository's workflows show it works on ARM", () => {
  test("when a job runs on an ARM Linux runner, GitHub's or their own", () => {
    for (const workflow of [
      job("ubuntu-24.04-arm"),
      job('"ubuntu-22.04-arm"'),
      job("${{ matrix.os }}").replace("    steps:", "    strategy:\n      matrix:\n        os: [ubuntu-latest, ubuntu-24.04-arm]\n    steps:"),
      job("[self-hosted, linux, ARM64]"),
      job("\n      - self-hosted\n      - Linux\n      - arm64"),
      job("\n    - self-hosted\n    - linux\n    - arm64").replaceAll("\n", "\r\n"),
      job("\n      group: big\n      labels: [self-hosted, linux, arm64]"),
    ]) {
      expect([workflow, runsOnArm([job("ubuntu-latest"), workflow])]).toEqual([workflow, true]);
    }
  });

  test("not when it only builds for ARM, runs on macOS, or no longer uses the runner", () => {
    for (const workflow of [
      job("ubuntu-latest"),
      job("macos-15"),
      job("[self-hosted, macOS, ARM64]"),
      job("[self-hosted, linux, x64]"),
      job("ubuntu-latest # was ubuntu-24.04-arm"),
      job("ubuntu-latest").replace("bun test", "docker buildx build --platform linux/amd64,linux/arm64 ."),
      job("ubuntu-latest").replace("bun test", "cargo build --target aarch64-unknown-linux-gnu"),
      // The labels of one job and the steps of another do not add up.
      job("[self-hosted, linux]").replace("bun test", "make arm64"),
      job("ubuntu-latest").replace("bun test", "tar xf app-ubuntu-24.04-arm.tar.gz"),
    ]) {
      expect([workflow, runsOnArm([workflow])]).toEqual([workflow, false]);
    }
    expect(runsOnArm([])).toBe(false);
  });
});

test("only workflows are read, not without end, and one that cannot be read does not hide the others", async () => {
  const read: string[] = [];
  const paths = ["package.json", ".github/workflows/docs/a.yml", ".github/dependabot.yml", ".github/workflows/ci.yml", ".github/workflows/arm.yaml"];
  const answer = async (path: string) => {
    read.push(path);
    if (path.endsWith("ci.yml")) throw new Error("Too big.");
    return job("ubuntu-24.04-arm");
  };
  expect(await repoRunsOnArm(paths, answer)).toBe(true);
  expect(read).toEqual([".github/workflows/ci.yml", ".github/workflows/arm.yaml"]);
  await expect(repoRunsOnArm([".github/workflows/ci.yml"], answer)).rejects.toThrow("did not give");
  read.length = 0;
  await repoRunsOnArm(Array.from({ length: 50 }, (_, index) => `.github/workflows/${index}.yml`), answer);
  expect(read).toHaveLength(20);
});
