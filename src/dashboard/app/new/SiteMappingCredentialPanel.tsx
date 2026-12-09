import { useCallback, useEffect, type ChangeEvent, type FC } from "react";
import type { SiteMappingSecretsStatus } from "../../api.ts";
import { useSiteMappingCredentials } from "../hooks/useSiteMappingCredentials.ts";
import { Button } from "../ui/Button.tsx";
import { input, label, panel } from "../ui/styles.ts";

const PANEL_HEADING_ID = "site-mapping-credentials-heading";
const PANEL_DESCRIPTION_ID = "site-mapping-credentials-description";
const PANEL_ERROR_ID = "site-mapping-credentials-error";
const PANEL_SAVED_ID = "site-mapping-credentials-saved";
const API_KEY_ID = "site-mapping-browserbase-api-key";
const PROJECT_ID = "site-mapping-browserbase-project-id";
const VAULT_KEY_ID = "site-mapping-broker-vault-key";
const GENERATE_VAULT_KEY_ID = "site-mapping-generate-broker-vault-key";
const CONFIGURED_PLACEHOLDER = "Configured — enter a replacement";

const inputDescription = (hintId: string, feedbackId: string | undefined): string => {
  return feedbackId === undefined ? hintId : `${hintId} ${feedbackId}`;
};

type CredentialStatusProps = {
  isConfigured: boolean;
};

const CredentialStatus: FC<CredentialStatusProps> = ({ isConfigured }) => {
  return (
    <span className={isConfigured ? "text-xs font-medium text-ink-2" : "text-xs font-medium text-wait"}>
      {isConfigured ? "Configured" : "Not configured"}
    </span>
  );
};

type SiteMappingCredentialPanelProps = {
  initialStatus: SiteMappingSecretsStatus | undefined;
  /** Receives the credential status when the panel mounts and after each save. */
  onStatusChange?: (status: SiteMappingSecretsStatus) => void;
};

