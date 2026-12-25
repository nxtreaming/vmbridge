import type { Metadata } from "next";
import Link from "next/link";
import { Footer, Nav } from "@/components/Chrome";
import { Block, Code, List } from "@/components/Prose";
import { github, install } from "@/lib/data";
import { formatDate, posts } from "@/lib/posts";
import { openGraph, site } from "@/lib/site";
import { rails } from "@/lib/styles";

const slug = "vm-bridge-1-1-59";
const post = posts.find((p) => p.slug === slug);
if (!post) throw new Error(`lib/posts.ts has no post ${slug}`);
const { title, description, date } = post;

const assets = "https://pub-db5cc934f02943a19d855c11f462c1e9.r2.dev/vmbridge/blog/1.1.59";
const poster = `${assets}/launch-386ec742ed.jpg`;
const film = `${assets}/launch-f7417de39a.mp4`;
const link = "text-foreground underline decoration-white/30 underline-offset-4 hover:decoration-white";

export const metadata: Metadata = {
  title: { absolute: title },
  description,
  alternates: { canonical: `/blog/${slug}` },
  openGraph: {
    ...openGraph,
    type: "article",
    publishedTime: date,
    url: `/blog/${slug}`,
    title,
    description,
    images: [{ url: poster, width: 1280, height: 720, alt: "VM Bridge" }],
  },
};

const structuredData = {
  "@context": "https://schema.org",
  "@type": "BlogPosting",
  headline: title,
  image: poster,
  description,
  datePublished: date,
  url: `${site.url}/blog/${slug}`,
  publisher: { "@type": "Organization", name: site.name, url: site.url },
};

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="mt-14">
      <h2 className="title text-[1.5rem] sm:text-[1.75rem]">{title}</h2>
      <div className="mt-5 space-y-4">{children}</div>
    </section>
  );
}

