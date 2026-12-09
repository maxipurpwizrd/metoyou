import AsyncStorage from "@react-native-async-storage/async-storage";
import { DEFAULT_LANGUAGE, normalizeLanguage, type AppLanguage } from "../../lib/i18n";

export const NATIVE_DEVICE_LANGUAGE_KEY = "metoyou-language";
export const NATIVE_THEME_LEGACY_KEY = "metoyou-native-theme";

export function nativeThemePreferenceKey(userId: string) {
  return `metoyou-native-theme:${userId}`;
}

export function readNativeDevicePreference(key: string) {
  return AsyncStorage.getItem(key);
}

export function writeNativeDevicePreference(key: string, value: string) {
  return AsyncStorage.setItem(key, value);
}

export function removeNativeDevicePreference(key: string) {
  return AsyncStorage.removeItem(key);
}

export async function readNativeDeviceLanguage(fallback: string = DEFAULT_LANGUAGE): Promise<AppLanguage> {
  return normalizeLanguage((await readNativeDevicePreference(NATIVE_DEVICE_LANGUAGE_KEY)) ?? fallback);
}

export function writeNativeDeviceLanguage(language: AppLanguage) {
  return writeNativeDevicePreference(NATIVE_DEVICE_LANGUAGE_KEY, normalizeLanguage(language));
}
