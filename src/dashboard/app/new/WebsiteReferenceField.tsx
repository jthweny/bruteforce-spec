import { useCallback, useState, type ChangeEvent, type ClipboardEvent, type FC, type ReactNode } from "react";
import type { NewSpec } from "../hooks/useNewSpec.ts";
import { fieldDomId, fieldLabel } from "../lib/setup.ts";
import { DEFAULT_MIMIC_PAGES, MAX_MIMIC_PAGES } from "../../../mimic-url.ts";
import type { SiteMappingSecretsStatus } from "../../api.ts";
import { input, label } from "../ui/styles.ts";
import { SiteMappingCredentialPanel } from "./SiteMappingCredentialPanel.tsx";
import { SiteSignInPanel } from "./SiteSignInPanel.tsx";

type WebsiteReferenceFieldProps = Pick<NewSpec, "errors" | "setFlag"> & {
  flags: NewSpec["draft"]["flags"];
  cwd: string;
  cloneParent: string | undefined;
  siteMapping?: SiteMappingSecretsStatus;
};

export const WebsiteReferenceField: FC<WebsiteReferenceFieldProps> = ({ cwd, cloneParent, siteMapping, ...fields }) => {
  const [status, setStatus] = useState(siteMapping);
  const { setFlag } = fields;
  const onSignedInChange = useCallback((on: boolean) => {
    setFlag("mimic-signed-in", on ? "true" : "");
  }, [setFlag]);

  return (
    <div className="max-w-2xl space-y-3">
      <ReferenceInput {...fields} name="mimic-url" placeholder="https://example.com/gallery" required={!fields.flags["mimic-guide"]}>
        <p>Enter one public HTTP or HTTPS page without credentials. The run reads it once at start, then gathers evidence with GET requests only: the page’s scripts and any public source maps (to rebuild the original client source), robots.txt, a published API description, linked documentation and up to four public GET endpoints. A page that builds its screens with JavaScript is rendered in Browserbase when its keys are saved below. It follows robots.txt, never submits a form, and keeps names and types, not values. The public URL is optional if you attach a walkthrough below.</p>
      </ReferenceInput>
      <ReferenceInput {...fields} name="mimic-pages" placeholder={String(DEFAULT_MIMIC_PAGES)}>
        <p>How many pages of the site to capture, from 1 to {MAX_MIMIC_PAGES}. Once the run has started it follows the sitemap and same-site links from the page above, obeys robots.txt and skips links that name an action such as delete or log out. A large section such as a blog contributes only some of its pages. Enter 1 to capture only the page above.</p>
      </ReferenceInput>
      <ReferenceInput {...fields} name="mimic-guide" placeholder="notes/signed-in.md">
        <p>Enter the path to a .md or .txt file relative to this project, not its contents. Sign in yourself and describe the role, screen, action and result. For example: Editor → Drafts → Publish → status changes to Published. The backend is rebuilt from this, so also note what each action saves, who may do it and which errors appear.</p>
        <p>For a documented API, describe the request and response fields with fake data. Leave out passwords, live keys, cookies, headers, raw traffic and personal information. The walkthrough is saved with the run and sent to your chosen model.</p>
        <p>With a walkthrough, planning agents do not search the web or fetch pages. Leave the public URL blank for an offline reference: the run makes no requests to the site.</p>
      </ReferenceInput>
      <SiteMappingCredentialPanel initialStatus={siteMapping} onStatusChange={setStatus} />
      <SiteSignInPanel
        url={fields.flags["mimic-url"] ?? ""}
        ready={status?.browserbase.ready === true}
        signedIn={fields.flags["mimic-signed-in"] === "true"}
        onSignedInChange={onSignedInChange}
      />
      <p className="text-xs text-ink-2">
        <span className="font-medium text-ink">Build destination: </span>
        {cloneParent !== undefined ? (
          <>a local clone of <code className="break-all">{cwd}</code> in the <code>clones</code> folder under <code className="break-all">{cloneParent}</code>.</>
        ) : (
          <>the current project at <code className="break-all">{cwd}</code>. To use a copy, choose “Work in a git clone sandbox” under Repeat.</>
        )}{" "}
        You approve changes before the build.
      </p>
    </div>
  );
};


type ReferenceInputProps = Pick<WebsiteReferenceFieldProps, "errors" | "flags" | "setFlag"> & {
  name: "mimic-url" | "mimic-guide" | "mimic-pages";
  placeholder: string;
  required?: boolean;
  children: ReactNode;
};

const ReferenceInput: FC<ReferenceInputProps> = ({ name, flags, errors, setFlag, placeholder, required, children }) => {
  const id = fieldDomId(name);
  const error = errors[name];
  const onChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    setFlag(name, event.currentTarget.value);
  }, [name, setFlag]);
  const onGuidePaste = useCallback((event: ClipboardEvent<HTMLInputElement>) => {
    const text = event.clipboardData.getData("text/plain");
    // A single-line input strips newlines before onChange, potentially turning pasted notes into a valid path.
    if (/[\r\n]/.test(text)) {
      event.preventDefault();
      setFlag(name, text);
    }
  }, [name, setFlag]);

  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className={label()}>{fieldLabel(name)}</label>
      <input
        id={id}
        type={name === "mimic-url" ? "url" : "text"}
        inputMode={name === "mimic-pages" ? "numeric" : undefined}
        required={required}
        value={flags[name] ?? ""}
        onChange={onChange}
        onPaste={name === "mimic-guide" ? onGuidePaste : undefined}
        placeholder={placeholder}
        autoCapitalize="none"
        autoComplete="off"
        spellCheck={false}
        aria-invalid={error !== undefined}
        aria-describedby={error ? `${id}-hint ${id}-error` : `${id}-hint`}
        className={input({ mono: true, invalid: error !== undefined, class: "block" })}
      />
      <div id={`${id}-hint`} className="space-y-1 text-xs text-ink-2">{children}</div>
      {error ? <p id={`${id}-error`} className="text-sm text-bad">{error}</p> : null}
    </div>
  );
};
