import { ADSENSE_READ_SCOPE, type GoogleOAuthProvider } from '@noticeos/contract/google-oauth';
import { ArrowRight, Check, ExternalLink, FileKey2, KeyRound, Loader2, TriangleAlert } from "lucide-react";
import { type DragEvent, type ReactNode, useId, useState } from "react";
import { Link } from "react-router-dom";
import { GOOGLE_CONSOLE, readGoogleClientFile, type GoogleClientFile } from "@shared/google-client-file";
import type { GoogleOAuthCardState } from "@shared/integrations-page";
import { CopyCommand } from "@/components/CopyCommand";
import { StateChip } from "@/components/StateChip";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { GoogleStartPress } from './provider-card/GoogleStartPress';

export interface GoogleSignInSetupProps {
  /** Where the sign-in stands, from `googleOAuthCardState`: the OAuth client
   * missing, ready, or refused by Google at this address. */
  card: GoogleOAuthCardState;
  provider?: GoogleOAuthProvider;
  /** The OAuth client is this installation's own (self-hosted) rather than
   * the host's: its one-time setup stays in view, and its Testing sign-in
   * lasts seven days. */
  selfHosted: boolean;
  /** Where Continue with Google starts the sign-in. */
  startHref: string;
  serviceAccountHref?: string;
  onOpenServiceAccount?: () => void;
  onStart?: () => void;
  starting?: boolean;
  /** Where the consent screen is published, ending the seven-day expiry. */
  publish: { url: string; label: string } | null;
  /** False while this install cannot store a credential. */
  canConnect?: boolean;
  /** Store the OAuth client's two values, read from the dropped file. */
  onSaveClient: (fields: { GOOGLE_OAUTH_CLIENT_ID: string; GOOGLE_OAUTH_CLIENT_SECRET: string }) => Promise<void>;
}

const FILE_PROBLEM: Record<Extract<GoogleClientFile, { ok: false }>["problem"], string> = {
  "not-json": "Not a JSON file",
  "not-web-client": "Not a web client",
  incomplete: "No client ID or secret",
};

type Upload =
  | { phase: "idle" }
  | { phase: "saving" }
  | { phase: "saved"; redirectListed: boolean }
  | { phase: "refused"; label: string };

export function LocalGoogleSignInHelp() {
  return (
    <div className="flex min-w-0 flex-col gap-3 text-sm text-muted-foreground">
      <p>Tower is available only on the Mac running Notice until you close Google setup.</p>
      <ol className="list-decimal space-y-3 ps-5">
        <li className="space-y-2">
          <p>On that Mac, open Terminal in the Notice installation folder. Run this command to open setup. If the folder has a <code>noticeos</code> file, type <code>./noticeos</code> instead of <code>./notice</code>.</p>
          <CopyCommand command="./notice customer-google-setup open" label="the command to open Google setup" mark={{ "data-google-setup-open": "" }} />
        </li>
        <li>Open the <code>127.0.0.1</code> address it prints. Sign in to Tower with your usual account, choose the same workspace, then return to this connection in Integrations.</li>
        <li className="space-y-2">
          <p>Restore normal Tower access when you finish, including if you cancel or setup is interrupted.</p>
          <CopyCommand command="./notice customer-google-setup close" label="the command to close Google setup" mark={{ "data-google-setup-close": "" }} />
        </li>
      </ol>
      <details>
        <summary className="cursor-pointer text-foreground">Commands from a source checkout</summary>
        <div className="mt-2 grid gap-2">
          <CopyCommand command="pnpm os:customer-google-setup -- open" label="the checkout command to open Google setup" mark={{ "data-google-setup-checkout-open": "" }} />
          <CopyCommand command="pnpm os:customer-google-setup -- close" label="the checkout command to close Google setup" mark={{ "data-google-setup-checkout-close": "" }} />
        </div>
      </details>
    </div>
  );
}

/**
 * What to do when Google refuses the address this browser has Notice open at.
 * It stands in place of the console steps: their redirect address would be the
 * refused one, and the address opened from here shows its own.
 */
export function GoogleAddressHelp({ redirectUri, loopbackUrl }: { redirectUri: string; loopbackUrl: string }) {
  const host = new URL(redirectUri).hostname.replace(/^\[|\]$/g, "");
  const port = new URL(loopbackUrl).port || "80";
  return (
    <div className="flex min-w-0 flex-col gap-3 text-sm text-muted-foreground" data-oauth-redirect-blocked>
      <p className="flex items-center gap-2 font-medium text-foreground">
        <TriangleAlert className="size-4 shrink-0 text-warn" aria-hidden />
        Google won't return to this address
      </p>
      <p>Open Notice at an address Google accepts, then set up Google there.</p>
      <ul className="list-disc space-y-3 ps-5">
        <li className="space-y-2">
          <p>On the computer running Notice, use <code>127.0.0.1</code>. It works only in a browser on that same computer.</p>
          <Button asChild variant="outline">
            <a href={loopbackUrl} data-oauth-loopback>
              Open on 127.0.0.1
              <ArrowRight aria-hidden />
            </a>
          </Button>
        </li>
        <li className="space-y-2">
          <p>On another computer, forward the port with this command. While it runs, <strong className="font-medium text-foreground">Open on 127.0.0.1</strong> works there too.</p>
          <CopyCommand command={`ssh -N -L ${port}:127.0.0.1:${port} ${host}`} label="the command to forward the port" mark={{ "data-oauth-forward": "" }} />
        </li>
        <li>If Notice also has an <code>https://</code> address, open it there.</li>
      </ul>
    </div>
  );
}

