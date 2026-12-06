import { HomeLayout } from "fumadocs-ui/layouts/home";
import type { Metadata } from "next";
import Image from "next/image";
import Link from "next/link";
import mascot from "@/assets/mascot.svg";
import { Wordmark } from "@/components/wordmark";
import { demoLink, demoUrl } from "@/lib/demo";

export const metadata: Metadata = { title: "Documentation" };

const guides = [
  {
    title: "Understand the pipeline",
    description: "Follow an error from its Sentry envelope to a grouped issue.",
    href: "/docs/concepts/pipeline",
  },
  {
    title: "Configure your stack",
    description:
      "Choose the adapters that store events, deliver messages and run your services.",
    href: "/docs/stack-config",
  },
  {
    title: "Use the CLI",
    description:
      "Look up commands for validating, building and bootstrapping a stack.",
    href: "/docs/cli",
  },
];

const deployments = [
  ["AWS Lambda", "/docs/aws"],
  ["Cloudflare Workers", "/docs/cloudflare"],
  ["Google Cloud Run", "/docs/gcp"],
  ["Kubernetes", "/docs/kubernetes"],
  ["Supabase", "/docs/supabase"],
];

export default function Home() {
  return (
    <HomeLayout
      nav={{ title: <Wordmark className="h-5 w-auto" /> }}
      links={[{ text: "Documentation", url: "/docs" }, demoLink]}
      githubUrl="https://github.com/moriyoshi/errtraq"
    >
      <div className="mx-auto w-full max-w-6xl px-4 py-6 sm:px-8 sm:py-10">
        <section className="grid items-center gap-10 overflow-hidden rounded-2xl bg-[#ebe5d6] px-6 py-10 text-[#26261c] sm:px-10 lg:grid-cols-2 lg:gap-12 lg:p-14">
          <div>
            <h1 className="max-w-md text-4xl leading-[1.05] font-semibold tracking-tight text-balance sm:text-6xl">
              Error tracking on your own stack
            </h1>
            <p className="mt-5 max-w-md text-lg leading-relaxed text-[#4d4a3b]">
              Send errors with your Sentry SDK and investigate them in Errtraq.
              Start with SQLite on your laptop, then choose where to run it.
            </p>
            <div className="mt-7 flex flex-wrap items-center gap-x-6 gap-y-4">
              {/* A plain link: the demo is a static app beside the docs, not a Next route. */}
              <a
                href={demoUrl}
                className="rounded-lg border border-[#c2401f] bg-[#c2401f] px-4 py-2.5 font-semibold text-[#fffaf2] hover:border-[#26261c] hover:bg-[#26261c]"
              >
                Try the live demo <span aria-hidden="true">→</span>
              </a>
              <Link
                href="/docs/getting-started/local"
                className="rounded-lg border border-[#c2401f] px-4 py-2.5 font-semibold text-[#c2401f] hover:bg-[#c2401f] hover:text-[#fffaf2]"
              >
                Run locally
              </Link>
              <Link
                href="/docs"
                className="underline decoration-[#c2401f] underline-offset-4"
              >
                Read the overview
              </Link>
            </div>
          </div>
          <div className="order-first flex justify-center lg:order-none self-end">
            <Image
              src={mascot}
              alt="The Errtraq mascot, a bug holding up a sign with a cross"
              className="h-auto w-56 sm:w-72"
            />
          </div>
        </section>
        <section className="mt-10 sm:mt-14">
          <h2 className="mb-4 text-2xl font-semibold tracking-tight">
            Explore the documentation
          </h2>
          <div className="grid gap-4 md:grid-cols-3">
            {guides.map(({ title, description, href }) => (
              <Link
                key={href}
                href={href}
                className="rounded-xl border border-fd-border bg-fd-card p-5 transition-colors hover:bg-fd-accent"
              >
                <h3 className="flex items-baseline justify-between gap-2 font-semibold">
                  {title}{" "}
                  <span aria-hidden="true" className="text-fd-muted-foreground">
                    →
                  </span>
                </h3>
                <p className="mt-2 text-sm leading-relaxed text-fd-muted-foreground">
                  {description}
                </p>
              </Link>
            ))}
          </div>
        </section>
        <section className="my-10 flex flex-wrap items-baseline gap-x-8 gap-y-4 border-t border-fd-border pt-6">
          <h2 className="font-semibold">Deployment guides</h2>
          <ul className="flex flex-wrap gap-x-6 gap-y-3 text-sm">
            {deployments.map(([name, href]) => (
              <li key={href}>
                <Link
                  className="underline decoration-fd-muted-foreground underline-offset-4 hover:decoration-current"
                  href={href}
                >
                  {name}
                </Link>
              </li>
            ))}
          </ul>
        </section>
      </div>
    </HomeLayout>
  );
}
