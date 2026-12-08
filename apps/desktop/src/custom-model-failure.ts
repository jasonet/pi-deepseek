import { isCustomModelProviderId } from "@pi-gui/session-driver/runtime-types";

export function isUnavailableCustomModel(providerId: string | undefined, error: string): boolean {
  if (!isCustomModelProviderId(providerId)) return false;
  return /\bmodel[_ -]not[_ -]found\b|\b(?:unknown|unsupported|invalid) model\b|\b(?:unknown provider|no provider|no (?:available )?auth(?:entication| info)?) for model\b|\bmodel\b[^\r\n]{0,150}\b(?:does not exist|not (?:found|supported|available)|unavailable)\b/i.test(error);
}
