import { useCallback, useEffect, type ChangeEvent, type FC } from "react";
import { mimicUrlProblem } from "../../../mimic-url.ts";
import type { SiteSignIn, SiteSignInState } from "../../api.ts";
import { useSiteSignIn } from "../hooks/useSiteSignIn.ts";
import { formatDate } from "../lib/format.ts";
import { fieldDomId } from "../lib/setup.ts";
import { Button } from "../ui/Button.tsx";
import { panel } from "../ui/styles.ts";

const PANEL_HEADING_ID = "site-sign-in-heading";
const PANEL_DESCRIPTION_ID = "site-sign-in-description";
const BLOCKED_REASON_ID = "site-sign-in-blocked-reason";
const PENDING_HINT_ID = "site-sign-in-pending-hint";
const CAPTURE_ID = fieldDomId("mimic-signed-in");
const CAPTURE_HINT_ID = `${CAPTURE_ID}-hint`;

const NEEDS_KEYS = "Add the Browserbase API key and project ID above to sign in for capture.";
const NEEDS_ADDRESS = "Enter the page address above first: the sign-in is saved for that site.";

/** The yellow reason under a disabled control, in the resting look of `LockBar` in StageRow.tsx. */
const WAIT_NOTE = "self-stretch rounded-control border border-wait/40 bg-wait-soft/65 px-2.5 py-1.5 text-xs text-wait";

type SiteSignInPanelProps = {
  /** The raw text of the "Website to mimic" field. */
  url: string;
  /** Whether the Browserbase API key and project ID are both saved. */
  ready: boolean;
  signedIn: boolean;
  onSignedInChange: (on: boolean) => void;
  initialState?: SiteSignInState;
};

/**
 * Lets the user sign in to the page's site in a Browserbase browser and choose signed-in capture for the run.
 * An open browser outranks every other state, so it can always be saved or cancelled, even after the address
 * or the keys change.
 */
export const SiteSignInPanel: FC<SiteSignInPanelProps> = ({ url, ready, signedIn, onSignedInChange, initialState }) => {
  const flow = useSiteSignIn(initialState, ready);
  // The page's own key status can be stale; once loaded, the server says whether the keys are set.
  const isReady = flow.isLoaded ? flow.state.ready : ready;
  const address = url.trim();
  const origin = siteOrigin(address);
  const { pending } = flow.state;
  const savedSignIn = origin === undefined ? undefined : flow.state.signIns.find(entry => entry.origin === origin);
  const hasSavedSignIn = savedSignIn !== undefined;
  const blockedReason = !isReady ? NEEDS_KEYS : origin === undefined ? NEEDS_ADDRESS : undefined;

  // The server rejects a signed-in run without the keys or a saved sign-in for the site, so the choice never outlives either.
  useEffect(() => {
    if (flow.isLoaded && signedIn && (!hasSavedSignIn || !isReady)) {
      onSignedInChange(false);
    }
  }, [flow.isLoaded, hasSavedSignIn, isReady, onSignedInChange, signedIn]);

  const onStart = useCallback(() => {
    void flow.start(address);
  }, [address, flow.start]);

  const onSave = useCallback(() => {
    void flow.save().then(wasSaved => {
      if (wasSaved) {
        onSignedInChange(true);
      }
    });
  }, [flow.save, onSignedInChange]);

  const onCancel = useCallback(() => {
    void flow.cancel();
  }, [flow.cancel]);

  const onForget = useCallback((savedOrigin: string) => {
    void flow.forget(savedOrigin);
    onSignedInChange(false);
  }, [flow.forget, onSignedInChange]);

  return (
    <section
      aria-labelledby={PANEL_HEADING_ID}
      aria-describedby={PANEL_DESCRIPTION_ID}
      aria-busy={flow.isBusy}
      className={panel({ layer: "surface", class: "space-y-3 p-3" })}
    >
      <header className="space-y-0.5">
        <h3 id={PANEL_HEADING_ID} className="text-sm font-medium text-ink">Sign in for capture</h3>
        <p id={PANEL_DESCRIPTION_ID} className="text-xs text-ink-2">
          For a page behind a login. A browser opens at Browserbase; you sign in there yourself, including any CAPTCHA or 2FA. Your password never passes through this dashboard or a model. The run then opens the page read-only with that sign-in.
        </p>
      </header>

      {pending !== undefined ? (
        <PendingSignIn pending={pending} isBusy={flow.isBusy} onSave={onSave} onCancel={onCancel} />
      ) : savedSignIn !== undefined && blockedReason === undefined ? (
        <SavedSignIn
          signIn={savedSignIn}
          signedIn={signedIn}
          isBusy={flow.isBusy}
          onSignedInChange={onSignedInChange}
          onSignInAgain={onStart}
          onForget={onForget}
        />
      ) : (
        <StartSignIn blockedReason={blockedReason} isBusy={flow.isBusy} onStart={onStart} />
      )}

      {flow.error !== undefined ? <p role="alert" className="text-xs break-words text-bad">{flow.error}</p> : null}
    </section>
  );
};

