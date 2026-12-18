// The main window: sidebar, The Deck, voice rooms and room chat.
// Everything shown comes from the server; buttons hidden here are still
// refused by the server.
import { invoke } from "@tauri-apps/api/core";
import { api } from "../api";
import type { Gif, LiveEvent, Me, Message, Person, Presence, Room, Treehouse, VoiceMember } from "../api/types";
import { errorText, isApiError } from "../api/types";
import { go, register, session } from "../app";
import { personAvatar } from "../avatars";
import { inkText, tint } from "../colors";
import { chime, notificationsOn, setNotifications } from "../notify";
import { playJoinSound, playSound, preloadSounds } from "../sounds";
import { prefs } from "../voice";
import { lookIsOn, MASKS } from "../effects/support";
import { call, resetMemberVolume, setMemberVolume, type CallEvent, type Capture, type Video } from "../call";
import { popout } from "../popout";
import { effectTile, maskMatches } from "../effects/picker";
import { format as formatKey, load as loadHotkeys, matches, toAccelerator } from "../hotkeys";
import { ago, h, icon, icons, mount, time, toast } from "../dom";
import { t, tn } from "../i18n";

const EMOJI = ["😂", "😭", "💀", "🔥", "💯", "❤️", "👍", "👎", "😎", "🥲", "😴", "🤔", "😤", "🙃", "😅", "🤯", "🥳", "😈", "👀", "🙏", "🫡", "🤝", "👋", "🎮", "🕹️", "🏆", "⚡", "✨", "🎉", "🍕", "🍿", "🥤", "🌙", "⭐", "🦉", "🌲", "🎧", "🎤", "📣", "✅", "❌", "⏰"];

const PRESENCES: Presence[] = ["online", "away", "busy", "brb"];
const presenceLabel = (p: Presence) => t(`presence.${p}`);
const statusPresets = (): [string, string][] => [["🎮", t("home.preset.game")], ["📚", t("home.preset.homework")], ["🍕", t("home.preset.eating")], ["🎧", t("home.preset.music")], ["😴", t("home.preset.sleeping")]];

// Last reactions you used, for the hover toolbar (a per-computer convenience).
const RECENT_KEY = "treehouse.recentEmoji";
function recentEmoji(): string[] {
  try {
    const list = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "null");
    if (Array.isArray(list) && list.length) return list.slice(0, 3);
  } catch { /* defaults */ }
  return ["👍", "😂", "🔥"];
}
function rememberEmoji(e: string) {
  const list = [e, ...recentEmoji().filter((x) => x !== e)].slice(0, 3);
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(list)); } catch { /* preference only */ }
}

const commands = () => [
  { name: "giphy", arg: t("home.cmd.giphyArg"), help: t("home.cmd.giphyHelp") },
  { name: "shrug", arg: t("home.cmd.shrugArg"), help: t("home.cmd.shrugHelp") },
  { name: "roll", arg: "", help: t("home.cmd.rollHelp") },
  { name: "me", arg: t("home.cmd.meArg"), help: t("home.cmd.meHelp") },
];

type View = { kind: "deck" } | { kind: "voice"; roomId: number };

