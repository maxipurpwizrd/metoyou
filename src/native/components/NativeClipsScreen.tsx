import type { ListViewToken } from "@react-native/virtualized-lists";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Pressable,
  RefreshControl,
  Share,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from "react-native";
import { File, Paths } from "expo-file-system";
import * as MediaLibrary from "expo-media-library/legacy";
import { LinearGradient } from "expo-linear-gradient";
import { BlurTargetView } from "expo-blur";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import { useIsFocused, useLocalSearchParams, useRouter } from "expo-router";
import { useNativeAuth } from "../contexts/NativeAuthProvider";
import { useNativeEntitlement } from "../contexts/NativeEntitlementProvider";
import { useNativeMusic } from "../contexts/NativeMusicProvider";
import { NATIVE_THEME_COLORS, useNativeTheme } from "../contexts/NativeThemeProvider";
import {
  cancelNativeClipUpload,
  dismissNativeClipUpload,
  getNativeClipUploadJobs,
  getNativeClipUploadManagerError,
  retryNativeClipUpload,
  subscribeNativeClipUploadJobs,
  type NativeClipUploadJob,
} from "../lib/clipUploadManager";
import {
  fetchNativeClipById,
  fetchNativeClipsPage,
  hydrateNativeClipLikes,
  NATIVE_CLIPS_PAGE_SIZE,
  repostNativeClip,
  type NativeClip,
} from "../lib/clips";
import {
  blockNativeUser,
  deleteNativePost,
  reportNativePost,
  toggleNativePostLike,
} from "../lib/posts";
import { clipShareUrl } from "../lib/deepLinks";
import { getNativeErrorMessage, getNativeErrorPresentation, reportNativeError } from "../lib/nativeErrorPresentation";
import NativeBlurBackdrop, { NativeBlurTargetContext, type NativeBlurTargetRef } from "./NativeBlurBackdrop";
import NativeClipCard from "./NativeClipCard";
import NativeCommentsSheet from "./NativeCommentsSheet";
import NativeClipShareButton from "./NativeClipShareButton";
import NativeConfirmDialog from "./NativeConfirmDialog";
import { NativeVerticalMediaSkeleton } from "./NativeScreenSkeletons";
import NativeSurfaceDock, { NATIVE_SURFACE_DOCK_HEIGHT, useNativeSurfaceDockVisibility } from "./NativeSurfaceDock";
import NativeErrorNotice from "./NativeErrorNotice";

const REPORT_REASONS = [
  "Bullying or abuse",
  "Adult Content",
  "Fraud or Scam",
  "I don't just wanna see this",
] as const;

type Confirmation = { type: "delete" | "block"; clip: NativeClip } | null;