export default function Post() {
  return (
    <>
      <script
        type="application/ld+json"
        // Escapes < so the JSON can never close the script tag early.
        dangerouslySetInnerHTML={{ __html: JSON.stringify(structuredData).replaceAll("<", "\\u003c") }}
      />
      <Nav />
      <main className={`${rails} py-14 lg:py-16`}>
        <article className="mx-auto max-w-[46rem] leading-7 text-pretty text-muted-foreground [overflow-wrap:anywhere] [&_strong]:font-medium [&_strong]:text-foreground">
          <div className="font-mono text-[13px] text-faint">
            <Link href="/blog" className="transition-colors duration-150 hover:text-foreground">
              Blog
            </Link>{" "}
            <span className="text-white/20">/</span> <time dateTime={date}>{formatDate(date)}</time>
          </div>
          <h1 className="display mt-4 text-foreground">{title}</h1>
          <p className="mt-6 text-[17px]">
            Would you pay five cents more an hour for a machine that gets your tests running a minute sooner? We had to put a number on that
            tradeoff when we added 34 providers to VM Bridge through ComputeSDK.
          </p>
          <p className="mt-4">
            VM Bridge runs your coding agents on remote machines. Until now, you picked a default provider and VM size. That works fine
            until the same machine has to handle both a one-line typo fix and a Rust build that eats all 8 GB of RAM.
          </p>
          <p className="mt-4">
            With the changes in 1.1.56 through 1.1.59, you can let VM Bridge choose a machine for each new task, start an agent from your
            terminal and check on it from your Mac’s menu bar.
          </p>
          <video
            className="mt-8 aspect-video w-full rounded-xl"
            aria-label="VM Bridge launch film with on-screen examples and instrumental music"
            controls
            playsInline
            preload="none"
            poster={poster}
            src={film}
          >
            <a href={film}>Watch the 42-second launch film</a>
          </video>

          <Section title="What a minute of waiting costs">
            <p>
              Add a ComputeSDK key under <strong>Accounts</strong> and you can use one prepaid balance across 34 providers. You can narrow
              that list to the providers you trust with your code. VM Bridge can compare those options with accounts you connected directly.
            </p>
            <p>
              Turn on <strong>Pick the VM for me</strong> under <strong>Settings → VMs</strong>. It’s off by default. For each new VM, the
              picker estimates the cost of an hour of work, five hours asleep, one wake and one build. It uses ComputeSDK’s build benchmarks
              and gives more weight to your own wake times as it sees more of them.
            </p>
            <p>
              We value waiting time at $5 an hour. That makes a minute worth about eight cents. So if two machines are otherwise identical
              and the faster one costs five cents more, <strong>the faster one wins</strong>. We use those eight cents only to rank
              machines. They never appear on your bill.
            </p>
            <p>
              Memory matters too. For a new project with 300 Rust files, VM Bridge looks for at least 16 GB. Once it has seen the project
              run, it uses actual peak memory instead. Open the VM’s details to see why it picked that machine.
            </p>
          </Section>

          <Section title="When you already know what you need">
            <p>You can ask for a machine in the first message of a thread.</p>
            <blockquote className="border-l-2 border-white/25 pl-5 text-lg text-foreground">
              Run this on Modal. Use 16 GB. Find out why the checkout test fails on Linux.
            </blockquote>
            <p>
              With the picker on, the first two sentences tell VM Bridge where to run the task and how much memory to request. If that
              combination is unavailable, the thread tells you what happened. When a provider is full, VM Bridge can try the next eligible
              one.
            </p>
            <p>
              A repository rule always takes priority. If a project must stay on a particular provider, set that once. You can also keep a
              repository on its own VMs, give each thread a fresh machine or limit which hosts it can reach on supported providers.
            </p>
          </Section>

          <Section title="Move the work you haven’t pushed">
            <p>
              The awkward time to switch providers is halfway through a fix. You have a failing test, a promising edit and a thread
              explaining why the first three approaches didn’t work. A fresh clone gets you none of that.
            </p>
            <p>
              Choose <strong>Move to another provider</strong> from the VM’s menu. VM Bridge copies <Code>/workspace</Code>, including
              unpushed files, and checks the files, repositories and threads before switching over. The VM keeps its ID, so existing links
              still work. If the copy fails, you can keep working on the original. We haven’t tested a full move between live providers yet.
              Push important changes before you try it.
            </p>
            <p>
              You can also run agents in Docker on your computer or on a Linux machine over SSH. Both are experimental, alongside support
              for existing AWS instances. VM Bridge won’t silently move a local job to a paid cloud provider. See the{" "}
              <a className={link} href={`${github}/blob/v1.1.59/docs/PROVIDERS.md`}>
                provider setup notes and limitations
              </a>
              .
            </p>
          </Section>

          <Section title="Start in your terminal, check in from your Mac">
            <p>From a repository, open a remote agent in a new worktree.</p>
            <Block>vb codex</Block>
            <p>
              You can also run <Code>vb claude</Code>, <Code>vb opencode</Code>, <Code>vb pi</Code>, <Code>vb grok</Code> or{" "}
              <Code>vb droid</Code>. Close the laptop and the agent keeps working on the VM. When you come back, <Code>vb resume</Code>{" "}
              lists sessions across agents, with the last prompt, branch and pull request. Browsing the list leaves sleeping VMs asleep.
            </p>
            <p>
              If the agent starts a dev server on port 5173, run this in another terminal and open <Code>localhost:5173</Code> in your
              browser to try the change.
            </p>
            <Block>vb port 5173</Block>
            <p>On macOS, this installs and opens the new native menu bar app.</p>
            <Block>vmbridge menubar</Block>
            <p>
              Click the bridge to see running sessions, wake a VM or put it to sleep. If a session needs your input or a VM runs into
              trouble, you’ll get a native notification. The app works with a bridge running on your Mac or one you host elsewhere.
            </p>
          </Section>

          <Section title="Costs, backups and updates">
            <List
              items={[
                <>
                  <strong>Spending.</strong> See estimated costs by repository and thread, compare providers and find VMs you haven’t used
                  in two weeks.
                </>,
                <>
                  <strong>Conversations.</strong> VM Bridge now encrypts saved chats. By default the key lives beside the database. Set{" "}
                  <Code>VMBRIDGE_ENCRYPTION_KEY</Code> to keep it separately.
                </>,
                <>
                  <strong>Recovery.</strong> Run <Code>vb backup</Code> to save the database and its key together. Keep that file private.
                  If an update fails to start, VM Bridge rolls back the program and database automatically.
                </>,
              ]}
            />
            <p>On macOS or Linux, this updates an existing installation.</p>
            <Block>vmbridge update</Block>
            <p>If you’re new to VM Bridge, start here.</p>
            <Block>{install}</Block>
            <p>
              VM Bridge is free and open source. Follow the{" "}
              <Link className={link} href="/docs">
                setup guide
              </Link>{" "}
              to connect a provider, or read the{" "}
              <a className={link} href={`${github}/compare/v1.1.55...v1.1.59`}>
                full changelog on GitHub
              </a>
              .
            </p>
          </Section>
        </article>
      </main>
      <Footer />
    </>
  );
}
