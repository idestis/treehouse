import { prefs } from "./voice";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// ─── fakes ───────────────────────────────────────────────────────────

type Handler = (...a: unknown[]) => void;
interface FakeTrack { kind: string; source: string; attach: () => HTMLAudioElement; detach: () => HTMLAudioElement[]; mediaStreamTrack: { readyState: string } }
interface LocalPub { source: string; track: { id?: string; mediaStreamTrack: { readyState: string } } | undefined }
interface ShareResult extends LocalPub { audioPub?: LocalPub }
interface FakePub { source: string; kind: string; track: FakeTrack | undefined; isMuted: boolean; isSubscribed: boolean }

let gainNodes: { gain: { value: number } }[] = [];
let contexts = 0;
let elementSources = 0;
let markWhenAsked: boolean[] = [];
let timeline: string[] = [];
let ctxState = "running";
let resumeWorks = true;
let lastRoom: FakeRoom;
const shareResults: unknown[] = [];
const setScreenShareEnabled = vi.fn();
const getDisplayMedia = vi.fn();

class FakeRoom {
  handlers = new Map<string, Handler[]>();
  remoteParticipants = new Map<string, FakeParticipant>();
  canPlaybackAudio = true;
  localParticipant = {
    identity: "1", isLocal: true, isMicrophoneEnabled: true, isCameraEnabled: false, isScreenShareEnabled: false,
    // What this room has published (screen shares are added when LiveKit's call resolves, like the real one).
    pubs: [] as LocalPub[],
    get trackPublications() { return new Map(this.pubs.map((p, i) => [String(i), p])); },
    getTrackPublication(source: string): LocalPub | undefined { return this.pubs.find((p) => p.source === source); },
    publishTrack: vi.fn(async () => ({})),
    unpublishTrack: vi.fn(async (track: { id?: string }) => {
      timeline.push("unpub:" + track.id);
      const gone = lastRoom.localParticipant.pubs.find((p) => p.track === track);
      lastRoom.localParticipant.pubs = lastRoom.localParticipant.pubs.filter((p) => p.track !== track);
      // Like LiveKit: the track is stopped, then the room says it was unpublished.
      const mst = (track as { mediaStreamTrack?: { readyState: string } }).mediaStreamTrack;
      if (mst) mst.readyState = "ended";
      if (gone) lastRoom.emit("localTrackUnpublished", gone);
    }),
    setCameraEnabled: vi.fn(async () => undefined),
    // Like LiveKit: marks the source "pending" for the whole call; what the mark was when asked is recorded.
    setScreenShareEnabled: (...a: unknown[]) => {
      markWhenAsked.push(this.localParticipant.pendingPublishing.has("screen_share"));
      timeline.push("ask:" + a[0]);
      this.localParticipant.pendingPublishing.add("screen_share");
      const r = setScreenShareEnabled(...a) as Promise<unknown>;
      void r?.then?.((v) => {
        const res = v as ShareResult | undefined;
        if (res?.track) this.localParticipant.pubs.push(res, ...(res.audioPub ? [res.audioPub] : []));
      }, () => {});
      void r?.then?.(() => this.localParticipant.pendingPublishing.delete("screen_share"), () => this.localParticipant.pendingPublishing.delete("screen_share"));
      return r;
    },
    pendingPublishing: new Set<string>(),
  };
  constructor() { lastRoom = this; }
  on(ev: string, fn: Handler) { this.handlers.set(ev, [...(this.handlers.get(ev) ?? []), fn]); return this; }
  emit(ev: string, ...args: unknown[]) { for (const fn of this.handlers.get(ev) ?? []) fn(...args); }
  async connect() {}
  async disconnect() {}
  async startAudio() {}
  async switchActiveDevice() {}
}
interface FakeParticipant { identity: string; isLocal: false; isMicrophoneEnabled: boolean; isCameraEnabled: boolean; isScreenShareEnabled: boolean;
  trackPublications: Map<string, FakePub>; audioTrackPublications: Map<string, FakePub>; getTrackPublication: (s: string) => FakePub | undefined }