/** The site a sign-in is saved for, derived as the server derives it; undefined until the address is a valid public URL. */
const siteOrigin = (address: string): string | undefined => {
  if (address === "" || mimicUrlProblem(address) !== undefined) {
    return undefined;
  }
  return new URL(address).origin;
};

type PendingSignInProps = {
  pending: NonNullable<SiteSignInState["pending"]>;
  isBusy: boolean;
  onSave: () => void;
  onCancel: () => void;
};

/** The live view is only ever a link the user clicks: embedding it would make this page request an outside host. */
const PendingSignIn: FC<PendingSignInProps> = ({ pending, isBusy, onSave, onCancel }) => {
  return (
    <div className="space-y-2">
      <p className="text-sm break-words text-ink">
        A browser is open for {pending.origin}.{" "}
        <a
          href={pending.liveViewUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="font-medium text-accent underline underline-offset-2 hover:text-accent-hover"
        >
          Open the live browser
        </a>
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" intent="secondary" disabled={isBusy} aria-describedby={PENDING_HINT_ID} onClick={onSave}>
          I’m signed in — save
        </Button>
        <Button size="sm" intent="secondary" disabled={isBusy} aria-describedby={PENDING_HINT_ID} onClick={onCancel}>
          Cancel
        </Button>
      </div>
      <p id={PENDING_HINT_ID} className="text-xs text-ink-2">
        Save only after the page you want is showing. Cancel discards the browser and nothing is kept.
      </p>
    </div>
  );
};

type SavedSignInProps = {
  signIn: SiteSignIn;
  signedIn: boolean;
  isBusy: boolean;
  onSignedInChange: (on: boolean) => void;
  onSignInAgain: () => void;
  onForget: (origin: string) => void;
};

const SavedSignIn: FC<SavedSignInProps> = ({ signIn, signedIn, isBusy, onSignedInChange, onSignInAgain, onForget }) => {
  const onCaptureChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    onSignedInChange(event.currentTarget.checked);
  }, [onSignedInChange]);

  const onForgetClick = useCallback(() => {
    onForget(signIn.origin);
  }, [onForget, signIn.origin]);

  return (
    <div className="space-y-2">
      <p className="text-sm break-words text-ink">Signed in to {signIn.origin} · saved {formatDate(signIn.savedAt)}</p>
      <div className="space-y-1">
        <label htmlFor={CAPTURE_ID} className="flex items-center gap-1.5 text-sm font-medium text-ink">
          <input
            id={CAPTURE_ID}
            type="checkbox"
            checked={signedIn}
            onChange={onCaptureChange}
            aria-describedby={CAPTURE_HINT_ID}
            className="size-3.5 shrink-0 accent-accent"
          />
          Capture this page signed in
        </label>
        <p id={CAPTURE_HINT_ID} className="pl-5 text-xs text-ink-2">
          The page’s visible text is saved with the run and sent to your chosen model. Emails and long numbers are masked. Nothing is clicked, typed or submitted.
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" intent="secondary" disabled={isBusy} onClick={onSignInAgain}>Sign in again</Button>
        <Button size="sm" intent="secondary" disabled={isBusy} onClick={onForgetClick}>Forget this sign-in</Button>
      </div>
    </div>
  );
};

type StartSignInProps = {
  /** Why signing in cannot start yet. The button stays visible and disabled with this reason under it. */
  blockedReason: string | undefined;
  isBusy: boolean;
  onStart: () => void;
};

const StartSignIn: FC<StartSignInProps> = ({ blockedReason, isBusy, onStart }) => {
  return (
    <div className="flex flex-col items-start gap-2">
      <Button
        size="sm"
        intent="secondary"
        disabled={blockedReason !== undefined || isBusy}
        aria-describedby={blockedReason === undefined ? undefined : BLOCKED_REASON_ID}
        onClick={onStart}
      >
        Open sign-in browser
      </Button>
      {blockedReason !== undefined ? <p id={BLOCKED_REASON_ID} className={WAIT_NOTE}>{blockedReason}</p> : null}
    </div>
  );
};