export const SiteMappingCredentialPanel: FC<SiteMappingCredentialPanelProps> = ({ initialStatus, onStatusChange }) => {
  const credentials = useSiteMappingCredentials(initialStatus);
  const apiKeyConfigured = credentials.status.browserbase.apiKeyConfigured;
  const projectIdConfigured = credentials.status.browserbase.projectIdConfigured;
  const vaultKeyConfigured = credentials.status.brokerVault.keyConfigured;
  const feedbackId = credentials.error !== undefined
    ? PANEL_ERROR_ID
    : credentials.isSaved
      ? PANEL_SAVED_ID
      : undefined;

  useEffect(() => {
    onStatusChange?.(credentials.status);
  }, [credentials.status, onStatusChange]);

  const onApiKeyChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    credentials.updateBrowserbaseApiKey(event.currentTarget.value);
  }, [credentials.updateBrowserbaseApiKey]);

  const onProjectIdChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    credentials.updateBrowserbaseProjectId(event.currentTarget.value);
  }, [credentials.updateBrowserbaseProjectId]);

  const onVaultKeyChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    credentials.updateBrokerVaultKey(event.currentTarget.value);
  }, [credentials.updateBrokerVaultKey]);

  const onApiKeyRemovalChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    credentials.selectBrowserbaseApiKeyRemoval(event.currentTarget.checked);
  }, [credentials.selectBrowserbaseApiKeyRemoval]);

  const onProjectIdRemovalChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    credentials.selectBrowserbaseProjectIdRemoval(event.currentTarget.checked);
  }, [credentials.selectBrowserbaseProjectIdRemoval]);

  const onVaultKeyRemovalChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    credentials.selectBrokerVaultKeyRemoval(event.currentTarget.checked);
  }, [credentials.selectBrokerVaultKeyRemoval]);

  const onVaultKeyGenerationChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    credentials.selectBrokerVaultKeyGeneration(event.currentTarget.checked);
  }, [credentials.selectBrokerVaultKeyGeneration]);

  const onSave = useCallback(() => {
    void credentials.saveCredentials();
  }, [credentials.saveCredentials]);

  return (
    <section
      aria-labelledby={PANEL_HEADING_ID}
      aria-describedby={feedbackId === undefined ? PANEL_DESCRIPTION_ID : `${PANEL_DESCRIPTION_ID} ${feedbackId}`}
      aria-busy={credentials.isSaving}
      className={panel({ layer: "surface", class: "space-y-3 p-3" })}
    >
      <header className="space-y-0.5">
        <h3 id={PANEL_HEADING_ID} className="text-sm font-medium text-ink">Site-mapping credentials</h3>
        <p id={PANEL_DESCRIPTION_ID} className="text-xs text-ink-2">
          Add or replace write-only values for authenticated capture. They are saved once for every project on this computer, in <code>~/.bruteforce-spec/site-mapping/credentials.env</code>, and are never shown in the dashboard.
        </p>
      </header>

      <div className="divide-y divide-line">
        <div className="space-y-1.5 pb-3">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <label htmlFor={API_KEY_ID} className={label()}>Browserbase API key</label>
            <CredentialStatus isConfigured={apiKeyConfigured} />
          </div>
          <input
            id={API_KEY_ID}
            type="password"
            value={credentials.browserbaseApiKey}
            onChange={onApiKeyChange}
            placeholder={apiKeyConfigured ? CONFIGURED_PLACEHOLDER : "Enter API key"}
            autoCapitalize="none"
            autoComplete="new-password"
            spellCheck={false}
            disabled={credentials.isSaving}
            aria-describedby={inputDescription(`${API_KEY_ID}-hint`, feedbackId)}
            className={input({ mono: true })}
          />
          <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1">
            <p id={`${API_KEY_ID}-hint`} className="text-xs text-ink-3">
              Used with the project ID when Browserbase opens an authenticated capture.
            </p>
            <label className="flex items-center gap-1.5 text-xs text-ink-2">
              <input
                type="checkbox"
                checked={credentials.isBrowserbaseApiKeyRemovalSelected}
                onChange={onApiKeyRemovalChange}
                disabled={credentials.isSaving || !apiKeyConfigured}
                className="size-3.5 shrink-0 accent-accent"
              />
              Remove saved API key
            </label>
          </div>
        </div>

        <div className="space-y-1.5 py-3">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <label htmlFor={PROJECT_ID} className={label()}>Browserbase project ID</label>
            <CredentialStatus isConfigured={projectIdConfigured} />
          </div>
          <input
            id={PROJECT_ID}
            type="text"
            value={credentials.browserbaseProjectId}
            onChange={onProjectIdChange}
            placeholder={projectIdConfigured ? CONFIGURED_PLACEHOLDER : "Enter project ID"}
            autoCapitalize="none"
            autoComplete="off"
            spellCheck={false}
            disabled={credentials.isSaving}
            aria-describedby={inputDescription(`${PROJECT_ID}-hint`, feedbackId)}
            className={input({ mono: true })}
          />
          <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1">
            <p id={`${PROJECT_ID}-hint`} className="text-xs text-ink-3">
              Identifies the Browserbase project used for capture sessions.
            </p>
            <label className="flex items-center gap-1.5 text-xs text-ink-2">
              <input
                type="checkbox"
                checked={credentials.isBrowserbaseProjectIdRemovalSelected}
                onChange={onProjectIdRemovalChange}
                disabled={credentials.isSaving || !projectIdConfigured}
                className="size-3.5 shrink-0 accent-accent"
              />
              Remove saved project ID
            </label>
          </div>
        </div>

        <div className="space-y-1.5 pt-3">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <label htmlFor={VAULT_KEY_ID} className={label()}>Broker vault key</label>
            <CredentialStatus isConfigured={vaultKeyConfigured} />
          </div>
          <input
            id={VAULT_KEY_ID}
            type="password"
            value={credentials.brokerVaultKey}
            onChange={onVaultKeyChange}
            placeholder={vaultKeyConfigured ? CONFIGURED_PLACEHOLDER : "Enter vault key"}
            autoCapitalize="none"
            autoComplete="new-password"
            spellCheck={false}
            disabled={credentials.isSaving}
            aria-describedby={inputDescription(`${VAULT_KEY_ID}-hint`, feedbackId)}
            className={input({ mono: true })}
          />
          <p id={`${VAULT_KEY_ID}-hint`} className="text-xs text-ink-3">
            Encrypts credentials held by the local broker vault.
          </p>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <label htmlFor={GENERATE_VAULT_KEY_ID} className="flex items-center gap-1.5 text-xs text-ink-2">
              <input
                id={GENERATE_VAULT_KEY_ID}
                type="checkbox"
                checked={credentials.isBrokerVaultKeyGenerationSelected}
                onChange={onVaultKeyGenerationChange}
                disabled={credentials.isSaving}
                aria-describedby={`${GENERATE_VAULT_KEY_ID}-hint`}
                className="size-3.5 shrink-0 accent-accent"
              />
              Generate a new key on the server
            </label>
            <label className="flex items-center gap-1.5 text-xs text-ink-2">
              <input
                type="checkbox"
                checked={credentials.isBrokerVaultKeyRemovalSelected}
                onChange={onVaultKeyRemovalChange}
                disabled={credentials.isSaving || !vaultKeyConfigured}
                className="size-3.5 shrink-0 accent-accent"
              />
              Remove saved vault key
            </label>
          </div>
          <p id={`${GENERATE_VAULT_KEY_ID}-hint`} className="text-xs text-ink-3">
            The generated key never reaches this browser.
          </p>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-2">
        <div className="min-h-5 text-xs text-ink-2" aria-live="polite">
          {credentials.error !== undefined ? (
            <p id={PANEL_ERROR_ID} role="alert" className="text-bad">{credentials.error}</p>
          ) : credentials.isSaved ? (
            <p id={PANEL_SAVED_ID} role="status">Credential settings saved.</p>
          ) : (
            <p>Only changed credentials are sent.</p>
          )}
        </div>
        <Button
          size="sm"
          intent="secondary"
          disabled={!credentials.hasChanges || credentials.isSaving}
          aria-describedby={feedbackId === undefined ? PANEL_DESCRIPTION_ID : `${PANEL_DESCRIPTION_ID} ${feedbackId}`}
          onClick={onSave}
        >
          {credentials.isSaving ? "Saving…" : "Save credentials"}
        </Button>
      </div>
    </section>
  );
};