function remote(id: number, sources: ("microphone" | "screen_share_audio")[]) {
  const pubs = new Map<string, FakePub>();
  for (const source of sources) {
    let el: HTMLAudioElement | null = null;
    const track: FakeTrack = {
      kind: "audio", source, mediaStreamTrack: { readyState: "live" },
      attach: () => (el = document.createElement("audio")),
      detach: () => (el ? [el] : []),
    };
    pubs.set(source, { source, kind: "audio", track, isMuted: false, isSubscribed: true });
  }
  const p: FakeParticipant = {
    identity: String(id), isLocal: false, isMicrophoneEnabled: true, isCameraEnabled: false, isScreenShareEnabled: false,
    trackPublications: pubs, audioTrackPublications: pubs, getTrackPublication: (s) => pubs.get(s),
  };
  return p;
}

/** Add a participant to the room and deliver their tracks, like LiveKit does on subscribe. */
function subscribe(p: FakeParticipant) {
  lastRoom.remoteParticipants.set(p.identity, p);
  for (const pub of p.trackPublications.values()) lastRoom.emit("trackSubscribed", pub.track, pub, p);
}

/** Every level a remote voice is playing at: Web Audio gain nodes and <audio> element volumes. */
const levels = () => [
  ...gainNodes.map((g) => g.gain.value),
  ...[...document.querySelectorAll("#call-audio audio")].map((a) => (a as HTMLAudioElement).volume),
];
/** gain x element volume, for one participant with one track (exact whichever stage does the work). */
const effective = () => {
  const els = [...document.querySelectorAll("#call-audio audio")] as HTMLAudioElement[];
  const gains = gainNodes.length ? gainNodes.map((g) => g.gain.value) : [1];
  return els.flatMap((e) => gains.map((g) => +(g * e.volume).toFixed(4)));
};

async function load(opts: { native?: boolean } = {}) {
  vi.resetModules();
  vi.doMock("livekit-client", () => ({
    Room: FakeRoom,
    LocalAudioTrack: class {}, LocalVideoTrack: class {},
    AudioPresets: { musicHighQualityStereo: {} },
    ConnectionQuality: { Poor: "poor", Lost: "lost" },
    ConnectionState: { Reconnecting: "reconnecting", SignalReconnecting: "signalReconnecting", Connected: "connected" },
    DisconnectReason: {},
    ScreenSharePresets: { h1080fps15: { resolution: {} }, h1080fps30: { resolution: {} } },
    VideoPresets: { h720: { resolution: {}, encoding: {} } },
    Track: { Source: { Microphone: "microphone", Camera: "camera", ScreenShare: "screen_share", ScreenShareAudio: "screen_share_audio" }, Kind: { Audio: "audio", Video: "video" } },
    RoomEvent: {
      TrackSubscribed: "trackSubscribed", TrackUnsubscribed: "trackUnsubscribed", TrackMuted: "trackMuted", TrackUnmuted: "trackUnmuted",
      LocalTrackPublished: "localTrackPublished", LocalTrackUnpublished: "localTrackUnpublished",
      ParticipantConnected: "participantConnected", ParticipantDisconnected: "participantDisconnected",
      ActiveSpeakersChanged: "activeSpeakersChanged", ConnectionQualityChanged: "connectionQualityChanged",
      ConnectionStateChanged: "connectionStateChanged", AudioPlaybackStatusChanged: "audioPlaybackStatusChanged",
      MediaDevicesError: "mediaDevicesError", Disconnected: "disconnected",
    },
    createLocalAudioTrack: vi.fn(async () => ({ mute: async () => {}, stop() {} })),
  }));
  vi.doMock("./api", () => ({
    api: { voiceToken: vi.fn(async () => ({ url: "wss://x", token: "t" })), voiceState: vi.fn(async () => ({})) },
  }));
  vi.doMock("./screenSound", () => ({
    nativeScreenSound: !!opts.native,
    startScreenSound: vi.fn(async () => ({ track: { id: "snd" }, stop: vi.fn() })),
  }));
  const mod = await import("./call");
  await mod.call.join(5);
  const events: { type: string; kind?: string; problem?: string }[] = [];
  mod.call.on((e) => events.push(e as never));
  return { ...mod, events };
}

