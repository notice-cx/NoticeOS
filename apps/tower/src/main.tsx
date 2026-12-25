import { createRoot } from "react-dom/client";
import { BrowserEntry, createPageEntryFactory } from '@/BrowserEntry';
import { CloudWelcome } from '@/CloudWelcome';
import { armBootSplash } from "@/lib/boot-splash";
import "@/index.css";
// Here rather than beside AppShell, where it would be a stylesheet of its own.
import "../public/brand/shell.css";

const rootEl = document.getElementById("root");
if (!rootEl) throw new Error("#root not found");
const root = createRoot(rootEl);
armBootSplash();

// No StrictMode: every installation serves this entry through Vite, in React's
// development build, where StrictMode mounts each page twice and so sends every
// read twice. The tests that need its rehearsal render with it themselves.
if (location.pathname === "/" && document.querySelector('meta[name="notice-preview"][content="demo"]')) {
  // This profile has no session endpoint. Never start a failed sign-in request.
  root.render(<CloudWelcome />);
} else if (document.querySelector('meta[name="notice-cloud"][content="demo"]') &&
  /^\/demo(?:\/|$)/u.test(location.pathname)) {
  if (/^\/demo\/present(?:\/|$)/u.test(location.pathname)) {
    void import("@/presenter/NoticeDemo").then(({ NoticeDemo }) => root.render(<NoticeDemo />));
  } else {
    void import("@/demo/Workspace").then(({ DemoWorkspace }) => root.render(<DemoWorkspace />));
  }
} else {
  root.render(<BrowserEntry createEntry={createPageEntryFactory()} />);
}