register("home", (root) => {
  if (!session.me) { go({ name: "find" }); return; }
  const me: Me = session.me;

  // ── state (a view of what the server sent) ──
  let people = new Map<number, Person>();
  /** Admins only: blocked accounts, listed so they can be unblocked. */
  let blockedPeople: Person[] = [];
  let rooms: Room[] = [];
  let treehouse: Treehouse = { name: session.server?.name ?? "Treehouse", version: "", message_ttl_hours: 72, max_voice_rooms: 3, gifs: false };
  let offline = false;
  // Coming back from Settings mid-call opens the call again.
  let view: View = call.roomId !== null ? { kind: "voice", roomId: call.roomId } : { kind: "deck" };
  let roomChatOpen = false;
  let deckMentions = 0;
  /** Whose screen is large when several people share. */
  let spotlight: number | null = null;
  let problem: { kind: Capture; problem: "denied" | "missing" | "unsupported" | "failed" | "cancelled-or-blocked"; sound?: boolean } | null = null;
  const cache = new Map<number, Message[]>();

  const deck = () => rooms.find((r) => r.kind === "deck");
  const voiceRooms = () => rooms.filter((r) => r.kind === "voice");
  /** The room your call is in (connecting, connected or reconnecting). */
  const myVoiceRoom = () => voiceRooms().find((r) => r.id === call.roomId);
  const person = (id: number): Person => people.get(id) ?? { id, username: "gone", display_name: t("home.someone"), color: "#7C8BA8", role: "member", is_owner: false, blocked: false, online: false, avatar: null, status: "online", status_emoji: null, status_text: null, join_sound: "none", leave_sound: "none" };

  // ── layout ──
  const sidebar = h("aside", { class: "sidebar" });
  const main = h("main", { class: "main" });
  const side = h("aside", { class: "roomchat", hidden: true });
  const crew = h("aside", { class: "crew", "aria-label": t("home.people") });
  mount(root, h("div", { class: "home" }, sidebar, main, crew, side));

  const ROLE_TAG: Record<string, string> = { admin: t("role.admin"), moderator: t("home.roleTagMod") };

  /** Right column in The Deck: who's here, online first. */
  function renderCrew() {
    crew.hidden = view.kind !== "deck";
    if (crew.hidden) return;
    const all = [...people.values()].sort((a, b) => a.display_name.localeCompare(b.display_name));
    const row = (p: Person) => {
      const inVoice = voiceRooms().find((r) => r.members.some((m) => m.user_id === p.id));
      const manage = canManage(p);
      const open = (e: Event) => { e.stopPropagation(); personMenu(p, e.currentTarget as HTMLElement); };
      return h("li", { class: `crew-row ${p.online ? "" : "away"} ${manage ? "manage" : ""}`, onclick: manage ? open : undefined },
        h("span", { class: "me-avatar" }, personAvatar(p, 32), p.online && h("span", { class: `online-dot sm ${p.status}` })),
        h("span", { class: "grow col min0" },
          h("span", { class: "crew-name", title: p.display_name }, p.display_name, p.id === me.id ? t("home.youSuffix") : ""),
          p.blocked ? h("span", { class: "ember small" }, t("home.blockedHint"))
            : inVoice ? h("span", { class: "leaf small" }, t("home.inRoom", { room: inVoice.name }))
            : p.status_text || p.status_emoji ? h("span", { class: "muted small ellipsis", title: statusLine(p) }, statusLine(p))
            : p.online && p.status !== "online" ? h("span", { class: `small presence-${p.status}` }, presenceLabel(p.status))
            : h("span", { class: "muted small" }, `@${p.username}`)),
        ROLE_TAG[p.role] && h("span", { class: `role-tag ${p.role}` }, ROLE_TAG[p.role]),
        manage && h("button", { class: "crew-more", type: "button", "aria-haspopup": "menu", "aria-label": t("home.personOptionsFor", { name: p.display_name }), onclick: open }, icon("more", 18)));
    };
    const online = all.filter((p) => p.online);
    const away = all.filter((p) => !p.online);
    mount(crew,
      h("h2", { class: "crew-title" }, t("home.people")),
      h("p", { class: "sb-label" }, t("home.onlineCount", { n: online.length })),
      h("ul", { class: "crew-list" }, online.map(row)),
      away.length > 0 && h("p", { class: "sb-label" }, t("home.offlineCount", { n: away.length })),
      away.length > 0 && h("ul", { class: "crew-list" }, away.map(row)),
      blockedPeople.length > 0 && h("p", { class: "sb-label" }, t("home.blockedCount", { n: blockedPeople.length })),
      blockedPeople.length > 0 && h("ul", { class: "crew-list" }, blockedPeople.map(row)));
  }

  /** Custom status as one line: emoji and text. */
  function statusLine(p: Person) { return `${p.status_emoji ?? ""} ${p.status_text ?? ""}`.trim(); }

  /** Whether to offer the people menu. Only hides it: the server decides (spec §2). */
  function canManage(p: Person) {
    return me.role === "admin" && p.id !== me.id && !p.is_owner && (p.role !== "admin" || me.is_owner);
  }

  /** Admin menu on a People row: role, block, unblock. Changes arrive back as a `people` event. */
  function personMenu(p: Person, anchor: HTMLElement) {
    document.querySelector(".person-menu")?.remove();
    const rect = anchor.getBoundingClientRect();
    const menu = h("div", { class: "status-menu person-menu", role: "menu", style: { left: `${Math.max(12, Math.min(rect.right - 300, innerWidth - 312))}px`, top: `${Math.min(rect.bottom + 6, innerHeight - 320)}px` } });
    const close = () => { menu.remove(); removeEventListener("mousedown", outside, true); removeEventListener("keydown", esc, true); };
    const outside = (e: MouseEvent) => { if (!menu.contains(e.target as Node)) close(); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); close(); } };
    const run = async (action: () => Promise<void>) => {
      try { await action(); close(); } catch (e) { toast(errorText(e), "error"); }
    };
    const confirmBox = (text: string, label: string, danger: boolean, action: () => Promise<void>) =>
      h("div", { class: `sm-confirm ${danger ? "" : "calm"}` },
        h("p", { class: "small" }, text),
        h("div", { class: "row gap-6" },
          h("button", { class: `btn ${danger ? "danger" : "primary"} sm`, type: "button", onclick: () => run(action) }, label),
          h("button", { class: "btn ghost sm", type: "button", onclick: () => draw() }, t("common.cancel"))));
    const roleItem = (role: Person["role"]) =>
      h("button", { class: `sm-item ${p.role === role ? "on" : ""}`, type: "button", role: "menuitemradio", "aria-checked": String(p.role === role),
        onclick: () => {
          if (p.role === role) return;
          if (role === "admin") draw("admin");
          else void run(() => api.setRole(p.id, role));
        } },
        h("span", { class: "grow" }, t(`role.${role}`)), p.role === role && icon("check", 16));
    const draw = (confirming?: "admin" | "block") => mount(menu,
      h("div", { class: "sm-head col start" }, h("strong", null, p.display_name), h("span", { class: "muted small" }, `@${p.username}`)),
      p.blocked
        ? h("button", { class: "sm-item", type: "button", role: "menuitem", onclick: () => run(() => api.unblock(p.id)) }, t("home.unblock"))
        : [
            h("p", { class: "sb-label sm-label" }, t("home.roleHint")),
            confirming === "admin"
              ? confirmBox(t("home.makeAdminQ", { name: p.display_name }), t("home.makeAdmin"), false, () => api.setRole(p.id, "admin"))
              : (["member", "moderator", "admin"] as const).map(roleItem),
            h("div", { class: "sm-sep" }),
            confirming === "block"
              ? confirmBox(t("home.blockQ", { name: p.display_name }), t("home.block"), true, () => api.block(p.id))
              : h("button", { class: "sm-item danger", type: "button", role: "menuitem", onclick: () => draw("block") }, t("home.block")),
          ]);
    draw();
    document.body.appendChild(menu);
    setTimeout(() => { addEventListener("mousedown", outside, true); addEventListener("keydown", esc, true); });
  }

  const keys = loadHotkeys();

  // ─── Sidebar ─────────────────────────────────────────────────────

  function renderSidebar() {
    renderCrew();
    const online = [...people.values()].filter((p) => p.online).length;
    const inVoice = voiceRooms().reduce((n, r) => n + r.members.length, 0);
    const d = deck();
    const current = myVoiceRoom();
    mount(sidebar,
      h("header", { class: "sb-head" },
        h("img", { src: "/logo.png", alt: "", width: 44, height: 44, class: "sb-logo" }),
        h("div", { class: "grow col min0" }, h("strong", { class: "sb-title" }, treehouse.name), offline ? h("span", { class: "lantern small" }, t("home.reconnecting")) : h("span", { class: "muted small" }, t("home.headerCounts", { online, voice: inVoice }))),
        h("button", { class: "icon-btn", "aria-label": t("home.settings"), title: t("home.settings"), onclick: () => go({ name: "settings" }) }, icon("gear", 22)),
      ),
      h("nav", { class: "sb-scroll" },
        h("p", { class: "sb-label" }, t("home.chat")),
        d && (renaming === d.id ? renameRow(d) : h("div", { class: "sb-row-wrap" },
          h("button", { class: `sb-row ${view.kind === "deck" ? "active" : ""}`, onclick: () => show({ kind: "deck" }) },
            icon("hash", 20, "muted"), h("span", { class: "grow" }, d.slug),
            deckMentions > 0 && view.kind !== "deck" && h("span", { class: "badge lantern" }, `@${deckMentions}`)),
          me.role === "admin" && roomMenuButton(d))),
        h("p", { class: "sb-label" }, t("home.voiceRooms")),
        voiceRooms().map((r) => [
          renaming === r.id ? renameRow(r) : h("div", { class: "sb-row-wrap" },
            h("button", { class: `sb-row ${view.kind === "voice" && view.roomId === r.id ? "active" : ""}`,
              title: r.id === call.roomId ? r.name : t("home.dblClickToJoin", { room: r.name }),
              onclick: () => previewRoom(r), ondblclick: () => void joinRoom(r) },
              icon("speaker", 20, "muted"), h("span", { class: "grow" }, r.name),
              r.members.length > 0 && h("span", { class: "badge leaf" }, String(r.members.length))),
            me.role === "admin" && roomMenuButton(r)),
          r.members.length > 0 && h("ul", { class: "sb-members", "data-room": String(r.id) }, r.members.map((m) => {
            const p = person(m.user_id);
            const talking = r.id === call.roomId && call.speaking.includes(m.user_id);
            return h("li", { "data-user": String(m.user_id), class: talking ? "speaking" : "" },
              personAvatar(p, 24, "sb-av"),
              h("span", { class: "grow" }, p.display_name, p.id === me.id ? t("home.youSuffix") : ""),
              m.screen && h("span", { title: t("home.sharingScreen"), class: "row" }, icon("monitor", 18, "lantern")),
              m.muted && h("span", { title: t("home.muted"), class: "row" }, icon("micOff", 18, "ember")),
              m.camera && h("span", { title: t("home.cameraOn"), class: "row" }, icon("video", 18, "leaf")));
          })),
        ]),
        me.role === "admin" && newRoomControl(),
      ),
      current && h("div", { class: "sb-voice" },
        h("button", { class: "grow col sb-voice-info", title: t("home.openTheRoom"), onclick: () => show({ kind: "voice", roomId: current.id }) },
          call.status === "connected"
            ? h("span", { class: "leaf strong" }, h("span", { class: "dot" }), t("home.voiceConnected"))
            : h("span", { class: "lantern strong" }, h("span", { class: "dot" }), call.status === "connecting" ? t("home.connecting") : t("home.reconnecting")),
          h("span", { class: "small" }, current.name)),
        h("button", { class: "icon-btn danger", "aria-label": t("home.leaveVoice"), title: t("home.leaveVoice"), onclick: () => leave() }, icon("hangup", 22))),
      h("footer", { class: "sb-me" },
        h("button", { class: "me-button", type: "button", "aria-haspopup": "menu", "aria-label": t("home.statusAndSettings"), onclick: (e: Event) => statusMenu(e.currentTarget as HTMLElement) },
          h("span", { class: "me-avatar" }, personAvatar(me, 40), h("span", { class: `online-dot ${me.status}` })),
          h("span", { class: "grow col min0" }, h("strong", null, me.display_name),
            h("span", { class: "muted small ellipsis" }, me.status_text || me.status_emoji ? `${me.status_emoji ?? ""} ${me.status_text ?? ""}`.trim() : presenceLabel(me.status)))),
        h("button", { class: `icon-btn ${call.muted ? "ember" : ""}`, "aria-pressed": String(call.muted), "aria-label": t(call.muted ? "home.unmute" : "home.mute", { key: formatKey(keys.mute) }), title: t(call.muted ? "home.unmute" : "home.mute", { key: formatKey(keys.mute) }), onclick: toggleMute }, icon(call.muted ? "micOff" : "mic", 22)),
        h("button", { class: `icon-btn ${call.deafened ? "ember" : ""}`, "aria-pressed": String(call.deafened), "aria-label": t(call.deafened ? "home.undeafen" : "home.deafen", { key: formatKey(keys.deafen) }), title: t(call.deafened ? "home.undeafen" : "home.deafen", { key: formatKey(keys.deafen) }), onclick: toggleDeafen }, icon(call.deafened ? "headphonesOff" : "headphones", 22)),
      ),
    );
  }

  // ─── Messages ────────────────────────────────────────────────────

  function renderBody(text: string, mentions: number[]): (Node | string)[] {
    const out: (Node | string)[] = [];
    const re = /(@[A-Za-z0-9_.-]+|#[a-z0-9-]+)/gi;
    let last = 0;
    for (const m of text.matchAll(re)) {
      const tok = m[0];
      const i = m.index ?? 0;
      out.push(text.slice(last, i));
      last = i + tok.length;
      if (tok.startsWith("@")) {
        const p = [...people.values()].find((x) => x.username.toLowerCase() === tok.slice(1).toLowerCase());
        out.push(p && mentions.includes(p.id) ? h("span", { class: `mention ${p.id === me.id ? "me" : ""}` }, `@${p.display_name}`) : tok);
      } else {
        const r = rooms.find((x) => x.slug === tok.slice(1).toLowerCase());
        out.push(r ? roomChip(r) : tok);
      }
    }
    out.push(text.slice(last));
    return out;
  }

  function roomChip(r: Room) {
    const chip = h("button", { class: "room-chip", type: "button" },
      icon(r.kind === "voice" ? "speaker" : "hash", 16), r.name,
      r.kind === "voice" && r.members.length > 0 && h("span", { class: "badge leaf sm" }, t("home.inVoice", { n: r.members.length })));
    chip.onclick = () => (r.kind === "voice" ? roomPreview(r, chip) : show({ kind: "deck" }));
    return chip;
  }

  function roomPreview(r: Room, anchor: HTMLElement) {
    document.querySelector(".popover")?.remove();
    const rect = anchor.getBoundingClientRect();
    const full = r.capacity !== null && r.members.length >= r.capacity;
    const inIt = r.id === call.roomId;
    const pop = h("div", { class: "popover", role: "dialog", "aria-label": r.name, style: { left: `${Math.min(rect.left, innerWidth - 320)}px`, top: `${rect.bottom + 8}px` } },
      h("div", { class: "row gap-10" }, icon("speaker", 20, "lantern"), h("strong", { class: "grow" }, r.name),
        h("button", { class: "icon-btn sm", "aria-label": t("common.close"), onclick: () => pop.remove() }, icon("close", 18))),
      h("p", { class: "muted small" }, r.members.length ? (r.capacity ? t("home.inVoiceOf", { n: r.members.length, cap: r.capacity }) : t("home.inVoice", { n: r.members.length })) : t("home.nobodyYet")),
      r.members.length > 0 && h("div", { class: "row gap-6 wrap" }, r.members.map((m) => { const p = person(m.user_id); return h("span", { class: "chip" }, personAvatar(p, 20), p.display_name); })),
      h("button", { class: "btn primary sm", disabled: full && !inIt, onclick: () => { pop.remove(); void openRoom(r); } }, inIt ? t("home.openRoom") : full ? t("home.roomFull") : t("home.join")),
    );
    document.body.appendChild(pop);
    const close = (e: MouseEvent) => { if (!pop.contains(e.target as Node)) { pop.remove(); removeEventListener("mousedown", close); } };
    setTimeout(() => addEventListener("mousedown", close));
  }

  function messageEl(m: Message, compact = false) {
    const p = person(m.author_id);
    const mentionsMe = m.mentions.includes(me.id);
    const canDelete = m.author_id === me.id || me.role !== "member";
    let content: Node | (Node | string)[];
    if (m.kind === "gif" && m.gif) {
      content = h("div", { class: "gif-msg" },
        h("div", { class: "gif-frame" }, h("img", { src: m.gif.url, alt: m.gif.title, loading: "lazy" }), h("span", { class: "gif-tag" }, "GIF")),
        m.gif.query && h("span", { class: "muted small" }, `/giphy ${m.gif.query}`));
    } else if (m.kind === "roll" && m.roll) {
      content = h("div", { class: "roll" }, icon("dice", 20, "lantern"), `${t("home.rolled")} `, h("strong", { class: "roll-n" }, String(m.roll.value)), h("span", { class: "muted small" }, t("home.outOf", { max: m.roll.max })));
    } else if (m.kind === "action") {
      content = h("p", { class: "body action" }, `${p.display_name} ${m.body ?? ""}`);
    } else {
      content = h("p", { class: "body" }, renderBody(m.body ?? "", m.mentions));
    }
    // Inline "add" chip only after existing reactions (Slack-style); otherwise use the hover toolbar.
    const reactBtn = m.reactions.length > 0 && h("button", { class: "reaction add", type: "button", "aria-label": t("home.addReaction"), title: t("home.addReaction") }, icon("smilePlus", 18));
    if (reactBtn) reactBtn.onclick = () => emojiPicker(reactBtn, (e) => void react(m, e, true));
    const tools = messageTools(m, p, canDelete);
    // `/me` is a status line, like "joined" or "muted": one row, no repeated header.
    if (m.kind === "action") {
      return h("article", { class: `msg status ${compact ? "compact" : ""}`, "data-id": String(m.id) },
        // Same avatar column as regular messages, so names and text line up.
        h("span", { class: "status-slot" }, personAvatar(p, 22)),
        h("div", { class: "msg-main" },
          h("p", { class: "status-line" },
            inkText(h("strong", null, p.display_name), p.color), " ",
            h("em", null, m.body ?? ""),
            h("time", { class: "muted small", datetime: m.created_at }, time(m.created_at))),
          m.reactions.length > 0 && h("div", { class: "reactions" },
            m.reactions.map((r) => reactionChip(m, r.emoji, r.user_ids)), reactBtn)),
        tools);
    }
    return h("article", { class: `msg ${mentionsMe ? "mentioned" : ""} ${compact ? "compact" : ""}`, "data-id": String(m.id) },
      personAvatar(p, compact ? 36 : 44),
      h("div", { class: "msg-main" },
        h("div", { class: "msg-head" }, inkText(h("strong", null, p.display_name), p.color), statusTag(p), h("time", { class: "muted small", datetime: m.created_at }, time(m.created_at))),
        content,
        m.reactions.length > 0 && h("div", { class: "reactions" },
          m.reactions.map((r) => reactionChip(m, r.emoji, r.user_ids)), reactBtn),
      ),
      tools,
    );
  }

  /** Slack-style hover toolbar: recent reactions, add reaction, reply, delete. */
  function messageTools(m: Message, author: Person, canDelete: boolean) {
    const bar = h("div", { class: "msg-tools", role: "toolbar", "aria-label": t("home.messageActions") });
    const quick = recentEmoji().map((e) => {
      const mine = m.reactions.some((r) => r.emoji === e && r.user_ids.includes(me.id));
      return h("button", { class: `tool emoji-tool ${mine ? "on" : ""}`, type: "button", title: mine ? t("home.removeReaction", { emoji: e }) : t("home.react", { emoji: e }), "aria-label": mine ? t("home.removeReaction", { emoji: e }) : t("home.reactWith", { emoji: e }),
        onclick: () => void react(m, e, !mine) }, e);
    });
    const add = h("button", { class: "tool", type: "button", title: t("home.addReaction"), "aria-label": t("home.addReaction") }, icon("smilePlus", 18));
    add.onclick = () => emojiPicker(add, (e) => void react(m, e, true));
    const reply = h("button", { class: "tool", type: "button", title: t("home.replyTo", { name: author.display_name }), "aria-label": t("home.replyTo", { name: author.display_name }),
      onclick: () => replyTo(m.channel_id, author) }, icon("reply", 18));
    const del = canDelete && h("button", { class: "tool danger", type: "button", title: t("common.delete"), "aria-label": t("home.deleteMessage") }, icon("trash", 18));
    if (del) del.onclick = () => confirmDelete(m, bar);
    mount(bar, quick, h("span", { class: "tool-sep" }), add, author.id !== me.id && reply, del);
    return bar;
  }

  /** Reply = mention them in the message box (Treehouse has no threads). */
  function replyTo(channel: number, author: Person) {
    const input = composerInputs.get(channel);
    if (!input) return;
    const tag = `@${author.username} `;
    if (!input.value.startsWith(tag)) input.value = tag + input.value.replace(/^\s+/, "");
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }

  /** "You", "Ana and Leo", "You, Ana and 3 others" — who reacted, you first. */
  function reactedBy(userIds: number[]): string {
    const names = [...userIds].sort((a, b) => Number(b === me.id) - Number(a === me.id))
      .map((id) => (id === me.id ? t("home.youCap") : person(id).display_name));
    if (names.length > 4) return tn("home.andOthers", names.length - 3, { list: names.slice(0, 3).join(", ") });
    return names.length > 1 ? t("home.andList", { list: names.slice(0, -1).join(", "), last: names[names.length - 1] }) : names[0] ?? "";
  }

  function reactionChip(m: Message, emoji: string, userIds: number[]) {
    const mine = userIds.includes(me.id);
    const who = userIds.length === 1 && mine ? t("home.youReacted") : tn("home.reacted", userIds.length, { who: reactedBy(userIds) });
    return h("button", { class: `reaction ${mine ? "mine" : ""}`, "aria-pressed": String(mine), "aria-label": `${emoji} ${userIds.length}: ${who}`,
      "data-tip": who, onclick: () => void react(m, emoji, !mine) },
      h("span", { class: "emoji" }, emoji), String(userIds.length));
  }

  async function react(m: Message, emoji: string, on: boolean) {
    if (on) rememberEmoji(emoji);
    try {
      m.reactions = await api.react(m.id, emoji, on);
      refreshLists(m.channel_id);
    } catch (e) { toast(errorText(e), "error"); }
  }

  /** Ask in place before deleting: the bin turns into "Delete for everyone? Delete / Cancel". */
  function confirmDelete(m: Message, actions: HTMLElement) {
    const kids = [...actions.childNodes];
    const restore = () => { actions.classList.remove("confirming"); mount(actions, kids); document.removeEventListener("keydown", onEsc, true); };
    const onEsc = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); restore(); } };
    const yes = h("button", { class: "btn danger sm", type: "button" }, t("common.delete"));
    yes.onclick = async () => {
      yes.disabled = true;
      try {
        await api.deleteMessage(m.id);
        document.removeEventListener("keydown", onEsc, true);
        removeMessage(m.channel_id, m.id);
      } catch (e) { toast(errorText(e), "error"); restore(); }
    };
    actions.classList.add("confirming");
    mount(actions,
      h("span", { class: "small" }, m.author_id === me.id ? t("home.deleteForEveryone") : t("home.deleteTheirs")),
      yes,
      h("button", { class: "btn ghost sm", type: "button", onclick: restore }, t("common.cancel")));
    document.addEventListener("keydown", onEsc, true);
    yes.focus();
  }

  /** Message boxes on screen, by channel (for Reply). */
  const composerInputs = new Map<number, HTMLInputElement>();

  /** Message lists currently on screen, by channel. */
  const lists = new Map<number, { el: HTMLElement; compact: boolean }>();

  function messageList(channel: number, compact: boolean) {
    const el = h("div", { class: "messages", role: "log", "aria-live": "polite" });
    // Stay pinned to the newest message while it's in view, also when GIFs finish loading.
    el.addEventListener("scroll", () => { el.dataset.stick = String(el.scrollHeight - el.scrollTop - el.clientHeight < 80); });
    el.addEventListener("load", () => { if (el.dataset.stick !== "false") el.scrollTop = el.scrollHeight; }, true);
    lists.set(channel, { el, compact });
    if (cache.has(channel)) fillList(channel);
    else {
      mount(el, h("p", { class: "muted center pad" }, t("common.loading")));
      api.messages(channel).then((ms) => { cache.set(channel, ms); fillList(channel); })
        .catch((e) => mount(el, h("p", { class: "muted center pad" }, errorText(e))));
    }
    return el;
  }

  function fillList(channel: number) {
    const l = lists.get(channel);
    if (!l) return;
    const stick = l.el.dataset.stick !== "false";
    const top = l.el.scrollTop;
    const ms = cache.get(channel) ?? [];
    mount(l.el, ms.length ? ms.map((m) => messageEl(m, l.compact)) : h("p", { class: "muted center pad" }, t("home.noMessages")));
    requestAnimationFrame(() => (l.el.scrollTop = stick ? l.el.scrollHeight : top));
  }

  const refreshLists = (channel: number) => { if (lists.has(channel)) fillList(channel); };

  function addMessage(m: Message) {
    const list = cache.get(m.channel_id);
    if (list && !list.some((x) => x.id === m.id)) {
      list.push(m);
      refreshLists(m.channel_id);
    }
  }

  /** Dissolve the message out (blur, fade, collapse), then drop it. Also used when someone else deletes. */
  function removeMessage(channel: number, id: number) {
    const list = cache.get(channel);
    if (!list) return;
    const i = list.findIndex((x) => x.id === id);
    if (i < 0) return;
    list.splice(i, 1);
    const el = lists.get(channel)?.el.querySelector<HTMLElement>(`.msg[data-id="${id}"]`);
    if (!el || matchMedia("(prefers-reduced-motion: reduce)").matches) { refreshLists(channel); return; }
    el.style.maxHeight = `${el.offsetHeight}px`;
    void el.offsetHeight; // start the transition from the real height
    el.classList.add("dissolving");
    setTimeout(() => refreshLists(channel), 420);
  }

  // ─── Composer and pickers ────────────────────────────────────────

  function composer(channel: number, placeholder: string) {
    const input = h("input", { class: "composer-input", placeholder, "aria-label": placeholder, maxlength: 2000, autocomplete: "off" });
    composerInputs.set(channel, input);
    const pop = h("div", { class: "composer-pop", hidden: true });
    const emojiBtn = h("button", { class: "icon-btn square", type: "button", "aria-label": t("home.emoji"), title: t("home.emoji") }, icon("smile", 24));
    const sendBtn = h("button", { class: "icon-btn square send", type: "submit", "aria-label": t("home.send"), title: t("home.send") }, icon("send", 24));
    let slashIndex = 0;

    const closePop = () => { pop.hidden = true; pop.replaceChildren(); };

    const slashMatches = () => {
      const v = input.value;
      if (!v.startsWith("/") || v.includes(" ")) return [];
      return commands().filter((c) => c.name.startsWith(v.slice(1).toLowerCase()));
    };

    const renderSlash = () => {
      const list = slashMatches();
      if (!list.length) { if (pop.dataset.kind === "slash") closePop(); return; }
      slashIndex = Math.min(slashIndex, list.length - 1);
      pop.dataset.kind = "slash";
      pop.hidden = false;
      mount(pop, h("p", { class: "pop-title" }, t("home.commands")), list.map((c, i) =>
        h("button", { type: "button", class: `cmd ${i === slashIndex ? "active" : ""}`, onmousedown: (e: Event) => { e.preventDefault(); pick(c.name); } },
          h("span", null, h("strong", { class: "lantern" }, `/${c.name}`), c.arg && h("span", { class: "muted" }, ` ${c.arg}`)),
          h("span", { class: "cmd-help" }, c.help))));
    };

    const pick = (name: string) => {
      input.value = `/${name} `;
      closePop();
      input.focus();
    };

    // ── @person and #room suggestions for the word at the cursor.
    type Suggestion = { insert: string; title: string; hint: string; face?: HTMLElement };
    let suggestIndex = 0;
    const tokenAtCursor = () => {
      const upto = input.value.slice(0, input.selectionStart ?? input.value.length);
      const m = upto.match(/(?:^|\s)([@#])([\w.-]*)$/);
      return m ? { sigil: m[1], query: m[2].toLowerCase(), start: upto.length - m[1].length - m[2].length } : null;
    };
    const suggestions = (): Suggestion[] => {
      const tok = tokenAtCursor();
      if (!tok) return [];
      if (tok.sigil === "@") {
        return [...people.values()]
          .filter((p) => p.id !== me.id && (p.username.toLowerCase().startsWith(tok.query) || p.display_name.toLowerCase().includes(tok.query)))
          .sort((a, b) => Number(b.online) - Number(a.online) || a.display_name.localeCompare(b.display_name))
          .slice(0, 6)
          .map((p) => ({ insert: `@${p.username}`, title: p.display_name, hint: `@${p.username}${p.online ? "" : t("home.offlineHint")}`, face: personAvatar(p, 24) }));
      }
      return rooms
        .filter((r) => r.slug.toLowerCase().startsWith(tok.query) || r.name.toLowerCase().includes(tok.query))
        .slice(0, 6)
        .map((r) => ({ insert: `#${r.slug}`, title: r.name, hint: r.kind === "voice" ? (r.members.length ? `#${r.slug} · ${t("home.inVoice", { n: r.members.length })}` : `#${r.slug}`) : `#${r.slug}` }));
    };
    const renderSuggest = () => {
      const list = suggestions();
      if (!list.length) { if (pop.dataset.kind === "suggest") closePop(); return; }
      suggestIndex = Math.min(suggestIndex, list.length - 1);
      pop.dataset.kind = "suggest";
      pop.hidden = false;
      const sigil = tokenAtCursor()?.sigil;
      mount(pop, h("p", { class: "pop-title" }, sigil === "@" ? t("home.people") : t("home.rooms")), list.map((s, i) =>
        h("button", { type: "button", class: `cmd suggest ${i === suggestIndex ? "active" : ""}`, onmousedown: (e: Event) => { e.preventDefault(); takeSuggestion(s); } },
          s.face ?? icon(s.insert.startsWith("#") ? "speaker" : "hash", 20, "muted"),
          h("span", { class: "grow col" }, h("strong", null, s.title), h("span", { class: "muted small" }, s.hint)))));
    };
    const takeSuggestion = (s: Suggestion) => {
      const tok = tokenAtCursor();
      if (!tok) return;
      const end = input.selectionStart ?? input.value.length;
      input.value = `${input.value.slice(0, tok.start)}${s.insert} ${input.value.slice(end)}`;
      const caret = tok.start + s.insert.length + 1;
      input.setSelectionRange(caret, caret);
      closePop();
      input.focus();
    };

    const gifPicker = async (q: string) => {
      pop.dataset.kind = "gif";
      pop.hidden = false;
      const grid = h("div", { class: "gif-grid" }, h("p", { class: "muted pad" }, t("home.lookingGifs")));
      // The server sends one batch; Shuffle deals the next 6 from it in random order.
      let all: Gif[] = [];
      let dealt = 0;
      const show = () => {
        if (dealt >= all.length) {
          all = all.map((g) => [Math.random(), g] as const).sort((a, b) => a[0] - b[0]).map(([, g]) => g);
          dealt = 0;
        }
        const gifs = all.slice(dealt, dealt + 6);
        dealt += 6;
        shuffleBtn.hidden = all.length <= 6;
        mount(grid, gifs.length ? gifs.map((g) => h("button", { type: "button", class: "gif-pick", "aria-label": t("home.sendGif", { title: g.title }), onclick: () => void sendGif(g) }, h("img", { src: g.preview_url, alt: g.title }))) : h("p", { class: "muted pad" }, t("home.noGifs")));
      };
      const load = async () => {
        try {
          all = await api.gifs(q);
          dealt = all.length; // start with a fresh random deal
          show();
        } catch (e) { mount(grid, h("p", { class: "muted pad" }, errorText(e))); }
      };
      const shuffleBtn = h("button", { class: "btn ghost sm", type: "button", hidden: true, onclick: show }, t("home.shuffle"));
      mount(pop,
        h("div", { class: "row between pop-head" }, h("strong", null, t("home.gifsFor", { q })),
          h("div", { class: "row gap-10" }, shuffleBtn,
            h("button", { class: "icon-btn sm", type: "button", "aria-label": t("common.close"), onclick: closePop }, icon("close", 20)))),
        grid,
        h("p", { class: "giphy-credit" }, t("home.poweredGiphy")));
      await load();
    };

    const sendGif = async (g: Gif) => {
      const query = input.value.replace(/^\/giphy\s*/i, "").trim();
      closePop();
      input.value = "";
      await post({ client_id: crypto.randomUUID(), gif_id: g.id, gif_query: query });
    };

    const post = async (body: { client_id: string; text?: string; gif_id?: string; gif_query?: string }) => {
      try {
        addMessage(await api.send(channel, body));
      } catch (e) { toast(errorText(e), "error"); }
    };

    const submit = async () => {
      const text = input.value.trim();
      if (!text) return;
      const giphy = text.match(/^\/giphy\s+(.+)/i);
      if (giphy) return gifPicker(giphy[1]);
      if (/^\/giphy$/i.test(text)) { toast(t("home.giphyNeedsWords")); return; }
      input.value = "";
      closePop();
      await post({ client_id: crypto.randomUUID(), text });
    };

    input.addEventListener("input", () => {
      slashIndex = 0;
      suggestIndex = 0;
      renderSlash();
      if (pop.dataset.kind !== "slash" || pop.hidden) renderSuggest();
    });
    input.addEventListener("keydown", (e) => {
      if (pop.dataset.kind === "suggest" && !pop.hidden) {
        const list = suggestions();
        if (!list.length) return;
        if (e.key === "Escape") { e.preventDefault(); closePop(); return; }
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          suggestIndex = (suggestIndex + (e.key === "ArrowDown" ? 1 : list.length - 1)) % list.length;
          renderSuggest();
        } else if (e.key === "Tab" || e.key === "Enter") {
          e.preventDefault();
          takeSuggestion(list[suggestIndex]);
        }
        return;
      }
      const list = pop.dataset.kind === "slash" && !pop.hidden ? slashMatches() : [];
      if (e.key === "Escape") { closePop(); return; }
      if (!list.length) return;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        slashIndex = (slashIndex + (e.key === "ArrowDown" ? 1 : list.length - 1)) % list.length;
        renderSlash();
      } else if (e.key === "Tab" || (e.key === "Enter" && list[slashIndex] && `/${list[slashIndex].name}` !== input.value.trim())) {
        e.preventDefault();
        pick(list[slashIndex].name);
      }
    });
    emojiBtn.onclick = () => emojiPicker(emojiBtn, (emoji) => {
      const at = input.selectionStart ?? input.value.length;
      input.value = input.value.slice(0, at) + emoji + input.value.slice(input.selectionEnd ?? at);
      input.focus();
      input.setSelectionRange(at + emoji.length, at + emoji.length);
    });

    return h("form", { class: "composer", onsubmit: (e: Event) => { e.preventDefault(); void submit(); } },
      pop, h("div", { class: "composer-field" }, input), emojiBtn, sendBtn);
  }

  /** Presence (when not plain online) and custom status, next to a name in chat. */
  function statusBits(p: Person) {
    return [
      p.online && p.status !== "online" && h("span", { class: `small presence-${p.status}` }, h("span", { class: `online-dot inline ${p.status}` }), " ", presenceLabel(p.status)),
      (p.status_emoji || p.status_text) && h("span", { class: "muted small ellipsis", title: statusLine(p) }, statusLine(p)),
    ];
  }
  const statusTag = (p: Person) => h("span", { class: "msg-status", "data-status-for": String(p.id) }, statusBits(p));
  /** Statuses change after messages are drawn: update the tags in place. */
  function refreshStatuses() {
    document.querySelectorAll<HTMLElement>("[data-status-for]").forEach((el) => mount(el, statusBits(person(Number(el.dataset.statusFor)))));
  }

  function emojiPicker(anchor: HTMLElement, onPick: (e: string) => void) {
    document.querySelector(".emoji-pop")?.remove();
    const rect = anchor.getBoundingClientRect();
    const pop = h("div", { class: "emoji-pop", role: "dialog", "aria-label": t("home.pickEmoji") },
      EMOJI.map((e) => h("button", { type: "button", class: "emoji-btn", onclick: () => { onPick(e); pop.remove(); } }, e)));
    const top = rect.top > 300 ? rect.top - 8 : rect.bottom + 8;
    Object.assign(pop.style, { left: `${Math.max(12, Math.min(rect.right - 320, innerWidth - 332))}px`, top: `${top}px`, transform: rect.top > 300 ? "translateY(-100%)" : "none" });
    document.body.appendChild(pop);
    const close = (ev: MouseEvent) => { if (!pop.contains(ev.target as Node) && ev.target !== anchor) { pop.remove(); removeEventListener("mousedown", close); } };
    setTimeout(() => addEventListener("mousedown", close));
  }

  // ─── Main views ──────────────────────────────────────────────────

  function ttlText() {
    const hrs = treehouse.message_ttl_hours;
    return hrs % 24 === 0 ? tn("home.days", hrs / 24) : tn("home.hours", hrs);
  }

  function renderMain() {
    lists.clear();
    if (view.kind === "deck") {
      const d = deck();
      if (!d) { mount(main, h("p", { class: "muted center pad" }, t("common.loading"))); return; }
      mount(main,
        h("header", { class: "main-head" },
          h("span", { class: "head-hash" }, icon("hash", 32)),
          h("div", { class: "col" }, h("h1", { class: "title" }, d.slug), h("p", { class: "muted" }, t("home.deckIntro", { ttl: ttlText() })))),
        messageList(d.id, false),
        composer(d.id, t("home.messageChannel", { slug: d.slug })));
      side.hidden = true;
      return;
    }
    const room = rooms.find((r) => r.id === (view as { roomId: number }).roomId);
    if (!room && !rooms.length) { mount(main, h("p", { class: "muted center pad" }, t("common.loading"))); return; }
    if (!room) { show({ kind: "deck" }); return; }
    stageSub = h("p", { class: "muted" });
    stageEl = h("section", { class: "stage", "aria-label": t("home.peopleIn", { room: room.name }) });
    barEl = h("div", { class: "call-bar", role: "toolbar", "aria-label": t("home.callControls") });
    problemEl = h("div", { class: "call-problem", role: "alert", hidden: true });
    // Previewing: just "Join voice" top-right. In the call: room chat and Leave.
    const inCall = call.roomId === room.id;
    headerFor = inCall ? room.id : null;
    const full = room.capacity !== null && room.members.length >= room.capacity;
    mount(main,
      h("header", { class: "main-head" },
        h("div", { class: "col grow" }, h("h1", { class: "title" }, room.name), stageSub),
        inCall
          ? [h("button", { class: `btn outline-lantern ${roomChatOpen ? "on" : ""}`, "aria-pressed": String(roomChatOpen), onclick: () => { roomChatOpen = !roomChatOpen; renderMain(); } }, icon("chat", 20), t("home.roomChat")),
             h("button", { class: "btn outline-ember", onclick: () => void leave() }, t("home.leave"))]
          : h("button", { class: "btn primary", disabled: full, title: full ? undefined : t("home.orDblClick"), onclick: () => void joinRoom(room) }, icon("speaker", 20), full ? t("home.roomFull") : t("home.joinVoice"))),
      stageEl, problemEl, barEl);
    renderStage();
    renderBar();
    renderProblem();
    side.hidden = !(roomChatOpen && inCall);
    if (roomChatOpen && inCall) {
      mount(side,
        h("header", { class: "rc-head" },
          h("div", { class: "col grow" }, h("h2", { class: "rc-title" }, t("home.roomChat")), h("p", { class: "muted small" }, t("home.roomChatNote", { room: room.name }))),
          h("button", { class: "icon-btn", "aria-label": t("home.closeRoomChat"), onclick: () => { roomChatOpen = false; renderMain(); } }, icon("close", 22))),
        messageList(room.id, true),
        composer(room.id, t("home.messageRoom")));
    }
  }

  // ─── Voice stage ─────────────────────────────────────────────────

  let stageEl: HTMLElement | null = null;
  let headerFor: number | null = null;
  let stageSub: HTMLElement | null = null;
  let barEl: HTMLElement | null = null;
  let problemEl: HTMLElement | null = null;
  /** Video elements by track, kept across re-renders so playing video doesn't flicker. */
  const videoEls = new Map<Video["track"], HTMLVideoElement>();

  const viewedRoom = () => (view.kind === "voice" ? rooms.find((r) => r.id === (view as { roomId: number }).roomId) : undefined);

  /** Server membership, plus anyone LiveKit already shows in your call before the server catches up. */
  function stageMembers(room: Room): VoiceMember[] {
    const list = room.members.map((m) => ({ ...m }));
    if (call.roomId !== room.id) return list;
    for (const p of call.participants()) {
      const m = list.find((x) => x.user_id === p.userId);
      if (!m) list.push({ user_id: p.userId, muted: p.muted, camera: p.camera, screen: p.screen });
      else if (p.local) Object.assign(m, { muted: call.muted, camera: call.camera, screen: call.screen });
    }
    return list;
  }

  function videoEl(v: Video): HTMLVideoElement {
    let el = videoEls.get(v.track);
    if (!el) {
      el = v.track.attach() as HTMLVideoElement;
      el.muted = true;
      el.playsInline = true;
      el.autoplay = true;
      videoEls.set(v.track, el);
    }
    el.className = `tile-video ${v.source === "screen" ? "screen" : ""} ${v.local && v.source === "camera" ? "mirror" : ""}`;
    return el;
  }

  /** "4 in voice, Ana is talking" */
  function talkingText(members: VoiceMember[]): string {
    const n = members.length;
    if (!n) return t("home.nobodyYet");
    const ids = call.speaking.filter((id) => members.some((m) => m.user_id === id));
    if (!ids.length) return t("home.inVoice", { n });
    if (ids.length === 1) return ids[0] === me.id ? t("home.talkingYou", { n }) : t("home.talkingOne", { n, name: person(ids[0]).display_name });
    const names = ids.map((id) => (id === me.id ? t("common.you") : person(id).display_name));
    return t("home.talkingMany", { n, names: t("home.andList", { list: names.slice(0, -1).join(", "), last: names[names.length - 1] }) });
  }

  // Tiles are keyed and reused: an update changes icons and classes in place and
  // never re-inserts a <video>, which is what made pictures blink on mute/unmute.
  const tileCache = new Map<string, HTMLElement>();
  let usedTiles = new Set<string>();

  /** Put `desired` in `parent` in order, moving only nodes that are out of place. */
  function syncChildren(parent: Element, desired: Node[]) {
    desired.forEach((n, i) => { if (parent.childNodes[i] !== n) parent.insertBefore(n, parent.childNodes[i] ?? null); });
    while (parent.childNodes.length > desired.length) parent.lastChild?.remove();
  }

  function cached(key: string, make: () => HTMLElement): HTMLElement {
    usedTiles.add(key);
    let el = tileCache.get(key);
    if (!el) { el = make(); tileCache.set(key, el); }
    return el;
  }

  function personTile(m: VoiceMember, cam: Video | undefined, strip = false) {
    const p = person(m.user_id);
    const you = p.id === me.id;
    const key = `p:${m.user_id}:${cam ? cam.track.sid ?? "cam" : "-"}:${strip ? "s" : "b"}:${p.display_name}:${p.avatar ?? ""}:${p.color}`;
    const el = cached(key, () => h("div", { class: "tile", "data-user": String(m.user_id), style: { background: tint(p.color, 22, "#182238") } },
      cam ? videoEl(cam) : personAvatar(p, 0, "huge"),
      cam && !strip && h("span", { class: "live" }, h("span", { class: "dot" }), t("home.live")),
      h("div", { class: "tile-bar" })));
    // Click or right-click someone else's tile to set how loud they are for you.
    if (!you) {
      el.tabIndex = 0;
      el.onclick = (e) => { if (!(e.target as Element).closest("button, a")) memberVolumePopover(p, e.clientX, e.clientY, el); };
      el.oncontextmenu = (e) => { e.preventDefault(); memberVolumePopover(p, e.clientX, e.clientY, el); };
      el.onkeydown = (e) => {
        if (e.target !== el || (e.key !== "Enter" && e.key !== " ")) return;
        e.preventDefault();
        const r = el.getBoundingClientRect();
        memberVolumePopover(p, r.left + r.width / 2, r.top + r.height / 2, el);
      };
    }
    const speaking = call.roomId !== null && call.speaking.includes(m.user_id);
    el.className = `tile ${cam ? "camera" : ""} ${speaking ? "speaking" : ""} ${strip ? "small" : ""}`;
    el.querySelector(".avatar.huge")?.classList.toggle("dim", m.muted);
    const bar = el.querySelector(".tile-bar");
    const state = `${m.muted}|${m.camera}|${m.screen}`;
    if (bar instanceof HTMLElement && bar.dataset.state !== state) {
      bar.dataset.state = state;
      mount(bar,
        personAvatar(p, strip ? 22 : 28),
        h("strong", { class: "grow ellipsis" }, p.display_name, you ? t("home.youSuffix") : ""),
        m.screen && h("span", { class: "tile-ic on", title: t("home.sharingScreen") }, icon("monitor", 18)),
        h("span", { class: `tile-ic ${m.muted ? "off" : ""}`, title: m.muted ? t("home.muted") : t("home.micOn") }, icon(m.muted ? "micOff" : "mic", 18)),
        !strip && h("span", { class: `tile-ic ${m.camera ? "on" : ""}`, title: m.camera ? t("home.cameraOn") : t("home.cameraOff") }, icon(m.camera ? "video" : "videoOff", 18)));
    }
    return el;
  }

  function memberVolumePopover(p: Person, x: number, y: number, tile: HTMLElement) {
    document.querySelector(".popover")?.remove();
    const label = t("home.memberVolume.title", { name: p.display_name });
    const out = h("span", { class: "range-value" });
    const input = h("input", { type: "range", class: "range", min: 0, max: 200, step: 5, "aria-label": label }) as HTMLInputElement;
    const paint = (v: number) => {
      input.value = String(v);
      out.textContent = `${v}%`;
      input.setAttribute("aria-valuetext", t("settings.sound.percent", { n: v }));
      input.style.setProperty("--fill", `${(v / 200) * 100}%`);
    };
    paint(prefs.memberVolume(p.id));
    input.addEventListener("input", () => { const v = Number(input.value); paint(v); setMemberVolume(p.id, v); });
    const pop = h("div", { class: "popover", role: "dialog", "aria-label": label, style: { left: `${Math.max(8, Math.min(x, innerWidth - 320))}px`, top: `${Math.max(8, Math.min(y, innerHeight - 170))}px` } },
      h("div", { class: "row gap-10" }, personAvatar(p, 24), h("strong", { class: "grow ellipsis" }, label),
        h("button", { class: "icon-btn sm", type: "button", "aria-label": t("common.close"), onclick: () => pop.remove() }, icon("close", 18))),
      h("div", { class: "row gap-14" }, input, out),
      h("div", { class: "row between" }, h("span", { class: "muted small" }, t("home.memberVolume.hint")),
        h("button", { class: "btn ghost sm", type: "button", onclick: () => { resetMemberVolume(p.id); paint(100); } }, t("home.memberVolume.reset"))));
    document.body.appendChild(pop);
    const close = (e: MouseEvent) => { if (!pop.contains(e.target as Node)) { pop.remove(); removeEventListener("mousedown", close); removeEventListener("keydown", esc); } };
    const esc = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      pop.remove(); removeEventListener("mousedown", close); removeEventListener("keydown", esc);
      tile.focus();
    };
    setTimeout(() => { addEventListener("mousedown", close); addEventListener("keydown", esc); });
    input.focus();
  }

  function screenTile(v: Video, large: boolean) {
    const label = v.userId === me.id ? t("home.yourScreen") : t("home.theirScreen", { name: person(v.userId).display_name });
    const sound = call.screenHasSound(v.userId);
    return cached(`s:${v.userId}:${v.track.sid ?? ""}:${large ? "big" : "small"}:${sound}`, () => {
      const bar = h("div", { class: "tile-bar" }, icon("monitor", 18, "lantern"), h("strong", { class: "grow ellipsis" }, label),
        sound && h("span", { class: "sound-badge", title: t("home.screenSoundTip") }, icon("volume", 16), t("home.withSound")));
      if (large) return h("div", { class: "tile screen-tile spot", "aria-label": label }, videoEl(v), bar);
      return h("button", { class: "tile screen-tile small", type: "button", title: t("home.showLarge"), "aria-label": `${t("home.showLarge")}: ${label}`,
        onclick: () => { spotlight = v.userId; renderStage(); } }, videoEl(v), bar);
    });
  }

  let stripEl: HTMLElement | null = null;
  let noteEl: HTMLElement | null = null;
  let emptyEl: HTMLElement | null = null;

  function renderStage() {
    const room = viewedRoom();
    if (!room || !stageEl?.isConnected) return;
    const members = stageMembers(room);
    const here = call.roomId === room.id;
    const vids = here ? call.videos() : [];
    // Let go of video elements whose track is gone.
    for (const [track, el] of videoEls) {
      if (!vids.some((v) => v.track === track)) { track.detach(el); el.remove(); videoEls.delete(track); }
    }
    const cams = new Map(vids.filter((v) => v.source === "camera").map((v) => [v.userId, v]));
    const screens = vids.filter((v) => v.source === "screen");
    if (stageSub) stageSub.textContent = talkingText(members);
    usedTiles = new Set();

    const noteText = !here ? ""
      : call.status === "connecting" ? t("home.connecting")
      : call.status === "reconnecting" ? t("home.lostReconnecting")
      : call.weak ? t("home.weak")
      : "";
    noteEl ??= h("p", { class: "stage-note" });
    noteEl.textContent = noteText;
    const note = noteText ? noteEl : null;

    if (screens.length) {
      // Spotlight: one screen large, people (and other screens) in a strip below. Click one to swap.
      const big = screens.find((v) => v.userId === spotlight) ?? screens[0];
      spotlight = big.userId;
      stageEl.className = "stage spotlight";
      stageEl.removeAttribute("style");
      stripEl ??= h("div", { class: "strip" });
      const bigTile = screenTile(big, true);
      syncChildren(stripEl, [...screens.filter((v) => v !== big).map((v) => screenTile(v, false)), ...members.map((m) => personTile(m, cams.get(m.user_id), true))]);
      syncChildren(stageEl, [note, bigTile, stripEl].filter((n): n is HTMLElement => !!n));
    } else {
      const n = members.length;
      // 1 fills the stage, 2 side by side, 3–4 a 2×2 grid, 5–6 a 3×2 grid, more in rows of 4.
      const cols = n <= 1 ? 1 : n <= 4 ? 2 : n <= 6 ? 3 : 4;
      const rowsN = Math.max(1, Math.ceil(n / cols));
      stageEl.className = "stage";
      Object.assign(stageEl.style, { gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`, gridTemplateRows: `repeat(${rowsN}, minmax(0, 1fr))` });
      emptyEl ??= h("p", { class: "muted center" }, t("home.nobodyYetDot"));
      syncChildren(stageEl, [note, ...members.map((m) => personTile(m, cams.get(m.user_id))), n === 0 ? emptyEl : null].filter((x): x is HTMLElement => !!x));
    }
    for (const key of [...tileCache.keys()]) if (!usedTiles.has(key)) tileCache.delete(key);
    // A video that did have to move can pause; start it again.
    for (const el of videoEls.values()) if (el.paused) void el.play().catch(() => {});
  }

  /** Talking changes many times a second: flip classes instead of rebuilding tiles. */
  function renderSpeaking() {
    const talking = new Set(call.speaking);
    const viewingCall = viewedRoom()?.id === call.roomId;
    for (const el of document.querySelectorAll<HTMLElement>(".stage [data-user]")) {
      el.classList.toggle("speaking", viewingCall && talking.has(Number(el.dataset.user)));
    }
    for (const el of document.querySelectorAll<HTMLElement>(`.sb-members[data-room="${call.roomId}"] [data-user]`)) {
      el.classList.toggle("speaking", talking.has(Number(el.dataset.user)));
    }
    const room = viewedRoom();
    if (room && stageSub) stageSub.textContent = talkingText(stageMembers(room));
  }

  /** Before sharing: what it's for decides the quality and whether sound goes along (remembered for next time). */
  function shareMenu(anchor: HTMLElement) {
    document.querySelector(".share-menu")?.remove();
    const r = anchor.getBoundingClientRect();
    const menu = h("div", { class: "status-menu share-menu", role: "menu", style: { left: `${Math.max(12, r.left + r.width / 2 - 150)}px`, bottom: `${innerHeight - r.top + 10}px` } });
    const close = () => { menu.remove(); removeEventListener("mousedown", outside, true); removeEventListener("keydown", esc, true); };
    const outside = (e: MouseEvent) => { if (!menu.contains(e.target as Node) && e.target !== anchor) close(); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); close(); } };
    const canSound = call.screenSoundAvailable;
    // The switch shows the remembered choice for the option you're about to pick,
    // until you flip it yourself; then your choice goes with whichever you pick.
    let touched = false;
    const box = h("input", { type: "checkbox", checked: prefs.screenSound(prefs.screenMode) }) as HTMLInputElement;
    const soundNote = h("span", null);
    const showNote = () => {
      soundNote.textContent = !canSound
        ? t("home.share.picOnlyMac")
        : box.checked ? t("home.share.everyoneHears") : t("home.share.picOnly");
    };
    box.addEventListener("change", () => { touched = true; showNote(); });
    const preview = (mode: "text" | "motion") => { if (!touched) { box.checked = prefs.screenSound(mode); showNote(); } };
    showNote();
    const option = (mode: "text" | "motion", title: string, hint: string) =>
      h("button", { class: `sm-item share-opt ${prefs.screenMode === mode ? "on" : ""}`, type: "button", role: "menuitem",
        onmouseenter: () => preview(mode), onfocus: () => preview(mode),
        onclick: () => {
          prefs.screenMode = mode;
          if (canSound) prefs.setScreenSound(mode, touched ? box.checked : prefs.screenSound(mode));
          close();
          void call.setScreenShare(true);
        } },
        h("span", { class: "grow col" }, h("strong", null, title), h("span", { class: "muted small" }, hint)),
        prefs.screenMode === mode && h("span", { class: "lantern" }, "✓"));
    mount(menu,
      h("p", { class: "share-title" }, t("home.share.title")),
      option("text", t("home.share.text"), t("home.share.textHint")),
      option("motion", t("home.share.motion"), t("home.share.motionHint")),
      canSound && h("label", { class: "toggle-row share-sound-toggle" },
        h("span", { class: "grow col" }, h("span", null, t("home.share.sound")), h("span", { class: "muted small" }, soundNote)),
        box, h("span", { class: "switch", "aria-hidden": "true" })),
      !canSound && h("p", { class: "share-sound muted small" }, icon("volumeOff", 16), soundNote),
      h("p", { class: "share-sound muted small" }, icon("monitorOff", 16), t("home.share.drm")));
    document.body.appendChild(menu);
    setTimeout(() => { addEventListener("mousedown", outside, true); addEventListener("keydown", esc, true); });
  }

  /**
   * Camera effects: blur and a mask, chosen separately, seen on your own tile
   * right away. Stays open so you can try them; only the tiles redraw, so the
   * search box keeps its text and focus.
   */
  function effectsMenu(anchor: HTMLElement) {
    if (document.querySelector(".fx-menu")) { document.querySelector(".fx-menu")?.remove(); return; }
    const r = anchor.getBoundingClientRect();
    const menu = h("div", { class: "status-menu fx-menu", role: "menu", "aria-label": t("effects.title"), style: { left: `${Math.max(12, r.left + r.width / 2 - 150)}px`, bottom: `${innerHeight - r.top + 10}px` } });
    const close = () => { menu.remove(); unsub(); removeEventListener("mousedown", outside, true); removeEventListener("keydown", esc, true); };
    const outside = (e: MouseEvent) => { if (!menu.contains(e.target as Node) && !anchor.contains(e.target as Node)) close(); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); close(); } };
    const bg = h("div", { class: "fx-grid", role: "radiogroup", "aria-label": t("effects.background") });
    const masks = h("div", { class: "fx-grid", role: "radiogroup", "aria-label": t("effects.masks") });
    const search = h("input", { class: "fx-search", type: "search", placeholder: t("effects.search"), "aria-label": t("effects.search"), spellcheck: "false" });
    const camOff = h("p", { class: "share-sound muted small" }, icon("videoOff", 16), t("effects.cameraOff"));
    const draw = () => {
      const look = call.look;
      mount(bg,
        effectTile("noBlur", !look.blur, () => void call.setLook({ blur: false })),
        effectTile("blur", look.blur, () => void call.setLook({ blur: true })));
      const found = MASKS.filter((m) => maskMatches(m, search.value));
      mount(masks,
        !search.value.trim() && effectTile("noMask", look.mask === null, () => void call.setLook({ mask: null })),
        found.map((m) => effectTile(m, look.mask === m, () => void call.setLook({ mask: m }))),
        !found.length && h("p", { class: "fx-empty muted small" }, t("effects.noMatch", { q: search.value.trim() })));
      camOff.hidden = call.camera;
    };
    search.addEventListener("input", draw);
    mount(menu,
      h("p", { class: "share-title" }, t("effects.title")),
      h("p", { class: "fx-section" }, t("effects.background")), bg,
      h("p", { class: "fx-section" }, t("effects.masks")), search, masks,
      camOff,
      h("p", { class: "share-sound muted small" }, icon("lock", 16), t("effects.private")));
    const unsub = call.on((e) => { if (e.type === "local") draw(); if (e.type === "status" && call.status === "idle") close(); });
    draw();
    document.body.appendChild(menu);
    setTimeout(() => { addEventListener("mousedown", outside, true); addEventListener("keydown", esc, true); });
  }

  function renderBar() {
    const room = viewedRoom();
    if (!room || !barEl) return;
    if (call.roomId !== room.id) { mount(barEl); return; } // Join lives in the header
    const live = call.status === "connected";
    const btn = (label: string, ic: keyof typeof icons, cls: string, pressed: boolean | null, onclick: () => void, disabled = false) =>
      h("button", { class: `call-btn ${cls}`, type: "button", title: label, "aria-label": label, "aria-pressed": pressed === null ? undefined : String(pressed), disabled, onclick }, icon(ic, 24));
    mount(barEl,
      btn(t(call.muted ? "home.unmute" : "home.mute", { key: formatKey(keys.mute) }), call.muted ? "micOff" : "mic", call.muted ? "off" : "", call.muted, toggleMute),
      btn(call.camera ? t("home.cameraTurnOff") : t("home.cameraTurnOn"), call.camera ? "video" : "videoOff", call.camera ? "on" : "off", call.camera, () => void call.setCamera(!call.camera), !live),
      call.effectsAvailable && btn(t("effects.title"), "sparkles", lookIsOn(call.look) ? "on" : "", lookIsOn(call.look), (e?: Event) => effectsMenu((e?.currentTarget as HTMLElement) ?? barEl!)),
      btn(call.screen ? t("home.stopSharing") : t("home.shareScreen"), call.screen ? "monitorOff" : "monitor", call.screen ? "on" : "", call.screen, (e?: Event) => { if (call.screen) void call.setScreenShare(false); else shareMenu((e?.currentTarget as HTMLElement) ?? barEl!); }, !live),
      popout.available && btn(popout.open ? t("home.closePeopleWindow") : t("home.popOut"), "popout", popout.open ? "on" : "", popout.open, () => popout.toggle(), !live && !popout.open),
      btn(t("home.leave"), "hangup", "leave", null, () => void leave()));
  }

  // ─── Room admin (admins only; the server checks too) ─────────────

  let renaming: number | null = null;
  let creating = false;

  function renameRow(r: Room) {
    const input = h("input", { class: "sb-input", value: r.name, maxlength: 40, "aria-label": t("home.newNameFor", { room: r.name }) });
    let finished = false;
    const done = async (save: boolean) => {
      if (finished) return;
      finished = true;
      const name = input.value.trim();
      renaming = null;
      if (save && name && name !== r.name) {
        try { await api.updateRoom(r.id, { name }); } catch (e) { toast(errorText(e), "error"); }
      }
      renderSidebar();
    };
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") void done(true); if (e.key === "Escape") void done(false); });
    input.addEventListener("blur", () => void done(true));
    requestAnimationFrame(() => { input.focus(); input.select(); });
    return h("div", { class: "sb-row editing" }, icon(r.kind === "deck" ? "hash" : "speaker", 20, "muted"), input);
  }

  function roomMenuButton(r: Room) {
    const btn = h("button", { class: "sb-more", type: "button", "aria-label": t("home.roomOptionsFor", { room: r.name }), title: t("home.roomOptions") }, icon("more", 18));
    btn.onclick = (e) => { e.stopPropagation(); roomMenu(r, btn); };
    return btn;
  }

  function roomMenu(r: Room, anchor: HTMLElement) {
    document.querySelector(".room-menu")?.remove();
    const rect = anchor.getBoundingClientRect();
    const menu = h("div", { class: "status-menu room-menu", role: "menu", style: { left: `${rect.left}px`, top: `${rect.bottom + 6}px` } });
    const close = () => { menu.remove(); removeEventListener("mousedown", outside, true); removeEventListener("keydown", esc, true); };
    const outside = (e: MouseEvent) => { if (!menu.contains(e.target as Node)) close(); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); close(); } };
    const busy = r.members.length;
    const draw = (confirming = false) => mount(menu,
      h("div", { class: "sm-head col start" }, h("strong", null, r.name),
        r.kind === "voice" && h("span", { class: "muted small" }, r.last_used_at ? t("home.lastUsed", { ago: ago(r.last_used_at) }) : t("home.notUsed"))),
      r.kind === "voice" && sizeSlider(r),
      h("button", { class: "sm-item", type: "button", role: "menuitem", onclick: () => { close(); renaming = r.id; renderSidebar(); } }, t("home.rename")),
      r.kind === "voice" && (confirming
        ? h("div", { class: "sm-confirm" },
            h("p", { class: "small" }, busy ? tn("home.deleteBusy", busy, { room: r.name }) : t("home.deleteRoomQ", { room: r.name })),
            h("div", { class: "row gap-6" },
              h("button", { class: "btn danger sm", type: "button", onclick: async () => {
                try { await api.deleteRoom(r.id, busy > 0); close(); if (view.kind === "voice" && view.roomId === r.id) show({ kind: "deck" }); }
                catch (e) { toast(errorText(e), "error"); }
              } }, busy ? t("home.moveAndDelete") : t("common.delete")),
              h("button", { class: "btn ghost sm", type: "button", onclick: () => draw(false) }, t("common.cancel"))))
        : h("button", { class: "sm-item danger", type: "button", role: "menuitem", onclick: () => draw(true) },
            busy ? t("home.moveAllDelete") : t("home.deleteRoom"))));
    draw();
    document.body.appendChild(menu);
    setTimeout(() => { addEventListener("mousedown", outside, true); addEventListener("keydown", esc, true); });
  }

  /** Room size 2–10: shows the number while dragging, saves on release. */
  function sizeSlider(r: Room) {
    const value = r.capacity ?? 10;
    const out = h("strong", { class: "lantern" }, tn("home.peopleCount", value));
    const input = h("input", { type: "range", class: "range", min: 2, max: 10, step: 1, value, "aria-label": t("home.roomSize") });
    const paint = () => { input.style.setProperty("--fill", `${((Number(input.value) - 2) / 8) * 100}%`); out.textContent = tn("home.peopleCount", Number(input.value)); };
    input.addEventListener("input", paint);
    input.addEventListener("change", async () => {
      const n = Number(input.value);
      if (n === r.capacity) return;
      try { await api.updateRoom(r.id, { capacity: n }); }
      catch (e) { toast(errorText(e), "error"); input.value = String(r.capacity ?? 10); paint(); }
    });
    paint();
    return h("div", { class: "sm-group size-group" },
      h("div", { class: "row between sm-sub" }, h("span", { class: "muted small" }, t("home.roomSize")), out),
      h("div", { class: "size-row" }, input),
      r.members.length > 0 && h("span", { class: "muted small sm-sub" }, t("home.inRoomNow", { n: r.members.length })));
  }

  function newRoomControl() {
    const count = voiceRooms().length;
    if (count >= treehouse.max_voice_rooms) {
      return h("p", { class: "muted small sb-note" }, t("err.room_limit", { count }));
    }
    if (!creating) {
      return h("button", { class: "sb-add", type: "button", onclick: () => { creating = true; renderSidebar(); } }, t("home.newRoom"));
    }
    const input = h("input", { class: "sb-input", maxlength: 40, placeholder: t("home.roomName"), "aria-label": t("home.newRoomName") });
    const done = async (save: boolean) => {
      const name = input.value.trim();
      if (!creating) return;
      creating = false;
      if (save && name) {
        try { await api.createRoom({ name }); } catch (e) { toast(errorText(e), "error"); }
      }
      renderSidebar();
    };
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") void done(true); if (e.key === "Escape") void done(false); });
    input.addEventListener("blur", () => void done(true));
    requestAnimationFrame(() => input.focus());
    return h("div", { class: "sb-row editing" }, icon("speaker", 20, "muted"), input);
  }

  // ─── Capture problems (denied, missing, unsupported) ─────────────

  const isMac = navigator.userAgent.includes("Mac");
  const inApp = "__TAURI_INTERNALS__" in window;

  function problemText(p: NonNullable<typeof problem>): { title: string; body: string } {
    if (p.sound) {
      // The picture is shared; only the computer's sound isn't.
      return p.problem === "denied"
        ? { title: t("home.problem.noSoundTitle"), body: t("home.problem.noSoundDenied") }
        : { title: t("home.problem.noSoundTitle"), body: t("home.share.picOnlyMac") };
    }
    if (p.problem === "unsupported") return { title: t("home.problem.unsupportedTitle"), body: t("home.problem.unsupportedBody") };
    if (p.problem === "missing") {
      return p.kind === "microphone"
        ? { title: t("home.problem.noMic"), body: t("home.problem.noMicBody") }
        : { title: t("home.problem.noCam"), body: t("home.problem.noCamBody") };
    }
    if (p.problem === "failed") {
      const title = p.kind === "screen" ? t("home.problem.failedScreen") : p.kind === "camera" ? t("home.problem.failedCamera") : t("home.problem.failedMicrophone");
      return { title, body: t("home.problem.failedBody") };
    }
    if (p.kind === "screen") {
      return isMac
        ? { title: t("home.problem.screenMacTitle"), body: t("home.problem.screenMacBody") }
        : { title: t("home.problem.screenOtherTitle"), body: t("home.problem.screenOtherBody") };
    }
    const cam = p.kind === "camera";
    return {
      title: cam ? t("home.problem.cantUseCamera") : t("home.problem.cantUseMicrophone"),
      body: isMac
        ? (cam ? t("home.problem.allowMacCamera") : t("home.problem.allowMacMicrophone"))
        : (cam ? t("home.problem.allowWinCamera") : t("home.problem.allowWinMicrophone")),
    };
  }

  function renderProblem() {
    if (!problemEl) return;
    problemEl.hidden = !problem;
    if (!problem) { problemEl.replaceChildren(); return; }
    const p = problem;
    const { title, body } = problemText(p);
    const canOpen = p.problem === "denied" && inApp && (p.kind !== "screen" || isMac);
    mount(problemEl,
      icon(p.kind === "camera" ? "videoOff" : p.kind === "screen" ? "monitorOff" : "micOff", 22, "ember"),
      h("div", { class: "grow col" }, h("strong", null, title), h("span", { class: "muted small" }, body)),
      canOpen && h("button", { class: "btn primary sm", type: "button", onclick: () =>
        void invoke("open_privacy_settings", { kind: p.kind }).catch(() => toast(t("home.problem.openFailed"), "error")) },
        isMac ? t("home.problem.openMac") : t("home.problem.openWin")),
      h("button", { class: "icon-btn sm", type: "button", "aria-label": t("home.dismiss"), title: t("home.dismiss"), onclick: () => { problem = null; renderProblem(); } }, icon("close", 18)));
  }

  function onCall(e: CallEvent) {
    switch (e.type) {
      case "status":
        // Joining or leaving the room you're looking at swaps its header (Join ↔ Room chat / Leave).
        if (view.kind === "voice" && (headerFor === view.roomId) !== (call.roomId === view.roomId)) { renderSidebar(); renderMain(); break; }
        renderSidebar(); renderStage(); renderBar(); break;
      case "local": renderSidebar(); renderStage(); renderBar(); break;
      case "tracks": case "quality": renderStage(); break;
      case "speaking": renderSpeaking(); break;
      case "capture":
        if (e.problem === "cancelled-or-blocked") { toast(t("home.problem.screenCancelled"), "info"); break; } // a hint, not an error banner
        problem = { kind: e.kind, problem: e.problem, sound: e.sound };
        if (view.kind === "voice") renderProblem();
        else toast(problemText(problem).title, "error");
        break;
      case "effect":
        toast(t(e.problem === "slow" ? "effects.tooSlow" : "effects.failed"), "error");
        break;
      case "ended":
        toast(e.message, "error");
        problem = null;
        if (view.kind === "voice") show({ kind: "deck" });
        else renderSidebar();
        break;
    }
  }

  const seeingDeck = () => view.kind === "deck" && !document.hidden && document.hasFocus();

  /** Sounds and the tray/Dock badge pause when notifications are off or you're busy. */
  const notifying = () => notificationsOn() && me.status !== "busy";

  function reportUnread() {
    if ("__TAURI_INTERNALS__" in window) { const count = notifying() ? deckMentions : 0; void invoke("set_unread", { count, tooltip: count ? tn("home.trayMentions", count) : "Treehouse" }).catch(() => {}); }
  }

  /** Drop-up from your name: custom status, presence, notifications, settings, sign out. */
  function statusMenu(anchor: HTMLElement) {
    document.querySelector(".status-menu")?.remove();
    const r = anchor.getBoundingClientRect();
    const menu = h("div", { class: "status-menu", role: "menu", style: { left: `${r.left}px`, bottom: `${innerHeight - r.top + 8}px` } });
    const close = () => { menu.remove(); removeEventListener("mousedown", outside, true); removeEventListener("keydown", esc, true); };
    const outside = (e: MouseEvent) => { if (!menu.contains(e.target as Node) && !document.querySelector(".emoji-pop")?.contains(e.target as Node)) close(); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); close(); } };

    const save = async (patch: Parameters<typeof api.updateMe>[0]) => {
      try {
        Object.assign(me, await api.updateMe(patch));
        session.me = me;
        const self = people.get(me.id);
        if (self) Object.assign(self, { status: me.status, status_emoji: me.status_emoji, status_text: me.status_text });
        reportUnread();
        renderSidebar();
        refreshStatuses();
      } catch (e) { toast(errorText(e), "error"); }
    };

    const draw = (editing = false) => {
      const custom = me.status_text || me.status_emoji;
      let emoji = me.status_emoji ?? "💬";
      const emojiBtn = h("button", { class: "status-emoji", type: "button", "aria-label": t("home.pickEmoji") }, emoji);
      emojiBtn.onclick = () => emojiPicker(emojiBtn, (e) => { emoji = e; emojiBtn.textContent = e; });
      const text = h("input", { class: "status-input", maxlength: 60, placeholder: t("home.whatsHappening"), value: me.status_text ?? "" });
      const commit = async () => { await save({ status_emoji: emoji, status_text: text.value }); draw(); };
      text.addEventListener("keydown", (e) => { if (e.key === "Enter") void commit(); });
      mount(menu,
        h("div", { class: "sm-head" }, personAvatar(me, 36), h("div", { class: "col min0" }, h("strong", null, me.display_name), h("span", { class: "muted small" }, `@${me.username}`))),
        editing
          ? h("div", { class: "sm-edit" },
              h("div", { class: "row gap-6" }, emojiBtn, text),
              h("div", { class: "sm-presets" }, statusPresets().map(([e, label]) => h("button", { class: "chip", type: "button", onclick: () => { emoji = e; emojiBtn.textContent = e; text.value = label; text.focus(); } }, `${e} ${label}`))),
              h("div", { class: "row gap-6" },
                h("button", { class: "btn primary sm", type: "button", onclick: () => void commit() }, t("common.save")),
                custom && h("button", { class: "btn ghost sm", type: "button", onclick: async () => { await save({ status_emoji: "", status_text: "" }); draw(); } }, t("home.clear")),
                h("button", { class: "link muted", type: "button", onclick: () => draw() }, t("common.cancel"))))
          : h("button", { class: "sm-status", type: "button", role: "menuitem", onclick: () => { draw(true); menu.querySelector<HTMLInputElement>(".status-input")?.focus(); } },
              h("span", { class: "status-emoji static" }, me.status_emoji ?? "😀"),
              h("span", { class: "grow" }, custom ? (me.status_text || t("home.statusSet")) : t("home.updateStatus"))),
        h("div", { class: "sm-group", role: "group", "aria-label": t("home.presence") },
          PRESENCES.map((p) =>
            h("button", { class: `sm-item ${me.status === p ? "on" : ""}`, type: "button", role: "menuitemradio", "aria-checked": String(me.status === p), onclick: () => void save({ status: p }).then(() => draw()) },
              h("span", { class: `online-dot inline ${p}` }), h("span", { class: "grow" }, presenceLabel(p)),
              p === "busy" && h("span", { class: "muted small" }, t("home.pausesNotifications")),
              me.status === p && h("span", { class: "lantern" }, "✓")))),
        h("button", { class: "sm-item", type: "button", role: "menuitemcheckbox", "aria-checked": String(notificationsOn()), onclick: () => { setNotifications(!notificationsOn()); reportUnread(); draw(); } },
          h("span", { class: "grow" }, t("home.notifications")), h("span", { class: "muted small" }, notificationsOn() ? (me.status === "busy" ? t("home.pausedBusy") : t("home.on")) : t("home.off"))),
        h("div", { class: "sm-sep" }),
        h("button", { class: "sm-item", type: "button", role: "menuitem", onclick: () => { close(); go({ name: "settings" }); } }, t("home.profileSettings")),
        h("button", { class: "sm-item danger", type: "button", role: "menuitem", onclick: async () => {
          close();
          try { await api.logout(); } catch { await api.forgetLogin().catch(() => {}); }
          session.me = null;
          go({ name: "signin" });
        } }, t("home.signOut")));
    };
    draw();
    document.body.appendChild(menu);
    setTimeout(() => { addEventListener("mousedown", outside, true); addEventListener("keydown", esc, true); });
  }

  const onFocus = () => {
    if (seeingDeck() && deckMentions > 0) { deckMentions = 0; reportUnread(); renderSidebar(); }
  };

  function show(v: View) {
    view = v;
    if (v.kind === "deck" && document.hasFocus()) { deckMentions = 0; reportUnread(); }
    renderSidebar();
    renderMain();
  }

  /** One click: look at the room (and join right away if you chose that in Settings). */
  function previewRoom(r: Room) {
    if (r.id === call.roomId || !prefs.autoJoin) {
      if (!(view.kind === "voice" && view.roomId === r.id)) { roomChatOpen = false; spotlight = null; }
      return show({ kind: "voice", roomId: r.id });
    }
    void joinRoom(r);
  }

  /** Double-click, the Join button, or auto-join. Applies your "when I join" settings. */
  async function joinRoom(r: Room) {
    if (r.id === call.roomId) return show({ kind: "voice", roomId: r.id });
    // With push to talk set, you join muted and talk while holding the keys.
    if (call.status === "idle") await call.setMuted(prefs.joinMuted || !!keys.ptt);
    await openRoom(r);
    // Your own join sound waits until the call and mic are up, plus a moment: opening a
    // Bluetooth headset's mic switches it to call mode, and a sound during that switch stutters.
    if (call.roomId === r.id && call.status === "connected") setTimeout(() => { if (call.roomId === r.id) playJoinSound(me.join_sound); }, 600);
    if (call.roomId === r.id && prefs.joinCamera && !call.camera) void call.setCamera(true);
  }

  async function openRoom(r: Room) {
    if (r.id === call.roomId) return show({ kind: "voice", roomId: r.id });
    problem = null;
    spotlight = null;
    try {
      // Connects to LiveKit; the server learns from LiveKit and sends a "voice" event with the new occupancy.
      const joining = call.join(r.id);
      roomChatOpen = false;
      show({ kind: "voice", roomId: r.id });
      await joining;
    } catch (e) {
      toast(errorText(e), "error");
      if (view.kind === "voice" && view.roomId === r.id) show({ kind: "deck" });
    }
  }

  async function leave() {
    problem = null;
    // Disconnecting from LiveKit is leaving; the server hears it from LiveKit.
    playSound(me.leave_sound);
    await call.leave();
    if (view.kind === "voice") show({ kind: "deck" });
  }

  function toggleMute() { void call.setMuted(!call.muted); }
  function toggleDeafen() { void call.setDeafened(!call.deafened); }

  // ─── Events, hotkeys, load ───────────────────────────────────────

  function onEvent(e: LiveEvent) {
    switch (e.type) {
      case "message_new":
        addMessage(e.message);
        // Mentions count while you're elsewhere or the window is hidden/unfocused (tray and Dock badge).
        if (e.message.channel_id === deck()?.id && e.message.mentions.includes(me.id) && e.message.author_id !== me.id && !seeingDeck()) {
          deckMentions++;
          reportUnread();
          if (notifying()) chime();
          renderSidebar();
        }
        break;
      case "message_deleted": removeMessage(e.channel_id, e.id); break;
      case "reactions": {
        const m = cache.get(e.channel_id)?.find((x) => x.id === e.id);
        if (m) { m.reactions = e.reactions; refreshLists(e.channel_id); }
        break;
      }
      case "presence": { const p = people.get(e.user_id); if (p && p.id !== me.id) { p.online = e.online; renderSidebar(); refreshStatuses(); } break; }
      case "voice": {
        const r = rooms.find((x) => x.id === e.room_id);
        if (!r) { void load(); break; }
        // Join sounds: whoever just came into the room you're in (you too), on top of the talk.
        if (r.id === call.roomId) {
          const before = new Set(r.members.map((m) => m.user_id));
          // (Your own plays from joinRoom once your mic is live.)
          for (const m of e.members) if (!before.has(m.user_id) && m.user_id !== me.id) playJoinSound(person(m.user_id).join_sound);
          // …and whoever left it (not you: you hear your own when you hang up).
          const after = new Set(e.members.map((m) => m.user_id));
          for (const id of before) if (!after.has(id) && id !== me.id) playSound(person(id).leave_sound);
        }
        r.members = e.members;
        // Room chat is only readable by people in the room, and it's cleared when the room empties.
        if (!e.members.some((m) => m.user_id === me.id) && call.roomId !== r.id) cache.delete(r.id);
        renderSidebar();
        if (viewedRoom()?.id === r.id) { renderStage(); renderBar(); }
        break;
      }
      case "people": case "rooms": void load(); break;
      case "offline": if (!offline) { offline = true; renderSidebar(); } break;
      case "ready": if (offline) { offline = false; void load(); } break;
      case "signed_out": void call.leave(); session.me = null; go({ name: "signin" }); break;
    }
  }

  // ── Push to talk: system-wide in the app (works while a game has focus), window keys in a dev browser.
  let pttActive = false;
  let pttCleanup: (() => void) | null = null;
  const pttPress = () => { if (call.roomId === null || pttActive) return; pttActive = true; void call.setMuted(false); };
  const pttRelease = () => { if (!pttActive) return; pttActive = false; void call.setMuted(true); };
  async function setupPushToTalk() {
    const combo = keys.ptt;
    if (!combo) return;
    if ("__TAURI_INTERNALS__" in window) {
      const gs = await import("@tauri-apps/plugin-global-shortcut");
      const acc = toAccelerator(combo);
      try {
        await gs.register(acc, (ev) => (ev.state === "Pressed" ? pttPress() : pttRelease()));
        pttCleanup = () => { pttRelease(); void gs.unregister(acc).catch(() => {}); };
      } catch {
        toast(t("home.pttTaken", { key: formatKey(combo) }), "error");
      }
      return;
    }
    const down = (e: KeyboardEvent) => { if (!e.repeat && matches(e, combo)) { e.preventDefault(); pttPress(); } };
    const up = (e: KeyboardEvent) => { if (e.code === combo.code) pttRelease(); };
    addEventListener("keydown", down);
    addEventListener("keyup", up);
    pttCleanup = () => { pttRelease(); removeEventListener("keydown", down); removeEventListener("keyup", up); };
  }

  const onKey = (e: KeyboardEvent) => {
    if (matches(e, keys.mute)) { e.preventDefault(); toggleMute(); }
    else if (matches(e, keys.deafen)) { e.preventDefault(); toggleDeafen(); }
  };

  async function load() {
    try {
      const [ps, rs, th] = await Promise.all([api.people(), api.rooms(), api.treehouse()]);
      people = new Map(ps.filter((p) => !p.blocked).map((p) => [p.id, p]));
      blockedPeople = ps.filter((p) => p.blocked).sort((a, b) => a.display_name.localeCompare(b.display_name));
      rooms = rs;
      treehouse = th;
      const self = people.get(me.id);
      // You're online by definition while this screen is open, even before the live connection registers.
      if (self) { self.online = true; Object.assign(me, { display_name: self.display_name, color: self.color, avatar: self.avatar, role: self.role, is_owner: self.is_owner }); }
      // Rooms that emptied lose their chat; drop what we held.
      for (const r of rooms) if (r.kind === "voice" && !r.members.some((m) => m.user_id === me.id) && r.id !== call.roomId) cache.delete(r.id);
      renderSidebar();
      refreshStatuses();
      if (view.kind === "voice" || !lists.size) renderMain();
      else for (const ch of lists.keys()) refreshLists(ch);
    } catch (e) {
      // Made an admin (or moderator, when required): two-step sign-in comes first.
      if (isApiError(e) && e.error === "mfa_setup_needed") {
        try { Object.assign(me, await api.me()); } catch { /* the setup screen loads it again */ }
        go({ name: "mfasetup" });
        return;
      }
      toast(errorText(e), "error");
    }
  }

  const unsubscribe = api.subscribe(onEvent);
  const unsubscribeCall = call.on(onCall);
  const unsubscribePopout = popout.on(renderBar);
  addEventListener("keydown", onKey);
  void setupPushToTalk();
  addEventListener("focus", onFocus);
  document.addEventListener("visibilitychange", onFocus);
  renderSidebar();
  renderMain();
  void load();
  preloadSounds();
  popout.setLeaveHandler(() => void leave());

  return () => {
    unsubscribe();
    unsubscribeCall();
    unsubscribePopout();
    for (const [track, el] of videoEls) track.detach(el);
    videoEls.clear();
    removeEventListener("keydown", onKey);
    pttCleanup?.();
    removeEventListener("focus", onFocus);
    document.removeEventListener("visibilitychange", onFocus);
    deckMentions = 0;
    reportUnread();
    document.querySelectorAll(".popover, .emoji-pop").forEach((el) => el.remove());
  };
});
