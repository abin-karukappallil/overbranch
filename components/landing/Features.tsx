const features = [
  {
    title: "Compile in your browser",
    description: "When available, choose Browser in the Compile menu to build a PDF on your device without a backend compiler. Download the TeX environment once, inspect the local build log, or switch back to Server when needed.",
  },
  {
    title: "Mention code snippets",
    description: "Select LaTeX in the editor and choose @ Mention to attach those lines to your next message. Type @ in chat to include a whole project file, such as references.bib.",
  },
  {
    title: "Connect ChatGPT",
    description: "Where enabled, choose Connect ChatGPT in the model menu and sign in with a device code. Use your account for questions and edits, or turn on web search to see sources alongside replies.",
  },
  {
    title: "Use your own API keys",
    description: "Add keys for the configured primary and fallback providers in API settings. Your browser saves the keys for future chat requests.",
  },
  {
    title: "Review AI edits",
    description: "Ask for an explanation or let the assistant edit your document. Compare changes inline, accept or reject individual edits, and revert or reapply changes from chat history.",
  },
  {
    title: "Navigate with SyncTeX",
    description: "Jump from a line of LaTeX to its place in the PDF, or go from the preview back to the source. Use the compiler log to track down errors.",
  },
  {
    title: "Write together",
    description: "Invite co-authors to edit in real time or give a reviewer view-only access. Find shared projects alongside your own in the dashboard.",
  },
  {
    title: "Bring existing work",
    description: "Import a ZIP with source files and figures, or convert a PDF into an editable LaTeX project. Export one project or download all your projects together.",
  },
  {
    title: "Build a slide deck",
    description: "Start with a Beamer template or ask the assistant to draft slides. Specify the slide count, colours and layout, then refine individual frames in the editor.",
  },
  {
    title: "Host it yourself",
    description: "Run the open-source editor on your own infrastructure with Docker. Configure the compilation server and choose which AI integrations to enable.",
  },
];

export function LandingFeatures() {
  return (
    <section id="features" aria-labelledby="features-title" className="bg-black text-white py-16 sm:py-24 border-b-2 border-white/20">
      <div className="max-w-6xl mx-auto px-4 sm:px-8">
        <h2 id="features-title" className="font-mono text-sm font-bold text-[#00CC68] tracking-widest uppercase mb-8">
          02 // Editor features
        </h2>
        <ol className="divide-y divide-white/20 border-y border-white/20">
          {features.map(({ title, description }, index) => (
            <li key={title} className="grid grid-cols-[2rem_1fr] lg:grid-cols-[3rem_1fr_1.1fr] gap-x-3 lg:gap-x-6 gap-y-3 py-7 lg:items-center">
              <span aria-hidden="true" className="font-mono text-[#00CC68] font-bold pt-1 lg:pt-0">
                {String(index + 1).padStart(2, "0")}
              </span>
              <h3 className="font-archivo uppercase text-2xl sm:text-3xl tracking-tight leading-tight text-balance">
                {title}
              </h3>
              <p className="col-start-2 lg:col-start-3 text-base leading-7 text-zinc-300">{description}</p>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}
