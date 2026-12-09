import { useCallback, useEffect, useState } from "react";
import {
  Alert,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  View,
} from "react-native";
import { LinearGradient } from "expo-linear-gradient";
import { SafeAreaView } from "react-native-safe-area-context";
import { useRouter } from "expo-router";
import type { ReactNode } from "react";
import { useNativeAuth } from "../contexts/NativeAuthProvider";
import { NATIVE_THEME_COLORS, useNativeTheme } from "../contexts/NativeThemeProvider";
import {
  DEFAULT_NATIVE_NOTIFICATION_PREFERENCES,
  fetchNativeNotificationPreferences,
  saveNativeNotificationPreferences,
  type NativeNotificationPreferenceKey,
  type NativeNotificationPreferences,
} from "../lib/nativeNotificationPreferences";
import { reportNativeError } from "../lib/nativeErrorPresentation";
import { requireNativeConnectionForAction } from "../lib/networkStatus";

const GROUPS: Array<{
  title: string;
  rows: Array<{
    key: NativeNotificationPreferenceKey;
    title: string;
  }>;
}> = [
  {
    title: "Messages & calls",
    rows: [
      { key: "messages", title: "Messages" },
      { key: "incomingCalls", title: "Incoming calls" },
      { key: "missedCalls", title: "Missed calls" },
      { key: "callsInProgress", title: "Calls in progress" },
      { key: "outgoingCalls", title: "Outgoing calls" },
    ],
  },
  {
    title: "Social",
    rows: [
      { key: "postLikes", title: "Post likes" },
      { key: "postComments", title: "Post comments" },
      { key: "newFollowers", title: "New followers" },
    ],
  },
  {
    title: "Service",
    rows: [
      { key: "serviceUpdates", title: "Service updates" },
    ],
  },
];

export default function NativeNotificationPreferencesScreen() {
  const router = useRouter();
  const { session } = useNativeAuth();
  const { theme } = useNativeTheme();
  const colors = NATIVE_THEME_COLORS[theme];
  const userId = session?.user.id;
  const [preferences, setPreferences] = useState<NativeNotificationPreferences>(
    DEFAULT_NATIVE_NOTIFICATION_PREFERENCES,
  );
  const [preferencesLoaded, setPreferencesLoaded] = useState(false);
  const [savingKey, setSavingKey] = useState<NativeNotificationPreferenceKey | null>(null);

  const loadPreferences = useCallback(async () => {
    if (!userId) {
      setPreferencesLoaded(false);
      Alert.alert("Sign in required", "Sign in to manage notification preferences.");
      return;
    }

    setPreferencesLoaded(false);
    try {
      setPreferences(await fetchNativeNotificationPreferences(userId));
      setPreferencesLoaded(true);
    } catch (cause) {
      reportNativeError(cause);
      Alert.alert("Couldn't load preferences", "Please try again later.");
    }
  }, [userId]);

  useEffect(() => {
    void loadPreferences();
  }, [loadPreferences]);

  const togglePreference = async (key: NativeNotificationPreferenceKey, enabled: boolean) => {
    if (!userId || !preferencesLoaded || savingKey) return;
    setSavingKey(key);

    try {
      if (!await requireNativeConnectionForAction()) return;
      const previous = preferences;
      const next = { ...previous, [key]: enabled };
      setPreferences(next);
      try {
        await saveNativeNotificationPreferences(userId, next);
      } catch (cause) {
        setPreferences(previous);
        throw cause;
      }
    } catch (cause) {
      reportNativeError(cause);
      Alert.alert("Couldn't save preferences", "Please try again.");
    } finally {
      setSavingKey(null);
    }
  };

  const section = (title: string, children: ReactNode) => (
    <View key={title} style={[styles.section, { borderColor: colors.border, backgroundColor: colors.surface }]}>
      <Text style={[styles.sectionTitle, { color: colors.text }]}>{title}</Text>
      <View style={styles.sectionContent}>{children}</View>
    </View>
  );

  return (
    <LinearGradient colors={colors.background} style={styles.root}>
      <SafeAreaView edges={["top", "bottom"]} style={styles.safeArea}>
        <View style={[styles.header, { borderBottomColor: colors.border, backgroundColor: colors.surface }]}>
          <Pressable
            accessibilityLabel="Go back"
            accessibilityRole="button"
            onPress={() => router.back()}
            style={[styles.backButton, { borderColor: colors.border, backgroundColor: colors.control }]}
          >
            <Text style={[styles.backText, { color: colors.text }]}>‹</Text>
          </Pressable>
          <View style={styles.headerCopy}>
            <Text style={[styles.headerOverline, { color: colors.muted }]}>SETTINGS</Text>
            <Text style={[styles.headerTitle, { color: colors.text }]}>Notifications</Text>
          </View>
          <View style={styles.headerSpacer} />
        </View>

        <ScrollView contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
          {GROUPS.map((group) => section(group.title, (
            <View key={group.title} style={styles.preferenceList}>
              {group.rows.map(({ key, title }) => (
                <View key={key} style={[styles.preferenceRow, { borderColor: colors.border, backgroundColor: colors.raised }]}>
                  <Text style={[styles.rowTitle, { color: colors.text }]}>{title}</Text>
                  <Switch
                    accessibilityLabel={title}
                    accessibilityRole="switch"
                    accessibilityState={{ checked: preferences[key], disabled: !preferencesLoaded || savingKey !== null }}
                    disabled={!preferencesLoaded || savingKey !== null}
                    onValueChange={(enabled) => void togglePreference(key, enabled)}
                    trackColor={{ false: colors.control, true: colors.accent }}
                    thumbColor={theme === "dark" ? "#ffffff" : colors.surface}
                    value={preferences[key]}
                  />
                </View>
              ))}
            </View>
          )))}
        </ScrollView>
      </SafeAreaView>
    </LinearGradient>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  safeArea: { flex: 1 },
  header: { minHeight: 68, flexDirection: "row", alignItems: "center", paddingHorizontal: 14, borderBottomWidth: 1 },
  backButton: { width: 42, height: 42, alignItems: "center", justifyContent: "center", borderWidth: 1, borderRadius: 15 },
  backText: { fontSize: 34, lineHeight: 38 },
  headerCopy: { flex: 1, alignItems: "center" },
  headerOverline: { fontSize: 9, fontWeight: "800", letterSpacing: 2 },
  headerTitle: { fontSize: 18, fontWeight: "900" },
  headerSpacer: { width: 42 },
  content: { gap: 14, padding: 14, paddingTop: 16, paddingBottom: 30 },
  section: { padding: 16, borderWidth: 1, borderRadius: 24 },
  sectionTitle: { marginTop: 4, fontSize: 18, fontWeight: "900" },
  sectionContent: { gap: 8, marginTop: 12 },
  preferenceList: { gap: 7 },
  preferenceRow: { minHeight: 56, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12, paddingHorizontal: 12, paddingVertical: 8, borderWidth: 1, borderRadius: 17 },
  rowTitle: { fontSize: 14, fontWeight: "800" },
});