/** A finished share: the picture, plus the Windows web sound when asked. LiveKit publishes both before it answers. */
const share = (id: string, withAudio = false): ShareResult => ({
  source: "screen_share", track: { id, mediaStreamTrack: { readyState: "live" } },
  audioPub: withAudio ? { source: "screen_share_audio", track: { id: id + "-audio", mediaStreamTrack: { readyState: "live" } } } : undefined,
});
const deferred = <T,>() => { let resolve!: (v: T) => void; const promise = new Promise<T>((r) => (resolve = r)); return { promise, resolve }; };
const flush = () => new Promise<void>((r) => setTimeout(r, 0));
const pubsOf = (source: string) => lastRoom.localParticipant.pubs.filter((p) => p.source === source).map((p) => p.track?.id);
const livePub = () => ({ source: "screen_share", track: { mediaStreamTrack: { readyState: "live" } } });

beforeEach(() => {
  localStorage.clear();
  document.body.innerHTML = "";
  gainNodes = [];
  contexts = 0;
  elementSources = 0;
  markWhenAsked = [];
  timeline = [];
  ctxState = "running";
  resumeWorks = true;
  shareResults.length = 0;
  setScreenShareEnabled.mockReset();
  getDisplayMedia.mockReset();
  const node = () => ({ connect: (n: unknown) => n, disconnect() {} });
  vi.stubGlobal("AudioContext", class {
    state = ctxState; destination = node();
    constructor() { contexts++; }
    createGain() { const g = { ...node(), gain: { value: 1 } }; gainNodes.push(g); return g; }
    createMediaStreamSource() { return node(); }
    createMediaElementSource() { elementSources++; return node(); }
    createMediaStreamDestination() { return { ...node(), stream: { getAudioTracks: () => [{}] } }; }
    createAnalyser() { return { ...node(), fftSize: 0, getFloatTimeDomainData() {} }; }
    async resume() { if (resumeWorks) this.state = "running"; } async close() {}
  });
  if (typeof MediaStream === "undefined") vi.stubGlobal("MediaStream", class { constructor(public t?: unknown[]) {} });
  Object.defineProperty(navigator, "mediaDevices", { value: { getDisplayMedia }, configurable: true });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.doUnmock("livekit-client"); });

// ─── A: per-member volume ────────────────────────────────────────────

describe("per-member volume", () => {
  it("applies to that member's mic and screen-share audio, not to others", async () => {
    const { setMemberVolume } = await load();
    subscribe(remote(7, ["microphone"]));
    subscribe(remote(8, ["microphone", "screen_share_audio"]));
    setMemberVolume(8, 150);
    expect(levels().filter((v) => v === 1.5).length).toBeGreaterThanOrEqual(2); // mic + screen sound
    expect(localStorage.getItem("treehouse.memberVolume.8")).toBe("150");
    expect(localStorage.getItem("treehouse.memberVolume.7")).toBeNull();
  });

  it("can go down to 50% and up to 200%, clamped", async () => {
    const { setMemberVolume } = await load();
    subscribe(remote(7, ["microphone"]));
    setMemberVolume(7, 50);
    expect(effective()).toContain(0.5);
    setMemberVolume(7, 900);
    expect(localStorage.getItem("treehouse.memberVolume.7")).toBe("200");
    expect(effective()).toContain(2);
  });

  it("is applied when the member's track arrives later (saved value)", async () => {
    localStorage.setItem("treehouse.memberVolume.9", "50");
    await load();
    subscribe(remote(9, ["microphone"]));
    expect(effective()).toContain(0.5);
  });

  it("multiplies with the global output volume, which stays capped at 100", async () => {
    const { call, setMemberVolume } = await load();
    subscribe(remote(7, ["microphone"]));
    setMemberVolume(7, 150);
    call.setOutputVolume(50);
    expect(effective()).toContain(0.75);
  });

  it("deafen still silences everyone, including boosted members", async () => {
    const { call, setMemberVolume } = await load();
    subscribe(remote(7, ["microphone"]));
    setMemberVolume(7, 200);
    await call.setDeafened(true);
    const els = [...document.querySelectorAll("#call-audio audio")] as HTMLAudioElement[];
    expect(els.length > 0 && (els.every((e) => e.muted) || gainNodes.every((g) => g.gain.value === 0))).toBe(true);
  });
});

