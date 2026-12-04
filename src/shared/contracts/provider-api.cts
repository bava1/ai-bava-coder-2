import type { ProviderId } from '../types/provider.cjs';
import type { DesktopState } from './desktop-api.cjs';

/** Provider keys, connections, health and mutations exchanged over IPC. */
export interface NvidiaKeyStatus {
  saved: boolean;
  availability: 'available' | 'unavailable' | 'unreadable';
}

export interface NvidiaKeyResult {
  status: NvidiaKeyStatus;
  error?: string;
  state?: DesktopState;
}

export interface ProviderModelEntry {
  id: string;
  provider: ProviderId;
  label: string;
  free: boolean;
  tools: boolean;
  vision: boolean;
  contextLength?: number;
}

export type ProviderConnectionStatus = {
  checkedAt: number;
  total: number;
  freeCount: number;
  toolCount: number;
} | null;

export type ProviderHealthState = 'idle' | 'checking' | 'connected' | 'error';

export interface ProviderHealth {
  status: ProviderHealthState;
  checkedAt?: number;
  error?: string;
}

export interface ProviderSummary {
  id: ProviderId;
  name: string;
  baseUrl: string;
  builtin: boolean;
  presetId?: string;
}

export interface ProviderPresetInfo {
  id: string;
  name: string;
  baseUrl: string;
  placeholder: string;
}

export interface AddProviderInput {
  presetId?: string;
  name: string;
  baseUrl?: string;
}

export interface ProviderMutationResult {
  ok: boolean;
  provider?: ProviderSummary;
  error?: string;
  state?: DesktopState;
}

export interface ProviderTestResult {
  ok: boolean;
  status?: ProviderConnectionStatus;
  error?: string;
  state?: DesktopState;
}

export interface ProviderLimitsDetail {
  label: string;
  value: string;
}

export interface ProviderLimitsResult {
  ok: boolean;
  supported: boolean;
  providerId: ProviderId;
  providerName: string;
  checkedAt?: number;
  summary?: string;
  details?: ProviderLimitsDetail[];
  error?: string;
}
