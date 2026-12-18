import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// ─── fakes ───────────────────────────────────────────────────────────

type Handler = (...a: unknown[]) => void;
interface FakeTrack { kind: string; source: string; attach: () => HTMLAudioElement; detach: () => HTMLAudioElement[]; mediaStreamTrack: { readyState: string } }
interface FakePub { source: string; kind: string; track: FakeTrack | undefined; isMuted: boolean; isSubscribed: boolean }

let gainNodes: { gain: { value: number } }[] = [];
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
    getTrackPublication: vi.fn((): FakePub | undefined => undefined),
    publishTrack: vi.fn(async () => ({})),
    unpublishTrack: vi.fn(async () => ({})),
    setCameraEnabled: vi.fn(async () => undefined),
    setScreenShareEnabled,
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
    const track: FakeTrack = {
      kind: "audio", source, mediaStreamTrack: { readyState: "live" },
      attach: () => document.createElement("audio"),
      detach: () => [],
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

const livePub = () => ({ source: "screen_share", track: { mediaStreamTrack: { readyState: "live" } } });

beforeEach(() => {
  localStorage.clear();
  document.body.innerHTML = "";
  gainNodes = [];
  shareResults.length = 0;
  setScreenShareEnabled.mockReset();
  getDisplayMedia.mockReset();
  const node = () => ({ connect: (n: unknown) => n, disconnect() {} });
  vi.stubGlobal("AudioContext", class {
    state = "running"; destination = node();
    createGain() { const g = { ...node(), gain: { value: 1 } }; gainNodes.push(g); return g; }
    createMediaStreamSource() { return node(); }
    createMediaElementSource() { return node(); }
    createMediaStreamDestination() { return { ...node(), stream: { getAudioTracks: () => [{}] } }; }
    createAnalyser() { return { ...node(), fftSize: 0, getFloatTimeDomainData() {} }; }
    async resume() {} async close() {}
  });
  if (typeof MediaStream === "undefined") vi.stubGlobal("MediaStream", class { constructor(public t?: unknown[]) {} });
  Object.defineProperty(navigator, "mediaDevices", { value: { getDisplayMedia }, configurable: true });
});
afterEach(() => { vi.unstubAllGlobals(); vi.doUnmock("livekit-client"); });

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
    setScreenShareEnabled.mockResolvedValue(livePub());
    const { call } = await load({ native });
    await call.setScreenShare(true);
    lastRoom.emit("localTrackUnpublished", { source: "screen_share", track: { mediaStreamTrack: { readyState: "ended" } } });
    expect(call.screen).toBe(false);
    await call.setScreenShare(true);
    expect(setScreenShareEnabled).toHaveBeenCalledTimes(2);
    expect(call.screen).toBe(true);
  });

  it.each([
    ["NotAllowedError", "denied"],
    ["NotReadableError", "failed"],
    ["AbortError", "failed"],
  ])("surfaces %s as a capture problem, never silently", async (name, problem) => {
    const err = new Error("boom"); err.name = name;
    setScreenShareEnabled.mockRejectedValueOnce(err).mockResolvedValueOnce(livePub());
    const { call, events } = await load({ native });
    await call.setScreenShare(true);
    expect(call.screen).toBe(false);
    expect(events).toContainEqual({ type: "capture", kind: "screen", problem });
    await call.setScreenShare(true); // and a later attempt still works
    expect(call.screen).toBe(true);
  });
});