// ─── B: screen share ─────────────────────────────────────────────────

describe.each([{ native: false }, { native: true }])("screen share (native sound: $native)", ({ native }) => {
  it("uses the h264 codec for the screen share", async () => {
    setScreenShareEnabled.mockResolvedValue(livePub());
    const { call } = await load({ native });
    await call.setScreenShare(true);
    expect(setScreenShareEnabled.mock.calls[0][2]).toMatchObject({ videoCodec: "h264" });
  });

  it("share, stop, share again calls LiveKit again and ends up sharing", async () => {
    setScreenShareEnabled.mockResolvedValueOnce(livePub()).mockResolvedValueOnce(undefined).mockResolvedValueOnce(livePub());
    const { call } = await load({ native });
    await call.setScreenShare(true);
    expect(call.screen).toBe(true);
    await call.setScreenShare(false);
    expect(call.screen).toBe(false);
    await call.setScreenShare(true);
    expect(setScreenShareEnabled.mock.calls.map((c) => c[0])).toEqual([true, false, true]);
    expect(call.screen).toBe(true);
  });

  it("an undefined result from LiveKit means not sharing, so the next click retries", async () => {
    setScreenShareEnabled.mockResolvedValueOnce(undefined).mockResolvedValueOnce(livePub());
    const { call } = await load({ native });
    await call.setScreenShare(true);
    expect(call.screen).toBe(false);
    await call.setScreenShare(true);
    expect(setScreenShareEnabled).toHaveBeenCalledTimes(2);
    expect(call.screen).toBe(true);
  });

  it("sharing ended from outside (system Stop button) allows sharing again", async () => {
    setScreenShareEnabled.mockImplementation(async () => livePub()); // a fresh track each time, like LiveKit
    const { call } = await load({ native });
    await call.setScreenShare(true);
    lastRoom.emit("localTrackUnpublished", { source: "screen_share", track: { mediaStreamTrack: { readyState: "ended" } } });
    expect(call.screen).toBe(false);
    await call.setScreenShare(true);
    expect(setScreenShareEnabled).toHaveBeenCalledTimes(2);
    expect(call.screen).toBe(true);
  });

  it.each([
    ["NotAllowedError", "Permission denied by system", "denied", "Mozilla/5.0 (Macintosh)"],
    ["NotAllowedError", "Permission denied by system", "denied", "Mozilla/5.0 (Windows)"],
    ["NotAllowedError", "Permission denied", "cancelled-or-blocked", "Mozilla/5.0 (Macintosh)"],
    ["NotAllowedError", "Permission denied", "denied", "Mozilla/5.0 (Windows)"],
    ["SecurityError", "nope", "denied", "Mozilla/5.0 (Macintosh)"],
    ["NotFoundError", "none", "missing", "Mozilla/5.0 (Macintosh)"],
    ["NotReadableError", "busy", "failed", "Mozilla/5.0 (Windows)"],
    ["AbortError", "x", "failed", "Mozilla/5.0 (Macintosh)"],
  ])("surfaces %s (%s) as %s on %s, and the next try still works", async (name, message, problem, ua) => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(ua);
    const err = new Error(message); err.name = name;
    setScreenShareEnabled.mockRejectedValueOnce(err).mockResolvedValueOnce(livePub());
    const { call, events } = await load({ native });
    await call.setScreenShare(true);
    expect(call.screen).toBe(false);
    expect(events).toContainEqual({ type: "capture", kind: "screen", problem });
    await call.setScreenShare(true);
    expect(call.screen).toBe(true);
  });

  it("closing the picker (NotAllowedError ... by user) is not an error", async () => {
    const err = new Error("Permission denied by user"); err.name = "NotAllowedError";
    setScreenShareEnabled.mockRejectedValueOnce(err).mockResolvedValueOnce(livePub());
    const { call, events } = await load({ native });
    await call.setScreenShare(true);
    expect(call.screen).toBe(false);
    expect(events.filter((e) => e.type === "capture")).toEqual([]);
    await call.setScreenShare(true);
    expect(call.screen).toBe(true);
  });});

