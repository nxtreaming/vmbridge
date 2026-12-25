/** Blog posts, newest first. Each slug has its own page under app/blog. */
export const posts = [
  {
    slug: "vm-bridge-1-1-59",
    title: "Which VM should run your coding agent?",
    description:
      "VM Bridge 1.1.59 can pick a machine for each task. We added 34 providers through ComputeSDK, remote agents in your terminal and a native macOS menu bar app.",
    date: "2026-12-26",
  },
  {
    slug: "vm-bridge-1-1-33",
    title: "VM Bridge 1.1.33: spot instances, sleeping VMs and a faster bridge",
    description:
      "Spot instances on AWS, VMs that keep answering while they sleep, and threads that reopen about 3,900 times faster. What changed, the numbers, and how to update.",
    date: "2026-12-12",
  },
];

export type Post = (typeof posts)[number];

export const formatDate = (date: string) =>
  new Date(`${date}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
