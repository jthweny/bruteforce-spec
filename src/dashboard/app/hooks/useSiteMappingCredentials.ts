import { useCallback, useRef, useState } from "react";
import type {
  BrokerKeyUpdate,
  CredentialValueUpdate,
  SiteMappingCredentialUpdateRequest,
  SiteMappingCredentialUpdateResponse,
  SiteMappingSecretsStatus,
} from "../../api.ts";
import { postJson } from "../lib/http.ts";
import { siteMappingCredentialUpdateResponseSchema } from "../lib/schema.ts";

const EMPTY_SITE_MAPPING_STATUS = {
  browserbase: { apiKeyConfigured: false, projectIdConfigured: false, ready: false },
  brokerVault: { keyConfigured: false },
} satisfies SiteMappingSecretsStatus;

const SAVE_ERROR = "Credentials could not be saved. Check the values and try again.";

const credentialValueUpdate = (value: string, shouldClear: boolean): CredentialValueUpdate | undefined => {
  if (value !== "") {
    return { action: "set", value };
  }
  if (shouldClear) {
    return { action: "clear" };
  }
  return undefined;
};

const brokerKeyUpdate = (value: string, shouldGenerate: boolean, shouldClear: boolean): BrokerKeyUpdate | undefined => {
  if (value !== "") {
    return { action: "set", value };
  }
  if (shouldGenerate) {
    return { action: "generate" };
  }
  if (shouldClear) {
    return { action: "clear" };
  }
  return undefined;
};

export type SiteMappingCredentials = {
  status: SiteMappingSecretsStatus;
  browserbaseApiKey: string;
  browserbaseProjectId: string;
  brokerVaultKey: string;
  isBrowserbaseApiKeyRemovalSelected: boolean;
  isBrowserbaseProjectIdRemovalSelected: boolean;
  isBrokerVaultKeyRemovalSelected: boolean;
  isBrokerVaultKeyGenerationSelected: boolean;
  hasChanges: boolean;
  isSaving: boolean;
  error: string | undefined;
  isSaved: boolean;
  updateBrowserbaseApiKey: (value: string) => void;
  updateBrowserbaseProjectId: (value: string) => void;
  updateBrokerVaultKey: (value: string) => void;
  selectBrowserbaseApiKeyRemoval: (selected: boolean) => void;
  selectBrowserbaseProjectIdRemoval: (selected: boolean) => void;
  selectBrokerVaultKeyRemoval: (selected: boolean) => void;
  selectBrokerVaultKeyGeneration: (selected: boolean) => void;
  saveCredentials: () => Promise<void>;
};