// ─── stuck share recovery ────────────────────────────────────────────

describe("stuck screen share", () => {
  it("a click while a share is stuck clears the pending mark and retries right away", async () => {
    setScreenShareEnabled.mockReturnValueOnce(new Promise(() => {})).mockResolvedValueOnce(livePub());
    const { call } = await load();
    void call.setScreenShare(true); // stuck, never settles
    await flush(); // LiveKit is asked once the cleanup before it has finished
    expect(lastRoom.localParticipant.pendingPublishing.has("screen_share")).toBe(true);
    await call.setScreenShare(true); // no waiting for the timeout
    expect(setScreenShareEnabled).toHaveBeenCalledTimes(2);
    expect(markWhenAsked).toEqual([false, false]); // LiveKit saw no stale mark on the second ask
    expect(call.screen).toBe(true);
  });

  it("backstop: with no click, 120 s clears the mark and the share fails", async () => {
    vi.useFakeTimers();
    setScreenShareEnabled.mockReturnValueOnce(new Promise(() => {})).mockResolvedValueOnce(livePub());
    const { call, events } = await load();
    const first = call.setScreenShare(true);
    await vi.advanceTimersByTimeAsync(119_000);
    expect(lastRoom.localParticipant.pendingPublishing.has("screen_share")).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    await first;
    expect(lastRoom.localParticipant.pendingPublishing.has("screen_share")).toBe(false);
    expect(call.screen).toBe(false);
    expect(events.some((e) => e.type === "capture" && e.kind === "screen")).toBe(true);
    await call.setScreenShare(true);
    expect(call.screen).toBe(true);
  });

  it("a share that resolves after the timeout is unpublished and call.screen stays false", async () => {
    vi.useFakeTimers();
    let finish!: (v: unknown) => void;
    const late = { source: "screen_share", track: { mediaStreamTrack: { readyState: "live" } } };
    setScreenShareEnabled.mockReturnValueOnce(new Promise((r) => (finish = r)));
    const { call } = await load();
    const first = call.setScreenShare(true);
    await vi.advanceTimersByTimeAsync(121_000);
    await first;
    expect(call.screen).toBe(false);
    finish(late);
    await vi.advanceTimersByTimeAsync(0);
    expect(lastRoom.localParticipant.unpublishTrack).toHaveBeenCalledWith(late.track);
    expect(call.screen).toBe(false);
  });

  it("an undefined result, then a retry that succeeds", async () => {
    setScreenShareEnabled.mockResolvedValueOnce(undefined).mockResolvedValueOnce(livePub());
    const { call, events } = await load();
    await call.setScreenShare(true);
    expect(call.screen).toBe(false);
    expect(events).toContainEqual({ type: "capture", kind: "screen", problem: "failed" });
    await call.setScreenShare(true);
    expect(call.screen).toBe(true);
  });

  it("a share that settles in time does not leave a timer behind", async () => {
    vi.useFakeTimers();
    setScreenShareEnabled.mockResolvedValue(livePub());
    const { call } = await load();
    await call.setScreenShare(true);
    expect(vi.getTimerCount()).toBeLessThanOrEqual(1); // the call's own token refresh only
    await vi.advanceTimersByTimeAsync(130_000);
    expect(call.screen).toBe(true);
  });
});

// ─── volume, more cases ──────────────────────────────────────────────

