/**
 * Whether a repository works on ARM Linux machines, which cost less on some providers (see `Driver.cheaperArch`). Its own
 * GitHub Actions workflows say so: only a repository that runs jobs on ARM Linux runners counts. One that only builds
 * for ARM on another machine does not, as its tools, tests and browsers may never have run there. Nor do macOS runners.
 */

const workflowFile = /^\.github\/workflows\/[^/]+\.ya?ml$/;
/** Workflows read for one repository. Each is a request to GitHub. */
const mostWorkflows = 20;
/** The most of one workflow that is read, in bytes. */
export const workflowMaxBytes = 256 * 1024;

/** GitHub's own runners, such as "ubuntu-24.04-arm", wherever they are named: `runs-on` often takes them from a matrix. */
const hostedRunner = /(?<![\w.-])ubuntu-[\w.]+-arm(64)?(?![\w.])/i;
/** The labels of a job, on the line itself or listed below it. */
const jobLabels = /^([ \t]*)(?:- )?runs-on:(.*(?:\n\1[ \t]*- .*|\n\1[ \t]+\S.*)*)/gm;
const ownRunner = [/\bself-hosted\b/i, /\blinux\b/i, /\barm64\b/i];

/** Whether any of these workflows runs a job on an ARM Linux machine. */
export function runsOnArm(workflows: string[]) {
  return workflows.some((text) => {
    const yaml = text.replaceAll("\r\n", "\n").replace(/(^|\s)#.*$/gm, "");
    return hostedRunner.test(yaml) || [...yaml.matchAll(jobLabels)].some(([, , labels = ""]) => ownRunner.every((label) => label.test(labels)));
  });
}

/** `runsOnArm` for a repository with these files, whose text `read` answers. Throws when none of its workflows can be read. */
export async function repoRunsOnArm(paths: string[], read: (path: string) => Promise<string | null>) {
  const files = paths.filter((path) => workflowFile.test(path)).slice(0, mostWorkflows);
  const reads = await Promise.allSettled(files.map(read));
  if (files.length && reads.every(({ status }) => status === "rejected")) throw new Error("GitHub did not give its workflows.");
  return runsOnArm(reads.flatMap((result) => (result.status === "fulfilled" && result.value ? [result.value] : [])));
}