export const useSiteMappingCredentials = (initialStatus: SiteMappingSecretsStatus | undefined): SiteMappingCredentials => {
  const [status, setStatus] = useState<SiteMappingSecretsStatus>(() => initialStatus ?? EMPTY_SITE_MAPPING_STATUS);
  const [browserbaseApiKey, setBrowserbaseApiKey] = useState("");
  const [browserbaseProjectId, setBrowserbaseProjectId] = useState("");
  const [brokerVaultKey, setBrokerVaultKey] = useState("");
  const [isBrowserbaseApiKeyRemovalSelected, setBrowserbaseApiKeyRemovalSelected] = useState(false);
  const [isBrowserbaseProjectIdRemovalSelected, setBrowserbaseProjectIdRemovalSelected] = useState(false);
  const [isBrokerVaultKeyRemovalSelected, setBrokerVaultKeyRemovalSelected] = useState(false);
  const [isBrokerVaultKeyGenerationSelected, setBrokerVaultKeyGenerationSelected] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [isSaved, setIsSaved] = useState(false);
  const isSavingRef = useRef(false);

  const clearFeedback = useCallback(() => {
    setError(undefined);
    setIsSaved(false);
  }, []);

  const clearDraft = useCallback(() => {
    setBrowserbaseApiKey("");
    setBrowserbaseProjectId("");
    setBrokerVaultKey("");
    setBrowserbaseApiKeyRemovalSelected(false);
    setBrowserbaseProjectIdRemovalSelected(false);
    setBrokerVaultKeyRemovalSelected(false);
    setBrokerVaultKeyGenerationSelected(false);
  }, []);

  const updateBrowserbaseApiKey = useCallback((value: string) => {
    setBrowserbaseApiKey(value);
    if (value !== "") {
      setBrowserbaseApiKeyRemovalSelected(false);
    }
    clearFeedback();
  }, [clearFeedback]);

  const updateBrowserbaseProjectId = useCallback((value: string) => {
    setBrowserbaseProjectId(value);
    if (value !== "") {
      setBrowserbaseProjectIdRemovalSelected(false);
    }
    clearFeedback();
  }, [clearFeedback]);

  const updateBrokerVaultKey = useCallback((value: string) => {
    setBrokerVaultKey(value);
    if (value !== "") {
      setBrokerVaultKeyRemovalSelected(false);
      setBrokerVaultKeyGenerationSelected(false);
    }
    clearFeedback();
  }, [clearFeedback]);

  const selectBrowserbaseApiKeyRemoval = useCallback((selected: boolean) => {
    setBrowserbaseApiKeyRemovalSelected(selected);
    if (selected) {
      setBrowserbaseApiKey("");
    }
    clearFeedback();
  }, [clearFeedback]);

  const selectBrowserbaseProjectIdRemoval = useCallback((selected: boolean) => {
    setBrowserbaseProjectIdRemovalSelected(selected);
    if (selected) {
      setBrowserbaseProjectId("");
    }
    clearFeedback();
  }, [clearFeedback]);

  const selectBrokerVaultKeyRemoval = useCallback((selected: boolean) => {
    setBrokerVaultKeyRemovalSelected(selected);
    if (selected) {
      setBrokerVaultKey("");
      setBrokerVaultKeyGenerationSelected(false);
    }
    clearFeedback();
  }, [clearFeedback]);

  const selectBrokerVaultKeyGeneration = useCallback((selected: boolean) => {
    setBrokerVaultKeyGenerationSelected(selected);
    if (selected) {
      setBrokerVaultKey("");
      setBrokerVaultKeyRemovalSelected(false);
    }
    clearFeedback();
  }, [clearFeedback]);

  const hasChanges = browserbaseApiKey !== ""
    || browserbaseProjectId !== ""
    || brokerVaultKey !== ""
    || isBrowserbaseApiKeyRemovalSelected
    || isBrowserbaseProjectIdRemovalSelected
    || isBrokerVaultKeyRemovalSelected
    || isBrokerVaultKeyGenerationSelected;

  const saveCredentials = useCallback(async (): Promise<void> => {
    if (isSavingRef.current || !hasChanges) {
      return;
    }

    const request: SiteMappingCredentialUpdateRequest = {};
    const apiKeyUpdate = credentialValueUpdate(browserbaseApiKey, isBrowserbaseApiKeyRemovalSelected);
    const projectIdUpdate = credentialValueUpdate(browserbaseProjectId, isBrowserbaseProjectIdRemovalSelected);
    const vaultKeyUpdate = brokerKeyUpdate(
      brokerVaultKey,
      isBrokerVaultKeyGenerationSelected,
      isBrokerVaultKeyRemovalSelected,
    );
    if (apiKeyUpdate !== undefined) {
      request.browserbaseApiKey = apiKeyUpdate;
    }
    if (projectIdUpdate !== undefined) {
      request.browserbaseProjectId = projectIdUpdate;
    }
    if (vaultKeyUpdate !== undefined) {
      request.brokerVaultKey = vaultKeyUpdate;
    }

    isSavingRef.current = true;
    setIsSaving(true);
    setError(undefined);
    setIsSaved(false);
    try {
      const response: SiteMappingCredentialUpdateResponse = await postJson(
        "/api/site-mapping/credentials",
        request,
        siteMappingCredentialUpdateResponseSchema,
      );
      setStatus(response.status);
      clearDraft();
      setIsSaved(true);
    } catch {
      setError(SAVE_ERROR);
    } finally {
      isSavingRef.current = false;
      setIsSaving(false);
    }
  }, [
    browserbaseApiKey,
    browserbaseProjectId,
    brokerVaultKey,
    clearDraft,
    hasChanges,
    isBrowserbaseApiKeyRemovalSelected,
    isBrowserbaseProjectIdRemovalSelected,
    isBrokerVaultKeyGenerationSelected,
    isBrokerVaultKeyRemovalSelected,
  ]);

  return {
    status,
    browserbaseApiKey,
    browserbaseProjectId,
    brokerVaultKey,
    isBrowserbaseApiKeyRemovalSelected,
    isBrowserbaseProjectIdRemovalSelected,
    isBrokerVaultKeyRemovalSelected,
    isBrokerVaultKeyGenerationSelected,
    hasChanges,
    isSaving,
    error,
    isSaved,
    updateBrowserbaseApiKey,
    updateBrowserbaseProjectId,
    updateBrokerVaultKey,
    selectBrowserbaseApiKeyRemoval,
    selectBrowserbaseProjectIdRemoval,
    selectBrokerVaultKeyRemoval,
    selectBrokerVaultKeyGeneration,
    saveCredentials,
  };
};