describe("per-member volume, edge cases", () => {
  it("150 -> 80 -> 150 reuses one gain chain and one audio context", async () => {
    const { setMemberVolume } = await load();
    const base = contexts;
    subscribe(remote(7, ["microphone", "screen_share_audio"]));
    setMemberVolume(7, 150);
    const ctxAfterBoost = contexts;
    const gainsAfterBoost = gainNodes.length;
    expect(ctxAfterBoost - base).toBeLessThanOrEqual(1);
    expect(gainsAfterBoost).toBe(2); // one per track
    setMemberVolume(7, 80);
    expect(effective()).toContain(0.8);
    setMemberVolume(7, 150);
    setMemberVolume(7, 120);
    setMemberVolume(7, 150);
    expect(contexts).toBe(ctxAfterBoost);
    expect(gainNodes.length).toBe(gainsAfterBoost);
    expect(elementSources).toBe(2); // an element can only be a source once
    expect(levels().filter((v) => v === 1.5).length).toBe(2);
  });

  it("one member's change leaves others untouched", async () => {
    const { setMemberVolume } = await load();
    subscribe(remote(7, ["microphone"]));
    subscribe(remote(8, ["microphone"]));
    const [a, b] = [...document.querySelectorAll("#call-audio audio")] as HTMLAudioElement[];
    setMemberVolume(7, 40);
    expect(a.volume).toBe(0.4);
    expect(b.volume).toBe(1);
    expect(gainNodes.length).toBe(0);
  });

  it("a member who leaves and rejoins gets their saved value", async () => {
    const { setMemberVolume } = await load();
    const p = remote(7, ["microphone"]);
    subscribe(p);
    setMemberVolume(7, 150);
    for (const pub of p.trackPublications.values()) lastRoom.emit("trackUnsubscribed", pub.track, pub, p);
    lastRoom.remoteParticipants.delete("7");
    expect(document.querySelectorAll("#call-audio audio").length).toBe(0);
    gainNodes = [];
    subscribe(remote(7, ["microphone"]));
    expect(levels()).toContain(1.5);
    expect(localStorage.getItem("treehouse.memberVolume.7")).toBe("150");
  });

  it("deafen on and off with a boosted member keeps their level", async () => {
    const { call, setMemberVolume } = await load();
    subscribe(remote(7, ["microphone"]));
    setMemberVolume(7, 200);
    await call.setDeafened(true);
    const el = document.querySelector("#call-audio audio") as HTMLAudioElement;
    expect(el.muted).toBe(true);
    await call.setDeafened(false);
    expect(el.muted).toBe(false);
    expect(levels()).toContain(2);
    expect(gainNodes.length).toBe(1);
  });

  it("a boosted member who is deafened stays muted when their volume changes", async () => {
    const { call, setMemberVolume } = await load();
    subscribe(remote(7, ["microphone"]));
    await call.setDeafened(true);
    setMemberVolume(7, 180);
    expect((document.querySelector("#call-audio audio") as HTMLAudioElement).muted).toBe(true);
  });
});

// ─── boost needs a running audio context ─────────────────────────────

describe("volume boost and a suspended audio context", () => {
  it("does not route into a suspended context; falls back to el.volume <= 1; routes after a click wakes it", async () => {
    ctxState = "suspended";
    resumeWorks = false;
    const { setMemberVolume } = await load();
    subscribe(remote(7, ["microphone"]));
    setMemberVolume(7, 150);
    const el = document.querySelector("#call-audio audio") as HTMLAudioElement;
    expect(elementSources).toBe(0);
    expect(gainNodes.length).toBe(0);
    expect(el.volume).toBeLessThanOrEqual(1);
    resumeWorks = true;
    window.dispatchEvent(new Event("pointerdown"));
    await vi.waitFor(() => expect(elementSources).toBe(1));
    expect(gainNodes.map((g) => g.gain.value)).toEqual([1.5]);
    expect(el.volume).toBe(1);
  });

  it("join() inside a click wakes the context, so a saved boost is routed", async () => {
    ctxState = "suspended";
    resumeWorks = true; // a click is fresh: resume succeeds
    localStorage.setItem("treehouse.memberVolume.7", "150");
    await load();
    subscribe(remote(7, ["microphone"]));
    await vi.waitFor(() => expect(gainNodes.map((g) => g.gain.value)).toEqual([1.5]));
  });

  it("routed elements: gain = member x output with el.volume 1, and 0 while deafened", async () => {
    const { call, setMemberVolume } = await load();
    subscribe(remote(7, ["microphone"]));
    setMemberVolume(7, 150);
    prefs.outputVolume = 50; // like Settings: saved, then applied live
    call.setOutputVolume(50);
    const el = document.querySelector("#call-audio audio") as HTMLAudioElement;
    expect(el.volume).toBe(1);
    expect(gainNodes[0].gain.value).toBe(0.75);
    await call.setDeafened(true);
    expect(gainNodes[0].gain.value).toBe(0);
    expect(el.muted).toBe(true);
    await call.setDeafened(false);
    expect(gainNodes[0].gain.value).toBe(0.75);
    expect(el.muted).toBe(false);
  });
});