export default function NativeClipsScreen() {
  const router = useRouter();
  const isFocused = useIsFocused();
  const blurTargetRef = useRef<NativeBlurTargetRef>(null);
  const { session } = useNativeAuth();
  const { entitlement, refresh: refreshEntitlement } = useNativeEntitlement();
  const music = useNativeMusic();
  const { theme } = useNativeTheme();
  const colors = NATIVE_THEME_COLORS[theme];
  const darkTheme = theme === "dark";
  const userId = session?.user.id;
  const params = useLocalSearchParams<{ postId?: string | string[]; showComments?: string | string[] }>();
  const requestedPostId = Array.isArray(params.postId) ? params.postId[0] : params.postId;
  const requestedShowComments =
    (Array.isArray(params.showComments) ? params.showComments[0] : params.showComments) === "1";
  const insets = useSafeAreaInsets();
  const window = useWindowDimensions();
  const listRef = useRef<FlatList<NativeClip>>(null);
  const requestGeneration = useRef(0);
  const loadingMoreRef = useRef(false);
  const hasMoreRef = useRef(true);
  const likingClipIds = useRef(new Set<string>());
  const viewabilityConfig = useRef({ itemVisiblePercentThreshold: 75 }).current;
  const [pageHeight, setPageHeight] = useState(
    Math.max(1, window.height - insets.top - insets.bottom - NATIVE_SURFACE_DOCK_HEIGHT),
  );
  const [clips, setClips] = useState<NativeClip[]>([]);
  const [activeClipId, setActiveClipId] = useState<string | null>(null);
  const [initialLoading, setInitialLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(true);
  const [feedError, setFeedError] = useState<unknown | null>(null);
  const [feedErrorOperation, setFeedErrorOperation] = useState<"first" | "more" | "focused" | null>(null);
  const [focusedRetryCount, setFocusedRetryCount] = useState(0);
  const isVibesPro = entitlement.status === "vibesPro";
  const [commentsClipId, setCommentsClipId] = useState<string | null>(
    () => requestedPostId && requestedShowComments ? requestedPostId : null,
  );
  const [menuClip, setMenuClip] = useState<NativeClip | null>(null);
  const [reportClip, setReportClip] = useState<NativeClip | null>(null);
  const [confirmation, setConfirmation] = useState<Confirmation>(null);
  const [reportBusy, setReportBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [blockedAuthorIds, setBlockedAuthorIds] = useState<Set<string>>(() => new Set());
  const [uploadJobs, setUploadJobs] = useState<NativeClipUploadJob[]>(getNativeClipUploadJobs);
  const [uploadManagerError, setUploadManagerError] = useState<string | null>(
    getNativeClipUploadManagerError,
  );
  const completedJobIds = useRef(new Set<string>());
  const { visible: dockVisible, onScroll: handleDockScroll } = useNativeSurfaceDockVisibility();

  const loadFirstPage = useCallback(async (refresh = false) => {
    if (!userId || !isVibesPro || requestedPostId) return;
    const generation = ++requestGeneration.current;
    loadingMoreRef.current = false;
    hasMoreRef.current = true;
    setHasMore(true);
    setLoadingMore(false);
    setFeedError(null);
    setFeedErrorOperation(null);
    setInitialLoading(!refresh);
    setRefreshing(refresh);
    try {
      const rows = await fetchNativeClipsPage();
      if (requestGeneration.current !== generation) return;
      const hydrated = await hydrateNativeClipLikes(rows, userId);
      if (requestGeneration.current !== generation) return;
      setClips(hydrated);
      setActiveClipId(hydrated[0]?.id ?? null);
      const nextHasMore = rows.length === NATIVE_CLIPS_PAGE_SIZE;
      hasMoreRef.current = nextHasMore;
      setHasMore(nextHasMore);
    } catch (cause) {
      if (requestGeneration.current === generation) {
        reportNativeError(cause);
        setFeedError(cause);
        setFeedErrorOperation("first");
      }
    } finally {
      if (requestGeneration.current === generation) {
        setInitialLoading(false);
        setRefreshing(false);
      }
    }
  }, [isVibesPro, requestedPostId, userId]);

  useEffect(() => {
    const refreshJobs = () => {
      const currentJobs = getNativeClipUploadJobs();
      setUploadJobs(currentJobs);
      setUploadManagerError(getNativeClipUploadManagerError());
      for (const job of currentJobs) {
        if (job.status !== "completed" || completedJobIds.current.has(job.id)) continue;
        completedJobIds.current.add(job.id);
        void loadFirstPage(true);
      }
    };
    const unsubscribe = subscribeNativeClipUploadJobs(refreshJobs);
    refreshJobs();
    return unsubscribe;
  }, [loadFirstPage]);

  useEffect(() => {
    if (isVibesPro && !requestedPostId) void loadFirstPage();
    else if (!requestedPostId) {
      setClips([]);
      setInitialLoading(false);
    }
    return () => {
      requestGeneration.current += 1;
    };
  }, [isVibesPro, loadFirstPage, requestedPostId]);

  useEffect(() => {
    if (isFocused) {
      music.pause();
    }
  }, [isFocused, music]);

  useEffect(() => {
    if (!requestedPostId || !userId) return;
    let active = true;
    setInitialLoading(true);
    setFeedError(null);
    void (async () => {
      try {
        const clip = await fetchNativeClipById(requestedPostId);
        if (!clip) throw new Error("Unable to find this Clip.");
        const [hydrated] = await hydrateNativeClipLikes([clip], userId);
        if (!active) return;
        setClips([hydrated ?? clip]);
        setActiveClipId(clip.id);
        if (requestedShowComments) setCommentsClipId(clip.id);
      } catch (cause) {
        if (active) {
          reportNativeError(cause);
          setFeedError(cause);
          setFeedErrorOperation("focused");
        }
      } finally {
        if (active) setInitialLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [focusedRetryCount, requestedPostId, requestedShowComments, userId]);

  const loadMore = useCallback(async () => {
    if (!userId || !hasMoreRef.current || loadingMoreRef.current || clips.length === 0) return;
    const generation = requestGeneration.current;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    setFeedError(null);
    setFeedErrorOperation(null);
    try {
      const rows = await fetchNativeClipsPage(clips[clips.length - 1].created_at);
      if (requestGeneration.current !== generation) return;
      const hydrated = await hydrateNativeClipLikes(rows, userId);
      if (requestGeneration.current !== generation) return;
      setClips((current) => {
        const seen = new Set(current.map((clip) => clip.id));
        return [...current, ...hydrated.filter((clip) => !seen.has(clip.id))];
      });
      const nextHasMore = rows.length === NATIVE_CLIPS_PAGE_SIZE;
      hasMoreRef.current = nextHasMore;
      setHasMore(nextHasMore);
    } catch (cause) {
      reportNativeError(cause);
      setFeedError(cause);
      setFeedErrorOperation("more");
    } finally {
      if (requestGeneration.current === generation) {
        loadingMoreRef.current = false;
        setLoadingMore(false);
      }
    }
  }, [clips, userId]);

  const retryFeedError = useCallback(() => {
    if (feedErrorOperation === "focused") setFocusedRetryCount((count) => count + 1);
    else if (feedErrorOperation === "more") void loadMore();
    else void loadFirstPage(true);
  }, [feedErrorOperation, loadFirstPage, loadMore]);

  const handleViewableItemsChanged = useRef(
    ({ viewableItems }: { viewableItems: (ListViewToken & { item: NativeClip })[] }) => {
      const active = viewableItems.find((token) => token.isViewable)?.item;
      if (active) setActiveClipId(active.id);
    },
  ).current;

  const updateClip = (clipId: string, update: Partial<NativeClip>) => {
    setClips((current) =>
      current.map((clip) => clip.id === clipId ? { ...clip, ...update } : clip),
    );
  };

  const toggleLike = async (clip: NativeClip) => {
    if (!userId || likingClipIds.current.has(clip.id)) return;
    likingClipIds.current.add(clip.id);
    const previousLiked = clip.liked;
    const previousLikesCount = clip.likes_count;
    updateClip(clip.id, {
      liked: !previousLiked,
      likes_count: Math.max(0, previousLikesCount + (previousLiked ? -1 : 1)),
    });
    try {
      const result = await toggleNativePostLike(clip.id, userId);
      updateClip(clip.id, { liked: result.liked, likes_count: result.likesCount });
    } catch (cause) {
      updateClip(clip.id, { liked: previousLiked, likes_count: previousLikesCount });
      const presentation = getNativeErrorPresentation(cause);
      reportNativeError(cause);
      Alert.alert(presentation.title, presentation.message);
    } finally {
      likingClipIds.current.delete(clip.id);
    }
  };

  const confirmAction = async () => {
    if (!confirmation) return;
    const { type, clip } = confirmation;
    if (type === "delete") {
      await deleteNativePost(clip.id);
      setClips((current) => current.filter((item) => item.id !== clip.id));
      if (activeClipId === clip.id) {
        const index = clips.findIndex((item) => item.id === clip.id);
        const nextClip = clips[index + 1] ?? clips[index - 1];
        setActiveClipId(nextClip?.id ?? null);
      }
    } else {
      await blockNativeUser(clip.author_id);
      setBlockedAuthorIds((current) => new Set(current).add(clip.author_id));
      setClips((current) => current.filter((item) => item.author_id !== clip.author_id));
      setActiveClipId((current) =>
        clips.find((item) => item.id === current && item.author_id !== clip.author_id)?.id ??
        clips.find((item) => item.author_id !== clip.author_id)?.id ?? null,
      );
    }
    setConfirmation(null);
    setMenuClip(null);
  };

  const saveClipToDevice = async (clip: NativeClip) => {
    const permission = await MediaLibrary.requestPermissionsAsync(true, ["video"]);
    if (!permission.granted) {
      throw new Error("Allow MeToYou to save videos to your device.");
    }
    const file = await File.downloadFileAsync(
      clip.video_url,
      new File(Paths.cache, `metoyou-clip-${clip.id}.mp4`),
      { idempotent: true },
    );
    await MediaLibrary.createAssetAsync(file.uri);
    Alert.alert("Clip saved", "The video is now in your device's media library.");
  };

  const shareClip = async (clip: NativeClip) => {
    const url = clipShareUrl(clip.id);
    await Share.share({
      title: `${clip.username}'s Clip`,
      message: [clip.text, url].filter(Boolean).join("\n\n"),
      url,
    });
  };

  const runClipAction = async (action: () => Promise<void>) => {
    setActionError(null);
    try {
      await action();
      setMenuClip(null);
    } catch (cause) {
      setActionError(getNativeErrorMessage(cause));
    }
  };

  const submitReport = async (reason: string) => {
    if (!reportClip) return;
    setReportBusy(true);
    try {
      await reportNativePost({
        postId: reportClip.id,
        authorId: reportClip.author_id,
        reason,
      });
      setReportClip(null);
      Alert.alert("Report sent", "Thanks for helping keep MeToYou safe.");
    } catch (cause) {
      setActionError(getNativeErrorMessage(cause));
    } finally {
      setReportBusy(false);
    }
  };

  const visibleClips = clips.filter((clip) => !blockedAuthorIds.has(clip.author_id));

  return (
    <LinearGradient
      colors={NATIVE_THEME_COLORS[theme].background}
      style={styles.root}
    >
      <NativeBlurTargetContext.Provider value={blurTargetRef}>
      <SafeAreaView
        edges={["top", "bottom"]}
        style={styles.safeArea}
      >
        <BlurTargetView ref={blurTargetRef} style={styles.safeArea}>
        {entitlement.status === "loading" || entitlement.status === "unknown" ? (
          <View style={styles.center}>
            <ActivityIndicator color={colors.accent} size="large" />
            <Text style={[styles.statusText, { color: colors.muted }]}>Checking your VibesPro access…</Text>
          </View>
        ) : entitlement.status === "error" ? (
          <View style={styles.center}>
            <Text style={styles.errorTitle}>Couldn’t check access</Text>
            <Text style={styles.statusText}>{getNativeErrorMessage(entitlement.error)}</Text>
            <Pressable onPress={() => void refreshEntitlement()} style={styles.retryButton}>
              <Text style={styles.retryText}>Try again</Text>
            </Pressable>
            <Pressable onPress={() => router.navigate("/(app)/(tabs)")} style={styles.secondaryButton}>
              <Text style={styles.secondaryButtonText}>Back to Feed</Text>
            </Pressable>
          </View>
        ) : entitlement.status === "free" ? (
          <View style={styles.center}>
            <Text style={styles.lockEmoji}>🔒</Text>
            <Text style={styles.gateTitle}>Clips are a VibesPro space</Text>
            <Text style={styles.statusText}>VibesPro access is required to watch Clips.</Text>
            <Pressable onPress={() => router.navigate("/(app)/(tabs)")} style={styles.retryButton}>
              <Text style={styles.retryText}>Back to Feed</Text>
            </Pressable>
          </View>
        ) : (
          <>
            <View pointerEvents="box-none" style={styles.uploadOverlay}>
              {uploadManagerError ? (
                <View accessibilityLiveRegion="polite" style={styles.uploadCard}>
                  <Text style={styles.uploadError}>
                    Clip upload recovery is unavailable: {getNativeErrorMessage(uploadManagerError)}
                  </Text>
                </View>
              ) : null}
              {uploadJobs.map((job) => {
                const label = job.status === "failed"
                  ? `Upload failed: ${job.error ? getNativeErrorMessage(job.error) : "Retry the Clip upload."}`
                  : job.status === "canceled"
                    ? "Upload canceled"
                    : job.status === "completed"
                      ? "Upload completed"
                      : job.stage === "compressing"
                        ? job.progress > 0
                          ? `Compressing video… ${job.progress}%`
                          : "Compressing video…"
                        : job.stage === "uploading"
                          ? `Uploading video… ${job.progress}%`
                          : job.stage === "finalizing"
                            ? "Finalizing video…"
                            : job.stage === "publishing"
                              ? "Publishing Clip…"
                              : "Preparing video…";
                return (
                  <View
                    accessibilityLiveRegion="polite"
                    key={job.id}
                    pointerEvents="auto"
                    style={styles.uploadCard}
                  >
                    <Text numberOfLines={1} style={styles.uploadFileName}>{job.fileName ?? "Clip video"}</Text>
                    <Text style={job.status === "failed" ? styles.uploadError : styles.uploadStatus}>{label}</Text>
                    {job.stage === "uploading" || job.stage === "compressing" ? (
                      <View style={styles.progressTrack}>
                        <View style={[styles.progressFill, { width: `${Math.min(100, job.progress)}%` }]} />
                      </View>
                    ) : null}
                    {job.status === "failed" ? (
                      <View style={styles.uploadActions}>
                        <Pressable
                          onPress={() => void retryNativeClipUpload(job.id).catch((cause: unknown) =>
                            Alert.alert(
                              getNativeErrorPresentation(cause).title,
                              getNativeErrorMessage(cause),
                            ),
                          )}
                          style={styles.uploadAction}
                        >
                          <Text style={styles.uploadActionText}>Retry</Text>
                        </Pressable>
                        {!job.postWriteUncertain ? (
                          <Pressable
                            onPress={() => void cancelNativeClipUpload(job.id).catch((cause: unknown) =>
                              Alert.alert(
                                getNativeErrorPresentation(cause).title,
                                getNativeErrorMessage(cause),
                              ),
                            )}
                            style={styles.uploadAction}
                          >
                            <Text style={styles.uploadActionText}>Cancel</Text>
                          </Pressable>
                        ) : null}
                      </View>
                    ) : job.status === "completed" || job.status === "canceled" ? (
                      <Pressable onPress={() => void dismissNativeClipUpload(job.id)} style={styles.uploadAction}>
                        <Text style={styles.uploadActionText}>Dismiss</Text>
                      </Pressable>
                    ) : job.status !== "publishing" && job.status !== "finalizing" ? (
                      <Pressable
                        onPress={() => void cancelNativeClipUpload(job.id).catch((cause: unknown) =>
                          Alert.alert(
                            getNativeErrorPresentation(cause).title,
                            getNativeErrorMessage(cause),
                          ),
                        )}
                        style={styles.uploadAction}
                      >
                        <Text style={styles.uploadActionText}>Cancel</Text>
                      </Pressable>
                    ) : null}
                  </View>
                );
              })}
            </View>
            <FlatList
              data={visibleClips}
              extraData={[activeClipId, commentsClipId, menuClip?.id, reportClip?.id, confirmation?.clip.id]}
              getItemLayout={(_, index) => ({ length: pageHeight, offset: pageHeight * index, index })}
              keyExtractor={(clip) => clip.id}
              onEndReached={hasMore && !requestedPostId ? () => void loadMore() : undefined}
              onEndReachedThreshold={0.4}
              onLayout={(event) => setPageHeight(event.nativeEvent.layout.height)}
              onScroll={handleDockScroll}
              scrollEventThrottle={100}
              onViewableItemsChanged={handleViewableItemsChanged}
              pagingEnabled
              refreshControl={requestedPostId ? undefined : (
                <RefreshControl
                  colors={[colors.accent]}
                  onRefresh={() => void loadFirstPage(true)}
                  refreshing={refreshing}
                  tintColor={colors.accent}
                />
              )}
              ref={listRef}
              renderItem={({ item }) => (
                <NativeClipCard
                  active={isFocused && activeClipId === item.id}
                  clip={item}
                  height={pageHeight}
                  onActions={() => {
                    setActionError(null);
                    setMenuClip(item);
                  }}
                  onComments={() => setCommentsClipId(item.id)}
                  onLike={() => void toggleLike(item)}
                  onProfile={() => router.push({
                    pathname: "/(app)/profile/[username]",
                    params: { username: item.username },
                  })}
                  paused={
                    commentsClipId === item.id ||
                    menuClip?.id === item.id ||
                    reportClip?.id === item.id ||
                    confirmation?.clip.id === item.id
                  }
                />
              )}
              showsVerticalScrollIndicator={false}
              style={styles.list}
              viewabilityConfig={viewabilityConfig}
              windowSize={3}
              initialNumToRender={1}
              maxToRenderPerBatch={2}
              removeClippedSubviews={false}
              ListEmptyComponent={
                initialLoading ? (
                  <NativeVerticalMediaSkeleton height={pageHeight} />
                ) : feedError ? (
                  <View style={[styles.center, { height: pageHeight }]}>
                    <NativeErrorNotice
                      error={feedError}
                      onRetry={retryFeedError}
                    />
                  </View>
                ) : (
                  <View style={[styles.center, { height: pageHeight }]}>
                    <Text style={styles.lockEmoji}>🎬</Text>
                    <Text style={styles.gateTitle}>No Clips yet</Text>
                    <Text style={styles.statusText}>There aren’t any Clips to watch right now.</Text>
                  </View>
                )
              }
              ListFooterComponent={
                loadingMore ? (
                  <View style={styles.loadingFooter}>
                    <ActivityIndicator color="#0284c7" />
                    <Text style={styles.statusText}>Loading more Clips…</Text>
                  </View>
                ) : feedError && visibleClips.length > 0 ? (
                  <NativeErrorNotice compact error={feedError} onRetry={retryFeedError} />
                ) : undefined
              }
            />

            <View pointerEvents="box-none" style={styles.header}>
              <Pressable accessibilityLabel="Back to Feed" onPress={() => router.navigate("/(app)/(tabs)")} style={styles.headerButton}>
                <Text style={styles.headerButtonText}>‹</Text>
              </Pressable>
              <View style={styles.heading}>
                <Text style={styles.kicker}>VIBESPRO</Text>
                <Text style={[styles.title, darkTheme && styles.darkTitle, { color: colors.text }]}>Clips</Text>
              </View>
              <NativeClipShareButton />
            </View>

            {loadingMore ? (
              <ActivityIndicator color="#ffffff" size="small" style={styles.headerSpinner} />
            ) : null}
            <NativeSurfaceDock
              activeSurface="clips"
              onClipsPress={() => {
                music.pause();
                if (requestedPostId) router.replace("/(app)/(tabs)/clips");
                else listRef.current?.scrollToOffset({ offset: 0, animated: true });
              }}
              onFeedPress={() => router.navigate("/(app)/(tabs)")}
              visible={dockVisible}
            />

            {commentsClipId ? (
              <NativeCommentsSheet
                onClose={() => setCommentsClipId(null)}
                onCountChange={(count) => {
                  const clip = clips.find((item) => item.id === commentsClipId);
                  if (clip) updateClip(clip.id, { comments_count: count });
                }}
                postId={commentsClipId}
                visible
              />
            ) : null}
          </>
        )}
        </BlurTargetView>
      </SafeAreaView>

      {menuClip ? (
        <View style={styles.modalRoot}>
          <NativeBlurBackdrop intensity={24} overlayColor="rgba(15,23,42,0.38)" />
          <Pressable onPress={() => setMenuClip(null)} style={StyleSheet.absoluteFill} />
          <View style={styles.actionMenu}>
            <View style={styles.actionHeader}>
              <Text style={styles.actionTitle}>Clip actions</Text>
              <Pressable accessibilityLabel="Close Clip actions" onPress={() => setMenuClip(null)}>
                <Text style={styles.closeText}>×</Text>
              </Pressable>
            </View>
            {actionError ? <Text style={styles.actionError}>{actionError}</Text> : null}
            <View style={styles.actionGrid}>
              <MenuButton label="Share" icon="↗" onPress={() => void runClipAction(() => shareClip(menuClip))} />
              <MenuButton label="Save to device" icon="⇩" onPress={() => void runClipAction(() => saveClipToDevice(menuClip))} />
              <MenuButton label="Repost to Feed" icon="↻" onPress={() => void runClipAction(() => repostNativeClip(menuClip, userId ?? ""))} />
              {menuClip.author_id === userId ? (
                <MenuButton danger label="Delete Clip" icon="⌫" onPress={() => {
                  setConfirmation({ type: "delete", clip: menuClip });
                  setMenuClip(null);
                }} />
              ) : (
                <>
                  <MenuButton label="Report" icon="⚑" onPress={() => {
                    setReportClip(menuClip);
                    setMenuClip(null);
                  }} />
                  <MenuButton danger label="Block author" icon="⊘" onPress={() => {
                    setConfirmation({ type: "block", clip: menuClip });
                    setMenuClip(null);
                  }} />
                </>
              )}
            </View>
          </View>
        </View>
      ) : null}

      {reportClip ? (
        <View style={styles.modalRoot}>
          <NativeBlurBackdrop intensity={28} overlayColor="rgba(15,23,42,0.4)" />
          <Pressable disabled={reportBusy} onPress={() => setReportClip(null)} style={StyleSheet.absoluteFill} />
          <View style={styles.reportCard}>
            <Text style={styles.actionTitle}>Help keep MeToYou safe</Text>
            <Text style={styles.reportDescription}>Why are you reporting this Clip?</Text>
            {REPORT_REASONS.map((reason) => (
              <Pressable
                key={reason}
                disabled={reportBusy}
                onPress={() => void submitReport(reason)}
                style={styles.reportChoice}
              >
                <Text style={styles.reportChoiceText}>{reason}</Text>
              </Pressable>
            ))}
            {actionError ? <Text style={styles.actionError}>{actionError}</Text> : null}
            {reportBusy ? <ActivityIndicator color="#0284c7" style={styles.reportSpinner} /> : null}
          </View>
        </View>
      ) : null}

      <NativeConfirmDialog
        confirmLabel={confirmation?.type === "delete" ? "Delete" : "Block"}
        destructive
        emoji={confirmation?.type === "delete" ? "🎬" : "🫶"}
        message={
          confirmation?.type === "delete"
            ? "This Clip will be removed for good. Are you sure?"
            : "Their Clips will no longer appear in your feed."
        }
        onCancel={() => setConfirmation(null)}
        onConfirm={confirmAction}
        title={confirmation?.type === "delete" ? "Delete this Clip?" : "Block this author?"}
        visible={confirmation !== null}
      />
      </NativeBlurTargetContext.Provider>
    </LinearGradient>
  );
}

function MenuButton({
  label,
  icon,
  danger = false,
  onPress,
}: {
  label: string;
  icon: string;
  danger?: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      style={({ pressed }) => [styles.menuButton, danger && styles.dangerButton, pressed && styles.pressed]}
    >
      <Text style={[styles.menuIcon, danger && styles.danger]}>{icon}</Text>
      <Text style={[styles.menuLabel, danger && styles.danger]}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  safeArea: { flex: 1, backgroundColor: "transparent" },
  list: { flex: 1, marginBottom: NATIVE_SURFACE_DOCK_HEIGHT },
  center: { flex: 1, alignItems: "center", justifyContent: "center", paddingHorizontal: 28 },
  statusText: { marginTop: 10, color: "#64748b", fontSize: 14, lineHeight: 21, textAlign: "center" },
  loadingText: { marginTop: 12, color: "#ffffff", fontSize: 14, fontWeight: "700" },
  errorTitle: { color: "#9f1239", fontSize: 17, fontWeight: "900", textAlign: "center" },
  retryButton: { marginTop: 16, paddingHorizontal: 20, paddingVertical: 11, borderRadius: 14, backgroundColor: "#0284c7" },
  retryText: { color: "#ffffff", fontSize: 13, fontWeight: "800", textAlign: "center" },
  secondaryButton: { marginTop: 8, paddingHorizontal: 20, paddingVertical: 10 },
  secondaryButtonText: { color: "#0369a1", fontSize: 13, fontWeight: "800" },
  lockEmoji: { fontSize: 42 },
  gateTitle: { marginTop: 12, color: "#0c4a6e", fontSize: 20, fontWeight: "900", textAlign: "center" },
  header: {
    position: "absolute",
    top: 8,
    left: 0,
    right: 0,
    zIndex: 20,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 16,
  },
  headerButton: {
    width: 42,
    height: 42,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 1,
    borderColor: "rgba(255,255,255,0.48)",
    borderRadius: 15,
    backgroundColor: "rgba(15,23,42,0.42)",
  },
  headerButtonText: { color: "#ffffff", fontSize: 25, fontWeight: "800" },
  heading: { alignItems: "center" },
  kicker: { color: "#fde68a", fontSize: 9, fontWeight: "900", letterSpacing: 3 },
  title: { color: "#ffffff", fontSize: 25, fontWeight: "900", textShadowColor: "#000000", textShadowRadius: 9 },
  darkTitle: { color: "#fde68a" },
  headerSpinner: { position: "absolute", top: 59, right: 20, zIndex: 21 },
  loadingFooter: { alignItems: "center", gap: 8, padding: 20, backgroundColor: "#eff6ff" },
  uploadOverlay: {
    position: "absolute",
    top: 60,
    left: 0,
    right: 0,
    zIndex: 110,
    elevation: 20,
    gap: 6,
  },
  uploadCard: {
    marginHorizontal: 16,
    padding: 11,
    borderWidth: 1,
    borderColor: "rgba(255,255,255,0.2)",
    borderRadius: 13,
    backgroundColor: "rgba(7,11,18,0.94)",
  },
  uploadFileName: { color: "#ffffff", fontSize: 11, fontWeight: "800" },
  uploadStatus: { marginTop: 4, color: "#cbd5e1", fontSize: 11 },
  uploadError: { color: "#fda4af", fontSize: 11 },
  progressTrack: { height: 4, overflow: "hidden", marginTop: 7, borderRadius: 2, backgroundColor: "rgba(255,255,255,0.18)" },
  progressFill: { height: 4, borderRadius: 2, backgroundColor: "#38bdf8" },
  uploadActions: { flexDirection: "row", gap: 12, marginTop: 6 },
  uploadAction: { alignSelf: "flex-start", marginTop: 6, paddingVertical: 2 },
  uploadActionText: { color: "#7dd3fc", fontSize: 11, fontWeight: "800" },
  modalRoot: { ...StyleSheet.absoluteFill, zIndex: 100, alignItems: "center", justifyContent: "center", padding: 20 },
  actionMenu: {
    width: "100%",
    maxWidth: 360,
    padding: 18,
    borderWidth: 1,
    borderColor: "#bae6fd",
    borderRadius: 26,
    backgroundColor: "#ffffff",
    shadowColor: "#075985",
    shadowOpacity: 0.2,
    shadowRadius: 24,
    shadowOffset: { width: 0, height: 12 },
    elevation: 12,
  },
  actionHeader: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginBottom: 12 },
  actionTitle: { color: "#0c4a6e", fontSize: 18, fontWeight: "900" },
  closeText: { color: "#64748b", fontSize: 27, lineHeight: 31 },
  actionGrid: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  menuButton: {
    width: "48%",
    minHeight: 76,
    flexGrow: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    padding: 8,
    borderWidth: 1,
    borderColor: "#e2e8f0",
    borderRadius: 15,
    backgroundColor: "#f8fdff",
  },
  menuIcon: { color: "#0369a1", fontSize: 21, fontWeight: "900" },
  menuLabel: { color: "#334155", fontSize: 11, fontWeight: "800", textAlign: "center" },
  dangerButton: { borderColor: "#f87171", backgroundColor: "#dc2626" },
  danger: { color: "#ffffff" },
  actionError: { marginBottom: 10, color: "#be123c", fontSize: 13, lineHeight: 19 },
  reportCard: {
    width: "100%",
    maxWidth: 370,
    padding: 20,
    borderWidth: 1,
    borderColor: "#bae6fd",
    borderRadius: 25,
    backgroundColor: "#ffffff",
  },
  reportDescription: { marginTop: 7, marginBottom: 14, color: "#64748b", fontSize: 13 },
  reportChoice: { minHeight: 47, justifyContent: "center", marginTop: 7, paddingHorizontal: 13, borderWidth: 1, borderColor: "#e2e8f0", borderRadius: 13, backgroundColor: "#f8fdff" },
  reportChoiceText: { color: "#334155", fontSize: 13, fontWeight: "700" },
  reportSpinner: { marginTop: 12 },
  pressed: { opacity: 0.75 },
});