/**
 * `ConnectPanel`'s body for Google, which connects on its own consent screen.
 * With the host's OAuth client it is one button. Self-hosted, it is the
 * one-time setup: three console steps (the redirect address with Copy) and a
 * dropped `client_secret.json` whose redirect list is checked against this
 * address. A Testing consent screen signs out after seven days, so Publish
 * sits beside that chip. On an address Google will not return to, the body is
 * `GoogleAddressHelp` alone.
 */
export function GoogleSignInSetup({ card, provider = 'google', selfHosted, startHref, onStart, starting, publish, canConnect = true, onSaveClient, serviceAccountHref = '/integrations?provider=google&setup=page', onOpenServiceAccount }: GoogleSignInSetupProps) {
  const inputId = useId();
  const [upload, setUpload] = useState<Upload>({ phase: "idle" });
  const [dragging, setDragging] = useState(false);
  const [editingClient, setEditingClient] = useState(false);
  const adsense = provider === 'adsense';
  const clientReady = card.state !== "app-missing";
  const serviceAccount = <Link to={serviceAccountHref} onClick={onOpenServiceAccount} className="w-fit text-xs text-muted-foreground underline underline-offset-4 hover:text-foreground max-sm:min-h-11">
    Service account instead
  </Link>;
  if (card.localSignInBlocked) return (
    <div className="flex flex-col gap-3">
      <LocalGoogleSignInHelp />
      {adsense ? null : serviceAccount}
    </div>
  );
  if (card.loopbackUrl) return (
    <div className="flex flex-col gap-3">
      <GoogleAddressHelp redirectUri={card.redirectUri} loopbackUrl={card.loopbackUrl} />
      {adsense ? null : serviceAccount}
    </div>
  );

  async function take(file: File | undefined) {
    if (!file || upload.phase === "saving") return;
    const read = readGoogleClientFile(await file.text(), card.redirectUri);
    if (!read.ok) {
      setUpload({ phase: "refused", label: FILE_PROBLEM[read.problem] });
      return;
    }
    setUpload({ phase: "saving" });
    try {
      await onSaveClient({ GOOGLE_OAUTH_CLIENT_ID: read.clientId, GOOGLE_OAUTH_CLIENT_SECRET: read.clientSecret });
      setUpload({ phase: "saved", redirectListed: read.redirectListed });
    } catch {
      setUpload({ phase: "refused", label: "Not saved · try again" });
    }
  }

  function drop(event: DragEvent<HTMLLabelElement>) {
    event.preventDefault();
    setDragging(false);
    void take(event.dataTransfer.files[0]);
  }

  const start = clientReady && canConnect && upload.phase !== "saving" && upload.phase !== "refused" ? (
    <Button asChild className="mt-auto w-full" data-google-continue>
      <GoogleStartPress href={startHref} onStart={onStart} starting={starting}>Continue with Google</GoogleStartPress>
    </Button>
  ) : (
    <Button type="button" className="mt-auto w-full" disabled data-google-continue>
      Continue with Google
    </Button>
  );

  const redirectMissing = upload.phase === "saved" && !upload.redirectListed;
  const showClientSetup = editingClient || redirectMissing || upload.phase === "saving" || upload.phase === "refused";
  if ((!selfHosted || adsense) && clientReady && !showClientSetup) {
    return (
      <div className="flex flex-1 flex-col gap-4" data-google-setup="hosted">
        <ul className="flex flex-wrap gap-1.5" aria-label="Google access">
          {adsense ? <li><StateChip tone="neutral" label="AdSense · read only" glyph={<KeyRound className="size-3" />} subject="access:adsense" /></li> : <>
            <li><StateChip tone="neutral" label="Analytics · read only" glyph={<KeyRound className="size-3" />} subject="access:google" /></li>
            <li><StateChip tone="neutral" label="Search Console · read only" glyph={<KeyRound className="size-3" />} subject="access:google" /></li>
          </>}
        </ul>
        {start}
        {adsense && selfHosted ? <Button type="button" variant="ghost" onClick={() => setEditingClient(true)}>Change Google client</Button> : null}
      </div>
    );
  }

  const stored = upload.phase === "saved" || (clientReady && upload.phase !== "refused");
  return (
    <div className="flex flex-1 flex-col gap-4" data-google-setup="self-hosted">
      <ol className="flex flex-col gap-3">
        <Step n={1} label={adsense ? "Enable AdSense Management API" : "Turn on the 3 APIs"} href={adsense ? "https://console.cloud.google.com/apis/library/adsense.googleapis.com" : GOOGLE_CONSOLE.apis}>
          {adsense ? <p className="text-sm text-muted-foreground">Use a project dedicated to Notice AdSense. Disconnecting revokes access for this Google account across that project’s apps.</p> : null}
        </Step>
        <Step n={2} label="Create a web client" href={GOOGLE_CONSOLE.client}>
          {adsense ? <p className="mb-2 text-sm text-muted-foreground">Choose Web application. Add this address under Authorized redirect URIs. Leave JavaScript origins empty and the AI-powered agent box unchecked.</p> : null}
          <CopyCommand command={card.redirectUri} mark={{ "data-google-redirect-uri": "" }} />
        </Step>
        <li className="flex flex-col gap-2" data-google-step="3">
          <span className="flex items-center gap-2 text-sm font-medium">
            <StepNumber n={3} />
            client_secret.json
          </span>
          <label
            htmlFor={inputId}
            onDragOver={(event) => { event.preventDefault(); setDragging(true); }}
            onDragLeave={() => setDragging(false)}
            onDrop={drop}
            className={cn(
              "flex min-h-14 cursor-pointer items-center justify-center gap-2 rounded-lg border border-dashed px-3 py-3 text-sm",
              dragging ? "border-primary bg-primary/10" : "border-border",
              !canConnect ? "cursor-not-allowed opacity-60" : null,
            )}
            data-google-client-file={upload.phase === "saved" || stored ? "stored" : upload.phase}
          >
            {upload.phase === "saving" ? (
              <><Loader2 className="size-4 animate-spin motion-reduce:animate-none" aria-hidden /> Saving</>
            ) : stored ? (
              <><Check className="size-4 text-connected" aria-hidden /> Client stored</>
            ) : (
              <><FileKey2 className="size-4 text-muted-foreground" aria-hidden /> Drop client_secret.json</>
            )}
            <input
              id={inputId}
              type="file"
              accept=".json,application/json"
              className="sr-only"
              disabled={!canConnect || upload.phase === "saving"}
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = "";
                void take(file);
              }}
              aria-label="client_secret.json"
            />
          </label>
          {upload.phase === "refused" ? (
            <p className="flex items-center gap-2 text-sm text-error" data-google-client-refused>
              <TriangleAlert className="size-4 shrink-0" aria-hidden />
              {upload.label}
            </p>
          ) : null}
          {upload.phase === "saved" && !upload.redirectListed ? (
            <StateChip tone="caution" label="Redirect address not in the client" subject="setup:google-client" />
          ) : null}
        </li>
      </ol>
      {publish ? (
        <a
          href={publish.url}
          target="_blank"
          rel="noreferrer"
          className="inline-flex w-fit items-center gap-1 rounded-tag border border-warn/40 bg-warn/10 px-2.5 py-1 text-xs text-foreground"
          data-google-testing
        >
          Testing apps sign out after 7 days · {publish.label}
          <ExternalLink className="size-3" aria-hidden />
        </a>
      ) : null}
      {adsense ? <details className="text-sm text-muted-foreground">
        <summary className="cursor-pointer">Where to set read-only access</summary>
        <p className="mt-2">In Google Auth Platform → Data Access, add this scope. Notice requests it when you continue with Google.</p>
        <CopyCommand command={ADSENSE_READ_SCOPE} mark={{ "data-adsense-read-scope": "" }} />
      </details> : serviceAccount}
      {start}
    </div>
  );
}

function StepNumber({ n }: { n: number }) {
  return (
    <span className="inline-flex size-5 shrink-0 items-center justify-center rounded-tag border border-border text-[11px] tabular-nums text-muted-foreground">
      {n}
    </span>
  );
}

/** One console step: its number, what it does, and the deep link that does it. */
function Step({ n, label, href, children }: { n: number; label: string; href: string; children?: ReactNode }) {
  return (
    <li className="flex flex-col gap-2" data-google-step={n}>
      <span className="flex flex-wrap items-center gap-2 text-sm font-medium">
        <StepNumber n={n} />
        {label}
        <Button asChild variant="outline" size="sm" className="ms-auto">
          <a href={href} target="_blank" rel="noreferrer">
            Open
            <ExternalLink aria-hidden />
          </a>
        </Button>
      </span>
      {children ? <div className="ps-7">{children}</div> : null}
    </li>
  );
}

export default GoogleSignInSetup;