// ─── one share at a time ─────────────────────────────────────────────

describe("one screen share at a time", () => {
  it("a second click while the first picker is pending: the first's late result is unpublished, the second wins, one picture left", async () => {
    const first = deferred<ShareResult>();
    setScreenShareEnabled.mockReturnValueOnce(first.promise).mockResolvedValueOnce(share("B", true));
    const { call } = await load();
    const one = call.setScreenShare(true);
    await flush();
    await call.setScreenShare(true);
    expect(call.screen).toBe(true);
    first.resolve(share("A", true)); // the picker the first click opened finally answers
    await one;
    await flush();
    expect(call.screen).toBe(true);
    expect(pubsOf("screen_share")).toEqual(["B"]);
    expect(pubsOf("screen_share_audio")).toEqual(["B-audio"]); // the newer share's sound is kept, the old one's is gone
    expect(timeline).toContain("unpub:A");
  });

  it("native sound (macOS): a replaced share's late result never unpublishes the newer share's native sound", async () => {
    const first = deferred<ShareResult>();
    setScreenShareEnabled.mockReturnValueOnce(first.promise).mockResolvedValueOnce(share("B"));
    localStorage.setItem("treehouse.screenSound.text", "1");
    const { call } = await load({ native: true });
    (lastRoom.localParticipant.publishTrack as unknown as { mockImplementation(f: (track: unknown) => Promise<unknown>): void }).mockImplementation(async (track) => {
      lastRoom.localParticipant.pubs.push({ source: "screen_share_audio", track } as never);
      return {};
    });
    const one = call.setScreenShare(true);
    await flush();
    await call.setScreenShare(true);
    await flush();
    expect(pubsOf("screen_share_audio")).toEqual(["snd"]); // B's native sound is up
    first.resolve(share("A"));
    await one;
    await flush();
    expect(call.screen).toBe(true);
    expect(pubsOf("screen_share")).toEqual(["B"]); // A's picture is gone
    expect(pubsOf("screen_share_audio")).toEqual(["snd"]); // B's sound stays
  });

  it("A's late unpublish event does not end B: call.screen stays true, B's picture and native sound keep going", async () => {
    const first = deferred<ShareResult>();
    setScreenShareEnabled.mockReturnValueOnce(first.promise).mockResolvedValueOnce(share("B"));
    localStorage.setItem("treehouse.screenSound.text", "1");
    const { call } = await load({ native: true });
    (lastRoom.localParticipant.publishTrack as unknown as { mockImplementation(f: (track: unknown) => Promise<unknown>): void }).mockImplementation(async (track) => {
      lastRoom.localParticipant.pubs.push({ source: "screen_share_audio", track } as never);
      return {};
    });
    const one = call.setScreenShare(true);
    await flush();
    await call.setScreenShare(true);
    await flush();
    first.resolve(share("A"));
    await one;
    await flush();
    expect(call.screen).toBe(true);
    expect(pubsOf("screen_share")).toEqual(["B"]);
    expect(pubsOf("screen_share_audio")).toEqual(["snd"]);
    expect(timeline).not.toContain("unpub:snd");
  });

  it("Stop with a late A whose sound arrives mid-Stop leaves no ScreenShareAudio", async () => {
    const first = deferred<ShareResult>();
    setScreenShareEnabled.mockReturnValueOnce(first.promise).mockResolvedValueOnce(undefined);
    const { call } = await load();
    const one = call.setScreenShare(true);
    await flush();
    const stop = call.setScreenShare(false);
    first.resolve(share("A", true));
    await Promise.all([one, stop]);
    await flush();
    expect(call.screen).toBe(false);
    expect(pubsOf("screen_share")).toEqual([]);
    expect(pubsOf("screen_share_audio")).toEqual([]);
  });

  it("order: every old publication is unpublished before LiveKit is asked for the new share", async () => {
    setScreenShareEnabled.mockResolvedValueOnce(share("A", true)).mockResolvedValueOnce(share("B"));
    const { call } = await load();
    await call.setScreenShare(true);
    timeline.length = 0;
    await call.setScreenShare(true);
    const ask = timeline.indexOf("ask:true");
    expect(ask).toBeGreaterThan(-1);
    expect(timeline.indexOf("unpub:A")).toBeGreaterThan(-1);
    expect(timeline.indexOf("unpub:A")).toBeLessThan(ask);
    expect(timeline.indexOf("unpub:A-audio")).toBeGreaterThan(-1);
    expect(timeline.indexOf("unpub:A-audio")).toBeLessThan(ask);
    expect(pubsOf("screen_share")).toEqual(["B"]);
    expect(pubsOf("screen_share_audio")).toEqual([]);
  });

  it("Stop with 2+ screen publications removes them all", async () => {
    setScreenShareEnabled.mockResolvedValue(undefined);
    const { call } = await load();
    const lp = lastRoom.localParticipant;
    const [a, b] = [share("A", true), share("B", true)];
    lp.pubs.push(a, a.audioPub!, b, b.audioPub!);
    await call.setScreenShare(false);
    expect(lp.pubs.filter((p) => p.source.startsWith("screen_share"))).toHaveLength(0);
    expect(call.screen).toBe(false);
  });

  it("Stop while a share is still in flight: the late result is unpublished and call.screen stays false", async () => {
    const first = deferred<ShareResult>();
    setScreenShareEnabled.mockReturnValueOnce(first.promise).mockResolvedValueOnce(undefined);
    const { call } = await load();
    const one = call.setScreenShare(true);
    await flush();
    await call.setScreenShare(false);
    first.resolve(share("A", true));
    await one;
    await flush();
    expect(call.screen).toBe(false);
    expect(pubsOf("screen_share")).toEqual([]);
    expect(pubsOf("screen_share_audio")).toEqual([]);
  });

  it("lateShare keeps a newer share's sound but drops the late one's (Windows web sound)", async () => {
    const first = deferred<ShareResult>();
    setScreenShareEnabled.mockReturnValueOnce(first.promise).mockResolvedValueOnce(share("B", true));
    const { call } = await load();
    const one = call.setScreenShare(true);
    await flush();
    await call.setScreenShare(true);
    first.resolve(share("A", true));
    await one;
    await flush();
    expect(timeline).toContain("unpub:A-audio");
    expect(timeline).not.toContain("unpub:B-audio");
    expect(pubsOf("screen_share_audio")).toEqual(["B-audio"]);
  });

  it("a rapid triple click ends with exactly one share", async () => {
    let n = 0;
    setScreenShareEnabled.mockImplementation(async () => share("S" + ++n, true));
    const { call } = await load();
    await Promise.all([call.setScreenShare(true), call.setScreenShare(true), call.setScreenShare(true)]);
    await flush();
    expect(call.screen).toBe(true);
    expect(pubsOf("screen_share")).toHaveLength(1);
    expect(pubsOf("screen_share_audio")).toHaveLength(1);
  });
});

// ─── the boost context is only made when needed ──────────────────────

describe("boost audio context lifetime", () => {
  it("no AudioContext unless a member is boosted above 100%", async () => {
    const { setMemberVolume } = await load();
    const base = contexts;
    subscribe(remote(7, ["microphone"]));
    setMemberVolume(7, 100);
    setMemberVolume(7, 30);
    expect(contexts).toBe(base);
    setMemberVolume(7, 120);
    expect(contexts).toBe(base + 1);
  });

  it("teardown then a new call re-routes in a fresh context", async () => {
    localStorage.setItem("treehouse.memberVolume.7", "150");
    const { call } = await load();
    const p = remote(7, ["microphone"]);
    subscribe(p);
    expect(gainNodes.map((g) => g.gain.value)).toEqual([1.5]);
    const first = contexts;
    await call.leave();
    gainNodes = [];
    await call.join(6);
    subscribe(remote(7, ["microphone"]));
    expect(contexts).toBe(first + 1);
    expect(gainNodes.map((g) => g.gain.value)).toEqual([1.5]);
    expect(elementSources).toBe(2);
  });
});
