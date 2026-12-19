import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  Play,
  Pause,
  SkipBack,
  SkipForward,
  Volume2,
  VolumeX,
  Maximize,
  LoaderCircle,
  Radio,
} from "lucide-react";
import type { Clip } from "../shared/model";
import { useStored } from "./storage";
import { swipeRelease } from "./swipe";
import { canWarmNeighbor } from "./media-buffer";
import { ReelWarmup, attachReel, reelNativePath } from "./reel-stream";
import { playbackUrl } from "../shared/media";
import { watchDelta, type Observation, type Reason } from "./preferences";
export type PlayerHandle = {
  checkpoint: () => { url: string; time: number };
  start: (clip?: Clip) => void;
  hold: () => void;
  mute: () => void;
  fullscreen: () => void;
  feedback: (reason: Reason) => void;
};
type Props = {
  resume?: { url: string; time: number };
  clip?: Clip;
  preload?: Clip;
  lookahead?: Clip;
  previousClip?: Clip;
  wantPlay: boolean;
  stopAtEnd?: boolean;
  setWantPlay: (v: boolean) => void;
  next: () => void;
  previous: () => void;
  canPrevious: boolean;
  status: string;
  startLabel?: string;
  startHeading?: string;
  busy: boolean;
  onError: () => void;
  onPreloadError: (clip: Clip) => void;
  onPlaying: () => void;
  children?: ReactNode;
  onFeedback: (o: Observation) => void;
};
export const Player = forwardRef<PlayerHandle, Props>(function Player(
  {
    clip,
    resume,
    preload,
    lookahead,
    previousClip,
    wantPlay,
    stopAtEnd = false,
    setWantPlay,
    next,
    previous,
    canPrevious,
    status,
    startLabel = "Смотреть",
    startHeading = "Двач на перемешке",
    busy,
    onError,
    onPreloadError,
    onPlaying,
    children,
    onFeedback,
  },
  ref,
) {
  const resumePending = useRef(resume);
  const video = useRef<HTMLVideoElement>(null),
    frame = useRef<HTMLDivElement>(null);
  const slots = useRef<(HTMLVideoElement | null)[]>([null, null, null, null]);
  const urls = useRef(["", "", "", ""]);
  const activeSlot = useRef(0);
  const reelCache = useRef(new ReelWarmup());
  const reel = useRef<{
    video: HTMLVideoElement;
    native: string;
    detach: () => void;
  } | null>(null);
  const frameSample = useRef<{ video: HTMLVideoElement; id: number } | null>(
    null,
  );
  const cancelFrameSample = () => {
    const sample = frameSample.current;
    if (sample) sample.video.cancelVideoFrameCallback(sample.id);
    frameSample.current = null;
  };
  const cancelReel = () => {
    reel.current?.detach();
    reel.current = null;
  };
  const networkRestricted = () => {
    const connection = (
      navigator as Navigator & {
        connection?: { saveData?: boolean; effectiveType?: string };
      }
    ).connection;
    return (
      !!connection?.saveData ||
      ["slow-2g", "2g", "3g"].includes(connection?.effectiveType || "")
    );
  };
  const eligibleReel = (url: string) =>
    ReelWarmup.available() && !networkRestricted()
      ? reelNativePath(url, location.origin)
      : undefined;
  const [warmReady, setWarmReady] = useState(false);
  const [firstWarmUrl, setFirstWarmUrl] = useState("");
  const firstWarm = preload?.url || "";
  const updateWarmReady = () => {
    const v = video.current;
    setWarmReady(!!v && canWarmNeighbor(v, !document.hidden, wanted.current));
  };
  const [slotView, setSlotView] = useState({
    active: 0,
    urls: ["", "", "", ""],
  });
  const observation = useRef<{
    clip?: Clip;
    watched: number;
    duration: number;
    reported: boolean;
  }>({ watched: 0, duration: 0, reported: false });
  const lastTick = useRef({ media: 0, wall: performance.now() });
  const feedbackHandler = useRef(onFeedback);
  feedbackHandler.current = onFeedback;
  const feedback = (reason: Reason) => {
    const o = observation.current;
    if (o.clip && !o.reported) {
      o.reported = true;
      feedbackHandler.current({
        clip: o.clip,
        watched: o.watched,
        duration: o.duration,
        reason,
      });
    }
  };
  const beginObservation = (c: Clip) => {
    observation.current = { clip: c, watched: 0, duration: 0, reported: false };
    lastTick.current = { media: 0, wall: performance.now() };
  };
  const loaded = useRef(""),
    generation = useRef(0),
    wanted = useRef(wantPlay);
  wanted.current = wantPlay;
  const [volume, setVolume] = useStored("volume", 0.65);
  const lastVolume = useRef(volume || 0.65);
  const [paused, setPaused] = useState(true),
    [time, setTime] = useState(0),
    [duration, setDuration] = useState(0),
    [buffering, setBuffering] = useState(false),
    [blocked, setBlocked] = useState(false),
    [needsSound, setNeedsSound] = useState(false),
    [message, setMessage] = useState("");
  const handlers = useRef({ onError, setWantPlay });
  handlers.current = { onError, setWantPlay };
  const gesture = useRef<{
      x: number;
      y: number;
      at: number;
      height: number;
    } | null>(null),
    suppressClick = useRef(0);
  const swipePage = useRef<HTMLDivElement>(null);
  const drag = useRef(0);
  const [departure, setDeparture] = useState<{
    slot: number;
    url: string;
    direction: number;
  } | null>(null);
  const animate = useRef(0);
  const lockTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const motionLock = useRef(false);

  const positionPage = (y: number, animateMove = false) => {
    const page = swipePage.current;
    drag.current = y;
    if (!page) return;
    page.style.transition = animateMove
      ? "transform 125ms cubic-bezier(.22,.75,.2,1)"
      : "";
    page.style.setProperty("--swipe-y", `${y}px`);
  };
  const resetMotion = () => {
    clearTimeout(lockTimer.current);
    cancelAnimationFrame(animate.current);
    motionLock.current = false;
    positionPage(0);
    setDeparture(null);
  };
  useEffect(
    () => () => {
      clearTimeout(lockTimer.current);
      cancelAnimationFrame(animate.current);
    },
    [],
  );

  const settle = (direction: "next" | "previous" | null, height: number) => {
    suppressClick.current = Date.now() + 210;
    cancelAnimationFrame(animate.current);
    clearTimeout(lockTimer.current);
    const old = activeSlot.current;
    const outgoingUrl = loaded.current;
    const offset = drag.current;
    if (direction === "next") next();
    else if (direction === "previous") previous();

    // The old slot is already paused and muted by setSource. Move its actual
    // video layer out rather than synchronously reading decoded pixels to canvas.
    const sign = direction === "next" ? -1 : 1;
    const switched = old !== activeSlot.current && !!outgoingUrl;
    const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduceMotion) {
      resetMotion();
      return;
    }
    if (!switched && !offset) return;
    motionLock.current = true;
    if (switched) {
      setDeparture(
        urls.current[old] === outgoingUrl
          ? { slot: old, url: outgoingUrl, direction: sign }
          : null,
      );
      positionPage(offset - sign * height);
      animate.current = requestAnimationFrame(() => {
        animate.current = requestAnimationFrame(() => positionPage(0, true));
      });
    } else {
      positionPage(0, true);
    }
    lockTimer.current = setTimeout(resetMotion, switched ? 165 : 128);
  };
  const [expanded, setExpanded] = useState(false);
  const setSource = (c: Clip) => {
    if (loaded.current === c.url) return;
    feedback("leave");
    beginObservation(c);
    generation.current++;
    setWarmReady(false);
    const path = !(
      resumePending.current?.url === c.url && resumePending.current.time > 0
    )
      ? eligibleReel(c.url)
      : undefined;
    const warm = path && reelCache.current.wasReady(path);
    const cached = urls.current.indexOf(c.url);
    const index =
      cached >= 0
        ? cached
        : ([0, 1, 2, 3].find(
            (i) => i !== activeSlot.current && !urls.current[i],
          ) ?? (activeSlot.current + 1) % 4);
    const v = slots.current[index];
    if (!v) return;
    const old = video.current;
    const oldReel = reel.current?.video;
    cancelReel();
    cancelFrameSample();
    const started = performance.now();
    activeSlot.current = index;
    video.current = v;
    loaded.current = c.url;
    if (old && old !== v) {
      old.pause();
      old.muted = true;
      if (old === oldReel || old.readyState < 2) {
        // A clip skipped before its first frame isn't worth keeping a live
        // Range request for. History still keeps the clip for an explicit Back.
        const oldIndex = slots.current.indexOf(old);
        old.removeAttribute("src");
        old.load();
        if (oldIndex >= 0) urls.current[oldIndex] = "";
      }
    }
    if (path) {
      const queued = [
        path,
        eligibleReel(firstWarm),
        eligibleReel(lookahead?.url || ""),
      ].filter((x): x is string => !!x);
      reelCache.current.retain(queued);
      // Do not race an unprepared manifest against native playback. Only use
      // segments when the starter has already arrived on a prior clip.
      urls.current[index] = c.url;
      v.preload = "auto";
      if (warm) {
        const detach = attachReel(v, path, reelCache.current.warm(path), () => {
          if (reel.current?.video === v && loaded.current === c.url)
            fallbackReel(v.currentTime);
        });
        if (detach) reel.current = { video: v, native: path, detach };
      }
      if (!reel.current) v.src = playbackUrl(c.url);
    } else if (urls.current[index] !== c.url) {
      urls.current[index] = c.url;
      v.preload = "auto";
      v.src = playbackUrl(c.url);
    } else {
      if (v.error) v.load();
      // Don't seek a preloaded first frame at zero: WebKit can discard its
      // ready state and ask for another range after an unnecessary seek.
      if (v.currentTime > 0) {
        try {
          v.currentTime = 0;
        } catch {}
      }
    }
    v.preload = "auto";
    v.muted = volume === 0;
    v.volume = volume;
    setSlotView({ active: index, urls: [...urls.current] });
    setTime(0);
    setDuration(Number.isFinite(v.duration) ? v.duration : 0);
    setMessage("");
    setBlocked(false);
    setNeedsSound(false);
    setBuffering(v.readyState < 3);
    if (typeof v.requestVideoFrameCallback === "function") {
      const token = generation.current;
      const id = v.requestVideoFrameCallback((now) => {
        if (token !== generation.current) return;
        frameSample.current = null;
        const method =
          reel.current?.video === v
            ? "starter"
            : cached >= 0
              ? "native-warm"
              : "native";
        const name = "webmtv:first-frame:" + method;
        // Local diagnostics only. Bounded and free of clip URLs or IDs.
        if (performance.getEntriesByName(name).length >= 40)
          performance.clearMeasures(name);
        performance.measure(name, { start: started, end: now });
      });
      frameSample.current = { video: v, id };
    }
  };
  useEffect(() => {
    // Retain cached neighbors, but never download an uncached previous clip.
    // A second candidate may start only after the first can already play.
    // Keep at most one speculative startup in flight, plus retained media.
    const targets = [
      ...new Set([firstWarm, lookahead?.url, previousClip?.url]),
    ].filter((x): x is string => !!x && x !== loaded.current);
    const restricted = networkRestricted();
    const activeReel = reel.current?.native;
    const reelLead = eligibleReel(firstWarm);
    const reelAhead = eligibleReel(lookahead?.url || "");
    reelCache.current.retain(
      [
        activeReel,
        reelLead &&
        wantPlay &&
        (warmReady || reelCache.current.wasReady(reelLead))
          ? reelLead
          : undefined,
        reelAhead &&
        wantPlay &&
        (warmReady || reelCache.current.wasReady(reelAhead))
          ? reelAhead
          : undefined,
      ].filter((x): x is string => !!x),
    );
    const warmReel = (path: string) => {
      if (reelCache.current.requested(path)) return;
      void reelCache.current
        .warm(path)
        .then(() => setFirstWarmUrl(path))
        .catch(() => {});
    };
    const standby = (url: string) => {
      if (
        !url ||
        !warmReady ||
        !wantPlay ||
        !video.current ||
        !canWarmNeighbor(video.current, !document.hidden, wanted.current)
      )
        return false;
      if (url === firstWarm) return true;
      if (restricted || url !== lookahead?.url) return false;
      if (reelLead) return reelCache.current.wasReady(reelLead);
      const lead = slots.current[urls.current.indexOf(firstWarm)];
      return !!lead && lead.readyState >= 3;
    };
    const reserved = new Set([activeSlot.current]);
    if (departure && urls.current[departure.slot] === departure.url)
      reserved.add(departure.slot);
    for (const url of targets) {
      const index = urls.current.indexOf(url);
      if (index >= 0) reserved.add(index);
    }
    for (const url of targets) {
      if (urls.current.includes(url)) continue;
      if (!standby(url)) continue;
      const packaged = eligibleReel(url);
      if (packaged) {
        warmReel(packaged);
        continue;
      }
      const index = [0, 1, 2, 3].find((i) => !reserved.has(i));
      if (index === undefined) break;
      const v = slots.current[index];
      if (!v) continue;
      reserved.add(index);
      v.pause();
      v.muted = true;
      urls.current[index] = url;
      v.preload = "auto";
      v.src = playbackUrl(url);
    }
    // Release irrelevant files when a source changes; never fetch an archive.
    for (let i = 0; i < slots.current.length; i++)
      if (!reserved.has(i) && urls.current[i]) {
        slots.current[i]?.pause();
        slots.current[i]?.removeAttribute("src");
        slots.current[i]?.load();
        urls.current[i] = "";
      }
    setSlotView({ active: activeSlot.current, urls: [...urls.current] });
  }, [
    clip?.url,
    firstWarm,
    firstWarmUrl,
    lookahead?.url,
    previousClip?.url,
    warmReady,
    wantPlay,
    departure,
  ]);
  useEffect(() => {
    document.addEventListener("visibilitychange", updateWarmReady);
    return () =>
      document.removeEventListener("visibilitychange", updateWarmReady);
  }, []);
  const fallbackReel = (time = 0) => {
    const active = reel.current;
    if (!active) return;
    cancelReel();
    if (time > 0) resumePending.current = { url: loaded.current, time };
    active.video.src = active.native;
    setBuffering(true);
    if (wanted.current) attempt();
  };
  const seek = (time: number) => {
    const v = video.current;
    if (!v) return;
    if (
      reel.current?.video === v &&
      !Array.from({ length: v.buffered.length }, (_, i) => i).some(
        (i) => v.buffered.start(i) <= time && time <= v.buffered.end(i),
      )
    ) {
      fallbackReel(time);
    } else v.currentTime = time;
  };
  const attempt = () => {
    const v = video.current;
    if (!v || !loaded.current) return;
    const token = generation.current;
    wanted.current = true;
    void v
      .play()
      .then(() => {
        if (token === generation.current) setBlocked(false);
      })
      .catch(async (e: Error) => {
        if (
          token !== generation.current ||
          !wanted.current ||
          e.name === "AbortError"
        )
          return;
        if (e.name === "NotAllowedError") {
          // Keep the stream moving when the browser allows muted video but not sound.
          v.muted = true;
          setNeedsSound(true);
          try {
            await v.play();
            if (token === generation.current) setBlocked(false);
          } catch {
            if (token === generation.current) {
              setBlocked(true);
              handlers.current.setWantPlay(false);
              setBuffering(false);
            }
          }
        } else {
          if (reel.current?.video === v) {
            fallbackReel(v.currentTime);
            return;
          }
          setBuffering(false);
          feedback("error");
          handlers.current.onError();
        }
      });
  };
  useImperativeHandle(ref, () => ({
    checkpoint: () => ({
      url: loaded.current,
      time:
        resumePending.current?.url === loaded.current
          ? resumePending.current.time
          : video.current?.currentTime || 0,
    }),
    mute: () => sound(volume && !needsSound ? 0 : lastVolume.current),
    fullscreen,
    feedback,
    start(c) {
      if (c && loaded.current === c.url) {
        feedback("leave");
        beginObservation(c);
        observation.current.duration = video.current?.duration || 0;
      }
      wanted.current = true;
      if (c && loaded.current === c.url && video.current)
        video.current.currentTime = 0;
      if (c) setSource(c);
      attempt();
    },
    hold() {
      wanted.current = false;
      video.current?.pause();
    },
  }));
  useLayoutEffect(() => {
    if (resumePending.current?.url !== clip?.url)
      resumePending.current = undefined;
    if (clip) {
      setSource(clip);
      if (wanted.current) attempt();
    } else {
      resetMotion();
      cancelReel();
      cancelFrameSample();
      reelCache.current.retain([]);
      // No selected clip means no audible or pending media, including old slots.
      generation.current++;
      loaded.current = "";
      for (const v of slots.current) {
        if (!v) continue;
        v.pause();
        v.muted = true;
        v.removeAttribute("src");
        v.load();
      }
      urls.current = ["", "", "", ""];
      setSlotView({ active: activeSlot.current, urls: ["", "", "", ""] });
      setTime(0);
      setDuration(0);
      setPaused(true);
      setWarmReady(false);
      setBuffering(false);
    }
    // Switching to a neighbor preserves its existing decoder and buffer.
  }, [clip?.url]);
  useEffect(() => {
    const v = video.current;
    if (!v) return;
    v.volume = Math.min(1, Math.max(0, volume));
  }, [volume]);
  useEffect(() => {
    wanted.current = wantPlay;
    if (wantPlay && clip) attempt();
    else if (!wantPlay) video.current?.pause();
  }, [wantPlay]);
  useEffect(
    () => () => {
      wanted.current = false;
      cancelReel();
      cancelFrameSample();
      reelCache.current.retain([]);
      video.current?.pause();
    },
    [],
  );
  useEffect(() => {
    if (!buffering || !wantPlay || !clip) return;
    const timer = setTimeout(() => {
      setBuffering(false);
      setMessage("Этот ролик не отвечает — идём дальше");
      feedback("error");
      handlers.current.onError();
    }, 15000);
    return () => clearTimeout(timer);
  }, [buffering, wantPlay, clip?.url]);
  const toggle = () => {
    if (wantPlay) {
      wanted.current = false;
      video.current?.pause();
      setWantPlay(false);
    } else {
      wanted.current = true;
      setWantPlay(true);
      attempt();
    }
  };
  const sound = (value: number) => {
    const v = video.current;
    if (value > 0) lastVolume.current = value;
    setVolume(value);
    if (v) {
      v.volume = value;
      v.muted = value === 0;
    }
    setNeedsSound(false);
    if (wantPlay) attempt();
  };
  function fullscreen() {
    if (expanded || document.fullscreenElement) {
      setExpanded(false);
      if (document.fullscreenElement) void document.exitFullscreen();
    } else {
      setExpanded(true);
      // Preserve all controls on iPhone and embedded WebKit without Fullscreen API.
      if (frame.current?.requestFullscreen)
        void frame.current.requestFullscreen().catch(() => {});
    }
  }
  useEffect(() => {
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape") setExpanded(false);
    };
    const changed = () => {
      if (!document.fullscreenElement) setExpanded(false);
    };
    window.addEventListener("keydown", escape);
    document.addEventListener("fullscreenchange", changed);
    return () => {
      window.removeEventListener("keydown", escape);
      document.removeEventListener("fullscreenchange", changed);
    };
  }, []);
  useEffect(() => {
    const leave = () => feedback("leave");
    window.addEventListener("pagehide", leave);
    return () => window.removeEventListener("pagehide", leave);
  }, []);
  useEffect(() => {
    if (!("mediaSession" in navigator)) return;
    const session = navigator.mediaSession;
    if (clip && typeof MediaMetadata !== "undefined")
      session.metadata = new MediaMetadata({
        title: clip.title,
        artist: "/" + clip.board + "/",
        album: "WebM TV",
      });
    const actions: [MediaSessionAction, MediaSessionActionHandler][] = [
      [
        "play",
        () => {
          setWantPlay(true);
          attempt();
        },
      ],
      [
        "pause",
        () => {
          video.current?.pause();
          setWantPlay(false);
        },
      ],
      ["nexttrack", next],
      ["previoustrack", previous],
      [
        "seekto",
        (d) => {
          if (video.current && d.seekTime !== undefined) seek(d.seekTime);
        },
      ],
    ];
    for (const [name, handler] of actions) {
      try {
        session.setActionHandler(name, handler);
      } catch {}
    }
    session.playbackState = paused ? "paused" : "playing";
    return () => {
      for (const [name] of actions) {
        try {
          session.setActionHandler(name, null);
        } catch {}
      }
    };
  }, [clip, paused, next, previous]);
  const fmt = (n: number) =>
    Number.isFinite(n)
      ? `${Math.floor(n / 60)}:${String(Math.floor(n % 60)).padStart(2, "0")}`
      : "0:00";
  const outgoingSlot =
    departure && departure.url === slotView.urls[departure.slot]
      ? departure.slot
      : -1;
  return (
    <div
      className={`player ${expanded ? "is-expanded" : ""} ${paused ? "is-paused" : "is-playing"} ${clip ? "has-video" : ""}`}
      ref={frame}
      data-testid="player-surface"
      onPointerDown={(e) => {
        if (
          !clip ||
          motionLock.current ||
          !e.isPrimary ||
          (e.target as HTMLElement).closest("button,input,a")
        )
          return;
        gesture.current = {
          x: e.clientX,
          y: e.clientY,
          at: Date.now(),
          height: e.currentTarget.clientHeight,
        };
        positionPage(0);
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        const g = gesture.current;
        if (!g) return;
        const dy = e.clientY - g.y,
          dx = e.clientX - g.x;
        if (Math.abs(dy) > Math.abs(dx)) {
          const available = dy < 0 ? !!preload : canPrevious;
          positionPage(
            available ? Math.max(-g.height, Math.min(g.height, dy)) : dy * 0.18,
          );
        }
      }}
      onPointerCancel={() => {
        if (!gesture.current) return;
        gesture.current = null;
        settle(null, 0);
      }}
      onPointerUp={(e) => {
        const g = gesture.current;
        gesture.current = null;
        if (!g) return;
        const dy = e.clientY - g.y,
          dx = e.clientX - g.x;
        if (Math.abs(dy) < 8 && Math.abs(dx) < 8) {
          positionPage(0);
          return;
        }
        const direction = swipeRelease(dx, dy, Date.now() - g.at, g.height);
        e.preventDefault();
        settle(
          (direction === "next" && !preload) ||
            (direction === "previous" && !canPrevious)
            ? null
            : direction,
          g.height,
        );
      }}
      onClick={(e) => {
        if (Date.now() < suppressClick.current) return;
        if ((e.target as HTMLElement).closest("button,input,a")) return;
        if (clip) toggle();
      }}
    >
      <div className="swipe-page" data-testid="swipe-page" ref={swipePage}>
        {[0, 1, 2, 3].map((index) => (
          <video
            key={index}
            ref={(node) => {
              slots.current[index] = node;
              if (index === activeSlot.current) video.current = node;
            }}
            playsInline
            preload={
              slotView.active === index ||
              (!!slotView.urls[index] &&
                (slotView.urls[index] === firstWarm ||
                  slotView.urls[index] === lookahead?.url))
                ? "auto"
                : "metadata"
            }
            aria-label={slotView.active === index ? "Видео эфира" : undefined}
            aria-hidden={slotView.active !== index}
            data-slot={index}
            style={{
              position: "absolute",
              inset: 0,
              visibility:
                clip &&
                (slotView.active === index ||
                  outgoingSlot === index ||
                  slotView.urls[index] === preload?.url ||
                  slotView.urls[index] === previousClip?.url)
                  ? "visible"
                  : "hidden",
              transform:
                slotView.active === index
                  ? "translateY(0)"
                  : outgoingSlot === index && departure
                    ? `translateY(${departure.direction * 100}%)`
                    : slotView.urls[index] === previousClip?.url
                      ? "translateY(-100%)"
                      : "translateY(100%)",
            }}
            onPlay={() => {
              if (index !== activeSlot.current) return;
              setPaused(false);
              setBlocked(false);
            }}
            onPause={() => {
              if (index === activeSlot.current) setPaused(true);
            }}
            onPlaying={() => {
              if (index !== activeSlot.current) return;
              setBuffering(false);
              updateWarmReady();
              onPlaying();
            }}
            onWaiting={() => {
              if (index !== activeSlot.current) return;
              setBuffering(true);
              setWarmReady(false);
              reelCache.current.retain(
                [
                  reel.current?.native,
                  eligibleReel(firstWarm),
                  eligibleReel(lookahead?.url || ""),
                ].filter(
                  (p): p is string => !!p && reelCache.current.wasReady(p),
                ),
              );
              // Abort an unfinished speculative request when playback starves.
              for (let i = 0; i < slots.current.length; i++) {
                const neighbor = slots.current[i];
                if (
                  i !== index &&
                  neighbor &&
                  neighbor.readyState < 3 &&
                  urls.current[i]
                ) {
                  neighbor.removeAttribute("src");
                  neighbor.load();
                  urls.current[i] = "";
                }
              }
            }}
            onCanPlay={() => {
              if (index === activeSlot.current) {
                setBuffering(false);
                updateWarmReady();
              } else if (urls.current[index] === firstWarm) {
                setFirstWarmUrl(firstWarm);
              }
            }}
            onProgress={() => {
              if (index === activeSlot.current) updateWarmReady();
              else if (
                urls.current[index] === firstWarm &&
                (slots.current[index]?.readyState || 0) >= 3
              )
                setFirstWarmUrl(firstWarm);
            }}
            onTimeUpdate={() => {
              if (index !== activeSlot.current) return;
              const v = video.current;
              if (!v) return;
              const wall = performance.now();
              observation.current.watched += watchDelta(
                v.currentTime - lastTick.current.media,
                (wall - lastTick.current.wall) / 1000,
                !document.hidden &&
                  !v.paused &&
                  !v.seeking &&
                  v.readyState >= 3,
              );
              observation.current.duration = v.duration;
              lastTick.current = { media: v.currentTime, wall };
              setTime(v.currentTime);
              updateWarmReady();
            }}
            onSeeking={() => {
              if (index !== activeSlot.current) return;
              lastTick.current = {
                media: video.current?.currentTime || 0,
                wall: performance.now(),
              };
            }}
            onSeeked={() => {
              if (index !== activeSlot.current) return;
              lastTick.current = {
                media: video.current?.currentTime || 0,
                wall: performance.now(),
              };
            }}
            onLoadedMetadata={() => {
              if (index !== activeSlot.current) return;
              const v = video.current;
              setDuration(
                reel.current?.video === v && clip && clip.duration > 0
                  ? clip.duration
                  : v?.duration || 0,
              );
              const restore = resumePending.current;
              if (
                v &&
                restore &&
                loaded.current === restore.url &&
                Number.isFinite(v.duration)
              ) {
                v.currentTime = Math.min(
                  restore.time,
                  Math.max(0, v.duration - 0.1),
                );
                setTime(v.currentTime);
                lastTick.current = {
                  media: v.currentTime,
                  wall: performance.now(),
                };
                resumePending.current = undefined;
              }
            }}
            onEnded={() => {
              if (index !== activeSlot.current) return;
              feedback("ended");
              if (stopAtEnd) {
                wanted.current = false;
                setWantPlay(false);
              } else next();
            }}
            onError={() => {
              if (index !== activeSlot.current) {
                if (preload && urls.current[index] === preload.url)
                  onPreloadError(preload);
                else if (lookahead && urls.current[index] === lookahead.url)
                  onPreloadError(lookahead);
                return;
              }
              if (clip && loaded.current === clip.url) {
                if (reel.current?.video === video.current) {
                  fallbackReel(video.current?.currentTime);
                  return;
                }
                setBuffering(false);
                feedback("error");
                handlers.current.onError();
              }
            }}
          />
        ))}
        {!clip && (
          <div className="empty-player">
            <div className="signal">
              <Radio size={36} strokeWidth={1} />
            </div>
            <h2>{busy ? "Подбираем видео" : startHeading}</h2>
            <p>{status}</p>
            {!busy && (
              <button
                className="primary"
                onClick={() => {
                  setWantPlay(true);
                  attempt();
                }}
              >
                <Play size={17} />
                {startLabel}
              </button>
            )}
            {busy && <LoaderCircle className="spin" />}
            <span>Выбрать тему можно в любой момент</span>
          </div>
        )}
        {clip && (!wantPlay || blocked) && (
          <button
            className="play-overlay"
            aria-label="Продолжить воспроизведение"
            onClick={() => {
              setWantPlay(true);
              attempt();
            }}
          >
            <Play size={30} />
          </button>
        )}
        {clip && buffering && (
          <div className="buffering">
            <LoaderCircle className="spin" size={18} />
            <span>Загружаем следующий</span>
          </div>
        )}
        {clip && needsSound && (
          <button
            className="enable-sound"
            onClick={() => sound(volume || 0.65)}
          >
            <VolumeX size={16} />
            Включить звук
          </button>
        )}
        {clip && blocked && (
          <div className="player-message">
            Браузер остановил видео. Коснитесь экрана.
          </div>
        )}
        {clip && message && <div className="player-message">{message}</div>}
        {children}
      </div>
      <div className="player-controls">
        <input
          className="seek"
          aria-label="Перемотка"
          type="range"
          min="0"
          max={duration || 1}
          step=".1"
          value={Math.min(time, duration || 1)}
          disabled={!clip}
          onChange={(e) => {
            if (video.current) seek(Number(e.target.value));
          }}
        />
        <div className="transport">
          <button
            aria-label={paused ? "Воспроизвести" : "Пауза"}
            onClick={toggle}
          >
            {paused ? <Play /> : <Pause />}
          </button>
          <button
            aria-label="Предыдущий ролик"
            disabled={!canPrevious}
            onClick={previous}
          >
            <SkipBack size={19} />
          </button>
          <button aria-label="Следующий ролик" onClick={next} disabled={!clip}>
            <SkipForward size={19} />
          </button>
          <span className="time">
            {fmt(time)} <span>/ {fmt(duration)}</span>
          </span>
          <div className="volume">
            <button
              aria-label={
                volume && !needsSound ? "Выключить звук" : "Включить звук"
              }
              onClick={() => sound(volume && !needsSound ? 0 : 0.65)}
            >
              {volume && !needsSound ? (
                <Volume2 size={19} />
              ) : (
                <VolumeX size={19} />
              )}
            </button>
            <input
              aria-label="Громкость"
              type="range"
              min="0"
              max="1"
              step=".05"
              value={volume}
              onChange={(e) => sound(Number(e.target.value))}
            />
          </div>
          <button
            aria-label="Полный экран"
            title="Полный экран (F)"
            onClick={fullscreen}
          >
            <Maximize size={19} />
          </button>
        </div>
      </div>
    </div>
  );
});
